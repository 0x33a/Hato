import { ed25519, x25519 } from "@noble/curves/ed25519.js";
import { hkdf } from "@noble/hashes/hkdf.js";
import { hmac } from "@noble/hashes/hmac.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { ml_dsa65 } from "@noble/post-quantum/ml-dsa.js";
import { ml_kem768 } from "@noble/post-quantum/ml-kem.js";
import { PQC_SUITE, type PqcSuite } from "./common.js";

export const HYBRID_SEED_BYTES = 64; // 32B Ed25519 seed + 32B ML-DSA-65 seed
export const ED25519_PK_BYTES = 32;
export const ED25519_SIG_BYTES = 64;
export const MLDSA65_PK_BYTES = 1952;
export const MLDSA65_SIG_BYTES = 3309;
export const X25519_PK_BYTES = 32;
export const X25519_SK_BYTES = 32;
export const MLKEM768_EK_BYTES = 1184;
export const MLKEM768_CT_BYTES = 1088;
export const MLKEM768_SEED_BYTES = 64;
export const EPHEMERAL_KEM_SEED_BYTES = 96; // 32B X25519 sk + 64B ML-KEM-768 seed
export const ENCAPS_SEED_BYTES = 64; // 32B X25519 sk + 32B ML-KEM-768 randomness
export const HANDSHAKE_NONCE_BYTES = 32;
export const SESSION_KEY_BYTES = 32;

const CROCKFORD_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const CROCKFORD_REGEX = /^[0-9A-HJKMNP-TV-Z]{8}$/;
const B64URL_REGEX = /^[A-Za-z0-9_-]*$/;

const encoder = new TextEncoder();

export function utf8(text: string): Uint8Array {
  return encoder.encode(text);
}

export function concatBytes(...arrays: readonly Uint8Array[]): Uint8Array {
  let total = 0;
  for (const a of arrays) total += a.length;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const a of arrays) {
    out.set(a, offset);
    offset += a.length;
  }
  return out;
}

export function bytesToHex(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i]!.toString(16).padStart(2, "0");
  }
  return out;
}

export function hexToBytes(hex: string): Uint8Array {
  if (hex.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(hex)) {
    throw new Error("Invalid hex string");
  }
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

export function b64urlEncode(bytes: Uint8Array): string {
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    const slice = bytes.subarray(i, i + chunk);
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function b64urlDecode(str: string): Uint8Array {
  if (!B64URL_REGEX.test(str) || str.length % 4 === 1) {
    throw new Error("Invalid base64url string");
  }
  const padded = str.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (str.length % 4)) % 4);
  const binary = atob(padded);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  if (b64urlEncode(out) !== str) {
    throw new Error("Non-canonical base64url string");
  }
  return out;
}

export function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a[i]! ^ b[i]!;
  }
  return diff === 0;
}

export function randomBytes(length: number): Uint8Array {
  const out = new Uint8Array(length);
  globalThis.crypto.getRandomValues(out);
  return out;
}

/**
 * Canonical length-prefixed framing (4-byte big-endian uint32 per field)
 * for unambiguous Bun <-> Rust transcript hashing.
 */
export function encodeLengthPrefixed(fields: readonly Uint8Array[]): Uint8Array {
  let total = 0;
  for (const f of fields) total += 4 + f.length;
  const out = new Uint8Array(total);
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
  let offset = 0;
  for (const f of fields) {
    view.setUint32(offset, f.length, false);
    offset += 4;
    out.set(f, offset);
    offset += f.length;
  }
  return out;
}

export interface HybridIdentityKeypair {
  ed25519Sk: Uint8Array;
  ed25519Pk: Uint8Array;
  mldsa65Sk: Uint8Array;
  mldsa65Pk: Uint8Array;
  /** base64url SHA-256 fingerprint used for QR pinning & server_id. */
  keyFingerprint: string;
  /** lowercase hex SHA-256 fingerprint stored in SQLite app_devices.key_fingerprint. */
  keyFingerprintHex: string;
}

export interface HybridPublicKeys {
  ed25519Pk: Uint8Array;
  mldsa65Pk: Uint8Array;
}

