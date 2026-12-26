import type { ClientPlatform } from "@hato/protocol";
import { invoke } from "@tauri-apps/api/core";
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

interface TauriPairingRecord {
  server_url: string;
  device_id: string;
  device_name: string;
  server_id: string;
  server_ed25519_pk: string;
  server_mldsa65_pk: string;
  server_pubkey_fp: string;
  device_pubkey_fp: string;
  paired_at: number;
}

function fromTauriPairingRecord(rec: TauriPairingRecord): PairingRecord {
  return {
    serverUrl: rec.server_url,
    deviceId: rec.device_id,
    deviceName: rec.device_name,
    serverId: rec.server_id,
    serverEd25519Pk: rec.server_ed25519_pk,
    serverMldsa65Pk: rec.server_mldsa65_pk,
    serverPubkeyFp: rec.server_pubkey_fp,
    devicePubkeyFp: rec.device_pubkey_fp,
    pairedAt: rec.paired_at,
  };
}

function detectDesktopPlatform(): ClientPlatform {
  const nav = (globalThis as { navigator?: { userAgent?: string; platform?: string } }).navigator;
  const ua = `${nav?.userAgent ?? ""} ${nav?.platform ?? ""}`;
  if (/win/i.test(ua)) return "windows";
  if (/mac/i.test(ua)) return "macos";
  return "linux";
}

function isWindowsWebView(): boolean {
  return detectDesktopPlatform() === "windows";
}

export class TauriPlatformAdapter implements PlatformBridge {
  readonly kind = "tauri-desktop" as const;
  readonly clientPlatform: ClientPlatform = detectDesktopPlatform();

  readonly identity: PlatformBridge["identity"] = {
    getPairingRecord: async (): Promise<PairingRecord | null> => {
      const rec = await invoke<TauriPairingRecord | null>("pqc_get_pairing_record");
      return rec ? fromTauriPairingRecord(rec) : null;
    },

    preparePairingIdentity: async (): Promise<PreparedPairingIdentity> => {
      const res = await invoke<{
        pending_handle: string;
        device_ed25519_pk: string;
        device_mldsa65_pk: string;
        device_pubkey_fp: string;
      }>("pqc_prepare_pairing_identity");
      return {
        pendingHandle: res.pending_handle,
        deviceEd25519Pk: res.device_ed25519_pk,
        deviceMldsa65Pk: res.device_mldsa65_pk,
        devicePubkeyFp: res.device_pubkey_fp,
      };
    },

    commitPairingIdentity: async (input: CommitPairingInput): Promise<PairingRecord> => {
      const rec = await invoke<TauriPairingRecord>("pqc_commit_pairing_identity", {
        input: {
          pending_handle: input.pendingHandle,
          server_url: input.serverUrl,
          device_id: input.deviceId,
          device_name: input.deviceName,
          server_id: input.serverId,
          server_ed25519_pk: input.serverEd25519Pk,
          server_mldsa65_pk: input.serverMldsa65Pk,
          server_pubkey_fp: input.serverPubkeyFp,
          code_hash_hex: input.codeHashHex,
          issued_at: input.issuedAt,
          pairing_sig_ed25519: input.pairingSigEd25519,
          pairing_sig_mldsa65: input.pairingSigMldsa65,
          expected_fp: input.expectedFp ?? null,
        },
      });
      return fromTauriPairingRecord(rec);
    },

    clearIdentity: async (): Promise<void> => {
      await invoke<null>("pqc_clear_identity");
    },

    createEphemeralKem: async (): Promise<EphemeralKemInit> => {
      const res = await invoke<{
        kem_handle: string;
        client_nonce: string;
        eph_x25519_pk: string;
        eph_mlkem768_ek: string;
      }>("pqc_create_ephemeral_kem");
      return {
        kemHandle: res.kem_handle,
        clientNonce: res.client_nonce,
        ephX25519Pk: res.eph_x25519_pk,
        ephMlkem768Ek: res.eph_mlkem768_ek,
      };
    },

    completeHandshakeChallenge: async (
      input: CompleteHandshakeChallengeInput,
    ): Promise<CompletedHandshakeChallenge> => {
      const res = await invoke<{
        pending_session_handle: string;
        device_sig_ed25519: string;
        device_sig_mldsa65: string;
      }>("pqc_complete_handshake_challenge", {
        input: {
          kem_handle: input.kemHandle,
          host: input.host,
          server_nonce: input.serverNonce,
          server_eph_x25519_pk: input.serverEphX25519Pk,
          mlkem768_ct: input.mlkem768Ct,
          sig_ed25519: input.sigEd25519,
          sig_mldsa65: input.sigMldsa65,
        },
      });
      return {
        pendingSessionHandle: res.pending_session_handle,
        deviceSigEd25519: res.device_sig_ed25519,
        deviceSigMldsa65: res.device_sig_mldsa65,
      };
    },

    activateSession: async (input: ActivateSessionInput): Promise<{ bearerToken: string }> => {
      const res = await invoke<{ bearer_token: string }>("pqc_activate_session", {
        input: {
          pending_session_handle: input.pendingSessionHandle,
          session_id: input.sessionId,
          session_epoch: input.sessionEpoch,
          session_expires_at: input.sessionExpiresAt,
        },
      });
      return { bearerToken: res.bearer_token };
    },

    refreshSessionEpoch: async (
      input: RefreshSessionEpochInput,
    ): Promise<{ bearerToken: string }> => {
      const res = await invoke<{ bearer_token: string }>("pqc_refresh_session_epoch", {
        input: {
          session_epoch: input.sessionEpoch,
          session_expires_at: input.sessionExpiresAt,
        },
      });
      return { bearerToken: res.bearer_token };
    },

    getBearerToken: async (): Promise<string | null> => {
      return invoke<string | null>("pqc_get_bearer_token");
    },
  };

