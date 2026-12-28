import type { ExternalCliBackend } from "./cli-probe.js";

const SENSITIVE_KEY_RE =
  /^(?:authorization|proxy-authorization|cookie|set-cookie|x-api-key|x-hato-event-token|x-hato-token|api[_-]?key|token|access[_-]?token|refresh[_-]?token|secret|password|passwd|credential|credentials|hato_ctx_secret|hato_ctx_token|hato_context_secret|hato_context_token|hato_internal_event_token)$/i;

const SENSITIVE_QUERY_PARAM_RE =
  /(?:token|api[_-]?key|key|secret|auth|password|passwd|sig|signature|credential)/i;

const SENSITIVE_CLI_FLAG_RE =
  /^--?(?:token|api[_-]?key|apikey|secret|password|passwd|auth|authorization|bearer|credential|headers?|H)$/i;

function redactUrlSecrets(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    let mutated = false;
    if (parsed.username) {
      parsed.username = "REDACTED";
      mutated = true;
    }
    if (parsed.password) {
      parsed.password = "REDACTED";
      mutated = true;
    }
    for (const [k] of parsed.searchParams.entries()) {
      if (SENSITIVE_QUERY_PARAM_RE.test(k)) {
        parsed.searchParams.set(k, "REDACTED");
        mutated = true;
      }
    }
    return mutated ? parsed.toString() : rawUrl;
  } catch {
    return rawUrl.replace(
      /([?&][^=&]*(?:token|api[_-]?key|key|secret|auth|password|passwd|sig|signature|credential)[^=&]*=)[^&\s]*/gi,
      "$1REDACTED",
    );
  }
}

function redactInlineArgSecret(arg: string): string {
  const out = arg.replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi, "$1 [REDACTED]");
  if (/^https?:\/\//i.test(out)) {
    return redactUrlSecrets(out);
  }
  const eqIdx = out.indexOf("=");
  if (eqIdx > 0) {
    const lhs = out.slice(0, eqIdx).replace(/^--?/, "");
    if (SENSITIVE_KEY_RE.test(lhs) || SENSITIVE_QUERY_PARAM_RE.test(lhs)) {
      return `${out.slice(0, eqIdx + 1)}[REDACTED]`;
    }
  }
  const colonIdx = out.indexOf(":");
  if (colonIdx > 0) {
    const headerName = out.slice(0, colonIdx).trim();
    if (SENSITIVE_KEY_RE.test(headerName)) {
      return `${out.slice(0, colonIdx + 1)} [REDACTED]`;
    }
  }
  return out;
}

const SAFE_STARTUP_VALUE_FLAGS = new Set([
  "--model",
  "-m",
  "--approval-mode",
  "--permission-mode",
  "--mode",
  "--format",
  "--output-format",
  "--cwd",
  "--dir",
]);

const BACKEND_BOOLEAN_FLAGS: Partial<Record<ExternalCliBackend, ReadonlySet<string>>> = {
  "antigravity-cli": new Set(["--sandbox", "--dangerously-skip-permissions"]),
};

/**
 * Format CLI startup args for application logs using an allowlist so arbitrary flag values
 * (such as `--access-token <secret>`) are never logged in plaintext.
 */
