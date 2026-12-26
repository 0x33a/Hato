import {
  PQC_SUITE,
  b64urlDecode,
  b64urlEncode,
  buildClientProveSigningMessage,
  buildHandshakeTranscript,
  buildServerChallengeSigningMessage,
  createEphemeralKem,
  decapsulateHybrid,
  deriveEpochBearerToken,
  deriveSessionKey,
  randomBytes,
  signHybrid,
  verifyHybrid,
  type HybridIdentityKeypair,
} from "@hato/protocol";
import {
  clearStoredPairing,
  createDeviceIdentity,
  loadStoredPairingAsync,
  restoreDeviceKeypair,
  saveStoredPairingAsync,
  verifyPairingReceiptSignature,
  type StoredPairingRecord,
} from "../lib/identity.js";
import type {
  ActivateSessionInput,
  CommitPairingInput,
  CompleteHandshakeChallengeInput,
  CompletedHandshakeChallenge,
  EphemeralKemInit,
  NativeNotificationPayload,
  PairingRecord,
  PlatformBridge,
  PreparedPairingIdentity,
  RefreshSessionEpochInput,
} from "./types.js";

function toPublicPairingRecord(rec: StoredPairingRecord): PairingRecord {
  return {
    serverUrl: rec.serverUrl,
    deviceId: rec.deviceId,
    deviceName: rec.deviceName,
    serverId: rec.serverId,
    serverEd25519Pk: rec.serverEd25519Pk,
    serverMldsa65Pk: rec.serverMldsa65Pk,
    serverPubkeyFp: rec.serverPubkeyFp,
    devicePubkeyFp: rec.devicePubkeyFp,
    pairedAt: rec.pairedAt,
  };
}

function makeHandle(prefix: string): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return `${prefix}_${crypto.randomUUID()}`;
  }
  return `${prefix}_${b64urlEncode(randomBytes(16))}`;
}

const PENDING_TTL_MS = 5 * 60_000;
const PENDING_MAX_ENTRIES = 16;

function prunePendingMap<T extends { createdAt: number }>(map: Map<string, T>, now = Date.now()): void {
  for (const [key, entry] of map) {
    if (now - entry.createdAt > PENDING_TTL_MS) map.delete(key);
  }
  while (map.size >= PENDING_MAX_ENTRIES) {
    const oldest = map.keys().next().value;
    if (!oldest) break;
    map.delete(oldest);
  }
}

export class WebPlatformAdapter implements PlatformBridge {
  readonly kind = "web" as const;
  readonly clientPlatform = "web" as const;

  private readonly pendingPairings = new Map<
    string,
    { seedB64: string; keypair: HybridIdentityKeypair; fingerprint: string; createdAt: number }
  >();
  private readonly pendingKems = new Map<
    string,
    { kem: ReturnType<typeof createEphemeralKem>; clientNonce: Uint8Array; createdAt: number }
  >();
  private readonly pendingSessions = new Map<
    string,
    { sessionKey: Uint8Array; createdAt: number }
  >();
  private activeSession: {
    sessionKey: Uint8Array;
    sessionId: string;
    sessionEpoch: number;
    sessionExpiresAt: number;
    bearerToken: string;
  } | null = null;

