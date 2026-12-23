import { existsSync, realpathSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { resolveSystemHomeDir } from "../../config/paths.js";
import { isSensitiveFilePath } from "../../utils/sensitive-path.js";

const SAFE_ENV_KEYS = [
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "TERM",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TMPDIR",
  "TEMP",
  "TMP",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "XDG_CACHE_HOME",
  "XDG_STATE_HOME",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "ALL_PROXY",
  "NO_PROXY",
  "http_proxy",
  "https_proxy",
  "all_proxy",
  "no_proxy",
] as const;

const PROXY_ENV_KEYS = [
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "ALL_PROXY",
  "http_proxy",
  "https_proxy",
  "all_proxy",
] as const;

const LOOPBACK_NO_PROXY_HOSTS = ["127.0.0.1", "localhost", "::1"] as const;

function mergeNoProxy(existing: string | undefined): string {
  const entries = (existing ?? "")
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean);
  const seen = new Set(entries.map((e) => e.toLowerCase()));
  for (const host of LOOPBACK_NO_PROXY_HOSTS) {
    if (!seen.has(host)) {
      entries.push(host);
      seen.add(host);
    }
  }
  return entries.join(",");
}

export function buildCleanAgyEnv(
  baseEnv: Readonly<Record<string, string | undefined>> = process.env,
  proxyEnv?: Readonly<Record<string, string>>,
  customEnv?: Readonly<Record<string, string>>,
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of SAFE_ENV_KEYS) {
    const val = baseEnv[key];
    if (typeof val === "string" && val.length > 0) {
      env[key] = val;
    }
  }
  if (proxyEnv) {
    for (const [key, val] of Object.entries(proxyEnv)) {
      if (typeof val === "string" && val.length > 0) {
        env[key] = val;
      }
    }
  }
  if (customEnv) {
    for (const [key, val] of Object.entries(customEnv)) {
      if (typeof val === "string" && val.length > 0) {
        env[key] = val;
      } else if (val === "") {
        delete env[key];
      }
    }
  }
  if (!env.HOME?.trim()) {
    const fallbackHome = resolveSystemHomeDir();
    if (fallbackHome) {
      env.HOME = fallbackHome;
    }
  }
  if (PROXY_ENV_KEYS.some((key) => typeof env[key] === "string" && env[key].length > 0)) {
    env.NO_PROXY = mergeNoProxy(env.NO_PROXY ?? env.no_proxy);
    env.no_proxy = mergeNoProxy(env.no_proxy ?? env.NO_PROXY);
  }
  return env;
}

const DANGEROUS_TOOL_KINDS = new Set(["execute", "edit", "delete", "move"]);
const LEGACY_HATO_TOOL_TITLE_RE = /^(?:run\s+)?mcp_hato_tools_([a-z0-9_]+)$/i;
const LEGACY_HATO_TOOL_NAME_RE = /^mcp_hato_tools_([a-z0-9_]+)$/i;

const READONLY_PATH_INPUT_KEYS = [
  "path",
  "Path",
  "AbsolutePath",
  "DirectoryPath",
  "SearchPath",
  "TargetFile",
  "file_path",
  "dir_path",
  "filePath",
  "dirPath",
  "uri",
  "fileUri",
  "file_uri",
  "absolute_path",
  "target_file",
  "directory",
  "directory_path",
  "search_path",
  "file",
] as const;

const MUTATING_OR_EXEC_TOOL_RE =
  /run_command|write_file|edit_file|replace_file|delete|remove|bash|shell|exec|terminal/i;

const READONLY_TOOL_NAME_RE =
  /^(?:read_file|view_file|list_dir|find_by_name|grep_search|glob|ls)\b/i;

const READONLY_TOOL_TITLE_RE = /^(?:read|view|list|search|find)\s+/i;

const READONLY_TITLE_PATH_RE = /^(?:File|Read|View|List|Search|Find)\s+(.+)$/i;

