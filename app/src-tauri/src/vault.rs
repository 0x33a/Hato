use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

use hkdf::Hkdf;
use hmac::{Hmac, KeyInit, Mac};
use serde::{Deserialize, Serialize};
use sha2::Sha256;
use zeroize::Zeroizing;

use crate::pqc::{
    b64url_decode, b64url_encode, build_client_prove_signing_message, build_handshake_transcript,
    build_pairing_receipt_transcript, build_server_challenge_signing_message,
    compute_hybrid_pubkey_fingerprint, constant_time_eq, derive_epoch_bearer_token,
    derive_session_key, random_bytes, random_handle, verify_hybrid, EphemeralKemKeypair,
    HybridIdentityKeypair, HYBRID_SEED_BYTES, PQC_SUITE, SESSION_KEY_BYTES,
};

type HmacSha256 = Hmac<Sha256>;

const VAULT_FILE: &str = "vault.v1.json";
const VAULT_KEY_FILE: &str = "vault.key";
const LEGACY_SEED_FILENAME: &str = "identity.seed";
const LEGACY_RECORD_FILENAME: &str = "identity.json";
const PENDING_TTL_MS: i64 = 5 * 60_000;
const PENDING_MAX_ENTRIES: usize = 16;

#[derive(Debug, Clone, Serialize, Deserialize)]
struct VaultEnvelope {
    version: u8,
    salt_b64: String,
    ct_b64: String,
    mac_b64: String,
    record: TauriPairingRecord,
}

fn vault_aad(record: &TauriPairingRecord) -> String {
    format!("{}\0{}\0{}", record.device_id, record.server_id, record.device_pubkey_fp)
}

fn derive_vault_subkeys(
    vault_key: &[u8; 32],
    salt: &[u8; 16],
) -> Result<(Zeroizing<[u8; HYBRID_SEED_BYTES]>, Zeroizing<[u8; 32]>), String> {
    let hk = Hkdf::<Sha256>::new(Some(salt), vault_key);
    let mut keystream = Zeroizing::new([0u8; HYBRID_SEED_BYTES]);
    hk.expand(b"hato-vault-ks-v1", &mut *keystream)
        .map_err(|_| "Vault HKDF keystream expand failed".to_string())?;
    let mut mac_key = Zeroizing::new([0u8; 32]);
    hk.expand(b"hato-vault-mac-v1", &mut *mac_key)
        .map_err(|_| "Vault HKDF mac key expand failed".to_string())?;
    Ok((keystream, mac_key))
}

fn compute_vault_mac(
    mac_key: &[u8; 32],
    salt: &[u8; 16],
    aad: &[u8],
    ct: &[u8; HYBRID_SEED_BYTES],
) -> [u8; 32] {
    let mut mac = <HmacSha256 as KeyInit>::new_from_slice(mac_key)
        .expect("HMAC accepts any key length");
    mac.update(b"hato-vault-mac-v1");
    mac.update(salt);
    mac.update(&(aad.len() as u32).to_be_bytes());
    mac.update(aad);
    mac.update(ct);
    mac.finalize().into_bytes().into()
}

fn load_or_create_vault_key(dir: &Path) -> Result<Zeroizing<[u8; 32]>, String> {
    fs::create_dir_all(dir).map_err(|e| format!("Failed to create app data dir: {e}"))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(dir, fs::Permissions::from_mode(0o700))
            .map_err(|e| format!("Failed to restrict app data dir permissions: {e}"))?;
    }
    let key_path = dir.join(VAULT_KEY_FILE);
    if key_path.exists() {
        let bytes = fs::read(&key_path).map_err(|e| format!("Failed to read vault key: {e}"))?;
        let arr: [u8; 32] = bytes
            .try_into()
            .map_err(|_| "Invalid vault.key length".to_string())?;
        return Ok(Zeroizing::new(arr));
    }
    let key = Zeroizing::new(random_bytes::<32>()?);
    let suffix = random_handle("vk")?;
    let tmp = dir.join(format!("{VAULT_KEY_FILE}.{suffix}"));
    if let Err(err) = write_restricted_file(&tmp, &*key) {
        let _ = fs::remove_file(&tmp);
        return Err(err);
    }
    if let Err(err) = fs::rename(&tmp, &key_path) {
        let _ = fs::remove_file(&tmp);
        return Err(format!("Failed to persist vault key: {err}"));
    }
    Ok(key)
}

