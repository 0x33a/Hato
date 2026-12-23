import type { PromptLayersSnapshot } from "@/api";

export type PromptKind = "user" | "system" | "soul" | "injected";

export const INJECTED_TOKEN = "__system_injected__";

export interface OrderedPromptItem {
  token: string;
  kind: PromptKind;
  name: string;
  path: string;
  enabled: boolean;
}

export function isTokenDisabled(token: string, disabledList: readonly string[]): boolean {
  const set = new Set(disabledList.map((d) => d.trim()).filter(Boolean));
  if (set.has(token)) return true;
  if (token.startsWith("block:")) {
    const filename = token.slice("block:".length);
    const bare = filename.endsWith(".md") ? filename.slice(0, -3) : filename;
    return set.has(`block:${bare}`) || set.has(filename) || set.has(bare);
  }
  return false;
}

export function expandLayersToItems(
  layers: PromptLayersSnapshot | undefined,
  fallbackPath: string,
): OrderedPromptItem[] {
  if (!layers) {
    return [
      {
        token: "soul",
        kind: "soul",
        name: fallbackPath.split("/").pop() || "soul.md",
        path: fallbackPath,
        enabled: true,
      },
    ];
  }

  const blockByRef = new Map<string, { name: string; path: string; content: string }>();
  for (const b of layers.blocks) {
    blockByRef.set(b.name, b);
    if (b.name.endsWith(".md")) {
      blockByRef.set(b.name.slice(0, -3), b);
    }
  }

  const explicitBlockNames = new Set<string>();
  for (const raw of layers.order) {
    const token = raw.trim();
    if (token.startsWith("block:")) {
      const ref = token.slice("block:".length).trim();
      const matched = blockByRef.get(ref) ?? blockByRef.get(`${ref}.md`);
      if (matched) explicitBlockNames.add(matched.name);
    }
  }

  const added = new Set<string>();
  const items: OrderedPromptItem[] = [];
  const soulFilename = layers.soulPath.split("/").pop() || "soul.md";
  const systemFilename = layers.systemPath.split("/").pop() || "system.md";

  const pushSystem = (enabled: boolean) => {
    if (added.has("system")) return;
    added.add("system");
    items.push({
      token: "system",
      kind: "system",
      name: systemFilename,
      path: layers.systemPath,
      enabled,
    });
  };

  const pushSoul = (enabled: boolean) => {
    if (added.has("soul")) return;
    added.add("soul");
    items.push({
      token: "soul",
      kind: "soul",
      name: soulFilename,
      path: layers.soulPath,
      enabled,
    });
  };

  const pushBlock = (b: { name: string; path: string }, forceDisabled = false) => {
    const token = `block:${b.name}`;
    if (added.has(token)) return;
    added.add(token);
    items.push({
      token,
      kind: "user",
      name: b.name,
      path: b.path,
      enabled: !forceDisabled && !isTokenDisabled(token, layers.disabled),
    });
  };

  const wildcardBlocksDisabled = layers.disabled.includes("blocks");

  for (const raw of layers.order) {
    const token = raw.trim();
    if (!token) continue;

    if (token === "blocks") {
      for (const b of layers.blocks) {
        if (b.defaultDisabled || explicitBlockNames.has(b.name)) continue;
        pushBlock(b, wildcardBlocksDisabled);
      }
      continue;
    }

    if (token.startsWith("block:")) {
      const ref = token.slice("block:".length).trim();
      const matched = blockByRef.get(ref) ?? blockByRef.get(`${ref}.md`);
      if (matched) pushBlock(matched);
      continue;
    }

    if (token === "system") {
      pushSystem(!isTokenDisabled("system", layers.disabled));
      continue;
    }

    if (token === "soul") {
      pushSoul(!isTokenDisabled("soul", layers.disabled));
    }
  }

  // Ensure items missing from custom order (e.g., disabled-by-omission or newly dropped files) remain visible
  for (const b of layers.blocks) {
    const token = `block:${b.name}`;
    if (!added.has(token)) {
      pushBlock(b, true);
    }
  }
  if (!added.has("system") && (layers.mode === "layered" || layers.systemText.trim().length > 0)) {
    pushSystem(false);
  }
  if (!added.has("soul")) {
    pushSoul(false);
  }

  return items;
}

export const KIND_BADGE: Record<PromptKind, { label: string; className: string }> = {
  user: {
    label: "用户",
    className:
      "border-sky-500/30 bg-sky-500/10 text-sky-700 dark:text-sky-300",
  },
  system: {
    label: "系统",
    className:
      "border-amber-500/30 bg-amber-500/10 text-amber-700 dark:text-amber-300",
  },
  soul: {
    label: "人设",
    className:
      "border-violet-500/30 bg-violet-500/10 text-violet-700 dark:text-violet-300",
  },
  injected: {
    label: "系统注入",
    className:
      "border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300",
  },
};

export function formatDisplayPath(rawPath: string): string {
  const normalized = rawPath.replace(/\\/g, "/");
  const markerIdx = normalized.lastIndexOf("/data/prompts/");
  if (markerIdx >= 0) return normalized.slice(markerIdx + 1);
  const promptsIdx = normalized.lastIndexOf("/prompts/");
  if (promptsIdx >= 0) return normalized.slice(promptsIdx + 1);
  return normalized;
}
