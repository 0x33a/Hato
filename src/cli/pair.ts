import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import {
  buildPairingQrUri,
  formatPairingCode,
  generatePairingCode,
  hashPairingCodeHex,
} from "@hato/protocol";
import { loadHatoConfig, resolveAppServerConfig, resolveEffectiveAppPublicUrl } from "../config/app.js";
import { resolveHatoHomeDir } from "../config/paths.js";
import { openDatabase } from "../db/client.js";
import { HatoRepository } from "../db/repo.js";
import { loadOrCreateServerIdentity } from "../server/pqc-identity.js";

function printHelp(): string {
  return [
    "用法: hato pair [选项]",
    "",
    "选项:",
    "  --config <path>       hato.toml 路径（默认: $HATO_HOME/hato.toml）",
    "  --label <text>        设备备注名（例如: MacBook Pro）",
    "  --ttl <sec>           配对码有效期秒数（60-900，默认: 300）",
    "  --public-url <url>    覆盖二维码中的公网服务地址",
    "  --json                输出 JSON 格式",
    "  -h, --help            显示帮助",
  ].join("\n");
}

function requireFlagValue(argv: string[], idx: number, flag: string): string {
  const val = argv[idx];
  if (val === undefined || val.startsWith("-")) {
    throw new Error(`参数 ${flag} 缺少取值`);
  }
  return val;
}

export function runPairCli(argv: string[]): string {
  let configPath = join(resolveHatoHomeDir(), "hato.toml");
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
      configPath = requireFlagValue(argv, ++i, "--config");
    } else if (arg === "--label") {
      label = requireFlagValue(argv, ++i, "--label").trim().slice(0, 80);
    } else if (arg === "--ttl") {
      const raw = requireFlagValue(argv, ++i, "--ttl");
      if (!/^\d+$/.test(raw)) {
        throw new Error(`--ttl 必须是整数秒（60-900），收到: ${raw}`);
      }
      const n = Number(raw);
      if (n < 60 || n > 900) {
        throw new Error(`--ttl 超出范围（60-900），收到: ${n}`);
      }
      ttlSec = n;
    } else if (arg === "--public-url") {
      publicUrlOverride = requireFlagValue(argv, ++i, "--public-url").trim();
    } else if (arg === "--json") {
      jsonOutput = true;
    } else {
      throw new Error(`未知参数: ${arg}`);
    }
  }

  const resolvedConfigPath = resolve(configPath);
  const hato = loadHatoConfig(resolvedConfigPath);
  const appCfg = resolveAppServerConfig(hato);
  const publicUrl = resolveEffectiveAppPublicUrl(appCfg, publicUrlOverride);

  const dbPath = resolve(hato.paths.sqlite);
  if (!existsSync(dbPath)) {
    throw new Error(`数据库文件不存在: ${dbPath}（请先启动 Hato 初始化数据库，或检查 --config 路径）`);
  }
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
