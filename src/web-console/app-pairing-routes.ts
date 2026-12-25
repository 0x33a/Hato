import type { IncomingMessage, ServerResponse } from "node:http";
import {
  buildPairingQrUri,
  formatPairingCode,
  generatePairingCode,
  hashPairingCodeHex,
  type CreatePairingCodeResponse,
} from "@hato/protocol";
import { toAppDeviceSummary } from "../app-sync/mappers.js";
import { resolveAppServerConfig, resolveEffectiveAppPublicUrl, type HatoConfig } from "../config/app.js";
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
  const publicUrl = resolveEffectiveAppPublicUrl(appCfg);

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
  const devices = rows.map((r) =>
    toAppDeviceSummary(r, {
      isCurrent: false,
      online: deps.isAppDeviceOnline?.(r.deviceId) ?? false,
    }),
  );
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
