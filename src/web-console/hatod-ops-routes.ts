import http from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import { sendJson } from "./http-utils.js";

function readRequestBody(req: IncomingMessage, maxBytes: number): Promise<Buffer> {
  return new Promise((resolvePromise, rejectPromise) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on("data", (chunk: Buffer) => {
      total += chunk.byteLength;
      if (total > maxBytes) {
        req.destroy(new Error("Payload too large"));
        rejectPromise(new Error("Payload too large"));
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolvePromise(Buffer.concat(chunks)));
    req.on("error", rejectPromise);
  });
}

const DEFAULT_HATOD_SOCKET = "/opt/hato/state/hatod.sock";
const PROXY_TIMEOUT_MS = 15_000;

interface HatodRouteEntry {
  method: "GET" | "POST";
  consolePath: string;
  hatodPath: string;
}

const HATOD_ROUTES: HatodRouteEntry[] = [
  { method: "GET", consolePath: "/api/ops/hatod/status", hatodPath: "/v1/status" },
  { method: "GET", consolePath: "/api/ops/hatod/releases", hatodPath: "/v1/releases" },
  { method: "GET", consolePath: "/api/ops/hatod/backups", hatodPath: "/v1/backups" },
  { method: "POST", consolePath: "/api/ops/hatod/check-update", hatodPath: "/v1/check-update" },
  { method: "POST", consolePath: "/api/ops/hatod/upgrade", hatodPath: "/v1/upgrade" },
  { method: "POST", consolePath: "/api/ops/hatod/rollback", hatodPath: "/v1/rollback" },
  { method: "POST", consolePath: "/api/ops/hatod/restart", hatodPath: "/v1/restart" },
  { method: "POST", consolePath: "/api/ops/hatod/backup", hatodPath: "/v1/backup" },
];

const ROUTE_MAP = new Map<string, HatodRouteEntry>(
  HATOD_ROUTES.map((entry) => [`${entry.method} ${entry.consolePath}`, entry]),
);

export function resolveHatodSocketPath(): string {
  return process.env.HATO_HATOD_SOCKET?.trim() || DEFAULT_HATOD_SOCKET;
}

interface ProxyResult {
  status: number;
  body: Record<string, unknown>;
}

function proxyHatodJson(
  socketPath: string,
  method: "GET" | "POST",
  hatodPath: string,
  payload?: Buffer,
): Promise<ProxyResult> {
  return new Promise((resolvePromise) => {
    const headers: Record<string, string | number> = {
      Accept: "application/json",
    };
    if (payload && payload.byteLength > 0) {
      headers["Content-Type"] = "application/json";
      headers["Content-Length"] = payload.byteLength;
    }

    const req = http.request(
      {
        socketPath,
        path: hatodPath,
        method,
        headers,
        timeout: PROXY_TIMEOUT_MS,
      },
      (upstream) => {
        const chunks: Buffer[] = [];
        upstream.on("data", (chunk: Buffer) => chunks.push(chunk));
        upstream.on("end", () => {
          const raw = Buffer.concat(chunks).toString("utf8");
          try {
            const parsed = raw ? (JSON.parse(raw) as Record<string, unknown>) : { ok: true };
            resolvePromise({
              status: upstream.statusCode ?? 200,
              body: parsed,
            });
          } catch {
            resolvePromise({
              status: 502,
              body: { ok: false, error: "hatod 返回了非 JSON 响应" },
            });
          }
        });
      },
    );

    req.on("timeout", () => {
      req.destroy(new Error("timeout"));
    });

    req.on("error", (err: NodeJS.ErrnoException) => {
      if (err.code === "ENOENT" || err.code === "ECONNREFUSED") {
        resolvePromise({
          status: 503,
          body: {
            ok: false,
            available: false,
            socketPath,
            error: "hatod 未运行或控制套接字不可达",
          },
        });
        return;
      }
      resolvePromise({
        status: 502,
        body: { ok: false, error: `连接 hatod 失败：${err.message}` },
      });
    });

    if (payload && payload.byteLength > 0) {
      req.write(payload);
    }
    req.end();
  });
}

export async function tryHandleHatodOpsRoute(
  req: IncomingMessage,
  res: ServerResponse,
  pathname: string,
  method: string,
): Promise<boolean> {
  const entry = ROUTE_MAP.get(`${method} ${pathname}`);
  if (!entry) return false;

  const socketPath = resolveHatodSocketPath();
  let payload: Buffer | undefined;
  if (entry.method === "POST") {
    payload = await readRequestBody(req, 64 * 1024);
  }

  const result = await proxyHatodJson(socketPath, entry.method, entry.hatodPath, payload);
  sendJson(res, result.status, result.body);
  return true;
}