  readonly media: PlatformBridge["media"] = {
    resolveMediaUrl: (mediaId: string, opts?: { variant?: "thumb" | "orig" }): string => {
      const encoded = encodeURIComponent(mediaId);
      const query = opts?.variant === "thumb" ? "?variant=thumb" : "";
      return isWindowsWebView()
        ? `http://hato-media.localhost/${encoded}${query}`
        : `hato-media://localhost/${encoded}${query}`;
    },

    saveToDisk: async (mediaId: string, suggestedFilename: string): Promise<boolean> => {
      return invoke<boolean>("media_save_to_disk", {
        input: {
          media_id: mediaId,
          suggested_filename: suggestedFilename,
        },
      });
    },

    clearCache: async (): Promise<{ freedBytes: number }> => {
      const res = await invoke<{ freed_bytes: number }>("media_clear_cache");
      return { freedBytes: res.freed_bytes };
    },
  };

  readonly system: PlatformBridge["system"] = {
    notify: async (payload: NativeNotificationPayload): Promise<void> => {
      await invoke<null>("system_notify", {
        input: {
          title: payload.title,
          body: payload.body,
        },
      });
    },

    openExternalUrl: async (url: string): Promise<void> => {
      await invoke<null>("system_open_external_url", {
        input: { url },
      });
    },

    setZoom: async (scale: number): Promise<void> => {
      const clamped = Math.max(0.8, Math.min(1.3, Math.round(scale * 20) / 20));
      const { getCurrentWebview } = await import("@tauri-apps/api/webview");
      await getCurrentWebview().setZoom(clamped);
    },

    setCloseToTray: async (enabled: boolean): Promise<void> => {
      await invoke<null>("system_set_close_to_tray", {
        input: { enabled },
      });
    },

    setGlobalShortcut: async (accelerator: string | null): Promise<void> => {
      await invoke<null>("system_set_global_shortcut", {
        input: { accelerator },
      });
    },

    setBadgeCount: async (count: number): Promise<void> => {
      await invoke<null>("system_set_badge_count", {
        input: { count: Math.max(0, Math.floor(count)) },
      });
    },

    captureScreen: async () => {
      const res = await invoke<{
        bytes_base64: string;
        mime_type: string;
        filename: string;
      } | null>("system_capture_screen");
      if (!res) return null;
      const bin = atob(res.bytes_base64);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i += 1) {
        bytes[i] = bin.charCodeAt(i);
      }
      return {
        bytes,
        mimeType: res.mime_type,
        filename: res.filename,
      };
    },

    setQuickAskShortcut: async (accelerator: string | null): Promise<void> => {
      await invoke<null>("system_set_quick_ask_shortcut", {
        input: { accelerator },
      });
    },

    hideQuickAsk: async (): Promise<void> => {
      await invoke<null>("system_hide_quick_ask");
    },

    sendQuickAsk: async (text: string, focusMain = false): Promise<void> => {
      await invoke<null>("system_send_quick_ask", {
        input: { text, focus_main: focusMain },
      });
    },

    checkUpdate: async () => {
      const res = await invoke<{
        current_version: string;
        latest_version: string;
        has_update: boolean;
        release_url: string;
        notes: string | null;
      }>("system_check_update");
      return {
        currentVersion: res.current_version,
        latestVersion: res.latest_version,
        hasUpdate: res.has_update,
        releaseUrl: res.release_url,
        ...(res.notes ? { notes: res.notes } : {}),
      };
    },
  };
}
