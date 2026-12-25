import { requestJson } from "./client";

export interface HatodStatusResponse {
  ok: boolean;
  available?: boolean;
  socketPath?: string;
  error?: string;
  daemon_version?: string;
  daemon_uptime_sec?: number;
  channel?: string;
  current_release?: string;
  previous_release?: string;
}

export interface HatodActionResponse {
  ok: boolean;
  error?: string;
  message?: string;
  [key: string]: unknown;
}

export const hatodOpsApi = {
  getStatus: () => requestJson<HatodStatusResponse>("/api/ops/hatod/status"),
  checkUpdate: () =>
    requestJson<HatodActionResponse>("/api/ops/hatod/check-update", { method: "POST" }),
  upgrade: () => requestJson<HatodActionResponse>("/api/ops/hatod/upgrade", { method: "POST" }),
  rollback: () => requestJson<HatodActionResponse>("/api/ops/hatod/rollback", { method: "POST" }),
  restart: () => requestJson<HatodActionResponse>("/api/ops/hatod/restart", { method: "POST" }),
  backup: () => requestJson<HatodActionResponse>("/api/ops/hatod/backup", { method: "POST" }),
};
