import { existsSync, lstatSync, readdirSync, realpathSync, rmSync, rmdirSync, unlinkSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import type { HatoRepository } from "../db/repo.js";
import { parseWorkerMandate } from "./schema.js";

const ACTIVE_TICKET_STATUSES = new Set([
  "routing",
  "pending",
  "running",
  "needs_input",
  "awaiting_confirm",
]);

/**
 * Deletes expired isolated ticket workspace directories (`workspaceExpiresAt <= nowMs`)
 * while preserving active tickets and `host_repo` / `vm_unrestricted` directories.
 */
export function cleanupExpiredWorkspaces(params: {
  repo: HatoRepository;
  workspacesDir: string;
  nowMs?: number;
  limit?: number;
}): { removedCount: number; clearedCount: number } {
  const nowMs = params.nowMs ?? Date.now();
  const root = resolve(params.workspacesDir);
  const expired = params.repo.listExpiredWorkspaceTickets(nowMs, params.limit ?? 50);
  const registeredScripts = params.repo.listScripts(500);
  const protectedTicketIds = new Set(registeredScripts.map((s) => s.ticketId));
  const protectedPaths = registeredScripts.map((s) => resolve(s.scriptPath));

  let removedCount = 0;
  let clearedCount = 0;

  for (const ticket of expired) {
    if (ACTIVE_TICKET_STATUSES.has(ticket.status)) continue;

    const mandate = parseWorkerMandate(ticket.mandateJson);
    if (mandate?.workspace_mode === "host_repo") {
      params.repo.clearTicketWorkspaceExpiry(ticket.id);
      clearedCount++;
      continue;
    }

    const candidateDir = resolve(root, ticket.id);
    if (
      protectedTicketIds.has(ticket.id) ||
      protectedPaths.some((p) => p === candidateDir || p.startsWith(candidateDir + sep))
    ) {
      continue;
    }

    if (candidateDir !== root && candidateDir.startsWith(`${root}${sep}`) && existsSync(candidateDir)) {
      rmSync(candidateDir, { recursive: true, force: true });
      removedCount++;
    }

    params.repo.clearTicketWorkspaceExpiry(ticket.id);
    clearedCount++;
  }

  return { removedCount, clearedCount };
}

function resolveProtectedStoragePaths(paths: readonly string[] | undefined): Set<string> {
  const out = new Set<string>();
  for (const raw of paths ?? []) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const abs = resolve(trimmed);
    out.add(abs);
    try {
      if (existsSync(abs)) {
        out.add(realpathSync(abs));
      }
    } catch {
      // ignore realpath failures
    }
  }
  return out;
}

/**
 * Deletes expired runtime files older than `ttlDays` under `<dataDir>/media/inbound`,
 * `<dataDir>/worker-cli/logs`, and `<dataDir>/worker-cli/activity` without following symlinks
 * or removing the root directories themselves.
 */
export function cleanupExpiredRuntimeStorage(params: {
  dataDir: string;
  ttlDays?: number;
  mediaTtlDays?: number;
  nowMs?: number;
  protectedPaths?: readonly string[];
}): { removedFiles: number; removedDirs: number; freedBytes: number } {
  const nowMs = params.nowMs ?? Date.now();
  const ttlDays =
    typeof params.ttlDays === "number" && Number.isFinite(params.ttlDays) && params.ttlDays >= 1
      ? params.ttlDays
      : 14;
  const mediaTtlDays =
    typeof params.mediaTtlDays === "number" &&
    Number.isFinite(params.mediaTtlDays) &&
    params.mediaTtlDays >= 1
      ? params.mediaTtlDays
      : ttlDays;
  const defaultCutoffMs = nowMs - ttlDays * 86_400_000;
  const mediaCutoffMs = nowMs - mediaTtlDays * 86_400_000;
  const dataRoot = resolve(params.dataDir);
  const protectedSet = resolveProtectedStoragePaths(params.protectedPaths);
  const targetRoots: Array<{ dir: string; cutoffMs: number }> = [
    { dir: resolve(dataRoot, "media", "inbound"), cutoffMs: mediaCutoffMs },
    { dir: resolve(dataRoot, "worker-cli", "logs"), cutoffMs: defaultCutoffMs },
    { dir: resolve(dataRoot, "worker-cli", "activity"), cutoffMs: defaultCutoffMs },
  ];

  let removedFiles = 0;
  let removedDirs = 0;
  let freedBytes = 0;

  const pruneDir = (dirPath: string, isRoot: boolean, cutoffMs: number): boolean => {
    let entries: string[];
    try {
      entries = readdirSync(dirPath);
    } catch {
      return false;
    }

    for (const name of entries) {
      const fullPath = join(dirPath, name);
      let stat: ReturnType<typeof lstatSync>;
      try {
        stat = lstatSync(fullPath);
      } catch {
        continue;
      }

      // lstatSync never follows symlinks, preventing traversal outside the target root.
      if (stat.isSymbolicLink()) {
        continue;
      }

      if (stat.isDirectory()) {
        const emptied = pruneDir(fullPath, false, cutoffMs);
        if (emptied) {
          try {
            if (readdirSync(fullPath).length === 0) {
              rmdirSync(fullPath);
              removedDirs += 1;
            }
          } catch {
            // ignore non-empty or permission races
          }
        }
        continue;
      }

      if (stat.isFile() && stat.mtimeMs < cutoffMs && !protectedSet.has(resolve(fullPath))) {
        try {
          unlinkSync(fullPath);
          removedFiles += 1;
          freedBytes += stat.size;
        } catch {
          // ignore deletion failures
        }
      }
    }

    if (isRoot) return false;
    try {
      return readdirSync(dirPath).length === 0;
    } catch {
      return false;
    }
  };

  for (const { dir: rootDir, cutoffMs } of targetRoots) {
    if (!existsSync(rootDir)) continue;
    try {
      if (!lstatSync(rootDir).isDirectory()) continue;
    } catch {
      continue;
    }
    pruneDir(rootDir, true, cutoffMs);
  }

  return { removedFiles, removedDirs, freedBytes };
}
