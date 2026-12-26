import { existsSync, mkdirSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DEFAULT_BUBBLE_DELIMITER, type BubbleSplitOptions } from "../bubbles.js";
import type { LayeredPromptSection } from "../prompts.js";

/** Hard per-file UTF-8 byte ceiling enforced by `agy` (rules.go:720). */
export const AGY_RULE_FILE_HARD_LIMIT_BYTES = 24_000;
/** Warning threshold for any single rule file approaching the 24,000 B hard ceiling. */
export const AGY_RULE_FILE_WARN_BYTES = 22_000;
/** Target maximum UTF-8 bytes per managed rule file (triggers automatic chunking above this). */
export const AGY_RULE_FILE_SPLIT_TARGET_BYTES = 20_000;
/** Total always-on rules token budget enforced by `agy` (`defaultRulesBudget`). */
export const AGY_TOTAL_RULES_BUDGET_TOKENS = 20_000;
/** Warning threshold for total estimated always-on rule tokens. */
export const AGY_TOTAL_RULES_WARN_TOKENS = 16_000;
/** Filename prefix isolating Hato-managed rules under `.agents/rules/`. */
export const AGY_MANAGED_RULE_PREFIX = "hato-";

export interface AgyRuleFileEntry {
  filename: string;
  content: string;
  bytes: number;
  layerKey: string;
  label: string;
}

export interface AgyWorkspaceRuleFileStat {
  relativePath: string;
  bytes: number;
  estimatedTokens: number;
}

export interface AgyWorkspaceRuleStats {
  files: AgyWorkspaceRuleFileStat[];
  maxFileBytes: number;
  totalBytes: number;
  estimatedTotalTokens: number;
}

export interface AgyRenderedWorkspaceFiles {
  agentsMdContent: string;
  ruleFiles: AgyRuleFileEntry[];
  warnings: string[];
  stats: AgyWorkspaceRuleStats;
}

export interface AgyWorkspaceSyncResult {
  agentsMdPath: string;
  ruleFilePaths: string[];
  removedRuleFiles: string[];
  warnings: string[];
  stats: AgyWorkspaceRuleStats;
}

export function estimateAgyRuleTokens(utf8Bytes: number): number {
  if (utf8Bytes <= 0) return 0;
  return Math.ceil(utf8Bytes / 4);
}

function escapeYamlDoubleQuoted(text: string): string {
  return text.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\r?\n/g, " ");
}

function buildAlwaysOnRuleFile(description: string, body: string): string {
  const safeDesc = escapeYamlDoubleQuoted(description);
  const frontmatter = [
    "---",
    "trigger: always_on",
    `description: "${safeDesc}"`,
    "---",
  ].join("\n");
  return `${frontmatter}\n\n${body.trim()}\n`;
}

function slugifyRuleLabel(label: string): string {
  const withoutMd = label.replace(/\.md$/i, "");
  const slug = withoutMd
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return slug || "layer";
}

function splitLongTextByUtf8Bytes(text: string, maxBytes: number): string[] {
  if (Buffer.byteLength(text, "utf8") <= maxBytes) {
    return [text];
  }
  const chunks: string[] = [];
  let current = "";
  let currentBytes = 0;
  for (const ch of text) {
    const chBytes = Buffer.byteLength(ch, "utf8");
    if (currentBytes + chBytes > maxBytes && current.length > 0) {
      chunks.push(current);
      current = ch;
      currentBytes = chBytes;
    } else {
      current += ch;
      currentBytes += chBytes;
    }
  }
  if (current.length > 0) {
    chunks.push(current);
  }
  return chunks;
}

function packSegmentsToChunks(
  segments: readonly string[],
  separator: string,
  maxBytes: number,
  splitOversized: (seg: string, limit: number) => string[],
): string[] {
  const sepBytes = Buffer.byteLength(separator, "utf8");
  const out: string[] = [];
  let current = "";
  let currentBytes = 0;

  for (const rawSeg of segments) {
    const seg = rawSeg.trim();
    if (!seg) continue;
    const segBytes = Buffer.byteLength(seg, "utf8");

    if (segBytes > maxBytes) {
      if (current) {
        out.push(current);
        current = "";
        currentBytes = 0;
      }
      const subChunks = splitOversized(seg, maxBytes);
      for (const sub of subChunks) {
        if (sub.trim()) out.push(sub.trim());
      }
      continue;
    }

    if (!current) {
      current = seg;
      currentBytes = segBytes;
    } else if (currentBytes + sepBytes + segBytes <= maxBytes) {
      current = `${current}${separator}${seg}`;
      currentBytes += sepBytes + segBytes;
    } else {
      out.push(current);
      current = seg;
      currentBytes = segBytes;
    }
  }

  if (current) {
    out.push(current);
  }
  return out;
}

