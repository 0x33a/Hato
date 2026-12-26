use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use ed25519_dalek::{Signature as EdSignature, Signer as EdSigner, SigningKey as EdSigningKey, Verifier as EdVerifier, VerifyingKey as EdVerifyingKey};
use hkdf::Hkdf;
use hmac::{Hmac, KeyInit, Mac};
use ml_dsa::{
    EncodedVerifyingKey, Keypair, MlDsa65, Signature as MlDsaSignature,
    SigningKey as MlDsaSigningKey, VerifyingKey as MlDsaVerifyingKey, B32,
};
use ml_kem::{
    Ciphertext as MlKemCiphertext, Decapsulate, DecapsulationKey, KeyExport, MlKem768,
    Seed as MlKemSeed,
};
use sha2::{Digest, Sha256};
use x25519_dalek::{PublicKey as X25519PublicKey, StaticSecret as X25519StaticSecret};
use zeroize::{Zeroize, Zeroizing};

pub const PQC_SUITE: &str = "hybrid-pqc-v1";
pub const HYBRID_SEED_BYTES: usize = 64;
pub const ED25519_PK_BYTES: usize = 32;
pub const ED25519_SIG_BYTES: usize = 64;
pub const MLDSA65_PK_BYTES: usize = 1952;
pub const MLDSA65_SIG_BYTES: usize = 3309;
pub const X25519_PK_BYTES: usize = 32;
#[allow(dead_code)]
pub const MLKEM768_EK_BYTES: usize = 1184;
pub const MLKEM768_CT_BYTES: usize = 1088;
pub const HANDSHAKE_NONCE_BYTES: usize = 32;
pub const SESSION_KEY_BYTES: usize = 32;

type HmacSha256 = Hmac<Sha256>;

pub fn random_bytes<const N: usize>() -> Result<[u8; N], String> {
    let mut buf = [0u8; N];
    getrandom::fill(&mut buf).map_err(|e| format!("CSPRNG failed: {e}"))?;
    Ok(buf)
}

pub fn random_handle(prefix: &str) -> Result<String, String> {
    let raw = random_bytes::<16>()?;
    Ok(format!("{prefix}_{}", hex::encode(raw)))
}

pub fn b64url_encode(bytes: &[u8]) -> String {
    URL_SAFE_NO_PAD.encode(bytes)
}

pub fn b64url_decode(input: &str) -> Result<Vec<u8>, String> {
    if input.len() % 4 == 1
        || !input
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
    {
        return Err("Invalid base64url string".to_string());
    }
    URL_SAFE_NO_PAD
        .decode(input)
        .map_err(|e| format!("Invalid base64url: {e}"))
}

