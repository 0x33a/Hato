import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { runRepoLint } from "../scripts/lint-repo.js";

function withTempRepo(files: Record<string, string>, fn: (root: string) => void): void {
  const root = mkdtempSync(join(tmpdir(), "hato-lint-repo-test-"));
  try {
    for (const [rel, content] of Object.entries(files)) {
      const abs = join(root, rel);
      mkdirSync(dirname(abs), { recursive: true });
      writeFileSync(abs, content, "utf8");
    }
    fn(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("ci-workflow-yaml catches tabs, YAML errors, and inline Python IndentationError", () => {
  withTempRepo(
    {
      ".github/workflows/tab.yml": "name: Tab\non: push\njobs:\n\tbuild:\n\t\truns-on: ubuntu-latest\n",
      ".github/workflows/bad-indent.yml": [
        "name: Nightly",
        "on: push",
        "jobs:",
        "  nightly:",
        "    runs-on: ubuntu-latest",
        "    steps:",
        "      - name: Merge checksums",
        "        run: |",
        "          python3 -c '",
        "        import sys",
        "        print(sys.version)",
        "          '",
      ].join("\n"),
      ".github/workflows/bad-python.yml": [
        "name: BadPy",
        "on: push",
        "jobs:",
        "  test:",
        "    runs-on: ubuntu-latest",
        "    steps:",
        "      - name: Broken python",
        "        run: |",
        "          python3 -c '",
        "          def f():",
        "          return 1",
        "          '",
      ].join("\n"),
      ".github/workflows/bad-heredoc.yml": [
        "name: BadHeredoc",
        "on: push",
        "jobs:",
        "  test:",
        "    runs-on: ubuntu-latest",
        "    steps:",
        "      - name: Broken heredoc",
        "        run: |",
        "          python3 - <<'EOF'",
        "          if True:",
        "          print(1)",
        "          EOF",
      ].join("\n"),
    },
    (root) => {
      const res = runRepoLint(root, { only: ["ci-workflow-yaml"] });
      assert.equal(res.errorCount >= 4, true, JSON.stringify(res.issues));
      assert.ok(res.issues.some((i) => i.file === ".github/workflows/tab.yml"));
      assert.ok(res.issues.some((i) => i.file === ".github/workflows/bad-indent.yml"));
      assert.ok(res.issues.some((i) => i.file === ".github/workflows/bad-python.yml"));
      assert.ok(res.issues.some((i) => i.file === ".github/workflows/bad-heredoc.yml"));
    },
  );

  withTempRepo(
    {
      ".github/workflows/ok.yml": [
        "name: OK",
        "on: push",
        "jobs:",
        "  verify:",
        "    runs-on: ubuntu-latest",
        "    steps:",
        "      - uses: actions/checkout@v4",
        "      - name: Valid python",
        "        run: |",
        "          python3 -c '",
        "          import sys",
        "          print(sys.version)",
        "          '",
      ].join("\n"),
    },
    (root) => {
      const res = runRepoLint(root, { only: ["ci-workflow-yaml"] });
      assert.equal(res.errorCount, 0, JSON.stringify(res.issues));
    },
  );
});

test("no-runtime-schema-migration flags ALTER TABLE in src/ and ignores comments/inline-ignore", () => {
  withTempRepo(
    {
      "src/db/bad.ts": 'db.exec("ALTER TABLE raw_messages ADD COLUMN x TEXT");\n',
      "src/db/comment.ts": "// ALTER TABLE raw_messages ADD COLUMN x TEXT\n",
      "src/db/ignored.ts":
        '// hato-lint-ignore no-runtime-schema-migration: test fixture\ndb.exec("ALTER TABLE t ADD COLUMN x INT");\n',
      "src/db/empty-ignore.ts":
        '// hato-lint-ignore no-runtime-schema-migration:\ndb.exec("ALTER TABLE t ADD COLUMN x INT");\n',
    },
    (root) => {
      const res = runRepoLint(root, { only: ["no-runtime-schema-migration"] });
      const files = res.issues.map((i) => i.file);
      assert.ok(files.includes("src/db/bad.ts"));
      assert.ok(!files.includes("src/db/comment.ts"));
      assert.ok(!files.includes("src/db/ignored.ts"));
      assert.ok(res.issues.some((i) => i.file === "src/db/empty-ignore.ts" && i.message.includes("non-empty")));
    },
  );
});

test("sidecar-standalone-deps allows only bun:* and node:* imports", () => {
  withTempRepo(
    {
      "scripts/migrate-app-v1.ts": [
        'import { Database } from "bun:sqlite";',
        'import { existsSync } from "node:fs";',
        'import { something } from "drizzle-orm";',
        'const mod = await import("../src/db/schema.js");',
        "export { Database, existsSync, something, mod };",
      ].join("\n"),
    },
    (root) => {
      const res = runRepoLint(root, { only: ["sidecar-standalone-deps"] });
      assert.equal(res.errorCount, 2, JSON.stringify(res.issues));
    },
  );
});

test("tailwind-v4-text-var-length flags untyped font-size vars and accepts length: hint", () => {
  withTempRepo(
    {
      "app/src/Bad.tsx": '<div className="text-[var(--hato-chat-font-size)]">hi</div>\n',
      "app/src/Good.tsx":
        '<div className="text-[length:var(--hato-chat-font-size)] text-[var(--text)]">hi</div>\n',
    },
    (root) => {
      const res = runRepoLint(root, { only: ["tailwind-v4-text-var-length"] });
      assert.equal(res.errorCount, 1, JSON.stringify(res.issues));
      assert.equal(res.issues[0]?.file, "app/src/Bad.tsx");
    },
  );
});

test("react-context-hmr-decline requires .hot?.decline() in app/src/state/", () => {
  withTempRepo(
    {
      "app/src/state/BadCtx.tsx": "export const BadCtx = createContext<number>(0);\n",
      "app/src/state/GoodCtx.tsx":
        "export const GoodCtx = createContext<number>(0);\n(import.meta as { hot?: { decline: () => void } }).hot?.decline();\n",
    },
    (root) => {
      const res = runRepoLint(root, { only: ["react-context-hmr-decline"] });
      assert.equal(res.errorCount, 1, JSON.stringify(res.issues));
      assert.equal(res.issues[0]?.file, "app/src/state/BadCtx.tsx");
    },
  );
});

test("ssot-version-constant flags hardcoded semver in src/ except src/version.ts", () => {
  withTempRepo(
    {
      "src/version.ts": 'export const fallback = { version: "0.1.15" };\n',
      "src/mcp/bad.ts": 'const info = { name: "x", version: "0.1.15" };\nexport { info };\n',
      "src/mcp/good.ts": 'const info = { name: "x", version: HATO_VERSION };\nexport { info };\n',
    },
    (root) => {
      const res = runRepoLint(root, { only: ["ssot-version-constant"] });
      assert.equal(res.errorCount, 1, JSON.stringify(res.issues));
      assert.equal(res.issues[0]?.file, "src/mcp/bad.ts");
    },
  );
});

test("protocol-runtime-agnostic forbids bun:* and node:* in packages/protocol/src/", () => {
  withTempRepo(
    {
      "packages/protocol/src/bad.ts": 'import { randomBytes } from "node:crypto";\nexport { randomBytes };\n',
      "packages/protocol/src/good.ts": 'import { sha256 } from "@noble/hashes/sha2.js";\nexport { sha256 };\n',
    },
    (root) => {
      const res = runRepoLint(root, { only: ["protocol-runtime-agnostic"] });
      assert.equal(res.errorCount, 1, JSON.stringify(res.issues));
      assert.equal(res.issues[0]?.file, "packages/protocol/src/bad.ts");
    },
  );
});

test("frontend-backend-boundary allows src/contracts/ and rejects other src/ imports", () => {
  withTempRepo(
    {
      "web/src/ok.ts": 'import type { A } from "../../src/contracts/console-api.js";\nexport type { A };\n',
      "web/src/bad.ts": 'import { db } from "../../src/db/client.js";\nexport { db };\n',
      "app/src/bad.ts": 'import { cfg } from "../../src/config/app.js";\nexport { cfg };\n',
    },
    (root) => {
      const res = runRepoLint(root, { only: ["frontend-backend-boundary"] });
      assert.equal(res.errorCount, 2, JSON.stringify(res.issues));
      assert.deepEqual(
        res.issues.map((i) => i.file),
        ["app/src/bad.ts", "web/src/bad.ts"],
      );
    },
  );
});

test("no-src-import-cycles detects value cycles and ignores type-only imports", () => {
  withTempRepo(
    {
      "src/a.ts": 'import { b } from "./b.js";\nexport const a = () => b();\n',
      "src/b.ts": 'import { a } from "./a.js";\nexport const b = () => a();\n',
      "src/t1.ts": 'import type { T2 } from "./t2.js";\nexport type T1 = { x: T2 };\n',
      "src/t2.ts": 'import type { T1 } from "./t1.js";\nexport type T2 = { y: T1 };\n',
    },
    (root) => {
      const res = runRepoLint(root, { only: ["no-src-import-cycles"] });
      assert.equal(res.errorCount, 1, JSON.stringify(res.issues));
      assert.match(res.issues[0]?.message ?? "", /src\/a\.ts <-> src\/b\.ts/);
    },
  );
});

test("go-mod-no-patch-pin catches non-zero patch versions and toolchain pins", () => {
  withTempRepo(
    {
      "hatod/go.mod": "module example.com/hatod\n\ngo 1.26.12\ntoolchain go1.26.12\n",
    },
    (root) => {
      const res = runRepoLint(root, { only: ["go-mod-no-patch-pin"] });
      assert.equal(res.errorCount, 2, JSON.stringify(res.issues));
    },
  );

  withTempRepo(
    {
      "hatod/go.mod": "module example.com/hatod\n\ngo 1.26.0\n",
    },
    (root) => {
      const res = runRepoLint(root, { only: ["go-mod-no-patch-pin"] });
      assert.equal(res.errorCount, 0, JSON.stringify(res.issues));
    },
  );
});

test("go-no-scanner-on-pipes flags bufio.NewScanner in supervisor Go code only", () => {
  withTempRepo(
    {
      "hatod/internal/supervisor/sup.go": "package supervisor\nfunc f() { _ = bufio.NewScanner(r) }\n",
      "hatod/internal/supervisor/sup_test.go": "package supervisor\nfunc Test() { _ = bufio.NewScanner(r) }\n",
    },
    (root) => {
      const res = runRepoLint(root, { only: ["go-no-scanner-on-pipes"] });
      assert.equal(res.errorCount, 1, JSON.stringify(res.issues));
      assert.equal(res.issues[0]?.file, "hatod/internal/supervisor/sup.go");
    },
  );
});

test("no-god-file-growth enforces 800-line ceiling, baseline ratchet, warn on shrink, and stale entries", () => {
  const mkLines = (n: number) => `${Array.from({ length: n }, (_, i) => `export const v${i} = ${i};`).join("\n")}\n`;
  withTempRepo(
    {
      "scripts/lint-file-size-baseline.json": JSON.stringify({
        "src/regressed.ts": 850,
        "src/shrunk.ts": 820,
        "src/missing.ts": 900,
      }),
      "src/new-god.ts": mkLines(801),
      "src/regressed.ts": mkLines(851),
      "src/shrunk.ts": mkLines(799),
      "src/ok.ts": mkLines(800),
    },
    (root) => {
      const res = runRepoLint(root, { only: ["no-god-file-growth"] });
      assert.equal(res.errorCount, 3, JSON.stringify(res.issues));
      assert.equal(res.warnCount, 1, JSON.stringify(res.issues));
      assert.ok(res.issues.some((i) => i.file === "src/new-god.ts" && i.severity === "error"));
      assert.ok(res.issues.some((i) => i.file === "src/regressed.ts" && i.severity === "error"));
      assert.ok(res.issues.some((i) => i.file === "scripts/lint-file-size-baseline.json" && i.severity === "error"));
      assert.ok(res.issues.some((i) => i.file === "src/shrunk.ts" && i.severity === "warn"));
    },
  );
});

test("no-hardcoded-local-paths flags developer filesystem paths", () => {
  withTempRepo(
    {
      "docs/spec.md": "See /Users/alice/dev/hato/README.md\n",
      "src/ok.ts": 'export const cfgDir = "~/.hato";\n',
    },
    (root) => {
      const res = runRepoLint(root, { only: ["no-hardcoded-local-paths"] });
      assert.equal(res.errorCount, 1, JSON.stringify(res.issues));
      assert.equal(res.issues[0]?.file, "docs/spec.md");
    },
  );
});

test("no-query-token-auth flags query token parameters and ignores comments", () => {
  withTempRepo(
    {
      // biome-ignore lint/suspicious/noTemplateCurlyInString: synthetic JS source fixture
      "src/web-console/bad.ts": 'const t = url.searchParams.get("token");\nconst u = `/api/media?token=${t}`;\n',
      "src/web-console/comment.ts": "// previously used ?token=foo\n",
      "src/server/ok.ts": 'const auth = req.headers.get("authorization");\nexport { auth };\n',
    },
    (root) => {
      const res = runRepoLint(root, { only: ["no-query-token-auth"] });
      assert.equal(res.errorCount, 2, JSON.stringify(res.issues));
    },
  );
});

test("runRepoLint passes on the live repository with zero errors", () => {
  const res = runRepoLint(process.cwd());
  assert.equal(
    res.errorCount,
    0,
    `Expected 0 repo-lint errors, got:\n${res.issues.map((i) => `[${i.severity}] ${i.file}:${i.line} [${i.ruleId}] ${i.message}`).join("\n")}`,
  );
  assert.equal(res.rulesRun.length, 14);
});