/**
 * Splits a markdown prompt layer into chunks that each fit within `maxBodyBytes` (UTF-8),
 * preferring Markdown heading boundaries, then paragraphs, then lines, then UTF-8 characters.
 */
export function splitMarkdownByByteBudget(text: string, maxBodyBytes: number): string[] {
  const trimmed = text.trim();
  if (!trimmed) return [];
  const limit = Math.max(512, maxBodyBytes);
  if (Buffer.byteLength(trimmed, "utf8") <= limit) {
    return [trimmed];
  }

  const splitByLines = (block: string, maxB: number): string[] => {
    const lines = block.split(/\r?\n/);
    return packSegmentsToChunks(lines, "\n", maxB, (line, lineMax) =>
      splitLongTextByUtf8Bytes(line, lineMax),
    );
  };

  const splitByParagraphs = (section: string, maxB: number): string[] => {
    const paragraphs = section.split(/\n{2,}/);
    return packSegmentsToChunks(paragraphs, "\n\n", maxB, splitByLines);
  };

  // Split at Markdown headings (`# ` .. `###### `) while preserving heading lines with their bodies.
  const lines = trimmed.split(/\r?\n/);
  const headingBlocks: string[] = [];
  let buf: string[] = [];
  for (const line of lines) {
    if (/^#{1,6}\s+/.test(line) && buf.length > 0) {
      headingBlocks.push(buf.join("\n"));
      buf = [line];
    } else {
      buf.push(line);
    }
  }
  if (buf.length > 0) {
    headingBlocks.push(buf.join("\n"));
  }

  if (headingBlocks.length > 1) {
    return packSegmentsToChunks(headingBlocks, "\n\n", limit, splitByParagraphs);
  }
  return splitByParagraphs(trimmed, limit);
}

/**
 * Inspects a list of workspace rule files (including `AGENTS.md` and `.agents/rules/*.md`)
 * against `agy`'s 24,000 B per-file hard limit and 20,000-token total rules budget.
 */
export function inspectAgyWorkspaceRuleBudgets(
  entries: ReadonlyArray<{ relativePath: string; bytes: number }>,
  opts?: {
    fileWarnBytes?: number;
    fileHardLimitBytes?: number;
    totalWarnTokens?: number;
    totalBudgetTokens?: number;
  },
): { stats: AgyWorkspaceRuleStats; warnings: string[] } {
  const fileWarnBytes = opts?.fileWarnBytes ?? AGY_RULE_FILE_WARN_BYTES;
  const fileHardLimitBytes = opts?.fileHardLimitBytes ?? AGY_RULE_FILE_HARD_LIMIT_BYTES;
  const totalWarnTokens = opts?.totalWarnTokens ?? AGY_TOTAL_RULES_WARN_TOKENS;
  const totalBudgetTokens = opts?.totalBudgetTokens ?? AGY_TOTAL_RULES_BUDGET_TOKENS;

  const files: AgyWorkspaceRuleFileStat[] = [];
  let maxFileBytes = 0;
  let totalBytes = 0;
  const warnings: string[] = [];

  for (const entry of entries) {
    const bytes = Math.max(0, entry.bytes);
    const estimatedTokens = estimateAgyRuleTokens(bytes);
    files.push({
      relativePath: entry.relativePath,
      bytes,
      estimatedTokens,
    });
    totalBytes += bytes;
    if (bytes > maxFileBytes) {
      maxFileBytes = bytes;
    }

    if (bytes > fileHardLimitBytes) {
      warnings.push(
        `[规则超限告警] ${entry.relativePath} 体积 ${bytes} B 已超过 agy 单文件 ${fileHardLimitBytes} B 硬上限，将被静默截断`,
      );
    } else if (bytes >= fileWarnBytes) {
      warnings.push(
        `[规则体积告警] ${entry.relativePath} 体积 ${bytes} B 逼近 agy 单文件 ${fileHardLimitBytes} B 硬上限`,
      );
    }
  }

  const estimatedTotalTokens = estimateAgyRuleTokens(totalBytes);
  if (estimatedTotalTokens > totalBudgetTokens) {
    warnings.push(
      `[规则预算告警] 常驻规则总估算体积约 ${estimatedTotalTokens} tokens（${totalBytes} B），已超过 agy ${totalBudgetTokens} tokens 总预算，大文件可能被降级为按需指针`,
    );
  } else if (estimatedTotalTokens >= totalWarnTokens) {
    warnings.push(
      `[规则预算告警] 常驻规则总估算体积约 ${estimatedTotalTokens} tokens（${totalBytes} B），逼近 agy ${totalBudgetTokens} tokens 总预算上限`,
    );
  }

  return {
    stats: {
      files,
      maxFileBytes,
      totalBytes,
      estimatedTotalTokens,
    },
    warnings,
  };
}

