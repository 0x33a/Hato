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
export const CONSOLE_URL_KEY = "hato.app.consoleUrl";

export function readConfiguredConsoleUrl(): string | null {
  try {
    const raw = localStorage.getItem(CONSOLE_URL_KEY)?.trim() ?? "";
    if (!raw) return null;
    const u = new URL(raw);
    if (u.protocol !== "https:" && u.protocol !== "http:") return null;
    return u.href;
  } catch {
    return null;
  }
}
const KEYSTORE_DB_NAME = "hato_app_keystore_v1";
const KEYSTORE_STORE_NAME = "keys";
const WRAP_KEY_ID = "pairing-wrap-v1";

interface WrappedSeedEnvelope {
  v: 1;
  iv: string;
  ct: string;
}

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

type PersistedPairingRecord = Omit<StoredPairingRecord, "seedB64"> & {
  seedB64?: string;
  seedWrapped?: WrappedSeedEnvelope;
};

export interface ParsedPairingInput {
  serverUrl: string;
  code: string;
  expectedFp?: string;
}

export function normalizeServerUrl(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, "");
  if (!trimmed) return "";
  const candidate = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  try {
    const u = new URL(candidate);
    if (u.protocol !== "https:" && u.protocol !== "http:") return "";
    if (u.username || u.password || u.search || u.hash || (u.pathname && u.pathname !== "/")) {
      return "";
    }
    return u.origin;
  } catch {
    return "";
  }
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
    const serverUrl = normalizeServerUrl(parsed.serverUrl);
    if (!serverUrl) return null;
    return {
      serverUrl,
      code: parsed.code,
      expectedFp: parsed.serverPubkeyFp,
    };
  }
  return null;
}

interface IdbRequestLike<T = unknown> {
  result: T;
  error: Error | null;
  onsuccess: (() => void) | null;
  onerror: (() => void) | null;
}

interface IdbObjectStoreLike {
  get(key: string): IdbRequestLike;
  put(value: unknown, key: string): IdbRequestLike;
  delete(key: string): IdbRequestLike;
}

interface IdbTransactionLike {
  objectStore(name: string): IdbObjectStoreLike;
  oncomplete: (() => void) | null;
  onerror: (() => void) | null;
}

interface IdbDatabaseLike {
  objectStoreNames: { contains(name: string): boolean };
  createObjectStore(name: string): void;
  transaction(name: string, mode: "readonly" | "readwrite"): IdbTransactionLike;
  close(): void;
}

interface IdbOpenRequestLike extends IdbRequestLike<IdbDatabaseLike> {
  onupgradeneeded: (() => void) | null;
}

interface IdbFactoryLike {
  open(name: string, version: number): IdbOpenRequestLike;
}

function isBrowserRuntime(): boolean {
  const g = globalThis as { window?: unknown; document?: unknown };
  return typeof g.window !== "undefined" && typeof g.document !== "undefined";
}

function getIndexedDb(): IdbFactoryLike | undefined {
  return (globalThis as { indexedDB?: IdbFactoryLike }).indexedDB;
}

function canWrapWithIndexedDb(): boolean {
  return (
    Boolean(getIndexedDb()) &&
    typeof crypto !== "undefined" &&
    typeof crypto.subtle !== "undefined"
  );
}

function openKeystoreDb(): Promise<IdbDatabaseLike> {
  const idb = getIndexedDb();
  if (!idb) return Promise.reject(new Error("IndexedDB unavailable"));
  return new Promise((resolve, reject) => {
    const req = idb.open(KEYSTORE_DB_NAME, 1);
    req.onupgradeneeded = () => {
      if (!req.result.objectStoreNames.contains(KEYSTORE_STORE_NAME)) {
        req.result.createObjectStore(KEYSTORE_STORE_NAME);
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error("Failed to open keystore IndexedDB"));
  });
}

async function getOrCreateWrapKey(create: boolean): Promise<CryptoKey | null> {
  if (!canWrapWithIndexedDb()) return null;
  const db = await openKeystoreDb();
  try {
    const existing = await new Promise<CryptoKey | null>((resolve, reject) => {
      const tx = db.transaction(KEYSTORE_STORE_NAME, "readonly");
      const req = tx.objectStore(KEYSTORE_STORE_NAME).get(WRAP_KEY_ID);
      req.onsuccess = () => resolve((req.result as CryptoKey | undefined) ?? null);
      req.onerror = () => reject(req.error ?? new Error("Failed to read wrap key"));
    });
    if (existing || !create) return existing;
    const generated = await crypto.subtle.generateKey(
      { name: "AES-GCM", length: 256 },
      false,
      ["encrypt", "decrypt"],
    );
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(KEYSTORE_STORE_NAME, "readwrite");
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(new Error("Failed to commit wrap key transaction"));
      const req = tx.objectStore(KEYSTORE_STORE_NAME).put(generated, WRAP_KEY_ID);
      req.onerror = () => reject(req.error ?? new Error("Failed to save wrap key"));
    });
    return generated;
  } finally {
    db.close();
  }
}