export interface HybridSignatures {
  sigEd25519: string;
  sigMldsa65: string;
}

export function generateHybridIdentitySeed(): Uint8Array {
  return randomBytes(HYBRID_SEED_BYTES);
}

export function computeHybridPubkeyFingerprint(ed25519Pk: Uint8Array, mldsa65Pk: Uint8Array): string {
  const digest = sha256(encodeLengthPrefixed([utf8("hato-server-id-v1"), ed25519Pk, mldsa65Pk]));
  return b64urlEncode(digest);
}

export function computeHybridKeyFingerprintHex(ed25519Pk: Uint8Array, mldsa65Pk: Uint8Array): string {
  const digest = sha256(encodeLengthPrefixed([utf8("hato-key-fp-v1"), ed25519Pk, mldsa65Pk]));
  return bytesToHex(digest);
}

export function deriveHybridIdentityKeypair(seed64: Uint8Array): HybridIdentityKeypair {
  if (seed64.length !== HYBRID_SEED_BYTES) {
    throw new Error(`Expected ${HYBRID_SEED_BYTES}-byte hybrid seed, got ${seed64.length}`);
  }
  const edSeed = seed64.slice(0, 32);
  const mldsaSeed = seed64.slice(32, 64);

  const ed = ed25519.keygen(edSeed);
  const pq = ml_dsa65.keygen(mldsaSeed);

  return {
    ed25519Sk: ed.secretKey,
    ed25519Pk: ed.publicKey,
    mldsa65Sk: pq.secretKey,
    mldsa65Pk: pq.publicKey,
    keyFingerprint: computeHybridPubkeyFingerprint(ed.publicKey, pq.publicKey),
    keyFingerprintHex: computeHybridKeyFingerprintHex(ed.publicKey, pq.publicKey),
  };
}

export function signHybrid(keys: Pick<HybridIdentityKeypair, "ed25519Sk" | "mldsa65Sk">, message: Uint8Array): HybridSignatures {
  const sigEd = ed25519.sign(message, keys.ed25519Sk);
  const sigPq = ml_dsa65.sign(message, keys.mldsa65Sk);
  return {
    sigEd25519: b64urlEncode(sigEd),
    sigMldsa65: b64urlEncode(sigPq),
  };
}

/**
 * Fail-closed hybrid signature verification.
 * BOTH Ed25519 and ML-DSA-65 must verify; malformed inputs return false.
 */
export function verifyHybrid(
  pubkeys: HybridPublicKeys,
  message: Uint8Array,
  sigs: HybridSignatures,
): boolean {
  try {
    if (pubkeys.ed25519Pk.length !== ED25519_PK_BYTES) return false;
    if (pubkeys.mldsa65Pk.length !== MLDSA65_PK_BYTES) return false;
    const sigEd = b64urlDecode(sigs.sigEd25519);
    const sigPq = b64urlDecode(sigs.sigMldsa65);
    if (sigEd.length !== ED25519_SIG_BYTES) return false;
    if (sigPq.length !== MLDSA65_SIG_BYTES) return false;
    const edOk = ed25519.verify(sigEd, message, pubkeys.ed25519Pk);
    const pqOk = ml_dsa65.verify(sigPq, message, pubkeys.mldsa65Pk);
    return edOk && pqOk;
  } catch {
    return false;
  }
}

export function buildPairingReceiptTranscript(input: {
  codeHashHex: string;
  deviceKeyFingerprintHex: string;
  serverId: string;
  deviceId: string;
  issuedAt: number;
}): Uint8Array {
  return sha256(
    encodeLengthPrefixed([
      utf8("hato-pairing-receipt-v1"),
      utf8(input.codeHashHex.toLowerCase()),
      utf8(input.deviceKeyFingerprintHex.toLowerCase()),
      utf8(input.serverId),
      utf8(input.deviceId),
      utf8(String(input.issuedAt)),
    ]),
  );
}

export interface HandshakeTranscriptInput {
  suite: PqcSuite;
  host: string;
  serverId: string;
  deviceId: string;
  clientNonce: Uint8Array;
  serverNonce: Uint8Array;
  clientEphX25519Pk: Uint8Array;
  clientEphMlkem768Ek: Uint8Array;
  serverEphX25519Pk: Uint8Array;
  mlkem768Ct: Uint8Array;
}

