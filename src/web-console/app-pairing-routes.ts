import type { IncomingMessage, ServerResponse } from "node:http";
import {
  PQC_SUITE,
  buildPairingQrUri,
  formatPairingCode,
  generatePairingCode,
  hashPairingCodeHex,
  type AppDeviceSummary,
  type CreatePairingCodeResponse,
} from "@hato/protocol";
import { resolveAppServerConfig, type HatoConfig } from "../config/app.js";
import type { HatoRepository } from "../db/repo.js";
import type { ServerIdentity } from "../server/pqc-identity.js";
import { readJsonBody, sendJson } from "./http-utils.js";

export interface AppPairingRoutesDeps {
  getConfig: () => HatoConfig;
  getRepo: () => HatoRepository;
  getServerIdentity?: () => ServerIdentity;
  isAppDeviceOnline?: (deviceId: string) => boolean;
  revokeAppDevice?: (deviceId: string) => boolean;
}

export async function handleCreateAppPairingCode(
  deps: AppPairingRoutesDeps,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const identity = deps.getServerIdentity?.();
  if (!identity) {
    sendJson(res, 503, { ok: false, error: "App server identity is not initialized" });
    return;
  }

  let label = "";
  let ttlSec = 300;
  try {
    const raw = await readJsonBody(req);
    if (raw && typeof raw === "object" && !Array.isArray(raw)) {
      const obj = raw as Record<string, unknown>;
      if (typeof obj.label === "string") {
        label = obj.label.trim().slice(0, 80);
      }
      if (typeof obj.ttl_sec === "number" && Number.isFinite(obj.ttl_sec)) {
        ttlSec = Math.max(60, Math.min(900, Math.round(obj.ttl_sec)));
      }
    }
  } catch {
    // Allow empty body with default label and TTL.
  }

  const cfg = deps.getConfig();
  const appCfg = resolveAppServerConfig(cfg);
  const publicHost = appCfg.host.includes(":") ? `[${appCfg.host}]` : appCfg.host;
  const publicUrl = appCfg.publicUrl ?? `http://${publicHost}:${appCfg.port}`;

  const code = generatePairingCode();
  const codeHash = hashPairingCodeHex(code);
  const now = Date.now();
  const expiresAt = now + ttlSec * 1000;

  const repo = deps.getRepo();
  const token = repo.app.createPairingToken({
    canonicalUserId: cfg.owner.canonical_user_id,
    codeHash,
    label,
    createdBy: "console",
    expiresAt,
    createdAt: now,
  });

  const qrUri = buildPairingQrUri({
    publicUrl,
    code,
    serverPubkeyFp: identity.serverPubkeyFp,
  });

  const payload: CreatePairingCodeResponse = {
    id: token.id,
    code,
    formatted_code: formatPairingCode(code),
    qr_uri: qrUri,
    server_pubkey_fp: identity.serverPubkeyFp,
    expires_at: expiresAt,
  };
  sendJson(res, 201, { ok: true, ...payload });
}

export function handleListAppDevices(deps: AppPairingRoutesDeps, res: ServerResponse): void {
  const cfg = deps.getConfig();
  const rows = deps.getRepo().app.listDevices(cfg.owner.canonical_user_id);
  const devices: AppDeviceSummary[] = rows.map((r) => ({
    device_id: r.deviceId,
    name: r.name,
    platform: r.platform as AppDeviceSummary["platform"],
    app_version: r.appVersion,
    suite: PQC_SUITE,
    key_fingerprint: r.keyFingerprint,
    is_current: false,
    online: deps.isAppDeviceOnline?.(r.deviceId) ?? false,
    last_ack_seq: r.lastAckSeq,
    last_seen_at: r.lastSeenAt,
    created_at: r.createdAt,
  }));
  sendJson(res, 200, { ok: true, devices });
}

export function handleRevokeAppDevice(
  deps: AppPairingRoutesDeps,
  deviceId: string,
  res: ServerResponse,
): void {
  const cfg = deps.getConfig();
  const existing = deps.getRepo().app.getDeviceById(deviceId);
  if (!existing || existing.canonicalUserId !== cfg.owner.canonical_user_id || existing.revokedAt !== null) {
    sendJson(res, 404, { ok: false, error: "Device not found" });
    return;
  }

  const revoked = deps.revokeAppDevice
    ? deps.revokeAppDevice(deviceId)
    : deps.getRepo().app.revokeDevice(deviceId);
  if (!revoked) {
    sendJson(res, 404, { ok: false, error: "Device not found" });
    return;
  }
  sendJson(res, 200, { ok: true, device_id: deviceId, revoked: true });
}
