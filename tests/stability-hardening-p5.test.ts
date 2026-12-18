import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ScopedProxyRouter } from "../src/config/proxy.js";
import { openDatabase } from "../src/db/client.js";
import { HatoRepository } from "../src/db/repo.js";
import { cleanupExpiredRuntimeStorage } from "../src/dispatch/workspace-gc.js";
import { QqAdapter } from "../src/gateway/qq.js";
import { createDefaultHatoConfig } from "../src/setup/presets.js";
import { buildQuickProxyRules } from "../src/setup/wizard-prompts.js";

test("P5: buildQuickProxyRules covers updates.github, memory.memoryecho, memory.hindsight, and web_access", () => {
  const rules = buildQuickProxyRules("http://127.0.0.1:19270");
  assert.equal(rules.length, 1);
  const router = new ScopedProxyRouter(rules);

  assert.deepEqual(router.resolveScope("updates.github"), {
    mode: "proxy",
    url: "http://127.0.0.1:19270",
    matchedScope: "updates.github",
  });
  assert.deepEqual(router.resolveScope("memory.memoryecho"), {
    mode: "proxy",
    url: "http://127.0.0.1:19270",
    matchedScope: "memory",
  });
  assert.deepEqual(router.resolveScope("memory.hindsight"), {
    mode: "proxy",
    url: "http://127.0.0.1:19270",
    matchedScope: "memory",
  });
  assert.deepEqual(router.resolveScope("web_access"), {
    mode: "proxy",
    url: "http://127.0.0.1:19270",
    matchedScope: "web_access",
  });
});

test("P5: clearTicketWorkspaceExpiry preserves original ticket updatedAt timestamp", async () => {
  const handle = openDatabase(":memory:");
  try {
    const repo = new HatoRepository(handle.db);
    const created = repo.createTicket({
      canonicalUserId: "owner",
      status: "completed",
      backend: "antigravity-cli",
      briefTitle: "completed ticket",
      originChannel: "tg",
    });
    repo.updateTicket(created.id, {
      workspaceExpiresAt: created.createdAt + 60_000,
    });
    const beforeClear = repo.getTicket(created.id);
    assert.ok(beforeClear);

    await new Promise((r) => setTimeout(r, 20));
    repo.clearTicketWorkspaceExpiry(created.id);

    const after = repo.getTicket(created.id);
    assert.ok(after);
    assert.equal(after.workspaceExpiresAt, null);
    assert.equal(after.updatedAt, beforeClear.updatedAt);
  } finally {
    handle.close();
  }
});

test("P5: cleanupExpiredRuntimeStorage prunes expired runtime files while preserving fresh files, protectedPaths, and roots", () => {
  const tempRoot = mkdtempSync(join(tmpdir(), "hato-p5-gc-"));
  const outsideTarget = join(tempRoot, "outside.txt");
  try {
    writeFileSync(outsideTarget, "do not delete", "utf8");

    const dataDir = join(tempRoot, "data");
    const inboundDir = join(dataDir, "media", "inbound");
    const nestedOldInboundDir = join(inboundDir, "sub-old");
    const logsDir = join(dataDir, "worker-cli", "logs");
    const activityDir = join(dataDir, "worker-cli", "activity");
    mkdirSync(nestedOldInboundDir, { recursive: true });
    mkdirSync(logsDir, { recursive: true });
    mkdirSync(activityDir, { recursive: true });

    const nowMs = Date.now();
    const expiredDate = new Date(nowMs - 20 * 86_400_000);
    const freshDate = new Date(nowMs - 2 * 86_400_000);

    const oldInbound = join(nestedOldInboundDir, "old.png");
    const protectedInbound = join(inboundDir, "notebook-keep.png");
    const freshLog = join(logsDir, "fresh.acp.jsonl");
    const oldLog = join(logsDir, "old.acp.jsonl");
    const oldActivity = join(activityDir, "old.act.json");
    const symlinkEscape = join(inboundDir, "outside-link.txt");

    for (const file of [oldInbound, protectedInbound, freshLog, oldLog, oldActivity]) {
      writeFileSync(file, "payload-1234", "utf8");
    }
    symlinkSync(outsideTarget, symlinkEscape);

    utimesSync(oldInbound, expiredDate, expiredDate);
    utimesSync(protectedInbound, expiredDate, expiredDate);
    utimesSync(oldLog, expiredDate, expiredDate);
    utimesSync(oldActivity, expiredDate, expiredDate);
    utimesSync(freshLog, freshDate, freshDate);

    const res = cleanupExpiredRuntimeStorage({
      dataDir,
      ttlDays: 14,
      nowMs,
      protectedPaths: [protectedInbound],
    });

    assert.equal(res.removedFiles, 3);
    assert.equal(res.removedDirs, 1);
    assert.equal(res.freedBytes, 36);

    assert.equal(existsSync(oldInbound), false);
    assert.equal(existsSync(nestedOldInboundDir), false);
    assert.equal(existsSync(oldLog), false);
    assert.equal(existsSync(oldActivity), false);

    assert.equal(existsSync(protectedInbound), true);
    assert.equal(existsSync(freshLog), true);
    assert.equal(existsSync(outsideTarget), true);
    assert.equal(existsSync(inboundDir), true);
    assert.equal(existsSync(logsDir), true);
    assert.equal(existsSync(activityDir), true);
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test("P5: QqAdapter drops expired passive msg_id after 5 minutes", async () => {
  const sentPayloads: Array<Record<string, unknown>> = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      if (req.url === "/app/getAppAccessToken") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ access_token: "tok_ok", expires_in: 7200 }));
        return;
      }
      if (req.url === "/v2/users/owner_qq_1/messages") {
        sentPayloads.push(JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ id: `m_${sentPayloads.length}` }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const port = (server.address() as AddressInfo).port;
  const baseUrl = `http://127.0.0.1:${port}`;
  const realDateNow = Date.now;

  try {
    let fakeNow = 1_750_000_000_000;
    Date.now = () => fakeNow;

    const cfg = createDefaultHatoConfig();
    cfg.gateway.qq.base_url = baseUrl;
    cfg.owner.channels.qq.open_ids = ["owner_qq_1"];

    const adapter = new QqAdapter({
      config: cfg,
      appId: "102000001",
      clientSecret: "sec_xyz",
      proxyRouter: new ScopedProxyRouter([]),
      tokenUrl: `${baseUrl}/app/getAppAccessToken`,
      onInboundMessage: () => {},
    });

    await (adapter as unknown as { handleC2CMessage: (evt: unknown) => Promise<void> }).handleC2CMessage({
      id: "passive_in_1",
      content: "ping",
      timestamp: "2026-12-18T10:00:00Z",
      author: { user_openid: "owner_qq_1" },
    });

    // At 4 minutes, passive msg_id is still valid
    fakeNow += 4 * 60 * 1000;
    await adapter.sendBubbles("owner_qq_1", ["within 5m"], [0, 0]);
    assert.equal(sentPayloads[0]?.msg_id, "passive_in_1");

    // At 5m 1s total, passive msg_id is expired and dropped
    fakeNow += 61 * 1000;
    await adapter.sendBubbles("owner_qq_1", ["past 5m"], [0, 0]);
    assert.equal(sentPayloads[1]?.msg_id, undefined);
  } finally {
    Date.now = realDateNow;
    server.close();
  }
});