export function buildHandshakeTranscript(input: HandshakeTranscriptInput): Uint8Array {
  return sha256(
    encodeLengthPrefixed([
      utf8(PQC_SUITE),
      utf8(input.suite),
      utf8(input.host.toLowerCase()),
      utf8(input.serverId),
      utf8(input.deviceId),
      input.clientNonce,
      input.serverNonce,
      input.clientEphX25519Pk,
      input.clientEphMlkem768Ek,
      input.serverEphX25519Pk,
      input.mlkem768Ct,
    ]),
  );
}

export function buildServerChallengeSigningMessage(transcriptHash: Uint8Array): Uint8Array {
  return encodeLengthPrefixed([utf8("hato-srv-challenge-v1"), transcriptHash]);
}

export function buildClientProveSigningMessage(transcriptHash: Uint8Array): Uint8Array {
  return encodeLengthPrefixed([utf8("hato-cli-prove-v1"), transcriptHash]);
}

export interface EphemeralKemKeypair {
  x25519Sk: Uint8Array;
  x25519Pk: Uint8Array;
  mlkem768Dk: Uint8Array;
  mlkem768Ek: Uint8Array;
}

export function createEphemeralKem(seed96?: Uint8Array): EphemeralKemKeypair {
  if (seed96 !== undefined && seed96.length !== EPHEMERAL_KEM_SEED_BYTES) {
    throw new Error(`Expected ${EPHEMERAL_KEM_SEED_BYTES}-byte KEM seed, got ${seed96.length}`);
  }
  const xSeed = seed96 ? seed96.slice(0, 32) : randomBytes(32);
  const mlSeed = seed96 ? seed96.slice(32, 96) : randomBytes(MLKEM768_SEED_BYTES);
  const x = x25519.keygen(xSeed);
  const kem = ml_kem768.keygen(mlSeed);
  return {
    x25519Sk: x.secretKey,
    x25519Pk: x.publicKey,
    mlkem768Dk: kem.secretKey,
    mlkem768Ek: kem.publicKey,
  };
}

export function encapsulateHybrid(
  clientEphX25519Pk: Uint8Array,
  clientEphMlkem768Ek: Uint8Array,
  seed64?: Uint8Array,
): { serverEphX25519Pk: Uint8Array; mlkem768Ct: Uint8Array; sharedSecret: Uint8Array } {
  if (clientEphX25519Pk.length !== X25519_PK_BYTES) {
    throw new Error(`Invalid X25519 public key length: ${clientEphX25519Pk.length}`);
  }
  if (clientEphMlkem768Ek.length !== MLKEM768_EK_BYTES) {
    throw new Error(`Invalid ML-KEM-768 encapsulation key length: ${clientEphMlkem768Ek.length}`);
  }
  if (seed64 !== undefined && seed64.length !== ENCAPS_SEED_BYTES) {
    throw new Error(`Expected ${ENCAPS_SEED_BYTES}-byte encaps seed, got ${seed64.length}`);
  }
  const xSeed = seed64 ? seed64.slice(0, 32) : randomBytes(32);
  const mlRand = seed64 ? seed64.slice(32, 64) : undefined;
  const x = x25519.keygen(xSeed);
  const xShared = x25519.getSharedSecret(x.secretKey, clientEphX25519Pk);
  const mlEnc = mlRand
    ? ml_kem768.encapsulate(clientEphMlkem768Ek, mlRand)
    : ml_kem768.encapsulate(clientEphMlkem768Ek);
  return {
    serverEphX25519Pk: x.publicKey,
    mlkem768Ct: mlEnc.cipherText,
    sharedSecret: concatBytes(xShared, mlEnc.sharedSecret),
  };
}

