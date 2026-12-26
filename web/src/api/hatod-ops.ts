import { requestJson } from "./client";

export interface HatodRemoteRelease {
  tag?: string;
  version?: string;
  channel?: string;
  published_at?: string;
}

export interface HatodCheckUpdateResult {
  has_update?: boolean;
  current_version?: string;
  remote?: HatodRemoteRelease;
  channel?: string;
}

export interface HatodOperationResult {
  operation_id?: string;
  status?: string;
  action?: string;
  from_release?: string;
  to_release?: string;
  error?: string;
}

export interface HatodBackupResult {
  id?: string;
  path?: string;
  size_bytes?: number;
  created_at?: string;
}

export interface HatodHealthSnapshot {
  healthy?: boolean;
  status?: string;
  pid?: number;
  uptime_sec?: number;
}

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
  health?: HatodHealthSnapshot;
}

export interface HatodActionResponse<T = Record<string, unknown>> {
  ok: boolean;
  error?: string;
  message?: string;
  result?: T;
  operation?: HatodOperationResult;
  backup?: HatodBackupResult;
  health?: HatodHealthSnapshot;
  [key: string]: unknown;
}

export const hatodOpsApi = {
  getStatus: () => requestJson<HatodStatusResponse>("/api/ops/hatod/status"),
  checkUpdate: () =>
    requestJson<HatodActionResponse<HatodCheckUpdateResult>>("/api/ops/hatod/check-update", {
      method: "POST",
    }),
  upgrade: () =>
    requestJson<HatodActionResponse<HatodOperationResult>>("/api/ops/hatod/upgrade", {
      method: "POST",
    }),
  rollback: () =>
    requestJson<HatodActionResponse<HatodOperationResult>>("/api/ops/hatod/rollback", {
      method: "POST",
    }),
  restart: () =>
    requestJson<HatodActionResponse<HatodOperationResult>>("/api/ops/hatod/restart", {
      method: "POST",
    }),
  backup: () =>
    requestJson<HatodActionResponse<HatodBackupResult>>("/api/ops/hatod/backup", {
      method: "POST",
    }),
};