  readonly identity: PlatformBridge["identity"] = {
    getPairingRecord: async (): Promise<PairingRecord | null> => {
      const stored = await loadStoredPairingAsync();
      return stored ? toPublicPairingRecord(stored) : null;
    },

    preparePairingIdentity: async (): Promise<PreparedPairingIdentity> => {
      const created = createDeviceIdentity();
      const pendingHandle = makeHandle("pair");
      prunePendingMap(this.pendingPairings);
      this.pendingPairings.set(pendingHandle, { ...created, createdAt: Date.now() });
      return {
        pendingHandle,
        deviceEd25519Pk: b64urlEncode(created.keypair.ed25519Pk),
        deviceMldsa65Pk: b64urlEncode(created.keypair.mldsa65Pk),
        devicePubkeyFp: created.fingerprint,
      };
    },

    commitPairingIdentity: async (input: CommitPairingInput): Promise<PairingRecord> => {
      prunePendingMap(this.pendingPairings);
      const pending = this.pendingPairings.get(input.pendingHandle);
      if (!pending) {
        throw new Error("配对会话已失效，请重试");
      }
      this.pendingPairings.delete(input.pendingHandle);

      const verified = verifyPairingReceiptSignature({
        receipt: {
          server_id: input.serverId,
          device_id: input.deviceId,
          server_ed25519_pk: input.serverEd25519Pk,
          server_mldsa65_pk: input.serverMldsa65Pk,
          issued_at: input.issuedAt,
          pairing_sig_ed25519: input.pairingSigEd25519,
          pairing_sig_mldsa65: input.pairingSigMldsa65,
        },
        deviceEd25519Pk: pending.keypair.ed25519Pk,
        deviceMldsa65Pk: pending.keypair.mldsa65Pk,
        codeHashHex: input.codeHashHex,
        expectedFp: input.expectedFp ?? undefined,
      });
      if (!verified.ok) {
        throw new Error(verified.error);
      }
      if (input.serverId.trim() !== verified.serverPubkeyFp) {
        throw new Error("服务端身份标识与公钥指纹不匹配");
      }

      const stored: StoredPairingRecord = {
        serverUrl: input.serverUrl,
        deviceId: input.deviceId,
        deviceName: input.deviceName,
        serverId: verified.serverPubkeyFp,
        serverEd25519Pk: input.serverEd25519Pk,
        serverMldsa65Pk: input.serverMldsa65Pk,
        serverPubkeyFp: verified.serverPubkeyFp,
        devicePubkeyFp: pending.fingerprint,
        seedB64: pending.seedB64,
        pairedAt: Date.now(),
      };
      await saveStoredPairingAsync(stored);
      return toPublicPairingRecord(stored);
    },

    clearIdentity: async (): Promise<void> => {
      this.pendingPairings.clear();
      this.pendingKems.clear();
      this.pendingSessions.clear();
      this.activeSession = null;
      clearStoredPairing();
    },

    createEphemeralKem: async (): Promise<EphemeralKemInit> => {
      const clientNonce = randomBytes(32);
      const kem = createEphemeralKem();
      const kemHandle = makeHandle("kem");
      prunePendingMap(this.pendingKems);
      this.pendingKems.set(kemHandle, { kem, clientNonce, createdAt: Date.now() });
      return {
        kemHandle,
        clientNonce: b64urlEncode(clientNonce),
        ephX25519Pk: b64urlEncode(kem.x25519Pk),
        ephMlkem768Ek: b64urlEncode(kem.mlkem768Ek),
      };
    },

    completeHandshakeChallenge: async (
      input: CompleteHandshakeChallengeInput,
    ): Promise<CompletedHandshakeChallenge> => {
      prunePendingMap(this.pendingKems);
      const pending = this.pendingKems.get(input.kemHandle);
      if (!pending) {
        throw new Error("握手临时密钥不存在或已过期");
      }
      this.pendingKems.delete(input.kemHandle);

      const stored = await loadStoredPairingAsync();
      if (!stored) {
        throw new Error("设备尚未配对");
      }

      const expectedHost = new URL(stored.serverUrl).host.toLowerCase();
      if (input.host.trim().toLowerCase() !== expectedHost) {
        throw new Error("握手域名与已配对服务器不匹配");
      }

      const serverEdPk = b64urlDecode(stored.serverEd25519Pk);
      const serverPqPk = b64urlDecode(stored.serverMldsa65Pk);
      const serverNonce = b64urlDecode(input.serverNonce);
      if (serverNonce.length !== 32) {
        throw new Error("服务端随机挑战长度无效");
      }
      const serverEphX = b64urlDecode(input.serverEphX25519Pk);
      const mlkemCt = b64urlDecode(input.mlkem768Ct);

      const transcript = buildHandshakeTranscript({
        suite: PQC_SUITE,
        host: expectedHost,
        serverId: stored.serverId,
        deviceId: stored.deviceId,
        clientNonce: pending.clientNonce,
        serverNonce,
        clientEphX25519Pk: pending.kem.x25519Pk,
        clientEphMlkem768Ek: pending.kem.mlkem768Ek,
        serverEphX25519Pk: serverEphX,
        mlkem768Ct: mlkemCt,
      });

      const ok = verifyHybrid(
        { ed25519Pk: serverEdPk, mldsa65Pk: serverPqPk },
        buildServerChallengeSigningMessage(transcript),
        { sigEd25519: input.sigEd25519, sigMldsa65: input.sigMldsa65 },
      );
      if (!ok) {
        throw new Error("服务端签名验证失败");
      }

      const ss = decapsulateHybrid(pending.kem, serverEphX, mlkemCt);
      const sessionKey = deriveSessionKey(ss, pending.clientNonce, serverNonce, transcript);
      const deviceKeys = restoreDeviceKeypair(stored.seedB64);
      const sigs = signHybrid(deviceKeys, buildClientProveSigningMessage(transcript));
      const pendingSessionHandle = makeHandle("sess");
      prunePendingMap(this.pendingSessions);
      this.pendingSessions.set(pendingSessionHandle, { sessionKey, createdAt: Date.now() });

      return {
        pendingSessionHandle,
        deviceSigEd25519: sigs.sigEd25519,
        deviceSigMldsa65: sigs.sigMldsa65,
      };
    },

    activateSession: async (input: ActivateSessionInput): Promise<{ bearerToken: string }> => {
      if (input.sessionExpiresAt <= Date.now()) {
        throw new Error("会话已过期");
      }
      prunePendingMap(this.pendingSessions);
      const pending = this.pendingSessions.get(input.pendingSessionHandle);
      if (!pending) {
        throw new Error("待激活会话不存在或已过期");
      }
      this.pendingSessions.delete(input.pendingSessionHandle);

      const bearerToken = deriveEpochBearerToken(
        pending.sessionKey,
        input.sessionId,
        input.sessionEpoch,
      );
      this.activeSession = {
        sessionKey: pending.sessionKey,
        sessionId: input.sessionId,
        sessionEpoch: input.sessionEpoch,
        sessionExpiresAt: input.sessionExpiresAt,
        bearerToken,
      };
      return { bearerToken };
    },

    refreshSessionEpoch: async (
      input: RefreshSessionEpochInput,
    ): Promise<{ bearerToken: string }> => {
      if (!this.activeSession) {
        throw new Error("当前无活跃会话");
      }
      const now = Date.now();
      if (this.activeSession.sessionExpiresAt <= now) {
        this.activeSession = null;
        throw new Error("当前会话已过期");
      }
      if (input.sessionExpiresAt <= now) {
        throw new Error("刷新后的会话已过期");
      }
      if (input.sessionEpoch <= this.activeSession.sessionEpoch) {
        throw new Error("会话纪元必须单调递增");
      }
      const bearerToken = deriveEpochBearerToken(
        this.activeSession.sessionKey,
        this.activeSession.sessionId,
        input.sessionEpoch,
      );
      this.activeSession.sessionEpoch = input.sessionEpoch;
      this.activeSession.sessionExpiresAt = input.sessionExpiresAt;
      this.activeSession.bearerToken = bearerToken;
      return { bearerToken };
    },

    getBearerToken: async (): Promise<string | null> => {
      if (this.activeSession && this.activeSession.sessionExpiresAt <= Date.now()) {
        this.activeSession = null;
        return null;
      }
      return this.activeSession?.bearerToken ?? null;
    },
  };