/// Public pairing metadata returned across IPC.
/// Raw 64B seed NEVER leaves the Rust vault.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TauriPairingRecord {
    pub server_url: String,
    pub device_id: String,
    pub device_name: String,
    pub server_id: String,
    pub server_ed25519_pk: String,
    pub server_mldsa65_pk: String,
    pub server_pubkey_fp: String,
    pub device_pubkey_fp: String,
    pub paired_at: i64,
}

#[derive(Debug, Clone, Serialize)]
pub struct PreparedPairingIdentity {
    pub pending_handle: String,
    pub device_ed25519_pk: String,
    pub device_mldsa65_pk: String,
    pub device_pubkey_fp: String,
}

#[derive(Debug, Deserialize)]
pub struct CommitPairingInput {
    pub pending_handle: String,
    pub server_url: String,
    pub device_id: String,
    pub device_name: String,
    pub server_id: String,
    pub server_ed25519_pk: String,
    pub server_mldsa65_pk: String,
    pub server_pubkey_fp: String,
    pub code_hash_hex: String,
    pub issued_at: i64,
    pub pairing_sig_ed25519: String,
    pub pairing_sig_mldsa65: String,
    pub expected_fp: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct EphemeralKemPublic {
    pub kem_handle: String,
    pub client_nonce: String,
    pub eph_x25519_pk: String,
    pub eph_mlkem768_ek: String,
}

#[derive(Debug, Deserialize)]
pub struct CompleteHandshakeInput {
    pub kem_handle: String,
    pub host: String,
    pub server_nonce: String,
    pub server_eph_x25519_pk: String,
    pub mlkem768_ct: String,
    pub sig_ed25519: String,
    pub sig_mldsa65: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct HandshakeProveResult {
    pub pending_session_handle: String,
    pub device_sig_ed25519: String,
    pub device_sig_mldsa65: String,
}

#[derive(Debug, Deserialize)]
pub struct ActivateSessionInput {
    pub pending_session_handle: String,
    pub session_id: String,
    pub session_epoch: u64,
    pub session_expires_at: i64,
}

#[derive(Debug, Deserialize)]
pub struct RefreshSessionEpochInput {
    pub session_epoch: u64,
    pub session_expires_at: i64,
}

#[derive(Debug, Clone, Serialize)]
pub struct BearerTokenResult {
    pub bearer_token: String,
}

struct PendingIdentity {
    seed64: Zeroizing<[u8; HYBRID_SEED_BYTES]>,
    keys: HybridIdentityKeypair,
}

struct ActiveSession {
    session_id: String,
    session_key: Zeroizing<[u8; SESSION_KEY_BYTES]>,
    #[allow(dead_code)]
    session_epoch: u64,
    #[allow(dead_code)]
    session_expires_at: i64,
    bearer_token: String,
}

struct PendingEntry<T> {
    created_at_ms: i64,
    value: T,
}

struct VaultInner {
    app_data_dir: PathBuf,
    record: Option<TauriPairingRecord>,
    identity: Option<HybridIdentityKeypair>,
    pending_identities: HashMap<String, PendingEntry<PendingIdentity>>,
    pending_kems: HashMap<String, PendingEntry<EphemeralKemKeypair>>,
    pending_sessions: HashMap<String, PendingEntry<Zeroizing<[u8; SESSION_KEY_BYTES]>>>,
    active_session: Option<ActiveSession>,
}

fn prune_pending<T>(map: &mut HashMap<String, PendingEntry<T>>, now: i64) {
    map.retain(|_, entry| now.saturating_sub(entry.created_at_ms) <= PENDING_TTL_MS);
    while map.len() >= PENDING_MAX_ENTRIES {
        let Some(oldest_key) = map
            .iter()
            .min_by_key(|(_, entry)| entry.created_at_ms)
            .map(|(k, _)| k.clone())
        else {
            break;
        };
        map.remove(&oldest_key);
    }
}

fn validate_origin_url(raw: &str) -> Result<(String, String), String> {
    let trimmed = raw.trim().trim_end_matches('/');
    let (scheme, rest) = if let Some(r) = trimmed.strip_prefix("https://") {
        ("https", r)
    } else if let Some(r) = trimmed.strip_prefix("http://") {
        ("http", r)
    } else {
        return Err("server_url must use http:// or https://".to_string());
    };
    if rest.is_empty()
        || rest.contains('/')
        || rest.contains('?')
        || rest.contains('#')
        || rest.contains('@')
        || rest.chars().any(|c| c.is_whitespace() || c.is_control())
    {
        return Err("server_url must be an origin-only URL".to_string());
    }
    let lower_rest = rest.to_ascii_lowercase();
    let (host_part, port_opt): (&str, Option<u16>) = if lower_rest.starts_with('[') {
        let end = lower_rest
            .find(']')
            .ok_or_else(|| "Invalid IPv6 host in server_url".to_string())?;
        let host = &lower_rest[..=end];
        if host.len() <= 2 {
            return Err("Empty IPv6 host in server_url".to_string());
        }
        let after = &lower_rest[end + 1..];
        if after.is_empty() {
            (host, None)
        } else if let Some(p_str) = after.strip_prefix(':') {
            if p_str.is_empty() || !p_str.bytes().all(|b| b.is_ascii_digit()) {
                return Err("Invalid port in server_url".to_string());
            }
            let p: u16 = p_str
                .parse()
                .map_err(|_| "Invalid port in server_url".to_string())?;
            if p == 0 {
                return Err("Port must be in 1..=65535".to_string());
            }
            (host, Some(p))
        } else {
            return Err("Invalid authority in server_url".to_string());
        }
    } else if let Some((h, p_str)) = lower_rest.rsplit_once(':') {
        if h.is_empty()
            || h.contains(':')
            || p_str.is_empty()
            || !p_str.bytes().all(|b| b.is_ascii_digit())
        {
            return Err("Invalid host or port in server_url".to_string());
        }
        let p: u16 = p_str
            .parse()
            .map_err(|_| "Invalid port in server_url".to_string())?;
        if p == 0 {
            return Err("Port must be in 1..=65535".to_string());
        }
        (h, Some(p))
    } else {
        (lower_rest.as_str(), None)
    };
    let norm_authority = match (scheme, port_opt) {
        ("http", Some(80)) | ("https", Some(443)) | (_, None) => host_part.to_string(),
        (_, Some(p)) => format!("{host_part}:{p}"),
    };
    Ok((format!("{scheme}://{norm_authority}"), norm_authority))
}

pub struct AppCryptoState {
    inner: Mutex<VaultInner>,
}

impl AppCryptoState {
    pub fn load(app_data_dir: PathBuf) -> Self {
        let (record, identity) = load_from_disk(&app_data_dir);
        Self {
            inner: Mutex::new(VaultInner {
                app_data_dir,
                record,
                identity,
                pending_identities: HashMap::new(),
                pending_kems: HashMap::new(),
                pending_sessions: HashMap::new(),
                active_session: None,
            }),
        }
    }