export function formatSafeStartupArgsForLog(
  args: readonly string[],
  backend?: ExternalCliBackend,
): string {
  const out: string[] = [];
  const booleanFlags = backend ? BACKEND_BOOLEAN_FLAGS[backend] : undefined;
  let expectAllowlistedValue = false;
  let expectRedactedValue = false;

  for (const arg of args) {
    if (expectAllowlistedValue) {
      if (arg.startsWith("-")) {
        expectAllowlistedValue = false;
      } else {
        out.push(redactInlineArgSecret(arg));
        expectAllowlistedValue = false;
        continue;
      }
    }
    if (expectRedactedValue) {
      if (arg.startsWith("-")) {
        expectRedactedValue = false;
      } else {
        out.push("[REDACTED]");
        expectRedactedValue = false;
        continue;
      }
    }
    if (arg.startsWith("-")) {
      const eqIdx = arg.indexOf("=");
      if (eqIdx > 0) {
        const flagName = arg.slice(0, eqIdx);
        const val = arg.slice(eqIdx + 1);
        out.push(
          SAFE_STARTUP_VALUE_FLAGS.has(flagName) && !booleanFlags?.has(flagName)
            ? `${flagName}=${redactInlineArgSecret(val)}`
            : `${flagName}=[REDACTED]`,
        );
      } else {
        out.push(arg);
        if (booleanFlags?.has(arg)) {
          // Boolean switch: takes no value argument.
        } else if (SAFE_STARTUP_VALUE_FLAGS.has(arg)) {
          expectAllowlistedValue = true;
        } else {
          expectRedactedValue = true;
        }
      }
      continue;
    }
    out.push(redactInlineArgSecret(arg));
  }
  return out.join(" ");
}

function redactCliArgs(args: unknown[]): unknown[] {
  const out: unknown[] = [];
  let redactNext = false;
  for (const item of args) {
    if (typeof item !== "string") {
      redactNext = false;
      out.push(item);
      continue;
    }
    if (redactNext) {
      out.push("[REDACTED]");
      redactNext = false;
      continue;
    }
    if (SENSITIVE_CLI_FLAG_RE.test(item)) {
      out.push(item);
      redactNext = true;
      continue;
    }
    out.push(redactInlineArgSecret(item));
  }
  return out;
}

function redactMcpServerEntry(entry: unknown): unknown {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return entry;
  const obj = { ...(entry as Record<string, unknown>) };
  if (typeof obj.url === "string") {
    obj.url = redactUrlSecrets(obj.url);
  }
  if (Array.isArray(obj.args)) {
    obj.args = redactCliArgs(obj.args);
  }
  if (Array.isArray(obj.env)) {
    obj.env = obj.env.map((item) => {
      if (item && typeof item === "object" && "name" in item) {
        return { ...(item as Record<string, unknown>), value: "[REDACTED]" };
      }
      return item;
    });
  } else if (obj.env && typeof obj.env === "object") {
    const redactedEnv: Record<string, string> = {};
    for (const k of Object.keys(obj.env as Record<string, unknown>)) {
      redactedEnv[k] = "[REDACTED]";
    }
    obj.env = redactedEnv;
  }
  if (Array.isArray(obj.headers)) {
    obj.headers = obj.headers.map((item) => {
      if (item && typeof item === "object" && "name" in item) {
        return { ...(item as Record<string, unknown>), value: "[REDACTED]" };
      }
      return item;
    });
  } else if (obj.headers && typeof obj.headers === "object") {
    const redactedHeaders: Record<string, string> = {};
    for (const k of Object.keys(obj.headers as Record<string, unknown>)) {
      redactedHeaders[k] = "[REDACTED]";
    }
    obj.headers = redactedHeaders;
  }
  return obj;
}

function redactProtocolValue(value: unknown, keyName?: string): unknown {
  if (value === null || value === undefined) return value;
  if (keyName && SENSITIVE_KEY_RE.test(keyName)) {
    return "[REDACTED]";
  }
  if (typeof value === "string" && keyName && /^(?:url|uri|endpoint)$/i.test(keyName)) {
    return redactUrlSecrets(value);
  }
  if (Array.isArray(value)) {
    if (keyName === "mcpServers") {
      return value.map((item) => redactMcpServerEntry(item));
    }
    return value.map((item) => redactProtocolValue(item));
  }
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = redactProtocolValue(v, k);
    }
    return out;
  }
  return value;
}

/**
 * Redact MCP environment variables, HTTP headers, and credential fields from ACP protocol log lines.
 */
export function redactAcpProtocolLogLine(line: string): string {
  const trimmed = line.trim();
  if (!trimmed) return line;
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      return JSON.stringify(redactProtocolValue(parsed));
    } catch {
      // fall through to regex redaction for malformed JSON
    }
  }
  return line.replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi, "$1 [REDACTED]");
}
