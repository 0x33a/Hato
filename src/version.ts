import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Returns true when running inside a Bun single-file compiled executable (`/$bunfs/`).
 */
export function isCompiledExecutable(moduleMetaUrl: string = import.meta.url): boolean {
  return moduleMetaUrl.includes("$bunfs") || moduleMetaUrl.includes("%24bunfs");
}

/**
 * Resolves the Hato release root directory across source (`bun src/...`) and
 * compiled binary (`bin/hato`) distributions.
 */
export function resolvePackageRoot(moduleMetaUrl: string = import.meta.url): string {
  if (isCompiledExecutable(moduleMetaUrl)) {
    const execDir = dirname(resolve(process.execPath));
    for (const candidate of [resolve(execDir, ".."), execDir]) {
      if (existsSync(resolve(candidate, "package.json"))) {
        return candidate;
      }
    }
    return resolve(execDir, "..");
  }
  return resolve(dirname(fileURLToPath(moduleMetaUrl)), "..");
}

export const DEFAULT_PACKAGE_ROOT = resolvePackageRoot(import.meta.url);

/**
 * Read Hato's version string from `package.json`.
 */
export function readPackageVersion(packageRoot: string = DEFAULT_PACKAGE_ROOT): string {
  try {
    const pkg = JSON.parse(readFileSync(resolve(packageRoot, "package.json"), "utf8")) as {
      version?: string;
    };
    return pkg.version?.trim() || "0.0.0";
  } catch {
    return "0.0.0";
  }
}

export const HATO_VERSION = readPackageVersion();
