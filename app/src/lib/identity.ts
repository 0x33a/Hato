import {
  b64urlDecode,
  b64urlEncode,
  buildPairingReceiptTranscript,
  computeHybridKeyFingerprintHex,
  computeHybridPubkeyFingerprint,
  deriveHybridIdentityKeypair,
  generateHybridIdentitySeed,
  parsePairingQrUri,
  verifyHybrid,
  type AppPairResponse,
  type HybridIdentityKeypair,
} from "@hato/protocol";

export const PAIRING_STORAGE_KEY = "hato.app.pairing.v1";

export interface StoredPairingRecord {
  serverUrl: string;
  deviceId: string;
  deviceName: string;
  serverId: string;
  serverEd25519Pk: string;
  serverMldsa65Pk: string;
  serverPubkeyFp: string;
  devicePubkeyFp: string;
  seedB64: string;
  pairedAt: number;
}

export interface ParsedPairingInput {
  serverUrl: string;
  code: string;
  expectedFp?: string;
}

export function normalizeServerUrl(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, "");
  if (!trimmed) return "";
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  return `https://${trimmed}`;
}

export function isInsecureRemoteHttp(serverUrl: string): boolean {
  try {
    const u = new URL(serverUrl);
    if (u.protocol !== "http:") return false;
    const host = u.hostname.toLowerCase();
    return host !== "localhost" && host !== "127.0.0.1" && host !== "::1" && host !== "[::1]";
  } catch {
    return false;
  }
}

export function parsePairingInput(raw: string): ParsedPairingInput | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.toLowerCase().startsWith("hato://pair")) {
    const parsed = parsePairingQrUri(trimmed);
    if (!parsed) return null;
    return {
      serverUrl: normalizeServerUrl(parsed.serverUrl),
      code: parsed.code,
      expectedFp: parsed.serverPubkeyFp,
    };
  }
  return null;
}

export function loadStoredPairing(): StoredPairingRecord | null {
  try {
    const raw = localStorage.getItem(PAIRING_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<StoredPairingRecord>;
    if (
      !parsed.serverUrl ||
      !parsed.deviceId ||
      !parsed.serverId ||
      !parsed.serverEd25519Pk ||
      !parsed.serverMldsa65Pk ||
      !parsed.seedB64
    ) {
      return null;
    }
    return parsed as StoredPairingRecord;
  } catch {
    return null;
  }
}

export function saveStoredPairing(rec: StoredPairingRecord): void {
  localStorage.setItem(PAIRING_STORAGE_KEY, JSON.stringify(rec));
}

export function clearStoredPairing(): void {
  try {
    localStorage.removeItem(PAIRING_STORAGE_KEY);
  } catch {
    // Ignore storage error.
  }
}

export function createDeviceIdentity(): {
  seedB64: string;
  keypair: HybridIdentityKeypair;
  fingerprint: string;
} {
  const seed = generateHybridIdentitySeed();
  const keypair = deriveHybridIdentityKeypair(seed);
  return {
    seedB64: b64urlEncode(seed),
    keypair,
    fingerprint: computeHybridKeyFingerprintHex(keypair.ed25519Pk, keypair.mldsa65Pk),
  };
}

export function restoreDeviceKeypair(seedB64: string): HybridIdentityKeypair {
  return deriveHybridIdentityKeypair(b64urlDecode(seedB64));
}

export function verifyPairingReceiptSignature(params: {
  receipt: AppPairResponse;
  deviceEd25519Pk: Uint8Array;
  deviceMldsa65Pk: Uint8Array;
  codeHashHex: string;
  expectedFp?: string;
}): { ok: true; serverPubkeyFp: string } | { ok: false; error: string } {
  const serverEdPk = b64urlDecode(params.receipt.server_ed25519_pk);
  const serverPqPk = b64urlDecode(params.receipt.server_mldsa65_pk);
  const computedFp = computeHybridPubkeyFingerprint(serverEdPk, serverPqPk);

  if (params.expectedFp && params.expectedFp.trim() !== computedFp) {
    return { ok: false, error: "服务端公钥指纹与配对信息不匹配，已终止配对" };
  }

  const transcript = buildPairingReceiptTranscript({
    serverId: params.receipt.server_id,
    deviceId: params.receipt.device_id,
    deviceKeyFingerprintHex: computeHybridKeyFingerprintHex(
      params.deviceEd25519Pk,
      params.deviceMldsa65Pk,
    ),
    codeHashHex: params.codeHashHex,
    issuedAt: params.receipt.issued_at,
  });

  const valid = verifyHybrid(
    { ed25519Pk: serverEdPk, mldsa65Pk: serverPqPk },
    transcript,
    {
      sigEd25519: params.receipt.pairing_sig_ed25519,
      sigMldsa65: params.receipt.pairing_sig_mldsa65,
    },
  );
  if (!valid) {
    return { ok: false, error: "服务端混合后量子签名校验失败" };
  }

  return { ok: true, serverPubkeyFp: computedFp };
}