    pub fn get_pairing_record(&self) -> Result<Option<TauriPairingRecord>, String> {
        let guard = self.inner.lock().map_err(|_| "Vault lock poisoned".to_string())?;
        Ok(guard.record.clone())
    }

    pub fn prepare_pairing_identity(&self) -> Result<PreparedPairingIdentity, String> {
        let seed = Zeroizing::new(random_bytes::<HYBRID_SEED_BYTES>()?);
        let keys = HybridIdentityKeypair::from_seed64(&seed);
        let handle = random_handle("pair")?;

        let result = PreparedPairingIdentity {
            pending_handle: handle.clone(),
            device_ed25519_pk: b64url_encode(&keys.ed25519_pk),
            device_mldsa65_pk: b64url_encode(&keys.mldsa65_pk),
            device_pubkey_fp: keys.key_fingerprint_hex.clone(),
        };

        let mut guard = self.inner.lock().map_err(|_| "Vault lock poisoned".to_string())?;
        let now = now_millis();
        prune_pending(&mut guard.pending_identities, now);
        guard.pending_identities.insert(
            handle,
            PendingEntry {
                created_at_ms: now,
                value: PendingIdentity { seed64: seed, keys },
            },
        );
        Ok(result)
    }

    pub fn commit_pairing_identity(&self, input: CommitPairingInput) -> Result<TauriPairingRecord, String> {
        let now = now_millis();
        let pending = {
            let mut guard = self.inner.lock().map_err(|_| "Vault lock poisoned".to_string())?;
            prune_pending(&mut guard.pending_identities, now);
            guard
                .pending_identities
                .remove(&input.pending_handle)
                .map(|entry| entry.value)
                .ok_or_else(|| "Unknown or expired pending pairing handle".to_string())?
        };

        let (canonical_server_url, _) = validate_origin_url(&input.server_url)?;
        let server_ed_pk = b64url_decode(&input.server_ed25519_pk)?;
        let server_pq_pk = b64url_decode(&input.server_mldsa65_pk)?;

        let computed_server_fp = compute_hybrid_pubkey_fingerprint(&server_ed_pk, &server_pq_pk);
        let declared_fp = input.server_pubkey_fp.trim();
        if !constant_time_eq(computed_server_fp.as_bytes(), declared_fp.as_bytes()) {
            return Err("Server public key fingerprint mismatch (server_pubkey_fp)".to_string());
        }
        if !constant_time_eq(computed_server_fp.as_bytes(), input.server_id.trim().as_bytes()) {
            return Err("Server identity mismatch (server_id)".to_string());
        }
        if let Some(expected) = input.expected_fp.as_deref() {
            let trimmed = expected.trim();
            if !trimmed.is_empty() && !constant_time_eq(computed_server_fp.as_bytes(), trimmed.as_bytes()) {
                return Err("Server public key fingerprint mismatch (expected_fp)".to_string());
            }
        }

        let transcript = build_pairing_receipt_transcript(
            &input.code_hash_hex,
            &pending.keys.key_fingerprint_hex,
            &computed_server_fp,
            &input.device_id,
            input.issued_at,
        );
        if !verify_hybrid(
            &server_ed_pk,
            &server_pq_pk,
            &transcript,
            &input.pairing_sig_ed25519,
            &input.pairing_sig_mldsa65,
        ) {
            return Err("Pairing receipt hybrid signature verification failed".to_string());
        }

        let paired_at = now_millis();
        let record = TauriPairingRecord {
            server_url: canonical_server_url,
            device_id: input.device_id,
            device_name: input.device_name,
            server_id: computed_server_fp.clone(),
            server_ed25519_pk: input.server_ed25519_pk,
            server_mldsa65_pk: input.server_mldsa65_pk,
            server_pubkey_fp: computed_server_fp,
            device_pubkey_fp: pending.keys.key_fingerprint_hex.clone(),
            paired_at,
        };

        let mut guard = self.inner.lock().map_err(|_| "Vault lock poisoned".to_string())?;
        save_to_disk(&guard.app_data_dir, &pending.seed64, &record)?;
        guard.record = Some(record.clone());
        guard.identity = Some(pending.keys);
        guard.active_session = None;
        guard.pending_kems.clear();
        guard.pending_sessions.clear();
        Ok(record)
    }

