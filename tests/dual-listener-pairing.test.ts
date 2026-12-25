import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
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
  deriveHybridIdentityKeypair,
  deriveSessionKey,
  generateHybridIdentitySeed,
  hashPairingCodeHex,
  parsePairingQrUri,
  randomBytes,
  signHybrid,
  verifyHybrid,
  type ServerWsFrame,
} from "@hato/protocol";
import { AppEventHub } from "../src/app-sync/event-hub.js";
import { ActorLock } from "../src/bus/actor-bus.js";
import { runPairCli } from "../src/cli/pair.js";
import { ModelRegistry } from "../src/config/models.js";
import { ScopedProxyRouter } from "../src/config/proxy.js";
import { writeHatoConfig } from "../src/config/store.js";
import { openDatabase } from "../src/db/client.js";
import { HatoRepository } from "../src/db/repo.js";
import { AppServer } from "../src/server/app-server.js";
import { loadOrCreateServerIdentity } from "../src/server/pqc-identity.js";
import { createDefaultHatoConfig } from "../src/setup/presets.js";
import { WebConsoleServer } from "../src/web-console/server.js";

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length) {
    await cleanups.pop()!();
  }
  while (tempDirs.length) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function makeDualEnv() {
  const dir = mkdtempSync(join(tmpdir(), "hato-dual-"));
  tempDirs.push(dir);
  const dbPath = join(dir, "hato.db");
  const hatoToml = join(dir, "hato.toml");
  const modelsToml = join(dir, "models.toml");
  const envPath = join(dir, ".env");
  const identityPath = join(dir, "server-identity.key");
  const masterToken = "console-master-secret-token-for-test";
  process.env.TEST_HATO_DUAL_TOKEN = masterToken;
  cleanups.push(() => {
    delete process.env.TEST_HATO_DUAL_TOKEN;
  });

  const cfg = createDefaultHatoConfig();
  cfg.paths.sqlite = dbPath;
  cfg.paths.workspaces_dir = join(dir, "workspaces");
  cfg.paths.prompts_dir = join(dir, "prompts");
  cfg.web = {
    ...(cfg.web ?? {}),
    console: {
      enabled: true,
      host: "127.0.0.1",
      port: 0,
      auth_token_env: "TEST_HATO_DUAL_TOKEN",
    },
  };
  cfg.console = { listen: "127.0.0.1:0" };
  cfg.app = {
    enabled: true,
    listen: "127.0.0.1:0",
    public_url: "https://hato.example.com:28443",
    trusted_proxies: ["127.0.0.1"],
    expose_minimal_health: false,
  };
  writeHatoConfig(hatoToml, cfg, { backup: false });
  writeFileSync(modelsToml, "[slots]\n", "utf8");
  writeFileSync(envPath, `TEST_HATO_DUAL_TOKEN=${masterToken}\n`, "utf8");

  const handle = openDatabase(dbPath);
  cleanups.push(() => handle.close());
  const repo = new HatoRepository(handle.db);
  const eventHub = new AppEventHub(repo.app);
  const identity = loadOrCreateServerIdentity(identityPath);

  const appServer = new AppServer({
    host: "127.0.0.1",
    port: 0,
    serverVersion: "0.2.0-test",
    canonicalUserId: cfg.owner.canonical_user_id,
    companionName: "小鸠",
    trustedProxies: ["127.0.0.1"],
    appRepo: repo.app,
    eventHub,
    serverIdentity: identity,
  });
  appServer.start();
  cleanups.push(() => appServer.stop());

  const actorLock = new ActorLock();
  const proxyRouter = new ScopedProxyRouter([]);
  const modelRegistry = {} as unknown as ModelRegistry;

  const consoleServer = new WebConsoleServer({
    hatoConfigPath: hatoToml,
    modelsConfigPath: modelsToml,
    envPath,
    getConfig: () => cfg,
    getModelRegistry: () => modelRegistry,
    getProxyRouter: () => proxyRouter,
    getRepo: () => repo,
    getPersonaRuntime: () => ({} as any),
    getBrowserRuntime: () => ({ isPendingTakeover: () => false } as any),
    getCompactionManager: () => ({} as any),
    getActorLock: () => actorLock,
    getSlashDeps: () => ({} as any),
    reloadAll: async () => ({ ok: true, config: cfg, warnings: [] } as any),
    getServerIdentity: () => identity,
    isAppDeviceOnline: (deviceId) => appServer.isDeviceOnline(deviceId),
    revokeAppDevice: (deviceId) => appServer.revokeDevice(deviceId),
  });

  return { dir, hatoToml, masterToken, appServer, consoleServer, identity, repo };
}

