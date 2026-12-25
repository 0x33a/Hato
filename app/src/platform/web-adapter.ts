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
  loadStoredPairing,
  restoreDeviceKeypair,
  saveStoredPairing,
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

export class WebPlatformAdapter implements PlatformBridge {
  readonly kind = "web" as const;
  readonly clientPlatform = "web" as const;

  private readonly pendingPairings = new Map<
    string,
    { seedB64: string; keypair: HybridIdentityKeypair; fingerprint: string }
  >();
  private readonly pendingKems = new Map<
    string,
    { kem: ReturnType<typeof createEphemeralKem>; clientNonce: Uint8Array }
  >();
  private readonly pendingSessions = new Map<string, { sessionKey: Uint8Array }>();
  private activeSession: {
    sessionKey: Uint8Array;
    sessionId: string;
    bearerToken: string;
  } | null = null;

  readonly identity: PlatformBridge["identity"] = {
    getPairingRecord: async (): Promise<PairingRecord | null> => {
      const stored = loadStoredPairing();
      return stored ? toPublicPairingRecord(stored) : null;
    },

    preparePairingIdentity: async (): Promise<PreparedPairingIdentity> => {
      const created = createDeviceIdentity();
      const pendingHandle = makeHandle("pair");
      this.pendingPairings.set(pendingHandle, created);
      return {
        pendingHandle,
        deviceEd25519Pk: b64urlEncode(created.keypair.ed25519Pk),
        deviceMldsa65Pk: b64urlEncode(created.keypair.mldsa65Pk),
        devicePubkeyFp: created.fingerprint,
      };
    },

    commitPairingIdentity: async (input: CommitPairingInput): Promise<PairingRecord> => {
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

      const stored: StoredPairingRecord = {
        serverUrl: input.serverUrl,
        deviceId: input.deviceId,
        deviceName: input.deviceName,
        serverId: input.serverId,
        serverEd25519Pk: input.serverEd25519Pk,
        serverMldsa65Pk: input.serverMldsa65Pk,
        serverPubkeyFp: verified.serverPubkeyFp,
        devicePubkeyFp: pending.fingerprint,
        seedB64: pending.seedB64,
        pairedAt: Date.now(),
      };
      saveStoredPairing(stored);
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
      this.pendingKems.set(kemHandle, { kem, clientNonce });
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
      const pending = this.pendingKems.get(input.kemHandle);
      if (!pending) {
        throw new Error("握手临时密钥不存在或已过期");
      }
      this.pendingKems.delete(input.kemHandle);

      const stored = loadStoredPairing();
      if (!stored) {
        throw new Error("设备尚未配对");
      }

      const serverEdPk = b64urlDecode(stored.serverEd25519Pk);
      const serverPqPk = b64urlDecode(stored.serverMldsa65Pk);
      const serverNonce = b64urlDecode(input.serverNonce);
      const serverEphX = b64urlDecode(input.serverEphX25519Pk);
      const mlkemCt = b64urlDecode(input.mlkem768Ct);

      const transcript = buildHandshakeTranscript({
        suite: PQC_SUITE,
        host: input.host,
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
      this.pendingSessions.set(pendingSessionHandle, { sessionKey });

      return {
        pendingSessionHandle,
        deviceSigEd25519: sigs.sigEd25519,
        deviceSigMldsa65: sigs.sigMldsa65,
      };
    },

    activateSession: async (input: ActivateSessionInput): Promise<{ bearerToken: string }> => {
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
      const bearerToken = deriveEpochBearerToken(
        this.activeSession.sessionKey,
        this.activeSession.sessionId,
        input.sessionEpoch,
      );
      this.activeSession.bearerToken = bearerToken;
      return { bearerToken };
    },

    getBearerToken: async (): Promise<string | null> => {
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
      const win = (
        globalThis as {
          window?: { open?: (url: string, target?: string, features?: string) => unknown };
        }
      ).window;
      win?.open?.(url, "_blank", "noopener,noreferrer");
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