    pub fn clear_identity(&self) -> Result<(), String> {
        let mut guard = self.inner.lock().map_err(|_| "Vault lock poisoned".to_string())?;
        for name in [VAULT_FILE, VAULT_KEY_FILE, LEGACY_SEED_FILENAME, LEGACY_RECORD_FILENAME] {
            let p = guard.app_data_dir.join(name);
            if p.exists() {
                fs::remove_file(&p).map_err(|e| format!("Failed to remove {name}: {e}"))?;
            }
        }
        guard.record = None;
        guard.identity = None;
        guard.pending_identities.clear();
        guard.pending_kems.clear();
        guard.pending_sessions.clear();
        guard.active_session = None;
        Ok(())
    }

    pub fn create_ephemeral_kem(&self) -> Result<EphemeralKemPublic, String> {
        let kem = EphemeralKemKeypair::generate()?;
        let handle = random_handle("kem")?;
        let pub_info = EphemeralKemPublic {
            kem_handle: handle.clone(),
            client_nonce: b64url_encode(&kem.client_nonce),
            eph_x25519_pk: b64url_encode(&kem.x25519_pk),
            eph_mlkem768_ek: b64url_encode(&kem.mlkem768_ek),
        };
        let mut guard = self.inner.lock().map_err(|_| "Vault lock poisoned".to_string())?;
        let now = now_millis();
        prune_pending(&mut guard.pending_kems, now);
        guard.pending_kems.insert(
            handle,
            PendingEntry {
                created_at_ms: now,
                value: kem,
            },
        );
        Ok(pub_info)
    }

