use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use zeroize::Zeroizing;

use crate::pqc::{
    b64url_decode, b64url_encode, build_client_prove_signing_message, build_handshake_transcript,
    build_pairing_receipt_transcript, build_server_challenge_signing_message,
    compute_hybrid_key_fingerprint_hex, constant_time_eq, derive_epoch_bearer_token,
    derive_session_key, random_bytes, random_handle, verify_hybrid, EphemeralKemKeypair,
    HybridIdentityKeypair, HYBRID_SEED_BYTES, PQC_SUITE, SESSION_KEY_BYTES,
};

const SEED_FILENAME: &str = "identity.seed";
const RECORD_FILENAME: &str = "identity.json";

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

struct VaultInner {
    app_data_dir: PathBuf,
    record: Option<TauriPairingRecord>,
    identity: Option<HybridIdentityKeypair>,
    pending_identities: HashMap<String, PendingIdentity>,
    pending_kems: HashMap<String, EphemeralKemKeypair>,
    pending_sessions: HashMap<String, Zeroizing<[u8; SESSION_KEY_BYTES]>>,
    active_session: Option<ActiveSession>,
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
        guard.pending_identities.insert(handle, PendingIdentity { seed64: seed, keys });
        Ok(result)
    }

    pub fn commit_pairing_identity(&self, input: CommitPairingInput) -> Result<TauriPairingRecord, String> {
        let pending = {
            let mut guard = self.inner.lock().map_err(|_| "Vault lock poisoned".to_string())?;
            guard
                .pending_identities
                .remove(&input.pending_handle)
                .ok_or_else(|| "Unknown or expired pending pairing handle".to_string())?
        };

        let server_ed_pk = b64url_decode(&input.server_ed25519_pk)?;
        let server_pq_pk = b64url_decode(&input.server_mldsa65_pk)?;

        let computed_fp_hex = compute_hybrid_key_fingerprint_hex(&server_ed_pk, &server_pq_pk);
        let declared_fp = input.server_pubkey_fp.trim().to_ascii_lowercase();
        if !constant_time_eq(computed_fp_hex.as_bytes(), declared_fp.as_bytes()) {
            return Err("Server public key fingerprint mismatch (server_pubkey_fp)".to_string());
        }
        if let Some(expected) = input.expected_fp.as_deref() {
            let trimmed = expected.trim();
            if !trimmed.is_empty() {
                let expected_lower = trimmed.to_ascii_lowercase();
                if !constant_time_eq(computed_fp_hex.as_bytes(), expected_lower.as_bytes()) {
                    return Err("Server public key fingerprint mismatch (expected_fp)".to_string());
                }
            }
        }

        let transcript = build_pairing_receipt_transcript(
            &input.code_hash_hex,
            &pending.keys.key_fingerprint_hex,
            &input.server_id,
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
            server_url: input.server_url.trim().trim_end_matches('/').to_string(),
            device_id: input.device_id,
            device_name: input.device_name,
            server_id: input.server_id,
            server_ed25519_pk: input.server_ed25519_pk,
            server_mldsa65_pk: input.server_mldsa65_pk,
            server_pubkey_fp: computed_fp_hex,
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
        let seed_path = guard.app_data_dir.join(SEED_FILENAME);
        let rec_path = guard.app_data_dir.join(RECORD_FILENAME);
        if seed_path.exists() {
            fs::remove_file(&seed_path).map_err(|e| format!("Failed to remove identity seed: {e}"))?;
        }
        if rec_path.exists() {
            fs::remove_file(&rec_path).map_err(|e| format!("Failed to remove identity metadata: {e}"))?;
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
        guard.pending_kems.insert(handle, kem);
        Ok(pub_info)
    }

    pub fn complete_handshake_challenge(
        &self,
        input: CompleteHandshakeInput,
    ) -> Result<HandshakeProveResult, String> {
        let server_nonce = b64url_decode(&input.server_nonce)?;
        let srv_eph_x25519_pk = b64url_decode(&input.server_eph_x25519_pk)?;
        let mlkem768_ct = b64url_decode(&input.mlkem768_ct)?;

        let mut guard = self.inner.lock().map_err(|_| "Vault lock poisoned".to_string())?;
        let kem = guard
            .pending_kems
            .remove(&input.kem_handle)
            .ok_or_else(|| "Unknown or expired KEM handle".to_string())?;
        let record = guard
            .record
            .as_ref()
            .ok_or_else(|| "Device is not paired".to_string())?;
        let identity = guard
            .identity
            .as_ref()
            .ok_or_else(|| "Device identity key unavailable".to_string())?;

        let server_ed_pk = b64url_decode(&record.server_ed25519_pk)?;
        let server_pq_pk = b64url_decode(&record.server_mldsa65_pk)?;

        let transcript = build_handshake_transcript(
            PQC_SUITE,
            &input.host,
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
        guard
            .pending_sessions
            .insert(pending_session_handle.clone(), session_key);

        Ok(HandshakeProveResult {
            pending_session_handle,
            device_sig_ed25519,
            device_sig_mldsa65,
        })
    }

    pub fn activate_session(&self, input: ActivateSessionInput) -> Result<BearerTokenResult, String> {
        let mut guard = self.inner.lock().map_err(|_| "Vault lock poisoned".to_string())?;
        let session_key = guard
            .pending_sessions
            .remove(&input.pending_session_handle)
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
        let mut guard = self.inner.lock().map_err(|_| "Vault lock poisoned".to_string())?;
        let session = guard
            .active_session
            .as_mut()
            .ok_or_else(|| "No active session".to_string())?;
        let bearer_token =
            derive_epoch_bearer_token(&session.session_key, &session.session_id, input.session_epoch);
        session.session_epoch = input.session_epoch;
        session.session_expires_at = input.session_expires_at;
        session.bearer_token = bearer_token.clone();
        Ok(BearerTokenResult { bearer_token })
    }

    pub fn get_bearer_token(&self) -> Result<Option<String>, String> {
        let guard = self.inner.lock().map_err(|_| "Vault lock poisoned".to_string())?;
        Ok(guard.active_session.as_ref().map(|s| s.bearer_token.clone()))
    }

    pub fn get_media_auth(&self) -> Result<(String, String), String> {
        let guard = self.inner.lock().map_err(|_| "Vault lock poisoned".to_string())?;
        let record = guard
            .record
            .as_ref()
            .ok_or_else(|| "Device is not paired".to_string())?;
        let session = guard
            .active_session
            .as_ref()
            .ok_or_else(|| "No active session".to_string())?;
        Ok((record.server_url.clone(), session.bearer_token.clone()))
    }
}

fn load_from_disk(dir: &Path) -> (Option<TauriPairingRecord>, Option<HybridIdentityKeypair>) {
    let seed_path = dir.join(SEED_FILENAME);
    let rec_path = dir.join(RECORD_FILENAME);
    if !seed_path.exists() || !rec_path.exists() {
        return (None, None);
    }
    let Ok(seed_bytes) = fs::read(&seed_path) else {
        return (None, None);
    };
    let Ok(seed_arr): Result<[u8; HYBRID_SEED_BYTES], _> = seed_bytes.try_into() else {
        eprintln!("[vault] Corrupt identity.seed length; ignoring");
        return (None, None);
    };
    let Ok(rec_json) = fs::read_to_string(&rec_path) else {
        return (None, None);
    };
    let Ok(record): Result<TauriPairingRecord, _> = serde_json::from_str(&rec_json) else {
        eprintln!("[vault] Corrupt identity.json; ignoring");
        return (None, None);
    };
    let identity = HybridIdentityKeypair::from_seed64(&seed_arr);
    (Some(record), Some(identity))
}

fn save_to_disk(
    dir: &Path,
    seed: &[u8; HYBRID_SEED_BYTES],
    record: &TauriPairingRecord,
) -> Result<(), String> {
    fs::create_dir_all(dir).map_err(|e| format!("Failed to create app data dir: {e}"))?;

    let seed_tmp = dir.join(format!("{SEED_FILENAME}.tmp"));
    let seed_path = dir.join(SEED_FILENAME);
    write_restricted_file(&seed_tmp, seed)?;
    fs::rename(&seed_tmp, &seed_path).map_err(|e| format!("Failed to persist identity seed: {e}"))?;

    let rec_json =
        serde_json::to_string_pretty(record).map_err(|e| format!("Failed to serialize record: {e}"))?;
    let rec_tmp = dir.join(format!("{RECORD_FILENAME}.tmp"));
    let rec_path = dir.join(RECORD_FILENAME);
    fs::write(&rec_tmp, rec_json.as_bytes())
        .map_err(|e| format!("Failed to write identity metadata: {e}"))?;
    fs::rename(&rec_tmp, &rec_path)
        .map_err(|e| format!("Failed to persist identity metadata: {e}"))?;
    Ok(())
}

fn write_restricted_file(path: &Path, bytes: &[u8]) -> Result<(), String> {
    #[cfg(unix)]
    {
        use std::io::Write;
        use std::os::unix::fs::OpenOptionsExt;
        let mut f = fs::OpenOptions::new()
            .create(true)
            .truncate(true)
            .write(true)
            .mode(0o600)
            .open(path)
            .map_err(|e| format!("Failed to create restricted seed file: {e}"))?;
        f.write_all(bytes)
            .map_err(|e| format!("Failed to write seed file: {e}"))?;
        return Ok(());
    }
    #[cfg(not(unix))]
    {
        fs::write(path, bytes).map_err(|e| format!("Failed to write seed file: {e}"))
    }
}

fn now_millis() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}
