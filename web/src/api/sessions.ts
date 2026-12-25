import { requestJson } from "./client.js";
import type {
  AppPairedDeviceRecord,
  AppPairingCodeResponse,
  ChatSessionRecord,
  SessionMessagesResponse,
} from "./types-chat.js";

export const sessionsApi = {
  getSessions: () => requestJson<{ ok: boolean; sessions: ChatSessionRecord[] }>("/api/sessions"),
  getSessionMessages: (sessionId?: string | null) =>
    requestJson<SessionMessagesResponse>(
      sessionId
        ? `/api/sessions/${encodeURIComponent(sessionId)}/messages`
        : "/api/sessions/current/messages",
    ),
  createAppPairingCode: (input?: { label?: string; ttl_sec?: number }) =>
    requestJson<AppPairingCodeResponse>("/api/app-pairing/codes", {
      method: "POST",
      body: JSON.stringify(input ?? {}),
    }),
  getAppPairingDevices: () =>
    requestJson<{ ok: boolean; devices: AppPairedDeviceRecord[] }>("/api/app-pairing/devices"),
  revokeAppPairingDevice: (deviceId: string) =>
    requestJson<{ ok: boolean; revoked: boolean }>(
      `/api/app-pairing/devices/${encodeURIComponent(deviceId)}`,
      { method: "DELETE" },
    ),
};