export function decapsulateHybrid(
  eph: Pick<EphemeralKemKeypair, "x25519Sk" | "mlkem768Dk">,
  serverEphX25519Pk: Uint8Array,
  mlkem768Ct: Uint8Array,
): Uint8Array {
  if (serverEphX25519Pk.length !== X25519_PK_BYTES) {
    throw new Error(`Invalid server X25519 public key length: ${serverEphX25519Pk.length}`);
  }
  if (mlkem768Ct.length !== MLKEM768_CT_BYTES) {
    throw new Error(`Invalid ML-KEM-768 ciphertext length: ${mlkem768Ct.length}`);
  }
  const xShared = x25519.getSharedSecret(eph.x25519Sk, serverEphX25519Pk);
  const mlShared = ml_kem768.decapsulate(mlkem768Ct, eph.mlkem768Dk);
  return concatBytes(xShared, mlShared);
}

export function deriveSessionKey(
  sharedSecret: Uint8Array,
  clientNonce: Uint8Array,
  serverNonce: Uint8Array,
  transcriptHash: Uint8Array,
): Uint8Array {
  const salt = concatBytes(clientNonce, serverNonce);
  const info = concatBytes(utf8("hato-app-session-v1"), transcriptHash);
  return hkdf(sha256, sharedSecret, salt, info, SESSION_KEY_BYTES);
}

export function deriveEpochBearerToken(sessionKey: Uint8Array, sessionId: string, epoch: number): string {
  const msg = utf8(`hato-http-bearer-v1:${sessionId}:${epoch}`);
  return b64urlEncode(hmac(sha256, sessionKey, msg));
}

// --- Pairing code & QR URI helpers ---

export function generatePairingCode(): string {
  const rand = randomBytes(8);
  let out = "";
  for (let i = 0; i < 8; i++) {
    out += CROCKFORD_ALPHABET[rand[i]! & 31]!;
  }
  return out;
}

export function normalizePairingCode(raw: string): string | null {
  const cleaned = raw.trim().toUpperCase().replace(/[\s-]+/g, "");
  if (!CROCKFORD_REGEX.test(cleaned)) return null;
  return cleaned;
}

export function formatPairingCode(normalized: string): string {
  const n = normalizePairingCode(normalized);
  if (!n) return normalized;
  return `${n.slice(0, 4)}-${n.slice(4, 8)}`;
}

export function hashPairingCodeHex(normalized: string): string {
  return bytesToHex(sha256(utf8(normalized)));
}

export interface PairingQrPayload {
  version: 2;
  serverUrl: string;
  code: string;
  serverPubkeyFp: string;
}

export function buildPairingQrUri(input: {
  publicUrl: string;
  code: string;
  serverPubkeyFp: string;
}): string {
  const normalizedCode = normalizePairingCode(input.code);
  if (!normalizedCode) {
    throw new Error("Invalid pairing code");
  }
  const params = new URLSearchParams({
    v: "2",
    s: input.publicUrl.trim().replace(/\/+$/, ""),
    c: normalizedCode,
    fp: input.serverPubkeyFp.trim(),
  });
  return `hato://pair?${params.toString()}`;
}

export function parsePairingQrUri(uri: string): PairingQrPayload | null {
  try {
    const parsed = new URL(uri.trim());
    if (parsed.protocol !== "hato:" || parsed.hostname !== "pair") return null;
    if (parsed.searchParams.get("v") !== "2") return null;
    const serverUrl = parsed.searchParams.get("s")?.trim() ?? "";
    const rawCode = parsed.searchParams.get("c") ?? "";
    const serverPubkeyFp = parsed.searchParams.get("fp")?.trim() ?? "";
    const code = normalizePairingCode(rawCode);
    if (!serverUrl || !code || !serverPubkeyFp) return null;
    const serverParsed = new URL(serverUrl);
    if (serverParsed.protocol !== "https:" && serverParsed.protocol !== "http:") return null;
    if (
      serverParsed.username ||
      serverParsed.password ||
      (serverParsed.pathname && serverParsed.pathname !== "/") ||
      serverParsed.search ||
      serverParsed.hash
    ) {
      return null;
    }
    if (!B64URL_REGEX.test(serverPubkeyFp)) return null;
    const fpBytes = b64urlDecode(serverPubkeyFp);
    if (fpBytes.length !== 32) return null;
    return {
      version: 2,
      serverUrl: serverParsed.origin,
      code,
      serverPubkeyFp,
    };
  } catch {
    return null;
  }
}
