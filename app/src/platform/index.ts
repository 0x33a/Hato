import { TauriPlatformAdapter } from "./tauri-adapter.js";
import type { PlatformBridge } from "./types.js";
import { WebPlatformAdapter } from "./web-adapter.js";

export type {
  ActivateSessionInput,
  CommitPairingInput,
  CompleteHandshakeChallengeInput,
  CompletedHandshakeChallenge,
  EphemeralKemInit,
  NativeNotificationPayload,
  PairingRecord,
  PlatformBridge,
  PlatformKind,
  PreparedPairingIdentity,
  RefreshSessionEpochInput,
} from "./types.js";
export { TauriPlatformAdapter } from "./tauri-adapter.js";
export { WebPlatformAdapter } from "./web-adapter.js";

export function isTauriRuntime(): boolean {
  const win = (globalThis as unknown as { window?: Record<string, unknown> }).window;
  return Boolean(win && "__TAURI_INTERNALS__" in win);
}

let singletonBridge: PlatformBridge | null = null;

export function getPlatformBridge(): PlatformBridge {
  if (!singletonBridge) {
    singletonBridge = isTauriRuntime() ? new TauriPlatformAdapter() : new WebPlatformAdapter();
  }
  return singletonBridge;
}
