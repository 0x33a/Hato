import { dirname, join, resolve } from "node:path";
import {
  buildPairingQrUri,
  formatPairingCode,
  generatePairingCode,
  hashPairingCodeHex,
} from "@hato/protocol";
import { loadHatoConfig, resolveAppServerConfig } from "../config/app.js";
import { openDatabase } from "../db/client.js";
import { HatoRepository } from "../db/repo.js";
import { loadOrCreateServerIdentity } from "../server/pqc-identity.js";

function printHelp(): string {
  return [
    "用法: hato pair [选项]",
    "",
    "选项:",
    "  --config <path>       hato.toml 路径（默认: config/hato.toml）",
    "  --label <text>        设备备注名（例如: MacBook Pro）",
    "  --ttl <sec>           配对码有效期秒数（60-900，默认: 300）",
    "  --public-url <url>    覆盖二维码中的公网服务地址",
    "  --json                输出 JSON 格式",
    "  -h, --help            显示帮助",
  ].join("\n");
}

export function runPairCli(argv: string[]): string {
  let configPath = "config/hato.toml";
  let label = "";
  let ttlSec = 300;
  let publicUrlOverride: string | undefined;
  let jsonOutput = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "-h" || arg === "--help") {
      return printHelp();
    }
    if (arg === "--config") {
      configPath = argv[++i] ?? configPath;
    } else if (arg === "--label") {
      label = (argv[++i] ?? "").trim().slice(0, 80);
    } else if (arg === "--ttl") {
      const n = Number(argv[++i]);
      if (Number.isFinite(n)) ttlSec = Math.max(60, Math.min(900, Math.round(n)));
    } else if (arg === "--public-url") {
      publicUrlOverride = argv[++i]?.trim();
    } else if (arg === "--json") {
      jsonOutput = true;
    } else {
      throw new Error(`未知参数: ${arg}`);
    }
  }

  const hato = loadHatoConfig(resolve(configPath));
  const appCfg = resolveAppServerConfig(hato);
  const publicHost = appCfg.host.includes(":") ? `[${appCfg.host}]` : appCfg.host;
  const publicUrl = publicUrlOverride || appCfg.publicUrl || `http://${publicHost}:${appCfg.port}`;

  const dbPath = resolve(hato.paths.sqlite);
  const identityPath = join(dirname(dbPath), "server-identity.key");
  const identity = loadOrCreateServerIdentity(identityPath);

  const handle = openDatabase(dbPath);
  try {
    const repo = new HatoRepository(handle.db);
    const code = generatePairingCode();
    const codeHash = hashPairingCodeHex(code);
    const now = Date.now();
    const expiresAt = now + ttlSec * 1000;

    const token = repo.app.createPairingToken({
      canonicalUserId: hato.owner.canonical_user_id,
      codeHash,
      label,
      createdBy: "cli",
      expiresAt,
      createdAt: now,
    });

    const formatted = formatPairingCode(code);
    const qrUri = buildPairingQrUri({
      publicUrl,
      code,
      serverPubkeyFp: identity.serverPubkeyFp,
    });

    if (jsonOutput) {
      return JSON.stringify(
        {
          id: token.id,
          code,
          formatted_code: formatted,
          qr_uri: qrUri,
          server_pubkey_fp: identity.serverPubkeyFp,
          expires_at: expiresAt,
        },
        null,
        2,
      );
    }

    return [
      "已生成一次性配对码（hybrid-pqc-v1）:",
      `  配对码:     ${formatted}`,
      `  服务端指纹: ${identity.serverPubkeyFp}`,
      `  有效期至:   ${new Date(expiresAt).toISOString()}`,
      `  二维码 URI: ${qrUri}`,
    ].join("\n");
  } finally {
    handle.close();
  }
}
