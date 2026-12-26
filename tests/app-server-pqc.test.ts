import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  PQC_SUITE,
  PROTOCOL_VERSION,
  b64urlDecode,
  b64urlEncode,
  buildClientProveSigningMessage,
  buildHandshakeTranscript,
  buildPairingReceiptTranscript,
  buildServerChallengeSigningMessage,
  createEphemeralKem,
  decapsulateHybrid,
  deriveEpochBearerToken,
  deriveHybridIdentityKeypair,
  deriveSessionKey,
  generateHybridIdentitySeed,
  generatePairingCode,
  hashPairingCodeHex,
  randomBytes,
  signHybrid,
  verifyHybrid,
  type ServerWsFrame,
} from "@hato/protocol";
import { AppEventHub } from "../src/app-sync/event-hub.js";
import { parseListenAddr } from "../src/config/app.js";
import { openDatabase } from "../src/db/client.js";
import { HatoRepository } from "../src/db/repo.js";
import { AppServer, type SecurityAlertEvent } from "../src/server/app-server.js";
import { loadOrCreateServerIdentity } from "../src/server/pqc-identity.js";
import { isAllowedAppOrigin, isIpInTrustedProxies, resolveClientRequestMeta } from "../src/server/trusted-proxy.js";

const tempDirs: string[] = [];
const servers: AppServer[] = [];

function makeEnv(opts?: { trustedProxies?: string[]; exposeMinimalHealth?: boolean; withAppDist?: boolean }) {
  const dir = mkdtempSync(join(tmpdir(), "hato-app-srv-"));
  tempDirs.push(dir);
  const handle = openDatabase(join(dir, "hato.db"));
  const repo = new HatoRepository(handle.db);
  const eventHub = new AppEventHub(repo.app);
  const identity = loadOrCreateServerIdentity(join(dir, "server-identity.key"));
  const alerts: SecurityAlertEvent[] = [];

  let appDistDir: string | undefined;
  if (opts?.withAppDist) {
    appDistDir = join(dir, "app-dist");
    mkdirSync(appDistDir, { recursive: true });
    writeFileSync(join(appDistDir, "index.html"), "<!doctype html><html><body>Hato App</body></html>", "utf8");
  }

  const server = new AppServer({
    host: "127.0.0.1",
    port: 0,
    serverVersion: "0.2.0-test",
    canonicalUserId: "owner",
    companionName: "小鸠",
    trustedProxies: opts?.trustedProxies ?? ["127.0.0.1", "::1"],
    exposeMinimalHealth: opts?.exposeMinimalHealth ?? false,
    appDistDir,
    appRepo: repo.app,
    eventHub,
    serverIdentity: identity,
    handshakeTimeoutMs: 2000,
    onSecurityAlert: (e) => alerts.push(e),
  });
  server.start();
  servers.push(server);

  return { dir, handle, repo, eventHub, identity, server, alerts };
}

afterEach(() => {
  while (servers.length) {
    servers.pop()!.stop();
  }
  while (tempDirs.length) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

async function pairTestDevice(baseUrl: string, repo: HatoRepository, serverFp: string, name = "MacBook") {
  const code = generatePairingCode();
  repo.app.createPairingToken({
    canonicalUserId: "owner",
    codeHash: hashPairingCodeHex(code),
    label: name,
    expiresAt: Date.now() + 60_000,
  });

  const deviceKeys = deriveHybridIdentityKeypair(generateHybridIdentitySeed());
  const resp = await fetch(`${baseUrl}/api/app/v1/auth/pair`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      code,
      device_name: name,
      platform: "macos",
      app_version: "0.1.0",
      suite: PQC_SUITE,
      device_ed25519_pk: b64urlEncode(deviceKeys.ed25519Pk),
      device_mldsa65_pk: b64urlEncode(deviceKeys.mldsa65Pk),
    }),
  });
  expect(resp.status).toBe(201);
  const body = (await resp.json()) as Record<string, any>;
  expect(body.ok).toBe(true);
  expect(body.server_id).toBe(serverFp);

  const serverEdPk = b64urlDecode(body.server_ed25519_pk);
  const serverPqPk = b64urlDecode(body.server_mldsa65_pk);
  const receiptTranscript = buildPairingReceiptTranscript({
    codeHashHex: hashPairingCodeHex(code),
    deviceKeyFingerprintHex: deviceKeys.keyFingerprintHex,
    serverId: body.server_id,
    deviceId: body.device_id,
    issuedAt: body.issued_at,
  });
  expect(
    verifyHybrid(
      { ed25519Pk: serverEdPk, mldsa65Pk: serverPqPk },
      receiptTranscript,
      { sigEd25519: body.pairing_sig_ed25519, sigMldsa65: body.pairing_sig_mldsa65 },
    ),
  ).toBe(true);

  return {
    deviceId: body.device_id as string,
    deviceKeys,
    serverId: body.server_id as string,
    serverEdPk,
    serverPqPk,
  };
}