const SHELL_META_OR_NEWLINE_RE = /[;&|`$<>\r\n]/;

export interface AcpPermissionDecision {
  allowed: boolean;
  reason: string;
  toolLabel: string;
  kind: string;
  targetPathsCount: number;
}

export function extractHatoToolNameFromPermissionRequest(
  toolCall: Record<string, unknown>,
): string | null {
  const name = typeof toolCall.name === "string" ? toolCall.name.trim() : "";
  const toolName = typeof toolCall.toolName === "string" ? toolCall.toolName.trim() : "";
  const title = typeof toolCall.title === "string" ? toolCall.title.trim() : "";

  if (MUTATING_OR_EXEC_TOOL_RE.test(name) || MUTATING_OR_EXEC_TOOL_RE.test(toolName)) {
    return null;
  }

  // agy 1.5.31 puts the server identity in rawInput (and labels MCP calls with kind="execute").
  if (typeof toolCall.title === "string" && toolCall.title.startsWith("MCP Tool ")) {
    const input = toolCall.rawInput;
    if (!input || typeof input !== "object" || Array.isArray(input)) {
      return null;
    }
    const rec = input as Record<string, unknown>;
    if (
      rec.ServerName === "hato_tools" &&
      typeof rec.ToolName === "string" &&
      /^[a-z0-9_]+$/i.test(rec.ToolName) &&
      toolCall.title === `MCP Tool ${rec.ToolName}`
    ) {
      return rec.ToolName;
    }
    return null;
  }

  const kind = typeof toolCall.kind === "string" ? toolCall.kind.toLowerCase() : "";
  if (DANGEROUS_TOOL_KINDS.has(kind)) {
    return null;
  }

  const nameMatch = LEGACY_HATO_TOOL_NAME_RE.exec(name);
  if (nameMatch?.[1]) return nameMatch[1];

  const toolNameMatch = LEGACY_HATO_TOOL_NAME_RE.exec(toolName);
  if (toolNameMatch?.[1]) return toolNameMatch[1];

  const titleMatch = LEGACY_HATO_TOOL_TITLE_RE.exec(title);
  if (titleMatch?.[1]) return titleMatch[1];

  return null;
}

export function isHatoToolsPermissionRequest(
  toolCall: Record<string, unknown>,
  allowedToolNames?: ReadonlySet<string>,
): boolean {
  const extracted = extractHatoToolNameFromPermissionRequest(toolCall);
  if (!extracted) return false;
  if (allowedToolNames && !allowedToolNames.has(extracted)) {
    return false;
  }
  return true;
}

function resolveForContainment(targetPath: string, baseDir: string): string {
  const abs = resolve(baseDir, targetPath);
  if (existsSync(abs)) {
    try {
      return realpathSync(abs);
    } catch {
      return abs;
    }
  }
  return abs;
}

function isWithinAllowedRoot(targetAbs: string, rootAbs: string): boolean {
  const rel = relative(rootAbs, targetAbs);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

function extractPermissionToolLabel(toolCall: Record<string, unknown>): string {
  for (const key of ["title", "name", "toolName"] as const) {
    const val = toolCall[key];
    if (typeof val === "string" && val.trim()) {
      return val.trim();
    }
  }
  return "unknown";
}

function normalizePermissionPath(raw: unknown): { path: string | null; invalidUri: boolean } {
  if (typeof raw !== "string") return { path: null, invalidUri: false };
  const trimmed = raw.trim();
  if (!trimmed) return { path: null, invalidUri: false };
  if (/^file:\/\//i.test(trimmed)) {
    try {
      return { path: fileURLToPath(trimmed), invalidUri: false };
    } catch {
      return { path: null, invalidUri: true };
    }
  }
  return { path: trimmed, invalidUri: false };
}

function extractPermissionTargetPaths(toolCall: Record<string, unknown>): {
  paths: string[];
  hadInvalidUri: boolean;
} {
  const paths: string[] = [];
  let hadInvalidUri = false;
  const pushCandidate = (value: unknown) => {
    const res = normalizePermissionPath(value);
    if (res.invalidUri) hadInvalidUri = true;
    if (res.path) paths.push(res.path);
  };

  if (Array.isArray(toolCall.locations)) {
    for (const loc of toolCall.locations) {
      if (loc && typeof loc === "object") {
        const rec = loc as { path?: unknown; uri?: unknown };
        pushCandidate(rec.path);
        pushCandidate(rec.uri);
      }
    }
  }
  if (toolCall.rawInput && typeof toolCall.rawInput === "object" && !Array.isArray(toolCall.rawInput)) {
    const raw = toolCall.rawInput as Record<string, unknown>;
    for (const key of READONLY_PATH_INPUT_KEYS) {
      pushCandidate(raw[key]);
    }
  }
  return { paths: [...new Set(paths)], hadInvalidUri };
}

function extractPermissionTargetPathFromTitle(title: string): {
  path: string | null;
  invalidUri: boolean;
} {
  const match = READONLY_TITLE_PATH_RE.exec(title);
  if (!match?.[1]) return { path: null, invalidUri: false };
  const candidate = match[1].trim();
  if (!candidate || SHELL_META_OR_NEWLINE_RE.test(candidate)) {
    return { path: null, invalidUri: false };
  }
  return normalizePermissionPath(candidate);
}

/**
 * Evaluates an ACP `session/request_permission` request against Hato's tiered policy:
 * - `hato_tools` MCP calls are always allowed.
 * - Built-in tools are all allowed when `allowBuiltinTools` is true.
 * - Otherwise, read-only file/dir tools are allowed only if every target path resolves
 *   inside `allowedReadonlyPaths` and is not a sensitive file.
 */
export function evaluateAcpPermissionRequest(params: {
  toolCall: Record<string, unknown>;
  allowBuiltinTools: boolean;
  allowedReadonlyPaths: readonly string[];
  workspaceDir: string;
  allowedHatoToolNames?: ReadonlySet<string>;
}): AcpPermissionDecision {
  const { toolCall, allowBuiltinTools, allowedReadonlyPaths, workspaceDir, allowedHatoToolNames } = params;
  const toolLabel = extractPermissionToolLabel(toolCall);
  const kind = typeof toolCall.kind === "string" ? toolCall.kind.trim().toLowerCase() : "";

  if (isHatoToolsPermissionRequest(toolCall, allowedHatoToolNames)) {
    return { allowed: true, reason: "hato_tools", toolLabel, kind, targetPathsCount: 0 };
  }
  if (allowBuiltinTools) {
    return { allowed: true, reason: "allow_builtin_tools", toolLabel, kind, targetPathsCount: 0 };
  }

  const title = typeof toolCall.title === "string" ? toolCall.title.trim() : "";
  const name = typeof toolCall.name === "string" ? toolCall.name.trim() : "";
  const toolName = typeof toolCall.toolName === "string" ? toolCall.toolName.trim() : "";
  const combinedLabel = `${title} ${name} ${toolName}`.trim();

  if (
    kind === "execute" ||
    kind === "edit" ||
    kind === "delete" ||
    kind === "move" ||
    kind === "fetch" ||
    MUTATING_OR_EXEC_TOOL_RE.test(combinedLabel)
  ) {
    return { allowed: false, reason: "mutating_or_exec", toolLabel, kind, targetPathsCount: 0 };
  }

  const isReadonlyCandidate =
    kind === "read" ||
    kind === "search" ||
    READONLY_TOOL_NAME_RE.test(name) ||
    READONLY_TOOL_NAME_RE.test(toolName) ||
    READONLY_TOOL_NAME_RE.test(title) ||
    READONLY_TOOL_TITLE_RE.test(title);

  if (!isReadonlyCandidate) {
    return { allowed: false, reason: "not_readonly", toolLabel, kind, targetPathsCount: 0 };
  }

  if (allowedReadonlyPaths.length === 0) {
    return { allowed: false, reason: "no_readonly_roots", toolLabel, kind, targetPathsCount: 0 };
  }

  const resolvedRoots = allowedReadonlyPaths
    .map((p) => p.trim())
    .filter(Boolean)
    .map((p) => resolveForContainment(p, workspaceDir));

  if (resolvedRoots.length === 0) {
    return { allowed: false, reason: "no_readonly_roots", toolLabel, kind, targetPathsCount: 0 };
  }

  const extracted = extractPermissionTargetPaths(toolCall);
  if (extracted.hadInvalidUri) {
    return {
      allowed: false,
      reason: "outside_allowed_roots",
      toolLabel,
      kind,
      targetPathsCount: extracted.paths.length,
    };
  }

  let targetPaths = extracted.paths;
  if (targetPaths.length === 0) {
    const titleFallback = extractPermissionTargetPathFromTitle(title);
    if (titleFallback.invalidUri) {
      return { allowed: false, reason: "outside_allowed_roots", toolLabel, kind, targetPathsCount: 0 };
    }
    if (titleFallback.path) {
      targetPaths = [titleFallback.path];
    }
  }

  if (targetPaths.length === 0) {
    return { allowed: false, reason: "no_target_paths", toolLabel, kind, targetPathsCount: 0 };
  }

  for (const rawPath of targetPaths) {
    const resolvedTarget = resolveForContainment(rawPath, workspaceDir);
    if (isSensitiveFilePath(resolvedTarget)) {
      return {
        allowed: false,
        reason: "sensitive_path",
        toolLabel,
        kind,
        targetPathsCount: targetPaths.length,
      };
    }
    const inAnyRoot = resolvedRoots.some((root) => isWithinAllowedRoot(resolvedTarget, root));
    if (!inAnyRoot) {
      return {
        allowed: false,
        reason: "outside_allowed_roots",
        toolLabel,
        kind,
        targetPathsCount: targetPaths.length,
      };
    }
  }

  return {
    allowed: true,
    reason: "builtin_readonly_path",
    toolLabel,
    kind,
    targetPathsCount: targetPaths.length,
  };
}

const ACP_EXECUTOR_ERROR_RE =
  /agent executor error:|generating and executing:|transport error|Verify your account to continue|PERMISSION_DENIED|PermissionDenied|UNAUTHENTICATED|Authentication required|RESOURCE_EXHAUSTED|HTTP\s*(401|403|429|500|502|503|504)\b/i;

const ACP_RAW_TEXT_ERROR_RE =
  /Verify your account to continue|PERMISSION_DENIED|PermissionDenied|UNAUTHENTICATED|Authentication required|RESOURCE_EXHAUSTED|transport error|agent executor error|generating and executing|HTTP\s*(401|403|429|500|502|503|504)\b|\bcode\s*(401|403|429|500|502|503|504)\b/i;

const ACP_GLOG_LINE_RE = /^[IWEF]\d{4}\s+\d{2}:\d{2}:\d{2}\.\d+\s+\d+\s+[^\]]+\]\s*(.+)$/;

export function normalizeAcpErrorLine(raw: string): string {
  const collapsed = raw
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^(?:agent executor error:\s*)+/i, "")
    .replace(/^(?:generating and executing:\s*)+/i, "")
    .trim();
  return collapsed.length > 300 ? `${collapsed.slice(0, 297)}...` : collapsed;
}

/**
 * Extracts a concise single-line executor/transport error from an `agy acp` log or stderr chunk.
 * Ignores non-turn background errors such as conversation title generation.
 */
export function extractAcpLogError(chunk: string): string | null {
  const lines = chunk.split(/\r?\n/);
  let matched: string | null = null;
  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    if (/conversation title generation/i.test(trimmed)) continue;

    const glogMatch = trimmed.match(ACP_GLOG_LINE_RE);
    const body = glogMatch ? glogMatch[1]!.trim() : trimmed;
    if (!ACP_EXECUTOR_ERROR_RE.test(body)) continue;

    const normalized = normalizeAcpErrorLine(body);
    if (normalized) matched = normalized;
  }
  return matched;
}

/**
 * Detects an upstream error echoed as plain text when `agy acp` ended with 0 input/output tokens.
 */
export function detectAcpRawTextError(
  rawText: string,
  usage: { inputTokens: number; outputTokens: number },
): string | null {
  if (usage.inputTokens !== 0 || usage.outputTokens !== 0) return null;
  const trimmed = rawText.trim();
  if (!trimmed || !ACP_RAW_TEXT_ERROR_RE.test(trimmed)) return null;
  return normalizeAcpErrorLine(trimmed);
}