  readonly media: PlatformBridge["media"] = {
    resolveMediaUrl: (): string | null => null,

    saveToDisk: async (
      _mediaId: string,
      suggestedFilename: string,
      fallbackSrc?: string,
    ): Promise<boolean> => {
      const doc = (
        globalThis as {
          document?: {
            createElement(tag: string): { href: string; download: string; click(): void };
          };
        }
      ).document;
      if (!fallbackSrc || !doc) return false;
      const a = doc.createElement("a");
      a.href = fallbackSrc;
      a.download = suggestedFilename || "hato-media";
      a.click();
      return true;
    },

    clearCache: async (): Promise<{ freedBytes: number }> => ({ freedBytes: 0 }),
  };

  readonly system: PlatformBridge["system"] = {
    notify: async (payload: NativeNotificationPayload): Promise<void> => {
      const g = globalThis as unknown as {
        window?: Record<string, unknown>;
        Notification?: {
          permission: string;
          new (title: string, options?: { body?: string }): unknown;
        };
      };
      if (!g.window || !("Notification" in g.window) || !g.Notification) return;
      if (g.Notification.permission === "granted") {
        new g.Notification(payload.title, { body: payload.body });
      }
    },

    openExternalUrl: async (url: string): Promise<void> => {
      let parsed: URL;
      try {
        parsed = new URL(url.trim());
      } catch {
        return;
      }
      if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return;
      const win = (
        globalThis as {
          window?: { open?: (url: string, target?: string, features?: string) => unknown };
        }
      ).window;
      win?.open?.(parsed.href, "_blank", "noopener,noreferrer");
    },

    setZoom: async (scale: number): Promise<void> => {
      const doc = (
        globalThis as unknown as {
          document?: { documentElement: { style: { fontSize: string } } };
        }
      ).document;
      if (!doc) return;
      const clamped = Math.max(0.8, Math.min(1.3, Math.round(scale * 20) / 20));
      doc.documentElement.style.fontSize = `${Math.round(16 * clamped * 100) / 100}px`;
    },
  };
}