function createFrameQueue(ws: WebSocket) {
  const queue: ServerWsFrame[] = [];
  const waiters: Array<(f: ServerWsFrame) => void> = [];
  let closeInfo: { code: number; reason: string } | null = null;
  const closeWaiters: Array<(info: { code: number; reason: string }) => void> = [];

  ws.addEventListener("message", (ev) => {
    const frame = JSON.parse(String(ev.data)) as ServerWsFrame;
    const w = waiters.shift();
    if (w) w(frame);
    else queue.push(frame);
  });
  ws.addEventListener("close", (ev) => {
    closeInfo = { code: ev.code, reason: ev.reason };
    while (closeWaiters.length) closeWaiters.shift()!(closeInfo);
  });

  return {
    nextFrame(timeoutMs = 3000): Promise<ServerWsFrame> {
      if (queue.length) return Promise.resolve(queue.shift()!);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("WS frame timeout")), timeoutMs);
        waiters.push((f) => {
          clearTimeout(timer);
          resolve(f);
        });
      });
    },
    waitClose(timeoutMs = 3000): Promise<{ code: number; reason: string }> {
      if (closeInfo) return Promise.resolve(closeInfo);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("WS close timeout")), timeoutMs);
        closeWaiters.push((info) => {
          clearTimeout(timer);
          resolve(info);
        });
      });
    },
  };
}

async function connectAndHandshake(
  wsUrl: string,
  host: string,
  paired: Awaited<ReturnType<typeof pairTestDevice>>,
  afterSeq: number,
  tamperProve = false,
) {
  const ws = new WebSocket(wsUrl);
  const q = createFrameQueue(ws);
  await new Promise<void>((res, rej) => {
    ws.addEventListener("open", () => res(), { once: true });
    ws.addEventListener("error", (e) => rej(e), { once: true });
  });

  const clientNonce = randomBytes(32);
  const kem = createEphemeralKem();
  ws.send(
    JSON.stringify({
      type: "auth.hello",
      suite: PQC_SUITE,
      protocol_version: PROTOCOL_VERSION,
      device_id: paired.deviceId,
      client_nonce: b64urlEncode(clientNonce),
      eph_x25519_pk: b64urlEncode(kem.x25519Pk),
      eph_mlkem768_ek: b64urlEncode(kem.mlkem768Ek),
    }),
  );

  const ch = await q.nextFrame();
  if (ch.type !== "auth.challenge") return { ws, q, errorFrame: ch, bearerToken: "" };

  const serverNonce = b64urlDecode(ch.server_nonce);
  const serverEphX = b64urlDecode(ch.eph_x25519_pk);
  const mlkemCt = b64urlDecode(ch.mlkem768_ct);
  const transcript = buildHandshakeTranscript({
    suite: PQC_SUITE,
    host,
    serverId: paired.serverId,
    deviceId: paired.deviceId,
    clientNonce,
    serverNonce,
    clientEphX25519Pk: kem.x25519Pk,
    clientEphMlkem768Ek: kem.mlkem768Ek,
    serverEphX25519Pk: serverEphX,
    mlkem768Ct: mlkemCt,
  });

  expect(
    verifyHybrid(
      { ed25519Pk: paired.serverEdPk, mldsa65Pk: paired.serverPqPk },
      buildServerChallengeSigningMessage(transcript),
      { sigEd25519: ch.sig_ed25519, sigMldsa65: ch.sig_mldsa65 },
    ),
  ).toBe(true);

  const ss = decapsulateHybrid(kem, serverEphX, mlkemCt);
  const sessionKey = deriveSessionKey(ss, clientNonce, serverNonce, transcript);
  const sigs = signHybrid(paired.deviceKeys, buildClientProveSigningMessage(transcript));

  let sigEd = sigs.sigEd25519;
  if (tamperProve) {
    const b = b64urlDecode(sigEd);
    b[0]! ^= 0xff;
    sigEd = b64urlEncode(b);
  }

  ws.send(
    JSON.stringify({
      type: "auth.prove",
      sig_ed25519: sigEd,
      sig_mldsa65: sigs.sigMldsa65,
      after_seq: afterSeq,
      client: { app_version: "0.1.0", platform: "macos" },
    }),
  );

  const next = await q.nextFrame();
  if (next.type !== "auth.welcome") {
    return { ws, q, errorFrame: next, bearerToken: "" };
  }
  const bearerToken = deriveEpochBearerToken(sessionKey, next.session_id, next.session_epoch);
  return { ws, q, welcome: next, bearerToken };
}