    pub fn complete_handshake_challenge(
        &self,
        input: CompleteHandshakeInput,
    ) -> Result<HandshakeProveResult, String> {
        let server_nonce = b64url_decode(&input.server_nonce)?;
        if server_nonce.len() != 32 {
            return Err(format!("Invalid server_nonce length: {}", server_nonce.len()));
        }
        let srv_eph_x25519_pk = b64url_decode(&input.server_eph_x25519_pk)?;
        let mlkem768_ct = b64url_decode(&input.mlkem768_ct)?;

        let now = now_millis();
        let mut guard = self.inner.lock().map_err(|_| "Vault lock poisoned".to_string())?;
        prune_pending(&mut guard.pending_kems, now);
        let kem = guard
            .pending_kems
            .remove(&input.kem_handle)
            .map(|entry| entry.value)
            .ok_or_else(|| "Unknown or expired KEM handle".to_string())?;
        let record = guard
            .record
            .as_ref()
            .ok_or_else(|| "Device is not paired".to_string())?;
        let (_, expected_host) = validate_origin_url(&record.server_url)?;
        if input.host.trim().to_ascii_lowercase() != expected_host {
            return Err("Handshake host does not match pinned server URL".to_string());
        }
        let identity = guard
            .identity
            .as_ref()
            .ok_or_else(|| "Device identity key unavailable".to_string())?;

        let server_ed_pk = b64url_decode(&record.server_ed25519_pk)?;
        let server_pq_pk = b64url_decode(&record.server_mldsa65_pk)?;

        let transcript = build_handshake_transcript(
            PQC_SUITE,
            &expected_host,
            &record.server_id,
            &record.device_id,
            &kem.client_nonce,
            &server_nonce,
            &kem.x25519_pk,
            &kem.mlkem768_ek,
            &srv_eph_x25519_pk,
            &mlkem768_ct,
        );

        let srv_msg = build_server_challenge_signing_message(&transcript);
        if !verify_hybrid(
            &server_ed_pk,
            &server_pq_pk,
            &srv_msg,
            &input.sig_ed25519,
            &input.sig_mldsa65,
        ) {
            return Err("Server handshake challenge signature verification failed".to_string());
        }

        let shared_secret = kem.decapsulate_hybrid(&srv_eph_x25519_pk, &mlkem768_ct)?;
        let session_key = derive_session_key(&shared_secret, &kem.client_nonce, &server_nonce, &transcript)?;

        let cli_msg = build_client_prove_signing_message(&transcript);
        let (device_sig_ed25519, device_sig_mldsa65) = identity.sign_hybrid(&cli_msg)?;

        let pending_session_handle = random_handle("sess")?;
        prune_pending(&mut guard.pending_sessions, now);
        guard.pending_sessions.insert(
            pending_session_handle.clone(),
            PendingEntry {
                created_at_ms: now,
                value: session_key,
            },
        );

        Ok(HandshakeProveResult {
            pending_session_handle,
            device_sig_ed25519,
            device_sig_mldsa65,
        })
    }

    pub fn activate_session(&self, input: ActivateSessionInput) -> Result<BearerTokenResult, String> {
        let now = now_millis();
        if input.session_expires_at <= now {
            return Err("Session already expired".to_string());
        }
        let mut guard = self.inner.lock().map_err(|_| "Vault lock poisoned".to_string())?;
        prune_pending(&mut guard.pending_sessions, now);
        let session_key = guard
            .pending_sessions
            .remove(&input.pending_session_handle)
            .map(|entry| entry.value)
            .ok_or_else(|| "Unknown or expired pending session handle".to_string())?;
        let bearer_token = derive_epoch_bearer_token(&session_key, &input.session_id, input.session_epoch);
        guard.active_session = Some(ActiveSession {
            session_id: input.session_id,
            session_key,
            session_epoch: input.session_epoch,
            session_expires_at: input.session_expires_at,
            bearer_token: bearer_token.clone(),
        });
        Ok(BearerTokenResult { bearer_token })
    }

