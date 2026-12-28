#!/usr/bin/env bun
/**
 * Hato repository-invariant linter (zero third-party dependencies).
 * Enforces pitfall-driven architectural, CI, security, and hygiene invariants.
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, extname, join, relative, resolve } from "node:path";

export type LintSeverity = "error" | "warn";

export interface RepoLintIssue {
  ruleId: string;
  severity: LintSeverity;
  file: string;
  line: number;
  message: string;
}

export interface RepoLintRule {
  id: string;
  description: string;
  run: (ctx: RepoLintContext) => RepoLintIssue[];
}

export interface RepoLintContext {
  rootDir: string;
}

export interface RepoLintOptions {
  only?: string[];
}

export interface RepoLintResult {
  issues: RepoLintIssue[];
  errorCount: number;
  warnCount: number;
  rulesRun: string[];
}

const DEFAULT_MAX_FILE_LINES = 800;
const BASELINE_REL_PATH = "scripts/lint-file-size-baseline.json";
const STANDALONE_SIDECAR_SCRIPTS = [
  "scripts/migrate-app-v1.ts",
  "scripts/memory-maintenance.ts",
  "scripts/lint-repo.ts",
] as const;
const SKIP_DIR_NAMES = new Set([
  ".git",
  "node_modules",
  "dist",
  "target",
  "data",
  "bin",
]);
const DOC_AND_CODE_EXTS = new Set([
  ".ts",
  ".tsx",
  ".js",
  ".mjs",
  ".go",
  ".rs",
  ".md",
  ".toml",
  ".yml",
  ".yaml",
  ".json",
  ".sh",
  ".css",
  ".html",
]);
const PROD_SOURCE_DIRS = [
  "src",
  "packages/protocol/src",
  "web/src",
  "app/src",
  "hatod/cmd",
  "hatod/internal",
  "app/src-tauri/src",
] as const;
const PROD_SOURCE_EXTS = new Set([".ts", ".tsx", ".go", ".rs"]);

type BunYamlParser = { YAML?: { parse: (input: string) => unknown } };

function parseYaml(text: string): unknown {
  const yaml = (Bun as unknown as BunYamlParser).YAML;
  if (!yaml || typeof yaml.parse !== "function") {
    throw new Error("Bun.YAML.parse is unavailable in this runtime");
  }
  return yaml.parse(text);
}

let cachedPythonAvailable: boolean | undefined;
function isPython3Available(): boolean {
  if (cachedPythonAvailable !== undefined) return cachedPythonAvailable;
  try {
    const res = Bun.spawnSync(["python3", "--version"], {
      stdout: "ignore",
      stderr: "ignore",
    });
    cachedPythonAvailable = res.exitCode === 0;
  } catch {
    cachedPythonAvailable = false;
  }
  return cachedPythonAvailable;
}

function toPosix(relPath: string): string {
  return relPath.replaceAll("\\", "/");
}

function relToRoot(rootDir: string, absPath: string): string {
  return toPosix(relative(rootDir, absPath));
}

function listFiles(
  absDir: string,
  predicate: (absPath: string, name: string) => boolean,
): string[] {
  if (!existsSync(absDir)) return [];
  const results: string[] = [];
  const walk = (dir: string): void => {
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch {
      return;
    }
    for (const name of entries) {
      if (SKIP_DIR_NAMES.has(name)) continue;
      const full = join(dir, name);
      let st: ReturnType<typeof statSync>;
      try {
        st = statSync(full);
      } catch {
        continue;
      }
      if (st.isDirectory()) {
        walk(full);
      } else if (st.isFile() && predicate(full, name)) {
        results.push(full);
      }
    }
  };
  walk(absDir);
  results.sort();
  return results;
}

function isTestFile(relPath: string): boolean {
  return (
    relPath.endsWith(".test.ts") ||
    relPath.endsWith(".test.tsx") ||
    relPath.endsWith("_test.go")
  );
}

function countLines(content: string): number {
  if (content.length === 0) return 0;
  const parts = content.split(/\r?\n/);
  return content.endsWith("\n") ? parts.length - 1 : parts.length;
}

function stripLineAndBlockComments(source: string): string {
  let out = "";
  let i = 0;
  const n = source.length;
  let state: "code" | "line" | "block" | "single" | "double" | "template" = "code";
  while (i < n) {
    const ch = source[i] ?? "";
    const next = source[i + 1] ?? "";
    if (state === "line") {
      if (ch === "\n") {
        out += "\n";
        state = "code";
      } else {
        out += " ";
      }
      i += 1;
      continue;
    }
    if (state === "block") {
      if (ch === "*" && next === "/") {
        out += "  ";
        i += 2;
        state = "code";
      } else {
        out += ch === "\n" ? "\n" : " ";
        i += 1;
      }
      continue;
    }
    if (state === "single" || state === "double" || state === "template") {
      const quote = state === "single" ? "'" : state === "double" ? '"' : "`";
      out += ch;
      if (ch === "\\" && i + 1 < n) {
        out += next;
        i += 2;
        continue;
      }
      if (ch === quote) state = "code";
      i += 1;
      continue;
    }
    if (ch === "/" && next === "/") {
      out += "  ";
      i += 2;
      state = "line";
    } else if (ch === "/" && next === "*") {
      out += "  ";
      i += 2;
      state = "block";
    } else if (ch === "'") {
      out += ch;
      i += 1;
      state = "single";
    } else if (ch === '"') {
      out += ch;
      i += 1;
      state = "double";
    } else if (ch === "`") {
      out += ch;
      i += 1;
      state = "template";
    } else {
      out += ch;
      i += 1;
    }
  }
  return out;
}

const IGNORE_DIRECTIVE_RE = /hato-lint-ignore\s+([a-z0-9-]+)(?:\s*:(.*))?/;

interface LineCheckResult {
  ignored: boolean;
  invalidReasonIssue?: RepoLintIssue;
}

function checkInlineIgnore(
  lines: string[],
  lineIndex: number,
  ruleId: string,
  relFile: string,
): LineCheckResult {
  const candidates = [lines[lineIndex] ?? "", lines[lineIndex - 1] ?? ""];
  for (let offset = 0; offset < candidates.length; offset += 1) {
    const text = candidates[offset] ?? "";
    const match = IGNORE_DIRECTIVE_RE.exec(text);
    if (!match || match[1] !== ruleId) continue;
    const reason = (match[2] ?? "").trim();
    if (reason.length === 0) {
      return {
        ignored: false,
        invalidReasonIssue: {
          ruleId,
          severity: "error",
          file: relFile,
          line: lineIndex + 1 - offset,
          message: `hato-lint-ignore ${ruleId} requires a non-empty ': <reason>'`,
        },
      };
    }
    return { ignored: true };
  }
  return { ignored: false };
}

function scanLinesWithPattern(params: {
  rootDir: string;
  absFiles: string[];
  ruleId: string;
  pattern: RegExp;
  message: (match: RegExpExecArray) => string;
  stripComments?: boolean;
}): RepoLintIssue[] {
  const issues: RepoLintIssue[] = [];
  const reportedInvalidIgnore = new Set<string>();
  for (const absPath of params.absFiles) {
    const rel = relToRoot(params.rootDir, absPath);
    const raw = readFileSync(absPath, "utf8");
    const rawLines = raw.split(/\r?\n/);
    const checkText = params.stripComments ? stripLineAndBlockComments(raw) : raw;
    const checkLines = checkText.split(/\r?\n/);
    for (let i = 0; i < checkLines.length; i += 1) {
      const line = checkLines[i] ?? "";
      params.pattern.lastIndex = 0;
      const match = params.pattern.exec(line);
      if (!match) continue;
      const ign = checkInlineIgnore(rawLines, i, params.ruleId, rel);
      if (ign.ignored) continue;
      if (ign.invalidReasonIssue) {
        const key = `${ign.invalidReasonIssue.file}:${ign.invalidReasonIssue.line}`;
        if (!reportedInvalidIgnore.has(key)) {
          reportedInvalidIgnore.add(key);
          issues.push(ign.invalidReasonIssue);
        }
      }
      issues.push({
        ruleId: params.ruleId,
        severity: "error",
        file: rel,
        line: i + 1,
        message: params.message(match),
      });
    }
  }
  return issues;
}

function extractInlinePythonSnippets(runScript: string): Array<{ code: string; lineOffset: number }> {
  const snippets: Array<{ code: string; lineOffset: number }> = [];
  const cFlagRe = /\bpython3?\s+(?:-[A-Za-z]+\s+)*-c\s+'([\s\S]*?)'/g;
  for (let m = cFlagRe.exec(runScript); m !== null; m = cFlagRe.exec(runScript)) {
    const before = runScript.slice(0, m.index);
    snippets.push({
      code: m[1] ?? "",
      lineOffset: before.split(/\r?\n/).length,
    });
  }
  const heredocRe = /\bpython3?\b[^\n]*<<-?\s*['"]?([A-Za-z_][A-Za-z0-9_]*)['"]?\s*\n([\s\S]*?)\n\1(?:\n|$)/g;
  for (let m = heredocRe.exec(runScript); m !== null; m = heredocRe.exec(runScript)) {
    const before = runScript.slice(0, m.index);
    snippets.push({
      code: m[2] ?? "",
      lineOffset: before.split(/\r?\n/).length,
    });
  }
  return snippets;
}

function extractImportSpecifiers(source: string): Array<{ spec: string; line: number; isTypeOnly: boolean }> {
  const clean = stripLineAndBlockComments(source);
  const out: Array<{ spec: string; line: number; isTypeOnly: boolean }> = [];
  const staticRe = /(?:^|\n)\s*(import|export)\s+([\s\S]*?)\s+from\s+["']([^"']+)["']/g;
  for (let m = staticRe.exec(clean); m !== null; m = staticRe.exec(clean)) {
    const clause = (m[2] ?? "").trim();
    const spec = m[3] ?? "";
    const line = clean.slice(0, m.index).split(/\r?\n/).length + (m[0].startsWith("\n") ? 1 : 0);
    const isTypeOnly = isTypeOnlyClause(clause);
    out.push({ spec, line, isTypeOnly });
  }
  const sideEffectRe = /(?:^|\n)\s*import\s+["']([^"']+)["']/g;
  for (let m = sideEffectRe.exec(clean); m !== null; m = sideEffectRe.exec(clean)) {
    const spec = m[1] ?? "";
    const line = clean.slice(0, m.index).split(/\r?\n/).length + (m[0].startsWith("\n") ? 1 : 0);
    out.push({ spec, line, isTypeOnly: false });
  }
  const dynamicRe = /\bimport\(\s*["']([^"']+)["']\s*\)/g;
  for (let m = dynamicRe.exec(clean); m !== null; m = dynamicRe.exec(clean)) {
    const spec = m[1] ?? "";
    const line = clean.slice(0, m.index).split(/\r?\n/).length;
    out.push({ spec, line, isTypeOnly: false });
  }
  return out;
}

function isTypeOnlyClause(clause: string): boolean {
  if (/^type\b/.test(clause)) return true;
  if (/^\{[\s\S]*\}$/.test(clause)) {
    const inner = clause.slice(1, -1).trim();
    if (!inner) return true;
    const parts = inner
      .split(",")
      .map((p) => p.trim())
      .filter(Boolean);
    return parts.length > 0 && parts.every((p) => /^type\s+/.test(p));
  }
  return false;
}

function ruleCiWorkflowYaml(ctx: RepoLintContext): RepoLintIssue[] {
  const issues: RepoLintIssue[] = [];
  const files = listFiles(join(ctx.rootDir, ".github/workflows"), (_p, name) =>
    /\.ya?ml$/i.test(name),
  );
  for (const absPath of files) {
    const rel = relToRoot(ctx.rootDir, absPath);
    const raw = readFileSync(absPath, "utf8");
    const lines = raw.split(/\r?\n/);
    for (let i = 0; i < lines.length; i += 1) {
      if (/^\t+/.test(lines[i] ?? "")) {
        issues.push({
          ruleId: "ci-workflow-yaml",
          severity: "error",
          file: rel,
          line: i + 1,
          message: "YAML indentation must use spaces, not tabs",
        });
      }
    }
    let parsed: unknown;
    try {
      parsed = parseYaml(raw);
    } catch (err) {
      issues.push({
        ruleId: "ci-workflow-yaml",
        severity: "error",
        file: rel,
        line: 1,
        message: `YAML parse error: ${err instanceof Error ? err.message : String(err)}`,
      });
      continue;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      issues.push({
        ruleId: "ci-workflow-yaml",
        severity: "error",
        file: rel,
        line: 1,
        message: "Workflow root must be a YAML mapping",
      });
      continue;
    }
    const jobs = (parsed as Record<string, unknown>).jobs;
    if (!jobs || typeof jobs !== "object" || Array.isArray(jobs) || Object.keys(jobs).length === 0) {
      issues.push({
        ruleId: "ci-workflow-yaml",
        severity: "error",
        file: rel,
        line: 1,
        message: "Workflow must define a non-empty 'jobs' mapping",
      });
      continue;
    }
    for (const [jobName, jobVal] of Object.entries(jobs as Record<string, unknown>)) {
      if (!jobVal || typeof jobVal !== "object" || Array.isArray(jobVal)) continue;
      const steps = (jobVal as Record<string, unknown>).steps;
      if (steps === undefined) continue;
      if (!Array.isArray(steps)) {
        issues.push({
          ruleId: "ci-workflow-yaml",
          severity: "error",
          file: rel,
          line: 1,
          message: `Job '${jobName}' steps must be a YAML sequence`,
        });
        continue;
      }
      for (let idx = 0; idx < steps.length; idx += 1) {
        const step = steps[idx];
        if (!step || typeof step !== "object" || Array.isArray(step)) {
          issues.push({
            ruleId: "ci-workflow-yaml",
            severity: "error",
            file: rel,
            line: 1,
            message: `Job '${jobName}' step #${idx + 1} must be a mapping`,
          });
          continue;
        }
        const rec = step as Record<string, unknown>;
        const hasUses = typeof rec.uses === "string" && rec.uses.trim().length > 0;
        const hasRun = typeof rec.run === "string" && rec.run.trim().length > 0;
        if (!hasUses && !hasRun) {
          const stepLabel = typeof rec.name === "string" ? rec.name : `#${idx + 1}`;
          issues.push({
            ruleId: "ci-workflow-yaml",
            severity: "error",
            file: rel,
            line: 1,
            message: `Job '${jobName}' step '${stepLabel}' must define either 'uses' or 'run'`,
          });
          continue;
        }
        if (hasRun && isPython3Available()) {
          const snippets = extractInlinePythonSnippets(rec.run as string);
          for (const snippet of snippets) {
            const check = Bun.spawnSync(
              ["python3", "-c", "import ast, sys; ast.parse(sys.stdin.read())"],
              {
                stdin: Buffer.from(snippet.code, "utf8"),
                stdout: "pipe",
                stderr: "pipe",
              },
            );
            if (check.exitCode !== 0) {
              const stderr = new TextDecoder().decode(check.stderr).trim().replace(/\s+/g, " ");
              const stepLabel = typeof rec.name === "string" ? rec.name : `#${idx + 1}`;
              issues.push({
                ruleId: "ci-workflow-yaml",
                severity: "error",
                file: rel,
                line: 1,
                message: `Inline python in job '${jobName}' step '${stepLabel}' failed syntax check: ${stderr}`,
              });
            }
          }
        }
      }
    }
  }
  return issues;
}

function ruleNoRuntimeSchemaMigration(ctx: RepoLintContext): RepoLintIssue[] {
  const files = listFiles(join(ctx.rootDir, "src"), (_p, n) => n.endsWith(".ts"));
  return scanLinesWithPattern({
    rootDir: ctx.rootDir,
    absFiles: files,
    ruleId: "no-runtime-schema-migration",
    pattern: /\bALTER\s+TABLE\b/i,
    stripComments: true,
    message: () => "Runtime code under src/ must not execute ALTER TABLE migrations; move to a scripts/ sidecar",
  });
}

function ruleSidecarStandaloneDeps(ctx: RepoLintContext): RepoLintIssue[] {
  const issues: RepoLintIssue[] = [];
  for (const rel of STANDALONE_SIDECAR_SCRIPTS) {
    const absPath = join(ctx.rootDir, rel);
    if (!existsSync(absPath)) continue;
    const raw = readFileSync(absPath, "utf8");
    const rawLines = raw.split(/\r?\n/);
    for (const imp of extractImportSpecifiers(raw)) {
      if (imp.spec.startsWith("bun:") || imp.spec.startsWith("node:")) continue;
      const ign = checkInlineIgnore(rawLines, imp.line - 1, "sidecar-standalone-deps", rel);
      if (ign.ignored) continue;
      if (ign.invalidReasonIssue) issues.push(ign.invalidReasonIssue);
      issues.push({
        ruleId: "sidecar-standalone-deps",
        severity: "error",
        file: rel,
        line: imp.line,
        message: `Standalone sidecar script may only import bun:* or node:* (found '${imp.spec}')`,
      });
    }
  }
  return issues;
}

function ruleTailwindV4TextVarLength(ctx: RepoLintContext): RepoLintIssue[] {
  const files = [
    ...listFiles(join(ctx.rootDir, "app/src"), (_p, n) => /\.(ts|tsx)$/.test(n)),
    ...listFiles(join(ctx.rootDir, "web/src"), (_p, n) => /\.(ts|tsx)$/.test(n)),
  ];
  return scanLinesWithPattern({
    rootDir: ctx.rootDir,
    absFiles: files,
    ruleId: "tailwind-v4-text-var-length",
    pattern: /text-\[var\(--[^)\]]*(?:font-size|text-size|-size)[^)\]]*\)\]/,
    message: (m) =>
      `Tailwind v4 treats '${m[0]}' as color unless typed with length: (use text-[length:var(...)])`,
  });
}

function ruleReactContextHmrDecline(ctx: RepoLintContext): RepoLintIssue[] {
  const issues: RepoLintIssue[] = [];
  const files = listFiles(join(ctx.rootDir, "app/src/state"), (_p, n) => /\.(ts|tsx)$/.test(n));
  for (const absPath of files) {
    const rel = relToRoot(ctx.rootDir, absPath);
    const raw = readFileSync(absPath, "utf8");
    const clean = stripLineAndBlockComments(raw);
    if (!/\bcreateContext\s*[<(]/.test(clean)) continue;
    if (clean.includes(".hot?.decline()")) continue;
    const rawLines = raw.split(/\r?\n/);
    const idx = rawLines.findIndex((l) => /\bcreateContext\s*[<(]/.test(l));
    const ign = checkInlineIgnore(rawLines, Math.max(0, idx), "react-context-hmr-decline", rel);
    if (ign.ignored) continue;
    if (ign.invalidReasonIssue) issues.push(ign.invalidReasonIssue);
    issues.push({
      ruleId: "react-context-hmr-decline",
      severity: "error",
      file: rel,
      line: idx >= 0 ? idx + 1 : 1,
      message: "React Context module in app/src/state/ must call import.meta.hot?.decline() to prevent HMR context splits",
    });
  }
  return issues;
}

function ruleSsotVersionConstant(ctx: RepoLintContext): RepoLintIssue[] {
  const files = listFiles(join(ctx.rootDir, "src"), (absPath, n) => {
    if (!n.endsWith(".ts")) return false;
    return relToRoot(ctx.rootDir, absPath) !== "src/version.ts";
  });
  return scanLinesWithPattern({
    rootDir: ctx.rootDir,
    absFiles: files,
    ruleId: "ssot-version-constant",
    pattern: /\bversion\s*:\s*["']\d+\.\d+\.\d+["']/,
    stripComments: true,
    message: (m) => `Hardcoded '${m[0]}' found; use HATO_VERSION from src/version.js`,
  });
}

function ruleProtocolRuntimeAgnostic(ctx: RepoLintContext): RepoLintIssue[] {
  const issues: RepoLintIssue[] = [];
  const files = listFiles(join(ctx.rootDir, "packages/protocol/src"), (_p, n) => n.endsWith(".ts"));
  for (const absPath of files) {
    const rel = relToRoot(ctx.rootDir, absPath);
    const raw = readFileSync(absPath, "utf8");
    const rawLines = raw.split(/\r?\n/);
    for (const imp of extractImportSpecifiers(raw)) {
      if (!imp.spec.startsWith("bun:") && !imp.spec.startsWith("node:")) continue;
      const ign = checkInlineIgnore(rawLines, imp.line - 1, "protocol-runtime-agnostic", rel);
      if (ign.ignored) continue;
      if (ign.invalidReasonIssue) issues.push(ign.invalidReasonIssue);
      issues.push({
        ruleId: "protocol-runtime-agnostic",
        severity: "error",
        file: rel,
        line: imp.line,
        message: `@hato/protocol must stay runtime-agnostic (forbidden import '${imp.spec}')`,
      });
    }
  }
  return issues;
}

function ruleFrontendBackendBoundary(ctx: RepoLintContext): RepoLintIssue[] {
  const issues: RepoLintIssue[] = [];
  const backendSrc = resolve(ctx.rootDir, "src");
  const contractsDir = resolve(ctx.rootDir, "src/contracts");
  const files = [
    ...listFiles(join(ctx.rootDir, "web/src"), (_p, n) => /\.(ts|tsx)$/.test(n)),
    ...listFiles(join(ctx.rootDir, "app/src"), (_p, n) => /\.(ts|tsx)$/.test(n)),
  ];
  for (const absPath of files) {
    const rel = relToRoot(ctx.rootDir, absPath);
    const raw = readFileSync(absPath, "utf8");
    const rawLines = raw.split(/\r?\n/);
    for (const imp of extractImportSpecifiers(raw)) {
      if (!imp.spec.startsWith(".")) continue;
      const target = resolve(dirname(absPath), imp.spec);
      const insideSrc = target === backendSrc || target.startsWith(`${backendSrc}/`);
      const insideContracts = target === contractsDir || target.startsWith(`${contractsDir}/`);
      if (insideSrc && !insideContracts) {
        const ign = checkInlineIgnore(rawLines, imp.line - 1, "frontend-backend-boundary", rel);
        if (ign.ignored) continue;
        if (ign.invalidReasonIssue) issues.push(ign.invalidReasonIssue);
        issues.push({
          ruleId: "frontend-backend-boundary",
          severity: "error",
          file: rel,
          line: imp.line,
          message: `Frontend must not import backend module '${imp.spec}' outside src/contracts/`,
        });
      }
    }
  }
  return issues;
}

function resolveRelativeTsTarget(fromFile: string, spec: string): string | null {
  const base = resolve(dirname(fromFile), spec);
  const candidates = spec.endsWith(".js")
    ? [base.slice(0, -3) + ".ts", base.slice(0, -3) + ".tsx"]
    : [base, `${base}.ts`, `${base}.tsx`, join(base, "index.ts")];
  for (const cand of candidates) {
    if (existsSync(cand) && statSync(cand).isFile()) return cand;
  }
  return null;
}

function ruleNoSrcImportCycles(ctx: RepoLintContext): RepoLintIssue[] {
  const srcDir = resolve(ctx.rootDir, "src");
  const files = listFiles(srcDir, (_p, n) => n.endsWith(".ts"));
  const fileSet = new Set(files);
  const graph = new Map<string, string[]>();
  for (const absPath of files) {
    const raw = readFileSync(absPath, "utf8");
    const deps = new Set<string>();
    for (const imp of extractImportSpecifiers(raw)) {
      if (imp.isTypeOnly || !imp.spec.startsWith(".")) continue;
      const target = resolveRelativeTsTarget(absPath, imp.spec);
      if (target && fileSet.has(target) && target !== absPath) {
        deps.add(target);
      }
    }
    graph.set(absPath, [...deps].sort());
  }

  let nextIdx = 0;
  const stack: string[] = [];
  const onStack = new Set<string>();
  const index = new Map<string, number>();
  const low = new Map<string, number>();
  const cycles: string[][] = [];

  const strongConnect = (v: string): void => {
    const vIdx = nextIdx;
    nextIdx += 1;
    index.set(v, vIdx);
    low.set(v, vIdx);
    stack.push(v);
    onStack.add(v);
    for (const w of graph.get(v) ?? []) {
      if (!index.has(w)) {
        strongConnect(w);
        low.set(v, Math.min(low.get(v) ?? vIdx, low.get(w) ?? vIdx));
      } else if (onStack.has(w)) {
        low.set(v, Math.min(low.get(v) ?? vIdx, index.get(w) ?? vIdx));
      }
    }
    if (low.get(v) === index.get(v)) {
      const comp: string[] = [];
      while (stack.length > 0) {
        const w = stack.pop()!;
        onStack.delete(w);
        comp.push(w);
        if (w === v) break;
      }
      if (comp.length > 1) {
        cycles.push(comp.map((p) => relToRoot(ctx.rootDir, p)).sort());
      }
    }
  };

  for (const v of files) {
    if (!index.has(v)) strongConnect(v);
  }
  cycles.sort((a, b) => (a[0] ?? "").localeCompare(b[0] ?? ""));
  return cycles.map((cycle) => ({
    ruleId: "no-src-import-cycles",
    severity: "error",
    file: cycle[0] ?? "src",
    line: 1,
    message: `Circular value import detected: ${cycle.join(" <-> ")}`,
  }));
}

function ruleGoModNoPatchPin(ctx: RepoLintContext): RepoLintIssue[] {
  const rel = "hatod/go.mod";
  const absPath = join(ctx.rootDir, rel);
  if (!existsSync(absPath)) return [];
  const issues: RepoLintIssue[] = [];
  const lines = readFileSync(absPath, "utf8").split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = (lines[i] ?? "").trim();
    const goMatch = /^go\s+(\d+)\.(\d+)\.(\d+)$/.exec(trimmed);
    if (goMatch && Number(goMatch[3]) > 0) {
      issues.push({
        ruleId: "go-mod-no-patch-pin",
        severity: "error",
        file: rel,
        line: i + 1,
        message: `Do not pin a non-zero Go patch version ('${trimmed}'); use 'go ${goMatch[1]}.${goMatch[2]}.0' or 'go ${goMatch[1]}.${goMatch[2]}'`,
      });
    }
    if (/^toolchain\s+go\S+/.test(trimmed)) {
      issues.push({
        ruleId: "go-mod-no-patch-pin",
        severity: "error",
        file: rel,
        line: i + 1,
        message: `Avoid pinning '${trimmed}' in hatod/go.mod`,
      });
    }
  }
  return issues;
}

function ruleGoNoScannerOnPipes(ctx: RepoLintContext): RepoLintIssue[] {
  const files = listFiles(
    join(ctx.rootDir, "hatod/internal/supervisor"),
    (_p, n) => n.endsWith(".go") && !n.endsWith("_test.go"),
  );
  return scanLinesWithPattern({
    rootDir: ctx.rootDir,
    absFiles: files,
    ruleId: "go-no-scanner-on-pipes",
    pattern: /\bbufio\.NewScanner\b/,
    stripComments: true,
    message: () => "Avoid bufio.NewScanner in supervisor; use bounded bufio.Reader/io.Read to prevent pipe deadlocks on long lines",
  });
}

function ruleNoGodFileGrowth(ctx: RepoLintContext): RepoLintIssue[] {
  const issues: RepoLintIssue[] = [];
  const baselinePath = join(ctx.rootDir, BASELINE_REL_PATH);
  let baseline: Record<string, number> = {};
  if (existsSync(baselinePath)) {
    try {
      const parsed = JSON.parse(readFileSync(baselinePath, "utf8")) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        baseline = parsed as Record<string, number>;
      }
    } catch (err) {
      return [
        {
          ruleId: "no-god-file-growth",
          severity: "error",
          file: BASELINE_REL_PATH,
          line: 1,
          message: `Failed to parse baseline JSON: ${err instanceof Error ? err.message : String(err)}`,
        },
      ];
    }
  }

  const seen = new Set<string>();
  for (const dirRel of PROD_SOURCE_DIRS) {
    const absFiles = listFiles(join(ctx.rootDir, dirRel), (absPath, name) => {
      if (!PROD_SOURCE_EXTS.has(extname(name))) return false;
      return !isTestFile(relToRoot(ctx.rootDir, absPath));
    });
    for (const absPath of absFiles) {
      const rel = relToRoot(ctx.rootDir, absPath);
      seen.add(rel);
      const lineCount = countLines(readFileSync(absPath, "utf8"));
      const ceiling = baseline[rel];
      if (ceiling !== undefined) {
        if (lineCount > ceiling) {
          issues.push({
            ruleId: "no-god-file-growth",
            severity: "error",
            file: rel,
            line: ceiling + 1,
            message: `File grew past baseline ceiling (${lineCount} > ${ceiling} lines); split responsibilities instead of expanding`,
          });
        } else if (lineCount <= DEFAULT_MAX_FILE_LINES) {
          issues.push({
            ruleId: "no-god-file-growth",
            severity: "warn",
            file: rel,
            line: 1,
            message: `File is now ${lineCount} <= ${DEFAULT_MAX_FILE_LINES} lines; remove it from ${BASELINE_REL_PATH}`,
          });
        }
      } else if (lineCount > DEFAULT_MAX_FILE_LINES) {
        issues.push({
          ruleId: "no-god-file-growth",
          severity: "error",
          file: rel,
          line: DEFAULT_MAX_FILE_LINES + 1,
          message: `File exceeds ${DEFAULT_MAX_FILE_LINES}-line limit (${lineCount} lines); split into smaller focused modules`,
        });
      }
    }
  }

  for (const rel of Object.keys(baseline).sort()) {
    if (!seen.has(rel)) {
      issues.push({
        ruleId: "no-god-file-growth",
        severity: "error",
        file: BASELINE_REL_PATH,
        line: 1,
        message: `Baseline entry '${rel}' no longer exists on disk; remove stale entry`,
      });
    }
  }
  return issues;
}

function ruleNoHardcodedLocalPaths(ctx: RepoLintContext): RepoLintIssue[] {
  const dirs = ["src", "packages", "web/src", "app/src", "hatod", "app/src-tauri/src", "docs"];
  const files: string[] = [];
  for (const dirRel of dirs) {
    files.push(
      ...listFiles(join(ctx.rootDir, dirRel), (_p, name) => DOC_AND_CODE_EXTS.has(extname(name))),
    );
  }
  const readme = join(ctx.rootDir, "README.md");
  if (existsSync(readme)) files.push(readme);
  return scanLinesWithPattern({
    rootDir: ctx.rootDir,
    absFiles: files,
    ruleId: "no-hardcoded-local-paths",
    pattern: /\/data\/Project\/|\/Users\/[A-Za-z0-9._-]+\//,
    message: (m) => `Hardcoded developer local path '${m[0]}' is forbidden in tracked files`,
  });
}

function ruleNoQueryTokenAuth(ctx: RepoLintContext): RepoLintIssue[] {
  const dirs = ["src/web-console", "src/server", "web/src", "app/src"];
  const files: string[] = [];
  for (const dirRel of dirs) {
    files.push(...listFiles(join(ctx.rootDir, dirRel), (_p, n) => /\.(ts|tsx)$/.test(n)));
  }
  return scanLinesWithPattern({
    rootDir: ctx.rootDir,
    absFiles: files,
    ruleId: "no-query-token-auth",
    pattern: /searchParams\.get\(\s*["']token["']\s*\)|[?&]token=/,
    stripComments: true,
    message: (m) =>
      `Avoid query-parameter token auth ('${m[0]}'); use HttpOnly cookies, Authorization headers, or short-lived HMAC signatures`,
  });
}

export const REPO_LINT_RULES: readonly RepoLintRule[] = [
  { id: "ci-workflow-yaml", description: "Validate GitHub Actions YAML & inline Python syntax", run: ruleCiWorkflowYaml },
  { id: "no-runtime-schema-migration", description: "Forbid ALTER TABLE migrations inside src/", run: ruleNoRuntimeSchemaMigration },
  { id: "sidecar-standalone-deps", description: "Keep standalone sidecar scripts dependency-free (bun:/node: only)", run: ruleSidecarStandaloneDeps },
  { id: "tailwind-v4-text-var-length", description: "Require text-[length:var(...)] for font-size CSS vars in Tailwind v4", run: ruleTailwindV4TextVarLength },
  { id: "react-context-hmr-decline", description: "Require import.meta.hot?.decline() on React Context modules in app/src/state/", run: ruleReactContextHmrDecline },
  { id: "ssot-version-constant", description: "Forbid hardcoded semver version literals in src/", run: ruleSsotVersionConstant },
  { id: "protocol-runtime-agnostic", description: "Forbid bun:/node: imports in packages/protocol/src/", run: ruleProtocolRuntimeAgnostic },
  { id: "frontend-backend-boundary", description: "Prevent web/app frontends from importing src/ outside src/contracts/", run: ruleFrontendBackendBoundary },
  { id: "no-src-import-cycles", description: "Forbid circular value imports across src/", run: ruleNoSrcImportCycles },
  { id: "go-mod-no-patch-pin", description: "Forbid non-zero patch/toolchain pins in hatod/go.mod", run: ruleGoModNoPatchPin },
  { id: "go-no-scanner-on-pipes", description: "Forbid bufio.NewScanner in hatod/internal/supervisor/", run: ruleGoNoScannerOnPipes },
  { id: "no-god-file-growth", description: "Enforce 800-line ceiling with ratchet baseline on production files", run: ruleNoGodFileGrowth },
  { id: "no-hardcoded-local-paths", description: "Forbid hardcoded developer local paths in tracked source/docs", run: ruleNoHardcodedLocalPaths },
  { id: "no-query-token-auth", description: "Forbid ?token= / searchParams.get('token') auth patterns", run: ruleNoQueryTokenAuth },
];

export function runRepoLint(rootDir: string, options: RepoLintOptions = {}): RepoLintResult {
  const onlySet = options.only && options.only.length > 0 ? new Set(options.only) : null;
  const selected = onlySet
    ? REPO_LINT_RULES.filter((r) => onlySet.has(r.id))
    : [...REPO_LINT_RULES];
  const issues: RepoLintIssue[] = [];
  const ctx: RepoLintContext = { rootDir: resolve(rootDir) };
  for (const rule of selected) {
    issues.push(...rule.run(ctx));
  }
  issues.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.ruleId.localeCompare(b.ruleId));
  return {
    issues,
    errorCount: issues.filter((i) => i.severity === "error").length,
    warnCount: issues.filter((i) => i.severity === "warn").length,
    rulesRun: selected.map((r) => r.id),
  };
}

function main(argv: string[]): number {
  if (argv.includes("--list")) {
    for (const r of REPO_LINT_RULES) {
      console.log(`${r.id}\t${r.description}`);
    }
    return 0;
  }
  let only: string[] | undefined;
  for (const arg of argv) {
    if (arg.startsWith("--only=")) {
      const requested = arg
        .slice("--only=".length)
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      const validIds = new Set(REPO_LINT_RULES.map((r) => r.id));
      const unknown = requested.filter((id) => !validIds.has(id));
      if (unknown.length > 0) {
        console.error(`[ERROR] Unknown repo-lint rule(s): ${unknown.join(", ")}`);
        return 2;
      }
      only = requested;
    } else if (arg === "--help" || arg === "-h") {
      console.log("Usage: bun scripts/lint-repo.ts [--list] [--only=<rule1,rule2>]");
      return 0;
    } else {
      console.error(`[ERROR] Unknown argument: ${arg}`);
      return 2;
    }
  }

  const res = runRepoLint(process.cwd(), { only });
  for (const issue of res.issues) {
    const tag = issue.severity === "error" ? "ERROR" : "WARN";
    console.log(`[${tag}] ${issue.file}:${issue.line} [${issue.ruleId}] ${issue.message}`);
  }
  console.log(
    `lint-repo: ran ${res.rulesRun.length} rules — ${res.errorCount} error(s), ${res.warnCount} warning(s)`,
  );
  return res.errorCount > 0 ? 1 : 0;
}

if (import.meta.main) {
  process.exit(main(process.argv.slice(2)));
}