describe("AppServer split-listener & hybrid-pqc-v1", () => {
  test("parseListenAddr and trusted_proxies anti-spoofing", () => {
    expect(parseListenAddr("127.0.0.1:3820")).toEqual({ host: "127.0.0.1", port: 3820 });
    expect(parseListenAddr("[::1]:3821")).toEqual({ host: "::1", port: 3821 });
    expect(() => parseListenAddr("bad-addr")).toThrow();

    expect(isIpInTrustedProxies("192.168.2.50", ["192.168.2.0/24"])).toBe(true);
    expect(isIpInTrustedProxies("198.51.100.10", ["192.168.2.0/24"])).toBe(false);
    expect(isAllowedAppOrigin("tauri://localhost", "hato.example.com", [])).toBe(true);
    expect(isAllowedAppOrigin("https://evil.example.com", "hato.example.com", [])).toBe(false);

    const req = new Request("http://127.0.0.1:3820/api/app/v1/meta", {
      headers: {
        "x-forwarded-for": "203.0.113.9, 10.0.0.1",
        "x-forwarded-proto": "https",
      },
    });
    const untrusted = resolveClientRequestMeta(req, "198.51.100.42", ["127.0.0.1"]);
    expect(untrusted.clientIp).toBe("198.51.100.42");
    expect(untrusted.isHttps).toBe(false);

    const trusted = resolveClientRequestMeta(req, "127.0.0.1", ["127.0.0.1"]);
    expect(trusted.clientIp).toBe("10.0.0.1");
    expect(trusted.isHttps).toBe(true);

    const multiHop = resolveClientRequestMeta(req, "127.0.0.1", ["127.0.0.1", "10.0.0.0/8"]);
    expect(multiHop.clientIp).toBe("203.0.113.9");
    expect(multiHop.isHttps).toBe(true);

    // IPv6 CIDR matching and scheme-strict origin validation
    expect(isIpInTrustedProxies("fd00::42", ["fd00::/16"])).toBe(true);
    expect(isIpInTrustedProxies("fe80::1", ["fd00::/16"])).toBe(false);
    expect(isAllowedAppOrigin("http://hato.example.com", "hato.example.com", [], true)).toBe(false);
    expect(isAllowedAppOrigin("https://hato.example.com", "hato.example.com", [], true)).toBe(true);
  });

  test("physical route isolation blocks Console/internal paths and respects exposeMinimalHealth", async () => {
    const env = makeEnv({ exposeMinimalHealth: false });
    try {
      for (const path of [
        "/console",
        "/console/index.html",
        "/api/config",
        "/api/logs",
        "/api/app-pairing/codes",
        "/api/internal/events",
        "/api/health",
      ]) {
        const res = await fetch(`${env.server.url}${path}`);
        expect(res.status).toBe(404);
      }

      // Missing app/dist returns explicit 503 (never redirects to /console)
      const rootRes = await fetch(`${env.server.url}/`);
      expect(rootRes.status).toBe(503);

      // URL token query param rejected on WS upgrade
      const wsRes = await fetch(`${env.server.url}/api/app/v1/ws?token=secret`);
      expect(wsRes.status).toBe(401);
    } finally {
      env.handle.close();
    }

    const env2 = makeEnv({ exposeMinimalHealth: true, withAppDist: true });
    try {
      const h = await fetch(`${env2.server.url}/api/health`);
      expect(h.status).toBe(200);
      expect(await h.json()).toEqual({ ok: true });

      const html = await fetch(`${env2.server.url}/`);
      expect(html.status).toBe(200);
      expect(await html.text()).toContain("Hato App");
    } finally {
      env2.handle.close();
    }
  });

  test("pairing rate limits after 5 attempts per IP and honors trusted proxy headers", async () => {
    const env = makeEnv({ trustedProxies: ["127.0.0.1"] });
    try {
      for (let i = 0; i < 5; i++) {
        const r = await fetch(`${env.server.url}/api/app/v1/auth/pair`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-forwarded-for": "203.0.113.5",
          },
          body: JSON.stringify({ code: "INVALID1", suite: PQC_SUITE }),
        });
        expect(r.status).toBe(400);
      }
      const blocked = await fetch(`${env.server.url}/api/app/v1/auth/pair`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-forwarded-for": "203.0.113.5",
        },
        body: JSON.stringify({ code: "INVALID1", suite: PQC_SUITE }),
      });
      expect(blocked.status).toBe(429);
      expect(env.alerts.some((a) => a.kind === "pair_rate_limited" && a.clientIp === "203.0.113.5")).toBe(true);

      // Different IP behind same trusted proxy still allowed
      const other = await fetch(`${env.server.url}/api/app/v1/auth/pair`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-forwarded-for": "203.0.113.6",
        },
        body: JSON.stringify({ code: "INVALID1", suite: PQC_SUITE }),
      });
      expect(other.status).toBe(400);
    } finally {
      env.handle.close();
    }
  });

  test("full WS hybrid-pqc-v1 handshake, delta catch-up, media cookie, bad sig rejection, and live revocation", async () => {
    const env = makeEnv({ trustedProxies: ["127.0.0.1"] });
    try {
      const host = `127.0.0.1:${env.server.port}`;
      const wsUrl = `ws://${host}/api/app/v1/ws`;
      const paired = await pairTestDevice(env.server.url, env.repo, env.identity.serverPubkeyFp);
      expect(env.alerts.some((a) => a.kind === "device_paired" && a.deviceId === paired.deviceId)).toBe(true);

      // Seed 2 events before connecting
      env.eventHub.publish("owner", { type: "takeover.changed", pending: false });
      env.eventHub.publish("owner", { type: "takeover.changed", pending: true });

      // Tampered device signature fails closed
      const bad = await connectAndHandshake(wsUrl, host, paired, 1, true);
      expect(bad.errorFrame?.type).toBe("auth.error");
      const badClose = await bad.q.waitClose();
      expect(badClose.code).toBe(4001);

      // Valid handshake catching up after_seq = 1 receives seq 2 delta + caught_up
      const ok = await connectAndHandshake(wsUrl, host, paired, 1, false);
      expect(ok.welcome?.sync_mode).toBe("delta");
      const batch = await ok.q.nextFrame();
      expect(batch.type).toBe("sync.batch");
      if (batch.type === "sync.batch") {
        expect(batch.events.map((e) => e.seq)).toEqual([2]);
      }
      const caughtUp = await ok.q.nextFrame();
      expect(caughtUp).toEqual({ type: "sync.caught_up", seq: 2 });

      // Live event arrives with seq 3
      env.eventHub.publish("owner", { type: "library.item.deleted", id: "lib_9" });
      const liveEv = await ok.q.nextFrame();
      expect(liveEv.type).toBe("library.item.deleted");
      if (liveEv.type === "library.item.deleted") expect(liveEv.seq).toBe(3);

      // Short-lived Bearer works for HTTP /devices and /auth/session-cookie (with Secure behind trusted HTTPS proxy)
      const devRes = await fetch(`${env.server.url}/api/app/v1/devices`, {
        headers: { Authorization: `Bearer ${ok.bearerToken}` },
      });
      expect(devRes.status).toBe(200);
      const devJson = (await devRes.json()) as any;
      expect(devJson.devices.length).toBe(1);
      expect(devJson.devices[0].online).toBe(true);

      const cookieRes = await fetch(`${env.server.url}/api/app/v1/auth/session-cookie`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${ok.bearerToken}`,
          "x-forwarded-proto": "https",
        },
      });
      expect(cookieRes.status).toBe(200);
      const setCookie = cookieRes.headers.get("set-cookie") ?? "";
      expect(setCookie).toContain("HttpOnly");
      expect(setCookie).toContain("SameSite=Strict");
      expect(setCookie).toContain("Path=/api/app/v1/media/");
      expect(setCookie).toContain("Secure");

      // Ping/pong and sync.ack
      ok.ws.send(JSON.stringify({ type: "ping", ts: 12345 }));
      const pong = await ok.q.nextFrame();
      expect(pong.type).toBe("pong");

      // Live revocation kicks WS immediately and invalidates Bearer + reconnect
      const delRes = await fetch(`${env.server.url}/api/app/v1/devices/${paired.deviceId}`, {
        method: "DELETE",
        headers: { Authorization: `Bearer ${ok.bearerToken}` },
      });
      expect(delRes.status).toBe(200);
      const closeInfo = await ok.q.waitClose();
      expect(closeInfo.code).toBe(4003);

      const afterRevokeHttp = await fetch(`${env.server.url}/api/app/v1/devices`, {
        headers: { Authorization: `Bearer ${ok.bearerToken}` },
      });
      expect(afterRevokeHttp.status).toBe(401);

      const reconnect = await connectAndHandshake(wsUrl, host, paired, 3, false);
      expect(reconnect.errorFrame?.type).toBe("auth.error");
      if (reconnect.errorFrame?.type === "auth.error") {
        expect(reconnect.errorFrame.code).toBe("DEVICE_REVOKED");
      }
      await reconnect.q.waitClose();
    } finally {
      env.handle.close();
    }
  });

  test("regression: static asset MIME types, Fail-Fast HTTP errors, and authenticated WS invalid JSON", async () => {
    const env = makeEnv({ withAppDist: true });
    try {
      // Write sample .js and .css assets to app-dist dir
      writeFileSync(join(env.dir, "app-dist", "app.js"), "console.log('ok');", "utf-8");
      writeFileSync(join(env.dir, "app-dist", "style.css"), "body{}", "utf-8");

      const jsRes = await fetch(`${env.server.url}/app.js`);
      expect(jsRes.status).toBe(200);
      expect(jsRes.headers.get("content-type")).toContain("text/javascript");

      const cssRes = await fetch(`${env.server.url}/style.css`);
      expect(cssRes.status).toBe(200);
      expect(cssRes.headers.get("content-type")).toContain("text/css");

      // > 2MB body on /auth/pair returns 413 PAYLOAD_TOO_LARGE (not downgraded to 400)
      const huge = "x".repeat(2 * 1024 * 1024 + 128);
      const bigRes = await fetch(`${env.server.url}/api/app/v1/auth/pair`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: huge,
      });
      expect(bigRes.status).toBe(413);

      // Pair and handshake to test device routes + authenticated WS invalid JSON
      const host = `127.0.0.1:${env.server.port}`;
      const wsUrl = `ws://${host}/api/app/v1/ws`;
      const paired = await pairTestDevice(env.server.url, env.repo, env.identity.serverPubkeyFp, "regression");
      const ok = await connectAndHandshake(wsUrl, host, paired, 0, false);
      expect(ok.welcome?.type).toBe("auth.welcome");
      const caughtUp = await ok.q.nextFrame();
      expect(caughtUp.type).toBe("sync.caught_up");

      // Malformed JSON on PATCH /devices/:id returns 400 (not 500)
      const badJsonRes = await fetch(`${env.server.url}/api/app/v1/devices/${paired.deviceId}`, {
        method: "PATCH",
        headers: {
          Authorization: `Bearer ${ok.bearerToken}`,
          "Content-Type": "application/json",
        },
        body: "{not-json",
      });
      expect(badJsonRes.status).toBe(400);

      // Malformed percent encoding on PATCH /devices/:id returns 400 (not 500)
      const badEncRes = await fetch(`${env.server.url}/api/app/v1/devices/%E0%A4%A`, {
        method: "PATCH",
        headers: {
          Authorization: `Bearer ${ok.bearerToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ name: "x" }),
      });
      expect(badEncRes.status).toBe(400);

      // Authenticated WS invalid JSON yields ws.error and does NOT trigger handshake_failed alert
      const alertsBefore = env.alerts.filter((a) => a.kind === "handshake_failed").length;
      ok.ws.send("{broken-json");
      const errFrame = await ok.q.nextFrame();
      expect(errFrame.type).toBe("ws.error");
      const closeInfo = await ok.q.waitClose();
      expect(closeInfo.code).toBe(1003);
      const alertsAfter = env.alerts.filter((a) => a.kind === "handshake_failed").length;
      expect(alertsAfter).toBe(alertsBefore);
    } finally {
      env.handle.close();
    }
  });

  test("regression: cross-device PATCH/DELETE returns 403 and EventHub signals reset_required", async () => {
    const env = makeEnv();
    try {
      const host = `127.0.0.1:${env.server.port}`;
      const wsUrl = `ws://${host}/api/app/v1/ws`;
      const devA = await pairTestDevice(env.server.url, env.repo, env.identity.serverPubkeyFp, "devA");
      const devB = await pairTestDevice(env.server.url, env.repo, env.identity.serverPubkeyFp, "devB");
      const connA = await connectAndHandshake(wsUrl, host, devA, 0, false);

      const patchOther = await fetch(`${env.server.url}/api/app/v1/devices/${devB.deviceId}`, {
        method: "PATCH",
        headers: {
          Authorization: `Bearer ${connA.bearerToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ name: "hijacked" }),
      });
      expect(patchOther.status).toBe(403);

      const delOther = await fetch(`${env.server.url}/api/app/v1/devices/${devB.deviceId}`, {
        method: "DELETE",
        headers: { Authorization: `Bearer ${connA.bearerToken}` },
      });
      expect(delOther.status).toBe(403);

      // Publish durable event so snapshotSeq > 0, then request after_seq=0 (and > snapshotSeq)
      env.eventHub.publish("owner", {
        type: "device.revoked",
        device_id: "dev_old_dummy",
      });
      const zeroSeq = await connectAndHandshake(wsUrl, host, devB, 0, false);
      expect(zeroSeq.welcome?.type === "auth.welcome" ? zeroSeq.welcome.sync_mode : null).toBe("reset_required");
      const futureSeq = await connectAndHandshake(wsUrl, host, devB, 9999, false);
      expect(futureSeq.welcome?.type === "auth.welcome" ? futureSeq.welcome.sync_mode : null).toBe("reset_required");
    } finally {
      env.handle.close();
    }
  });
});