    pub fn refresh_session_epoch(
        &self,
        input: RefreshSessionEpochInput,
    ) -> Result<BearerTokenResult, String> {
        let now = now_millis();
        if input.session_expires_at <= now {
            return Err("Refreshed session already expired".to_string());
        }
        let mut guard = self.inner.lock().map_err(|_| "Vault lock poisoned".to_string())?;
        let session = guard
            .active_session
            .as_mut()
            .ok_or_else(|| "No active session".to_string())?;
        if session.session_expires_at <= now {
            guard.active_session = None;
            return Err("Active session expired".to_string());
        }
        if input.session_epoch <= session.session_epoch {
            return Err("Session epoch must increase monotonically".to_string());
        }
        let bearer_token =
            derive_epoch_bearer_token(&session.session_key, &session.session_id, input.session_epoch);
        session.session_epoch = input.session_epoch;
        session.session_expires_at = input.session_expires_at;
        session.bearer_token = bearer_token.clone();
        Ok(BearerTokenResult { bearer_token })
    }

    pub fn get_bearer_token(&self) -> Result<Option<String>, String> {
        let now = now_millis();
        let mut guard = self.inner.lock().map_err(|_| "Vault lock poisoned".to_string())?;
        if let Some(session) = guard.active_session.as_ref() {
            if session.session_expires_at <= now {
                guard.active_session = None;
                return Ok(None);
            }
            return Ok(Some(session.bearer_token.clone()));
        }
        Ok(None)
    }