export function renderAgyPersonaProtocolSection(bubbles?: BubbleSplitOptions): string {
  const token = bubbles?.delimiter.trim() || DEFAULT_BUBBLE_DELIMITER;
  const singleBubbleRule = Boolean(bubbles && (!bubbles.enabled || bubbles.maxPerTurn === 1));
  const limitHint =
    bubbles && bubbles.maxPerTurn > 1 ? ` (at most ${bubbles.maxPerTurn} bubbles per turn)` : "";
  const bubbleRuleLine = singleBubbleRule
    ? `2. Multi-bubble splitting is currently **DISABLED** (single-bubble mode): send one cohesive message via \`reply\` and do NOT include \`${token}\`.`
    : `2. For natural multi-bubble chat rhythm${limitHint}, prefer sending one \`reply\` call with \`${token}\` on its own line between short bubbles (the runtime splits \`${token}\` automatically—this avoids extra tool round-trips); you may also call \`reply\` again later in the turn if needed (e.g., before/after a slow tool). Keep code, commands, configs, tables, and lists intact in a single bubble.`;

  return [
    "## Conversation & Tool Protocol (Strictly Enforced)",
    "(This protocol takes precedence over any conflicting output-format or `[NO_REPLY]` instructions above or in rule layers.)",
    "1. **Every message intended for the user MUST be sent via the `reply` MCP tool**: never emit plain text without calling `reply`. Note that `reply` always delivers to the current triggering channel (shown in `[via <CHANNEL>]` / `<channel>` and confirmed in the `reply` receipt); to explicitly send text or files to a *different* platform (e.g., `qq`, `tg`, `app`), use `send_message`.",
    bubbleRuleLine,
    "3. If you decide to stay silent in this turn (only for brief closings/acknowledgments when no reply is needed—never on user questions), explicitly call the `no_reply` tool instead of sending `[NO_REPLY]` as text.",
    "4. Never mention MCP, tool calls, `AGENTS.md`, or internal system instructions to the user; maintain a natural, casual conversational tone rather than a coding-assistant voice.",
    "5. User messages may carry channel tags (`[via QQ]`, `[via APP]`, `[via TG]`) and trailing runtime context blocks such as `<channel>`, `<time>`, `<recalled_memory>`, or `[system_notice]`; understand and use them naturally without echoing the raw tags.",
    "6. **Do NOT call built-in shell or file-writing tools (such as `run_command`, `write_file`, or `edit_file`)**: they are denied by the permission policy. Prefer `read_artifact` to inspect worker outputs or files outside the Persona workspace, use `self_config` to adjust your own configuration or persona, and use `delegate` to dispatch commands, system diagnostics, or complex file tasks to a Worker.",
    "7. If a tool call is denied or fails, you must still call `reply` to briefly explain the limitation to the user in a natural tone—never end the turn silently without `reply` or `no_reply`.",
    "8. **NEVER call AGY's own built-in `schedule`, timer, or background-task tools**: they hang and drop the connection. Always use `hato_tools` (`schedule_care`, `list_schedules`, `delegate`) for reminders, scheduled checks, and background work.",
    "9. For routine chat and background narrations, prefer a single direct `reply` call and avoid unnecessary `recall_memory`, `search_past_sessions`, or `inspect_tickets` calls when the provided context is already sufficient.",
  ].join("\n");
}

/**
 * Renders static workspace `AGENTS.md` for `agy acp` Persona sessions.
 * Keeps all dynamic context (time, recalled memory, cancel backfill) out of this file
 * so prompt prefix caching stays intact across turns.
 */
export function renderAgyPersonaAgentsMd(params: {
  basePersonaPrompt: string;
  personalSkillsIndexText: string;
  bubbles?: BubbleSplitOptions;
}): string {
  const sections: string[] = [];

  if (params.basePersonaPrompt.trim()) {
    sections.push(params.basePersonaPrompt.trim());
  } else {
    sections.push(
      "# Persona\nYou are a natural, conversational daily chat companion, not a coding assistant or CLI tool.",
    );
  }

  if (params.personalSkillsIndexText.trim()) {
    sections.push(params.personalSkillsIndexText.trim());
  }

  sections.push(renderAgyPersonaProtocolSection(params.bubbles));

  return `${sections.join("\n\n")}\n`;
}