pub fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (x, y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

pub fn sha256_bytes(data: &[u8]) -> [u8; 32] {
    let mut hasher = Sha256::new();
    hasher.update(data);
    hasher.finalize().into()
}

/// Canonical length-prefixed framing (4-byte big-endian uint32 per field)
/// matching `packages/protocol/src/pqc.ts#encodeLengthPrefixed`.
pub fn encode_length_prefixed(fields: &[&[u8]]) -> Vec<u8> {
    let total: usize = fields.iter().map(|f| 4 + f.len()).sum();
    let mut out = Vec::with_capacity(total);
    for f in fields {
        let len = f.len() as u32;
        out.extend_from_slice(&len.to_be_bytes());
        out.extend_from_slice(f);
    }
    out
}

pub fn compute_hybrid_pubkey_fingerprint(ed25519_pk: &[u8], mldsa65_pk: &[u8]) -> String {
    let encoded = encode_length_prefixed(&[b"hato-server-id-v1", ed25519_pk, mldsa65_pk]);
    b64url_encode(&sha256_bytes(&encoded))
}

pub fn compute_hybrid_key_fingerprint_hex(ed25519_pk: &[u8], mldsa65_pk: &[u8]) -> String {
    let encoded = encode_length_prefixed(&[b"hato-key-fp-v1", ed25519_pk, mldsa65_pk]);
    hex::encode(sha256_bytes(&encoded))
}

pub struct HybridIdentityKeypair {
    ed25519_sk: EdSigningKey,
    pub ed25519_pk: [u8; ED25519_PK_BYTES],
    mldsa65_sk: MlDsaSigningKey<MlDsa65>,
    pub mldsa65_pk: Vec<u8>,
    #[allow(dead_code)]
    pub key_fingerprint: String,
    pub key_fingerprint_hex: String,
}

impl HybridIdentityKeypair {
    pub fn from_seed64(seed: &[u8; HYBRID_SEED_BYTES]) -> Self {
        let ed_seed: [u8; 32] = seed[..32].try_into().expect("32-byte Ed25519 seed");
        let pq_seed: [u8; 32] = seed[32..64].try_into().expect("32-byte ML-DSA-65 seed");

        let ed25519_sk = EdSigningKey::from_bytes(&ed_seed);
        let ed25519_pk = ed25519_sk.verifying_key().to_bytes();

        let xi = B32::from(pq_seed);
        let mldsa65_sk = MlDsaSigningKey::<MlDsa65>::from_seed(&xi);
        let mldsa65_pk = mldsa65_sk.verifying_key().encode().to_vec();

        let key_fingerprint = compute_hybrid_pubkey_fingerprint(&ed25519_pk, &mldsa65_pk);
        let key_fingerprint_hex = compute_hybrid_key_fingerprint_hex(&ed25519_pk, &mldsa65_pk);

        Self {
            ed25519_sk,
            ed25519_pk,
            mldsa65_sk,
            mldsa65_pk,
            key_fingerprint,
            key_fingerprint_hex,
        }
    }

    pub fn sign_hybrid(&self, message: &[u8]) -> Result<(String, String), String> {
        let sig_ed = self.ed25519_sk.sign(message);
        let sig_pq = self
            .mldsa65_sk
            .expanded_key()
            .sign_deterministic(message, &[])
            .map_err(|_| "ML-DSA-65 deterministic sign failed".to_string())?;
        Ok((
            b64url_encode(&sig_ed.to_bytes()),
            b64url_encode(sig_pq.encode().as_slice()),
        ))
    }
}

/// Fail-closed hybrid signature verification.
/// BOTH Ed25519 and ML-DSA-65 must verify; any malformed input returns `false`.
pub fn verify_hybrid(
    ed25519_pk_bytes: &[u8],
    mldsa65_pk_bytes: &[u8],
    message: &[u8],
    sig_ed_b64: &str,
    sig_pq_b64: &str,
) -> bool {
    if ed25519_pk_bytes.len() != ED25519_PK_BYTES || mldsa65_pk_bytes.len() != MLDSA65_PK_BYTES {
        return false;
    }
    let Ok(sig_ed_vec) = b64url_decode(sig_ed_b64) else {
        return false;
    };
    let Ok(sig_pq_vec) = b64url_decode(sig_pq_b64) else {
        return false;
    };
    if sig_ed_vec.len() != ED25519_SIG_BYTES || sig_pq_vec.len() != MLDSA65_SIG_BYTES {
        return false;
    }

    let Ok(ed_pk_arr): Result<[u8; ED25519_PK_BYTES], _> = ed25519_pk_bytes.try_into() else {
        return false;
    };
    let Ok(ed_pk) = EdVerifyingKey::from_bytes(&ed_pk_arr) else {
        return false;
    };
    let Ok(sig_ed_arr): Result<[u8; ED25519_SIG_BYTES], _> = sig_ed_vec.as_slice().try_into() else {
        return false;
    };
    let ed_sig = EdSignature::from_bytes(&sig_ed_arr);
    let ed_ok = ed_pk.verify(message, &ed_sig).is_ok();
    if !ed_ok {
        return false;
    }

    let Ok(enc_pk) = EncodedVerifyingKey::<MlDsa65>::try_from(mldsa65_pk_bytes) else {
        return false;
    };
    let pq_pk = MlDsaVerifyingKey::<MlDsa65>::decode(&enc_pk);
    let Some(pq_sig) = MlDsaSignature::<MlDsa65>::try_from(sig_pq_vec.as_slice()).ok() else {
        return false;
    };
    pq_pk.verify_with_context(message, &[], &pq_sig)
}

pub fn build_pairing_receipt_transcript(
    code_hash_hex: &str,
    device_key_fp_hex: &str,
    server_id: &str,
    device_id: &str,
    issued_at: i64,
) -> [u8; 32] {
    let code_lower = code_hash_hex.to_ascii_lowercase();
    let fp_lower = device_key_fp_hex.to_ascii_lowercase();
    let issued_str = issued_at.to_string();
    let encoded = encode_length_prefixed(&[
        b"hato-pairing-receipt-v1",
        code_lower.as_bytes(),
        fp_lower.as_bytes(),
        server_id.as_bytes(),
        device_id.as_bytes(),
        issued_str.as_bytes(),
    ]);
    sha256_bytes(&encoded)
}

#[allow(clippy::too_many_arguments)]
pub fn build_handshake_transcript(
    suite: &str,
    host: &str,
    server_id: &str,
    device_id: &str,
    client_nonce: &[u8],
    server_nonce: &[u8],
    client_eph_x25519_pk: &[u8],
    client_eph_mlkem768_ek: &[u8],
    server_eph_x25519_pk: &[u8],
    mlkem768_ct: &[u8],
) -> [u8; 32] {
    let host_lower = host.to_ascii_lowercase();
    let encoded = encode_length_prefixed(&[
        PQC_SUITE.as_bytes(),
        suite.as_bytes(),
        host_lower.as_bytes(),
        server_id.as_bytes(),
        device_id.as_bytes(),
        client_nonce,
        server_nonce,
        client_eph_x25519_pk,
        client_eph_mlkem768_ek,
        server_eph_x25519_pk,
        mlkem768_ct,
    ]);
    sha256_bytes(&encoded)
}

pub fn build_server_challenge_signing_message(transcript_hash: &[u8; 32]) -> Vec<u8> {
    encode_length_prefixed(&[b"hato-srv-challenge-v1", transcript_hash])
}

pub fn build_client_prove_signing_message(transcript_hash: &[u8; 32]) -> Vec<u8> {
    encode_length_prefixed(&[b"hato-cli-prove-v1", transcript_hash])
}

pub struct EphemeralKemKeypair {
    pub client_nonce: [u8; HANDSHAKE_NONCE_BYTES],
    x25519_sk: X25519StaticSecret,
    pub x25519_pk: [u8; X25519_PK_BYTES],
    mlkem768_dk: DecapsulationKey<MlKem768>,
    pub mlkem768_ek: Vec<u8>,
}

impl EphemeralKemKeypair {
    pub fn generate() -> Result<Self, String> {
        let mut seed96 = Zeroizing::new(random_bytes::<96>()?);
        let client_nonce = random_bytes::<HANDSHAKE_NONCE_BYTES>()?;
        let kp = Self::from_seed96(&seed96, client_nonce);
        seed96.zeroize();
        Ok(kp)
    }

    pub fn from_seed96(seed96: &[u8; 96], client_nonce: [u8; HANDSHAKE_NONCE_BYTES]) -> Self {
        let x_seed: [u8; 32] = seed96[..32].try_into().expect("32B X25519 seed");
        let ml_seed: [u8; 64] = seed96[32..96].try_into().expect("64B ML-KEM seed");

        let x25519_sk = X25519StaticSecret::from(x_seed);
        let x25519_pk = X25519PublicKey::from(&x25519_sk).to_bytes();

        let mlkem768_dk = DecapsulationKey::<MlKem768>::from_seed(MlKemSeed::from(ml_seed));
        let mlkem768_ek = mlkem768_dk.encapsulation_key().to_bytes().to_vec();

        Self {
            client_nonce,
            x25519_sk,
            x25519_pk,
            mlkem768_dk,
            mlkem768_ek,
        }
    }

    pub fn decapsulate_hybrid(
        &self,
        server_eph_x25519_pk: &[u8],
        mlkem768_ct: &[u8],
    ) -> Result<Zeroizing<Vec<u8>>, String> {
        if server_eph_x25519_pk.len() != X25519_PK_BYTES {
            return Err(format!(
                "Invalid server X25519 public key length: {}",
                server_eph_x25519_pk.len()
            ));
        }
        if mlkem768_ct.len() != MLKEM768_CT_BYTES {
            return Err(format!(
                "Invalid ML-KEM-768 ciphertext length: {}",
                mlkem768_ct.len()
            ));
        }
        let srv_arr: [u8; X25519_PK_BYTES] = server_eph_x25519_pk
            .try_into()
            .map_err(|_| "Invalid X25519 pk".to_string())?;
        let srv_pk = X25519PublicKey::from(srv_arr);
        let x_shared = self.x25519_sk.diffie_hellman(&srv_pk);
        if !x_shared.was_contributory() {
            return Err("Non-contributory X25519 shared secret".to_string());
        }

        let ct: MlKemCiphertext<MlKem768> = mlkem768_ct
            .try_into()
            .map_err(|_| "Invalid ML-KEM-768 ciphertext".to_string())?;
        let ml_shared = self.mlkem768_dk.decapsulate(&ct);

        let mut ss = Vec::with_capacity(64);
        ss.extend_from_slice(x_shared.as_bytes());
        ss.extend_from_slice(ml_shared.as_slice());
        Ok(Zeroizing::new(ss))
    }
}

pub fn derive_session_key(
    shared_secret: &[u8],
    client_nonce: &[u8],
    server_nonce: &[u8],
    transcript_hash: &[u8; 32],
) -> Result<Zeroizing<[u8; SESSION_KEY_BYTES]>, String> {
    let mut salt = Vec::with_capacity(client_nonce.len() + server_nonce.len());
    salt.extend_from_slice(client_nonce);
    salt.extend_from_slice(server_nonce);

    let mut info = Vec::with_capacity(b"hato-app-session-v1".len() + 32);
    info.extend_from_slice(b"hato-app-session-v1");
    info.extend_from_slice(transcript_hash);

    let hk = Hkdf::<Sha256>::new(Some(&salt), shared_secret);
    let mut okm = [0u8; SESSION_KEY_BYTES];
    hk.expand(&info, &mut okm)
        .map_err(|_| "HKDF-SHA256 expand failed".to_string())?;
    Ok(Zeroizing::new(okm))
}

pub fn derive_epoch_bearer_token(
    session_key: &[u8; SESSION_KEY_BYTES],
    session_id: &str,
    epoch: u64,
) -> String {
    let msg = format!("hato-http-bearer-v1:{session_id}:{epoch}");
    let mut mac = <HmacSha256 as KeyInit>::new_from_slice(session_key)
        .expect("HMAC accepts any key length");
    mac.update(msg.as_bytes());
    let tag = mac.finalize().into_bytes();
    b64url_encode(&tag)
}

#[cfg(test)]
mod tests {
    use super::*;
    use ml_kem::EncapsulationKey;
    use serde::Deserialize;

    #[derive(Deserialize)]
    struct Vectors {
        device_seed_hex: String,
        device_ed25519_pk: String,
        device_mldsa65_pk: String,
        device_fp: String,
        device_fp_hex: String,

        server_seed_hex: String,
        server_ed25519_pk: String,
        server_mldsa65_pk: String,
        server_fp: String,
        server_fp_hex: String,

        code_hash_hex: String,
        device_id: String,
        issued_at: i64,
        pairing_transcript_hex: String,
        pairing_sig_ed25519: String,
        pairing_sig_mldsa65: String,

        eph_seed_hex: String,
        eph_x25519_pk: String,
        eph_mlkem768_ek: String,
        encaps_seed_hex: String,
        server_eph_x25519_pk: String,
        mlkem768_ct: String,
        shared_secret_hex: String,

        host: String,
        client_nonce: String,
        server_nonce: String,
        handshake_transcript_hex: String,
        srv_sig_ed25519: String,
        srv_sig_mldsa65: String,
        cli_sig_ed25519: String,
        cli_sig_mldsa65: String,

        session_id: String,
        epoch: u64,
        session_key_hex: String,
        bearer_token: String,
    }

    fn load_vectors() -> Vectors {
        serde_json::from_str(include_str!("../tests/fixtures/pqc_vectors.json"))
            .expect("valid pqc_vectors.json")
    }

    #[test]
    fn hybrid_pqc_v1_matches_ts_vectors() {
        let v = load_vectors();

        let dev_seed: [u8; 64] = hex::decode(&v.device_seed_hex).unwrap().try_into().unwrap();
        let srv_seed: [u8; 64] = hex::decode(&v.server_seed_hex).unwrap().try_into().unwrap();
        let dev = HybridIdentityKeypair::from_seed64(&dev_seed);
        let srv = HybridIdentityKeypair::from_seed64(&srv_seed);

        assert_eq!(b64url_encode(&dev.ed25519_pk), v.device_ed25519_pk);
        assert_eq!(b64url_encode(&dev.mldsa65_pk), v.device_mldsa65_pk);
        assert_eq!(dev.key_fingerprint, v.device_fp);
        assert_eq!(dev.key_fingerprint_hex, v.device_fp_hex);

        assert_eq!(b64url_encode(&srv.ed25519_pk), v.server_ed25519_pk);
        assert_eq!(b64url_encode(&srv.mldsa65_pk), v.server_mldsa65_pk);
        assert_eq!(srv.key_fingerprint, v.server_fp);
        assert_eq!(srv.key_fingerprint_hex, v.server_fp_hex);

        // Pairing receipt transcript + hybrid sig verification (TS -> Rust & Rust -> Rust)
        let pairing_tx = build_pairing_receipt_transcript(
            &v.code_hash_hex,
            &dev.key_fingerprint_hex,
            &srv.key_fingerprint,
            &v.device_id,
            v.issued_at,
        );
        assert_eq!(hex::encode(pairing_tx), v.pairing_transcript_hex);
        assert!(verify_hybrid(
            &srv.ed25519_pk,
            &srv.mldsa65_pk,
            &pairing_tx,
            &v.pairing_sig_ed25519,
            &v.pairing_sig_mldsa65,
        ));
        let (r_ed, r_pq) = srv.sign_hybrid(&pairing_tx).unwrap();
        assert!(verify_hybrid(&srv.ed25519_pk, &srv.mldsa65_pk, &pairing_tx, &r_ed, &r_pq));
        assert_eq!(r_ed, v.pairing_sig_ed25519);
        // Note: @noble/post-quantum ml_dsa65.sign() is hedged (random rnd) by default,
        // so we assert cross-verification rather than raw ML-DSA-65 sig byte equality.

        // Fail-closed: reject tampered Ed25519 or ML-DSA-65 sig
        let mut bad_ed = b64url_decode(&v.pairing_sig_ed25519).unwrap();
        bad_ed[0] ^= 0xff;
        assert!(!verify_hybrid(
            &srv.ed25519_pk,
            &srv.mldsa65_pk,
            &pairing_tx,
            &b64url_encode(&bad_ed),
            &v.pairing_sig_mldsa65,
        ));
        let mut bad_pq = b64url_decode(&v.pairing_sig_mldsa65).unwrap();
        bad_pq[0] ^= 0xff;
        assert!(!verify_hybrid(
            &srv.ed25519_pk,
            &srv.mldsa65_pk,
            &pairing_tx,
            &v.pairing_sig_ed25519,
            &b64url_encode(&bad_pq),
        ));

        // Ephemeral KEM keygen + encaps + decaps parity
        let eph_seed: [u8; 96] = hex::decode(&v.eph_seed_hex).unwrap().try_into().unwrap();
        let client_nonce: [u8; 32] = b64url_decode(&v.client_nonce).unwrap().try_into().unwrap();
        let server_nonce: [u8; 32] = b64url_decode(&v.server_nonce).unwrap().try_into().unwrap();
        let eph = EphemeralKemKeypair::from_seed96(&eph_seed, client_nonce);
        assert_eq!(b64url_encode(&eph.x25519_pk), v.eph_x25519_pk);
        assert_eq!(b64url_encode(&eph.mlkem768_ek), v.eph_mlkem768_ek);

        let encaps_seed: [u8; 64] = hex::decode(&v.encaps_seed_hex).unwrap().try_into().unwrap();
        let srv_x_seed: [u8; 32] = encaps_seed[..32].try_into().unwrap();
        let ml_rand: [u8; 32] = encaps_seed[32..64].try_into().unwrap();
        let srv_x_sk = X25519StaticSecret::from(srv_x_seed);
        let srv_x_pk = X25519PublicKey::from(&srv_x_sk).to_bytes();
        assert_eq!(b64url_encode(&srv_x_pk), v.server_eph_x25519_pk);
        let ek = EncapsulationKey::<MlKem768>::new(
            eph.mlkem768_ek.as_slice().try_into().unwrap(),
        )
        .unwrap();
        let (ct, _) = ek.encapsulate_deterministic(&ml_rand.into());
        assert_eq!(b64url_encode(ct.as_slice()), v.mlkem768_ct);

        let srv_eph_x_pk = b64url_decode(&v.server_eph_x25519_pk).unwrap();
        let mlkem_ct = b64url_decode(&v.mlkem768_ct).unwrap();
        let dec_ss = eph.decapsulate_hybrid(&srv_eph_x_pk, &mlkem_ct).unwrap();
        assert_eq!(hex::encode(dec_ss.as_slice()), v.shared_secret_hex);

        // Handshake transcript + server challenge & client prove sigs
        let hs_tx = build_handshake_transcript(
            PQC_SUITE,
            &v.host,
            &srv.key_fingerprint,
            &v.device_id,
            &client_nonce,
            &server_nonce,
            &eph.x25519_pk,
            &eph.mlkem768_ek,
            &srv_eph_x_pk,
            &mlkem_ct,
        );
        assert_eq!(hex::encode(hs_tx), v.handshake_transcript_hex);

        let srv_msg = build_server_challenge_signing_message(&hs_tx);
        assert!(verify_hybrid(
            &srv.ed25519_pk,
            &srv.mldsa65_pk,
            &srv_msg,
            &v.srv_sig_ed25519,
            &v.srv_sig_mldsa65,
        ));
        let cli_msg = build_client_prove_signing_message(&hs_tx);
        let (cli_ed, cli_pq) = dev.sign_hybrid(&cli_msg).unwrap();
        assert_eq!(cli_ed, v.cli_sig_ed25519);
        assert!(verify_hybrid(&dev.ed25519_pk, &dev.mldsa65_pk, &cli_msg, &cli_ed, &cli_pq));
        assert!(verify_hybrid(
            &dev.ed25519_pk,
            &dev.mldsa65_pk,
            &cli_msg,
            &v.cli_sig_ed25519,
            &v.cli_sig_mldsa65,
        ));

        // HKDF session key + HMAC epoch bearer token
        let sk = derive_session_key(&dec_ss, &client_nonce, &server_nonce, &hs_tx).unwrap();
        assert_eq!(hex::encode(sk.as_slice()), v.session_key_hex);
        let token = derive_epoch_bearer_token(&sk, &v.session_id, v.epoch);
        assert_eq!(token, v.bearer_token);
    }
}