    pub fn get_media_auth(&self) -> Result<(String, String, String), String> {
        let now = now_millis();
        let mut guard = self.inner.lock().map_err(|_| "Vault lock poisoned".to_string())?;
        let (server_url, server_id) = {
            let record = guard
                .record
                .as_ref()
                .ok_or_else(|| "Device is not paired".to_string())?;
            (record.server_url.clone(), record.server_id.clone())
        };
        let expired = guard
            .active_session
            .as_ref()
            .map(|s| s.session_expires_at <= now)
            .unwrap_or(false);
        if expired {
            guard.active_session = None;
            return Err("Session expired".to_string());
        }
        let session = guard
            .active_session
            .as_ref()
            .ok_or_else(|| "No active session".to_string())?;
        Ok((server_url, server_id, session.bearer_token.clone()))
    }
}

fn load_from_disk(dir: &Path) -> (Option<TauriPairingRecord>, Option<HybridIdentityKeypair>) {
    let vault_path = dir.join(VAULT_FILE);
    let key_path = dir.join(VAULT_KEY_FILE);
    if !vault_path.exists() || !key_path.exists() {
        return (None, None);
    }
    let Ok(key_bytes) = fs::read(&key_path) else {
        return (None, None);
    };
    let Ok(key_arr): Result<[u8; 32], _> = key_bytes.try_into() else {
        eprintln!("[vault] Corrupt vault.key length; ignoring");
        return (None, None);
    };
    let vault_key = Zeroizing::new(key_arr);
    let Ok(env_json) = fs::read_to_string(&vault_path) else {
        return (None, None);
    };
    let Ok(env): Result<VaultEnvelope, _> = serde_json::from_str(&env_json) else {
        eprintln!("[vault] Corrupt vault.v1.json; ignoring");
        return (None, None);
    };
    if env.version != 1 {
        eprintln!("[vault] Unsupported vault version {}; ignoring", env.version);
        return (None, None);
    }
    if validate_origin_url(&env.record.server_url).is_err() {
        eprintln!("[vault] Invalid server_url in vault.v1.json; ignoring");
        return (None, None);
    }
    let Ok(salt_vec) = b64url_decode(&env.salt_b64) else {
        return (None, None);
    };
    let Ok(salt): Result<[u8; 16], _> = salt_vec.try_into() else {
        return (None, None);
    };
    let Ok(ct_vec) = b64url_decode(&env.ct_b64) else {
        return (None, None);
    };
    let Ok(ct): Result<[u8; HYBRID_SEED_BYTES], _> = ct_vec.try_into() else {
        return (None, None);
    };
    let Ok(mac_vec) = b64url_decode(&env.mac_b64) else {
        return (None, None);
    };
    let Ok(mac_arr): Result<[u8; 32], _> = mac_vec.try_into() else {
        return (None, None);
    };
    let Ok((keystream, mac_key)) = derive_vault_subkeys(&vault_key, &salt) else {
        return (None, None);
    };
    let aad = vault_aad(&env.record);
    let expected_mac = compute_vault_mac(&mac_key, &salt, aad.as_bytes(), &ct);
    if !constant_time_eq(&expected_mac, &mac_arr) {
        eprintln!("[vault] Vault authentication tag mismatch; ignoring");
        return (None, None);
    }
    let mut seed_arr = Zeroizing::new([0u8; HYBRID_SEED_BYTES]);
    for i in 0..HYBRID_SEED_BYTES {
        seed_arr[i] = ct[i] ^ keystream[i];
    }
    let identity = HybridIdentityKeypair::from_seed64(&seed_arr);
    if !constant_time_eq(
        identity.key_fingerprint_hex.as_bytes(),
        env.record.device_pubkey_fp.trim().as_bytes(),
    ) {
        eprintln!("[vault] Decrypted seed fingerprint does not match record; ignoring");
        return (None, None);
    }
    (Some(env.record), Some(identity))
}

fn save_to_disk(
    dir: &Path,
    seed: &[u8; HYBRID_SEED_BYTES],
    record: &TauriPairingRecord,
) -> Result<(), String> {
    let vault_key = load_or_create_vault_key(dir)?;
    let salt = random_bytes::<16>()?;
    let (keystream, mac_key) = derive_vault_subkeys(&vault_key, &salt)?;
    let mut ct = [0u8; HYBRID_SEED_BYTES];
    for i in 0..HYBRID_SEED_BYTES {
        ct[i] = seed[i] ^ keystream[i];
    }
    let aad = vault_aad(record);
    let mac = compute_vault_mac(&mac_key, &salt, aad.as_bytes(), &ct);
    let envelope = VaultEnvelope {
        version: 1,
        salt_b64: b64url_encode(&salt),
        ct_b64: b64url_encode(&ct),
        mac_b64: b64url_encode(&mac),
        record: record.clone(),
    };
    let json = serde_json::to_string_pretty(&envelope)
        .map_err(|e| format!("Failed to serialize vault envelope: {e}"))?;

    let suffix = random_handle("tmp")?;
    let vault_tmp = dir.join(format!("{VAULT_FILE}.{suffix}"));
    let vault_path = dir.join(VAULT_FILE);
    if let Err(err) = write_restricted_file(&vault_tmp, json.as_bytes()) {
        let _ = fs::remove_file(&vault_tmp);
        return Err(err);
    }
    if let Err(err) = fs::rename(&vault_tmp, &vault_path) {
        let _ = fs::remove_file(&vault_tmp);
        return Err(format!("Failed to persist encrypted vault: {err}"));
    }
    // Remove legacy plaintext files after the atomic vault commit succeeds.
    let _ = fs::remove_file(dir.join(LEGACY_SEED_FILENAME));
    let _ = fs::remove_file(dir.join(LEGACY_RECORD_FILENAME));
    Ok(())
}

fn write_restricted_file(path: &Path, bytes: &[u8]) -> Result<(), String> {
    use std::io::Write;
    #[cfg(unix)]
    {
        use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
        if path.exists() {
            let _ = fs::remove_file(path);
        }
        let mut f = fs::OpenOptions::new()
            .create_new(true)
            .write(true)
            .mode(0o600)
            .open(path)
            .map_err(|e| format!("Failed to create restricted file: {e}"))?;
        f.write_all(bytes)
            .map_err(|e| format!("Failed to write restricted file: {e}"))?;
        fs::set_permissions(path, fs::Permissions::from_mode(0o600))
            .map_err(|e| format!("Failed to set restricted file permissions: {e}"))?;
        f.sync_all()
            .map_err(|e| format!("Failed to fsync restricted file: {e}"))?;
        return Ok(());
    }
    #[cfg(not(unix))]
    {
        let mut f = fs::OpenOptions::new()
            .create(true)
            .truncate(true)
            .write(true)
            .open(path)
            .map_err(|e| format!("Failed to create file: {e}"))?;
        f.write_all(bytes)
            .map_err(|e| format!("Failed to write file: {e}"))?;
        f.sync_all()
            .map_err(|e| format!("Failed to fsync file: {e}"))?;
        Ok(())
    }
}

fn now_millis() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}