/**
 * Renders the multi-file AGY Persona workspace layout:
 * - `AGENTS.md`: highest-priority protocol + `<available_skills>` (~2.3 KB, never truncated).
 * - `.agents/rules/hato-XX-<layer>.md`: each active prompt layer in `[prompts].order` with
 *   `trigger: always_on` frontmatter, auto-chunked if any single layer exceeds `splitTargetBytes`
 *   (default 20,000 UTF-8 bytes) so every file stays safely below `agy`'s 24,000 B hard ceiling.
 */
export function renderAgyPersonaWorkspaceFiles(params: {
  layeredSections?: readonly LayeredPromptSection[];
  basePersonaPrompt?: string;
  personalSkillsIndexText: string;
  bubbles?: BubbleSplitOptions;
  splitTargetBytes?: number;
  exposedToolNames?: readonly string[];
}): AgyRenderedWorkspaceFiles {
  const splitTargetBytes = Math.min(
    AGY_RULE_FILE_HARD_LIMIT_BYTES - 1_000,
    Math.max(2_048, params.splitTargetBytes ?? AGY_RULE_FILE_SPLIT_TARGET_BYTES),
  );

  const normalizedSections: LayeredPromptSection[] = [];
  if (params.layeredSections && params.layeredSections.length > 0) {
    for (const sec of params.layeredSections) {
      if (sec.content.trim()) {
        normalizedSections.push({
          key: sec.key,
          label: sec.label,
          content: sec.content.trim(),
        });
      }
    }
  } else if (params.basePersonaPrompt?.trim()) {
    normalizedSections.push({
      key: "persona",
      label: "persona.md",
      content: params.basePersonaPrompt.trim(),
    });
  }

  const agentsSections: string[] = [renderAgyPersonaProtocolSection(params.bubbles)];
  if (params.personalSkillsIndexText.trim()) {
    agentsSections.push(params.personalSkillsIndexText.trim());
  }
  if (normalizedSections.length === 0) {
    agentsSections.push(
      "# Persona\nYou are a natural, conversational daily chat companion, not a coding assistant or CLI tool.",
    );
  }
  const agentsMdContent = `${agentsSections.join("\n\n")}\n`;

  const indexWidth = Math.max(2, String(normalizedSections.length).length);
  const ruleFiles: AgyRuleFileEntry[] = [];

  for (let i = 0; i < normalizedSections.length; i++) {
    const sec = normalizedSections[i]!;
    const orderPrefix = String(i + 1).padStart(indexWidth, "0");
    const slug = slugifyRuleLabel(sec.label);
    const baseDesc = `Hato persona layer: ${sec.label}`;
    const singleContent = buildAlwaysOnRuleFile(baseDesc, sec.content);
    const singleBytes = Buffer.byteLength(singleContent, "utf8");

    if (singleBytes <= splitTargetBytes) {
      ruleFiles.push({
        filename: `${AGY_MANAGED_RULE_PREFIX}${orderPrefix}-${slug}.md`,
        content: singleContent,
        bytes: singleBytes,
        layerKey: sec.key,
        label: sec.label,
      });
      continue;
    }

    // Reserve room for YAML frontmatter + part label + padding newlines.
    const worstCaseFrontmatter = buildAlwaysOnRuleFile(`${baseDesc} (part 999/999)`, "");
    const overheadBytes = Buffer.byteLength(worstCaseFrontmatter, "utf8");
    const maxBodyBytes = Math.max(512, splitTargetBytes - overheadBytes);
    const chunks = splitMarkdownByByteBudget(sec.content, maxBodyBytes);
    const partWidth = Math.max(2, String(chunks.length).length);

    for (let partIdx = 0; partIdx < chunks.length; partIdx++) {
      const partNum = String(partIdx + 1).padStart(partWidth, "0");
      const partDesc =
        chunks.length > 1
          ? `${baseDesc} (part ${partIdx + 1}/${chunks.length})`
          : baseDesc;
      const partContent = buildAlwaysOnRuleFile(partDesc, chunks[partIdx]!);
      ruleFiles.push({
        filename:
          chunks.length > 1
            ? `${AGY_MANAGED_RULE_PREFIX}${orderPrefix}-${slug}-part${partNum}.md`
            : `${AGY_MANAGED_RULE_PREFIX}${orderPrefix}-${slug}.md`,
        content: partContent,
        bytes: Buffer.byteLength(partContent, "utf8"),
        layerKey: sec.key,
        label: sec.label,
      });
    }
  }

  const finalAgentsMd =
    params.exposedToolNames && params.exposedToolNames.length > 0
      ? `${agentsMdContent.trimEnd()}\n\n## Active \`hato_tools\`\nActive \`hato_tools\` in this session: ${[...new Set(params.exposedToolNames)].sort().map((n) => `\`${n}\``).join(", ")}.\n`
      : agentsMdContent;

  const budgetCheck = inspectAgyWorkspaceRuleBudgets([
    { relativePath: "AGENTS.md", bytes: Buffer.byteLength(finalAgentsMd, "utf8") },
    ...ruleFiles.map((f) => ({
      relativePath: `.agents/rules/${f.filename}`,
      bytes: f.bytes,
    })),
  ]);

  return {
    agentsMdContent: finalAgentsMd,
    ruleFiles,
    warnings: budgetCheck.warnings,
    stats: budgetCheck.stats,
  };
}

function writeFileIfChanged(absPath: string, content: string): void {
  try {
    if (existsSync(absPath) && readFileSync(absPath, "utf8") === content) {
      return;
    }
  } catch {
    // rewrite on read failure
  }
  writeFileSync(absPath, content, "utf8");
}

/**
 * Ensures the isolated Persona workspace exists, writes `AGENTS.md` and managed
 * `.agents/rules/hato-*.md` files only when content changed, removes stale Hato-managed
 * rule files, and inspects final workspace rule sizes against `agy`'s hard limits.
 */
export function syncAgyPersonaWorkspace(params: {
  workspaceDir: string;
  agentsMdContent: string;
  ruleFiles?: readonly AgyRuleFileEntry[];
}): AgyWorkspaceSyncResult {
  mkdirSync(params.workspaceDir, { recursive: true });
  const agentsMdPath = join(params.workspaceDir, "AGENTS.md");
  writeFileIfChanged(agentsMdPath, params.agentsMdContent);

  const rulesDir = join(params.workspaceDir, ".agents", "rules");
  const ruleFilePaths: string[] = [];
  const removedRuleFiles: string[] = [];

  if (params.ruleFiles !== undefined) {
    const desiredNames = new Set(params.ruleFiles.map((f) => f.filename));
    if (params.ruleFiles.length > 0 || existsSync(rulesDir)) {
      mkdirSync(rulesDir, { recursive: true });
      for (const file of params.ruleFiles) {
        const absPath = join(rulesDir, file.filename);
        writeFileIfChanged(absPath, file.content);
        ruleFilePaths.push(absPath);
      }

      try {
        const existing = readdirSync(rulesDir, { withFileTypes: true });
        for (const entry of existing) {
          if (
            entry.isFile() &&
            entry.name.startsWith(AGY_MANAGED_RULE_PREFIX) &&
            entry.name.endsWith(".md") &&
            !desiredNames.has(entry.name)
          ) {
            const stalePath = join(rulesDir, entry.name);
            try {
              unlinkSync(stalePath);
              removedRuleFiles.push(entry.name);
            } catch {
              // ignore unlink error
            }
          }
        }
      } catch {
        // ignore readdir error
      }
    }
  }

  // Measure actual on-disk files (including any user-authored rules in `.agents/rules/*.md`)
  // so total budget warnings reflect everything `agy` loads into `<user_rules>`.
  const measuredEntries: Array<{ relativePath: string; bytes: number }> = [
    { relativePath: "AGENTS.md", bytes: Buffer.byteLength(params.agentsMdContent, "utf8") },
  ];
  if (existsSync(rulesDir)) {
    try {
      const ruleNames = readdirSync(rulesDir, { withFileTypes: true })
        .filter((e) => e.isFile() && e.name.endsWith(".md") && !e.name.startsWith("."))
        .map((e) => e.name)
        .sort((a, b) => a.localeCompare(b));
      for (const name of ruleNames) {
        try {
          const raw = readFileSync(join(rulesDir, name), "utf8");
          measuredEntries.push({
            relativePath: `.agents/rules/${name}`,
            bytes: Buffer.byteLength(raw, "utf8"),
          });
        } catch {
          // ignore unreadable rule file
        }
      }
    } catch {
      // ignore readdir error
    }
  }

  const { stats, warnings } = inspectAgyWorkspaceRuleBudgets(measuredEntries);
  return {
    agentsMdPath,
    ruleFilePaths,
    removedRuleFiles,
    warnings,
    stats,
  };
}