describe("Dual-listener pairing & hato pair CLI", () => {
  test("Console pairs device, monitors online status, and live-revokes WS on App Listener", async () => {
    const env = makeDualEnv();
    await env.consoleServer.start();
    cleanups.push(async () => {
      await env.consoleServer.stop();
    });
    const cAddr = env.consoleServer.getAddress()!;
    const consoleUrl = `http://${cAddr.host}:${cAddr.port}`;
    const appUrl = env.appServer.url;

    // Console /api/health exposes schemaVersion and appProtocol
    const healthRes = await fetch(`${consoleUrl}/api/health`);
    expect(healthRes.status).toBe(200);
    const health = (await healthRes.json()) as Record<string, any>;
    expect(health.schemaVersion).toBe(2);
    expect(health.appProtocol).toEqual({ min: 1, max: 1 });

    // Console pairing requires Master Token
    const unauth = await fetch(`${consoleUrl}/api/app-pairing/codes`, { method: "POST" });
    expect(unauth.status).toBe(401);

    // App Listener physically blocks Console pairing endpoint
    const appBlocked = await fetch(`${appUrl}/api/app-pairing/codes`, {
      method: "POST",
      headers: { Authorization: `Bearer ${env.masterToken}` },
    });
    expect(appBlocked.status).toBe(404);

    // Console generates QR pairing code with public_url & server_pubkey_fp
    const pairCodeRes = await fetch(`${consoleUrl}/api/app-pairing/codes`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${env.masterToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ label: "Studio Mac", ttl_sec: 180 }),
    });
    expect(pairCodeRes.status).toBe(201);
    const codeBody = (await pairCodeRes.json()) as Record<string, any>;
    const qr = parsePairingQrUri(codeBody.qr_uri);
    expect(qr).not.toBeNull();
    expect(qr!.serverUrl).toBe("https://hato.example.com:28443");
    expect(qr!.serverPubkeyFp).toBe(env.identity.serverPubkeyFp);

    // Client pairs on App Listener using code from Console
    const deviceKeys = deriveHybridIdentityKeypair(generateHybridIdentitySeed());
    const pairRes = await fetch(`${appUrl}/api/app/v1/auth/pair`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        code: qr!.code,
        device_name: "Studio Mac",
        platform: "macos",
        app_version: "0.1.0",
        suite: PQC_SUITE,
        device_ed25519_pk: b64urlEncode(deviceKeys.ed25519Pk),
        device_mldsa65_pk: b64urlEncode(deviceKeys.mldsa65Pk),
      }),
    });
    expect(pairRes.status).toBe(201);
    const pairBody = (await pairRes.json()) as Record<string, any>;
    expect(pairBody.server_id).toBe(qr!.serverPubkeyFp);

    const serverEdPk = b64urlDecode(pairBody.server_ed25519_pk);
    const serverPqPk = b64urlDecode(pairBody.server_mldsa65_pk);
    const receipt = buildPairingReceiptTranscript({
      codeHashHex: hashPairingCodeHex(qr!.code),
      deviceKeyFingerprintHex: deviceKeys.keyFingerprintHex,
      serverId: pairBody.server_id,
      deviceId: pairBody.device_id,
      issuedAt: pairBody.issued_at,
    });
    expect(
      verifyHybrid(
        { ed25519Pk: serverEdPk, mldsa65Pk: serverPqPk },
        receipt,
        { sigEd25519: pairBody.pairing_sig_ed25519, sigMldsa65: pairBody.pairing_sig_mldsa65 },
      ),
    ).toBe(true);

    // Client connects WS on App Listener via hybrid-pqc-v1
    const host = `127.0.0.1:${env.appServer.port}`;
    const ws = new WebSocket(`ws://${host}/api/app/v1/ws`);
    const queue: ServerWsFrame[] = [];
    const waiters: Array<(f: ServerWsFrame) => void> = [];
    let closeCode = 0;
    let closeResolve!: (code: number) => void;
    const closed = new Promise<number>((r) => {
      closeResolve = r;
    });
    ws.addEventListener("message", (ev) => {
      const f = JSON.parse(String(ev.data)) as ServerWsFrame;
      const w = waiters.shift();
      if (w) w(f);
      else queue.push(f);
    });
    ws.addEventListener("close", (ev) => {
      closeCode = ev.code;
      closeResolve(closeCode);
    });
    const nextFrame = () =>
      queue.length
        ? Promise.resolve(queue.shift()!)
        : new Promise<ServerWsFrame>((r) => waiters.push(r));

    await new Promise<void>((res, rej) => {
      ws.addEventListener("open", () => res(), { once: true });
      ws.addEventListener("error", rej, { once: true });
    });

    const clientNonce = randomBytes(32);
    const kem = createEphemeralKem();
    ws.send(
      JSON.stringify({
        type: "auth.hello",
        suite: PQC_SUITE,
        protocol_version: PROTOCOL_VERSION,
        device_id: pairBody.device_id,
        client_nonce: b64urlEncode(clientNonce),
        eph_x25519_pk: b64urlEncode(kem.x25519Pk),
        eph_mlkem768_ek: b64urlEncode(kem.mlkem768Ek),
      }),
    );
    const ch = await nextFrame();
    expect(ch.type).toBe("auth.challenge");
    if (ch.type !== "auth.challenge") return;

    const serverNonce = b64urlDecode(ch.server_nonce);
    const serverEphX = b64urlDecode(ch.eph_x25519_pk);
    const mlkemCt = b64urlDecode(ch.mlkem768_ct);
    const transcript = buildHandshakeTranscript({
      suite: PQC_SUITE,
      host,
      serverId: pairBody.server_id,
      deviceId: pairBody.device_id,
      clientNonce,
      serverNonce,
      clientEphX25519Pk: kem.x25519Pk,
      clientEphMlkem768Ek: kem.mlkem768Ek,
      serverEphX25519Pk: serverEphX,
      mlkem768Ct: mlkemCt,
    });
    expect(
      verifyHybrid(
        { ed25519Pk: serverEdPk, mldsa65Pk: serverPqPk },
        buildServerChallengeSigningMessage(transcript),
        { sigEd25519: ch.sig_ed25519, sigMldsa65: ch.sig_mldsa65 },
      ),
    ).toBe(true);
    const ss = decapsulateHybrid(kem, serverEphX, mlkemCt);
    deriveSessionKey(ss, clientNonce, serverNonce, transcript);
    const proveSigs = signHybrid(deviceKeys, buildClientProveSigningMessage(transcript));
    ws.send(
      JSON.stringify({
        type: "auth.prove",
        sig_ed25519: proveSigs.sigEd25519,
        sig_mldsa65: proveSigs.sigMldsa65,
        after_seq: 0,
        client: { app_version: "0.1.0", platform: "macos" },
      }),
    );
    const welcome = await nextFrame();
    expect(welcome.type).toBe("auth.welcome");

    // Console sees device as online
    const listRes = await fetch(`${consoleUrl}/api/app-pairing/devices`, {
      headers: { Authorization: `Bearer ${env.masterToken}` },
    });
    expect(listRes.status).toBe(200);
    const listBody = (await listRes.json()) as { devices: Array<{ device_id: string; online: boolean }> };
    expect(listBody.devices.find((d) => d.device_id === pairBody.device_id)?.online).toBe(true);

    // Console revoking device immediately kicks App WS
    const revRes = await fetch(`${consoleUrl}/api/app-pairing/devices/${pairBody.device_id}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${env.masterToken}` },
    });
    expect(revRes.status).toBe(200);
    const finalCode = await closed;
    expect(finalCode).toBe(4003);
  });

  test("runPairCli outputs valid QR URI and stores pairing token in SQLite", () => {
    const env = makeDualEnv();
    const out = runPairCli([
      "--config",
      env.hatoToml,
      "--label",
      "CLI Laptop",
      "--ttl",
      "120",
      "--json",
    ]);
    const parsed = JSON.parse(out) as Record<string, any>;
    expect(parsed.server_pubkey_fp).toBe(env.identity.serverPubkeyFp);
    const qr = parsePairingQrUri(parsed.qr_uri);
    expect(qr?.serverUrl).toBe("https://hato.example.com:28443");
    expect(qr?.code).toBe(parsed.code);

    const tokenRow = env.repo.app.consumePairingTokenAndCreateDevice({
      codeHash: hashPairingCodeHex(parsed.code),
      device: {
        name: "CLI Laptop",
        platform: "macos",
        ed25519Pk: "pk",
        mldsa65Pk: "pq",
        keyFingerprint: "fp_" + "a".repeat(61),
      },
    });
    expect(tokenRow.ok).toBe(true);
  });
});