async function clearWrapKey(): Promise<void> {
  if (!canWrapWithIndexedDb()) return;
  try {
    const db = await openKeystoreDb();
    try {
      await new Promise<void>((resolve) => {
        const tx = db.transaction(KEYSTORE_STORE_NAME, "readwrite");
        tx.objectStore(KEYSTORE_STORE_NAME).delete(WRAP_KEY_ID);
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
      });
    } finally {
      db.close();
    }
  } catch {
    // Ignore cleanup errors.
  }
}

export function loadStoredPairing(): StoredPairingRecord | null {
  try {
    const raw = localStorage.getItem(PAIRING_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<PersistedPairingRecord>;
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

export async function loadStoredPairingAsync(): Promise<StoredPairingRecord | null> {
  try {
    const raw = localStorage.getItem(PAIRING_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<PersistedPairingRecord>;
    if (
      !parsed.serverUrl ||
      !parsed.deviceId ||
      !parsed.serverId ||
      !parsed.serverEd25519Pk ||
      !parsed.serverMldsa65Pk
    ) {
      return null;
    }
    if (parsed.seedWrapped) {
      const key = await getOrCreateWrapKey(false);
      if (!key) return null;
      const iv = b64urlDecode(parsed.seedWrapped.iv);
      const ct = b64urlDecode(parsed.seedWrapped.ct);
      const ivBuf = new Uint8Array(iv.length);
      ivBuf.set(iv);
      const ctBuf = new Uint8Array(ct.length);
      ctBuf.set(ct);
      const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: ivBuf }, key, ctBuf);
      const seedB64 = b64urlEncode(new Uint8Array(plain));
      const { seedWrapped: _ignored, ...rest } = parsed;
      return { ...(rest as Omit<StoredPairingRecord, "seedB64">), seedB64 };
    }
    if (!parsed.seedB64) return null;
    return parsed as StoredPairingRecord;
  } catch {
    return null;
  }
}

export function saveStoredPairing(rec: StoredPairingRecord): void {
  localStorage.setItem(PAIRING_STORAGE_KEY, JSON.stringify(rec));
}

export async function saveStoredPairingAsync(rec: StoredPairingRecord): Promise<void> {
  if (!canWrapWithIndexedDb()) {
    if (isBrowserRuntime()) {
      throw new Error("当前浏览器环境不支持受保护的 IndexedDB/WebCrypto 密钥存储，无法安全保存配对凭据");
    }
    saveStoredPairing(rec);
    return;
  }
  const key = await getOrCreateWrapKey(true);
  if (!key) {
    throw new Error("无法创建本地密钥封装密钥");
  }
  const seedBytes = b64urlDecode(rec.seedB64);
  const seedBuf = new Uint8Array(seedBytes.length);
  seedBuf.set(seedBytes);
  const iv = new Uint8Array(12);
  crypto.getRandomValues(iv);
  const cipher = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, seedBuf);
  const { seedB64: _plaintext, ...rest } = rec;
  const persisted: PersistedPairingRecord = {
    ...rest,
    seedWrapped: {
      v: 1,
      iv: b64urlEncode(iv),
      ct: b64urlEncode(new Uint8Array(cipher)),
    },
  };
  localStorage.setItem(PAIRING_STORAGE_KEY, JSON.stringify(persisted));
}

export function clearStoredPairing(): void {
  try {
    localStorage.removeItem(PAIRING_STORAGE_KEY);
  } catch {
    // Ignore storage error.
  }
  void clearWrapKey();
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
