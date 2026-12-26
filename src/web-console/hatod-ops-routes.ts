import http from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import { HttpStatusError, sendJson } from "./http-utils.js";

function readRequestBody(req: IncomingMessage, maxBytes: number): Promise<Buffer> {
  return new Promise((resolvePromise, rejectPromise) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      rejectPromise(err);
    };
    req.on("data", (chunk: Buffer) => {
      if (settled) return;
      total += chunk.byteLength;
      if (total > maxBytes) {
        const err = new HttpStatusError(413, `Request body exceeds ${maxBytes} bytes limit`);
        fail(err);
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("aborted", () => fail(new HttpStatusError(400, "Request aborted")));
    req.on("close", () => {
      if (!req.readableEnded) fail(new HttpStatusError(400, "Request closed prematurely"));
    });
    req.on("end", () => {
      if (settled) return;
      settled = true;
      resolvePromise(Buffer.concat(chunks));
    });
    req.on("error", (err) => fail(err instanceof Error ? err : new Error(String(err))));
  });
}

const DEFAULT_HATOD_SOCKET = "/opt/hato/state/hatod.sock";
const READ_TIMEOUT_MS = 15_000;
const LONG_OP_TIMEOUT_MS = 180_000;
const MAX_UPSTREAM_RESPONSE_BYTES = 4 * 1024 * 1024;

interface HatodRouteEntry {
  consoleMethod: "GET" | "POST";
  hatodMethod: "GET" | "POST";
  consolePath: string;
  hatodPath: string;
  timeoutMs: number;
}

const HATOD_ROUTES: HatodRouteEntry[] = [
  { consoleMethod: "GET", hatodMethod: "GET", consolePath: "/api/ops/hatod/status", hatodPath: "/v1/status", timeoutMs: READ_TIMEOUT_MS },
  { consoleMethod: "GET", hatodMethod: "GET", consolePath: "/api/ops/hatod/releases", hatodPath: "/v1/releases", timeoutMs: READ_TIMEOUT_MS },
  { consoleMethod: "GET", hatodMethod: "GET", consolePath: "/api/ops/hatod/backups", hatodPath: "/v1/backups", timeoutMs: READ_TIMEOUT_MS },
  { consoleMethod: "POST", hatodMethod: "GET", consolePath: "/api/ops/hatod/check-update", hatodPath: "/v1/check-update", timeoutMs: READ_TIMEOUT_MS },
  { consoleMethod: "POST", hatodMethod: "POST", consolePath: "/api/ops/hatod/upgrade", hatodPath: "/v1/upgrade?async=1", timeoutMs: LONG_OP_TIMEOUT_MS },
  { consoleMethod: "POST", hatodMethod: "POST", consolePath: "/api/ops/hatod/rollback", hatodPath: "/v1/rollback?async=1", timeoutMs: LONG_OP_TIMEOUT_MS },
  { consoleMethod: "POST", hatodMethod: "POST", consolePath: "/api/ops/hatod/restart", hatodPath: "/v1/restart?async=1", timeoutMs: LONG_OP_TIMEOUT_MS },
  { consoleMethod: "POST", hatodMethod: "POST", consolePath: "/api/ops/hatod/backup", hatodPath: "/v1/backup", timeoutMs: LONG_OP_TIMEOUT_MS },
];

const ROUTE_MAP = new Map<string, HatodRouteEntry>(
  HATOD_ROUTES.map((entry) => [`${entry.consoleMethod} ${entry.consolePath}`, entry]),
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
  timeoutMs: number,
  payload?: Buffer,
): Promise<ProxyResult> {
  return new Promise((resolvePromise) => {
    let settled = false;
    const finish = (res: ProxyResult) => {
      if (settled) return;
      settled = true;
      resolvePromise(res);
    };

    const headers: Record<string, string | number> = {
      Accept: "application/json",
    };
    if (method === "POST" && payload && payload.byteLength > 0) {
      headers["Content-Type"] = "application/json";
      headers["Content-Length"] = payload.byteLength;
    }

    const req = http.request(
      {
        socketPath,
        path: hatodPath,
        method,
        headers,
        timeout: timeoutMs,
      },
      (upstream) => {
        const chunks: Buffer[] = [];
        let totalBytes = 0;
        upstream.on("error", (err) => {
          finish({
            status: 502,
            body: { ok: false, error: `读取 hatod 响应失败：${err.message}` },
          });
        });
        upstream.on("data", (chunk: Buffer) => {
          totalBytes += chunk.byteLength;
          if (totalBytes > MAX_UPSTREAM_RESPONSE_BYTES) {
            upstream.destroy();
            req.destroy();
            finish({
              status: 502,
              body: { ok: false, error: "hatod 响应体过大（超过 4 MiB）" },
            });
            return;
          }
          chunks.push(chunk);
        });
        upstream.on("end", () => {
          if (settled) return;
          const raw = Buffer.concat(chunks).toString("utf8");
          try {
            const parsed = raw ? (JSON.parse(raw) as Record<string, unknown>) : { ok: true };
            finish({
              status: upstream.statusCode ?? 200,
              body: parsed,
            });
          } catch {
            finish({
              status: 502,
              body: { ok: false, error: "hatod 返回了非 JSON 响应" },
            });
          }
        });
      },
    );

    req.on("timeout", () => {
      req.destroy(new Error(`timeout after ${timeoutMs}ms`));
    });

    req.on("error", (err: NodeJS.ErrnoException) => {
      if (err.code === "ENOENT" || err.code === "ECONNREFUSED") {
        finish({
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
      finish({
        status: 502,
        body: { ok: false, error: `连接 hatod 失败：${err.message}` },
      });
    });

    if (method === "POST" && payload && payload.byteLength > 0) {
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
  if (entry.consoleMethod === "POST") {
    payload = await readRequestBody(req, 64 * 1024);
  }

  const result = await proxyHatodJson(
    socketPath,
    entry.hatodMethod,
    entry.hatodPath,
    entry.timeoutMs,
    entry.hatodMethod === "POST" ? payload : undefined,
  );
  sendJson(res, result.status, result.body);
  return true;
}
