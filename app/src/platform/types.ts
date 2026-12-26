import type { ClientPlatform } from "@hato/protocol";

export type PlatformKind = "web" | "tauri-desktop";

export interface PairingRecord {
  serverUrl: string;
  deviceId: string;
  deviceName: string;
  serverId: string;
  serverEd25519Pk: string;
  serverMldsa65Pk: string;
  serverPubkeyFp: string;
  devicePubkeyFp: string;
  pairedAt: number;
}

export interface PreparedPairingIdentity {
  pendingHandle: string;
  deviceEd25519Pk: string;
  deviceMldsa65Pk: string;
  devicePubkeyFp: string;
}

export interface CommitPairingInput {
  pendingHandle: string;
  serverUrl: string;
  deviceId: string;
  deviceName: string;
  serverId: string;
  serverEd25519Pk: string;
  serverMldsa65Pk: string;
  serverPubkeyFp: string;
  codeHashHex: string;
  issuedAt: number;
  pairingSigEd25519: string;
  pairingSigMldsa65: string;
  expectedFp?: string | null;
}

export interface EphemeralKemInit {
  kemHandle: string;
  clientNonce: string;
  ephX25519Pk: string;
  ephMlkem768Ek: string;
}

export interface CompleteHandshakeChallengeInput {
  kemHandle: string;
  host: string;
  serverNonce: string;
  serverEphX25519Pk: string;
  mlkem768Ct: string;
  sigEd25519: string;
  sigMldsa65: string;
}

export interface CompletedHandshakeChallenge {
  pendingSessionHandle: string;
  deviceSigEd25519: string;
  deviceSigMldsa65: string;
}

export interface ActivateSessionInput {
  pendingSessionHandle: string;
  sessionId: string;
  sessionEpoch: number;
  sessionExpiresAt: number;
}

export interface RefreshSessionEpochInput {
  sessionEpoch: number;
  sessionExpiresAt: number;
}

export interface NativeNotificationPayload {
  title: string;
  body: string;
}

export interface CapturedScreenImage {
  bytes: Uint8Array;
  mimeType: string;
  filename: string;
}

export interface DesktopUpdateCheckResult {
  currentVersion: string;
  latestVersion: string;
  hasUpdate: boolean;
  releaseUrl: string;
  notes?: string;
}

export interface PlatformBridge {
  readonly kind: PlatformKind;
  readonly clientPlatform: ClientPlatform;
  readonly identity: {
    getPairingRecord(): Promise<PairingRecord | null>;
    preparePairingIdentity(): Promise<PreparedPairingIdentity>;
    commitPairingIdentity(input: CommitPairingInput): Promise<PairingRecord>;
    clearIdentity(): Promise<void>;
    createEphemeralKem(): Promise<EphemeralKemInit>;
    completeHandshakeChallenge(
      input: CompleteHandshakeChallengeInput,
    ): Promise<CompletedHandshakeChallenge>;
    activateSession(input: ActivateSessionInput): Promise<{ bearerToken: string }>;
    refreshSessionEpoch(input: RefreshSessionEpochInput): Promise<{ bearerToken: string }>;
    getBearerToken(): Promise<string | null>;
  };
  readonly media: {
    resolveMediaUrl(mediaId: string, opts?: { variant?: "thumb" | "orig" }): string | null;
    saveToDisk(mediaId: string, suggestedFilename: string, fallbackSrc?: string): Promise<boolean>;
    clearCache(): Promise<{ freedBytes: number }>;
  };
  readonly system: {
    notify(payload: NativeNotificationPayload): Promise<void>;
    openExternalUrl(url: string): Promise<void>;
    setZoom?(scale: number): Promise<void>;
    setCloseToTray?(enabled: boolean): Promise<void>;
    setGlobalShortcut?(accelerator: string | null): Promise<void>;
    setBadgeCount?(count: number): Promise<void>;
    captureScreen?(): Promise<CapturedScreenImage | null>;
    setQuickAskShortcut?(accelerator: string | null): Promise<void>;
    hideQuickAsk?(): Promise<void>;
    sendQuickAsk?(text: string, focusMain?: boolean): Promise<void>;
    checkUpdate?(): Promise<DesktopUpdateCheckResult>;
  };
}
