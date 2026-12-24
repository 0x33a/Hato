import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, it } from "node:test";
import { ScopedProxyRouter } from "../src/config/proxy.js";
import { QqAdapter, containsQqMarkdownSyntax, splitQqText } from "../src/gateway/qq.js";
import { createDefaultHatoConfig } from "../src/setup/presets.js";

function hasLoneSurrogate(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < text.length ? text.charCodeAt(i + 1) : 0;
      if (next < 0xdc00 || next > 0xdfff) return true;
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

function assertAllFencesBalanced(chunk: string): void {
  const lines = chunk.split("\n");
  let open: { char: "`" | "~"; len: number } | null = null;
  for (const rawLine of lines) {
    // Strip optional blockquote prefixes when validating nested quoted code blocks.
    const line = rawLine.replace(/^(?:[ ]{0,3}>[ ]?)+/, "");
    if (!open) {
      const m = /^[ ]*(`{3,}|~{3,})([^\r\n]*)$/.exec(line);
      if (m) {
        const run = m[1]!;
        const info = m[2] ?? "";
        const ch = run[0] as "`" | "~";
        if (ch === "`" && info.includes("`")) continue;
        open = { char: ch, len: run.length };
      }
    } else {
      const m = /^[ ]*(`{3,}|~{3,})[ \t]*$/.exec(line);
      if (m && m[1]![0] === open.char && m[1]!.length >= open.len) {
        open = null;
      }
    }
  }
  assert.equal(open, null, `Unbalanced code fence in chunk:\n${chunk}`);
}

function assertValidChunks(chunks: string[], maxLen: number): void {
  for (const chunk of chunks) {
    assert.ok(chunk.length > 0, "Expected non-empty chunk");
    assert.ok(
      chunk.length <= maxLen,
      `Chunk length ${chunk.length} exceeded maxLen ${maxLen}:\n${chunk.slice(0, 200)}`,
    );
    if (maxLen >= 2) {
      assert.equal(hasLoneSurrogate(chunk), false, `Found lone UTF-16 surrogate in chunk`);
    }
  }
}

describe("splitQqText Markdown-aware chunking", () => {
  it("preserves short text verbatim and handles basic edge cases", () => {
    assert.deepEqual(splitQqText("", 2000), [""]);
    assert.deepEqual(splitQqText("hello\r\n```ts\nunclosed", 2000), ["hello\r\n```ts\nunclosed"]);

    const plain = splitQqText("a".repeat(2500), 2000);
    assert.equal(plain.length, 2);
    assert.equal(plain[0]?.length, 2000);
    assert.equal(plain[1]?.length, 500);

    // Pure whitespace over limit produces no empty chunks.
    assert.deepEqual(splitQqText("   \n\n  ".repeat(500), 100), []);
  });

  it("keeps fenced code blocks intact when they fit within maxLen", () => {
    const intro = `${"说明文字。".repeat(30)}\n\n`; // ~152 chars
    const codeBlock = [
      "```ts",
      "function add(a: number, b: number): number {",
      "  return a + b;",
      "}",
      "```",
    ].join("\n"); // ~76 chars
    const text = `${intro}${codeBlock}\n\n总结一句。`;

    const chunks = splitQqText(text, 200);
    assertValidChunks(chunks, 200);
    assert.equal(chunks.length, 2);
    assert.equal(chunks[0], intro.trim());
    assert.ok(chunks[1]!.includes(codeBlock), "Code block should remain completely intact in chunk 2");
    assertAllFencesBalanced(chunks[1]!);
  });

  it("splits oversized fenced code blocks on line boundaries with balanced reopen/close fences and preserves indentation", () => {
    const codeLines = Array.from(
      { length: 40 },
      (_, idx) => `    const line_${idx} = "value_${idx}";`,
    );
    const text = `以下是完整示例：\n\n\`\`\`typescript\n${codeLines.join("\n")}\n\`\`\`\n\n运行即可。`;

    const chunks = splitQqText(text, 300);
    assertValidChunks(chunks, 300);
    assert.ok(chunks.length >= 3);

    // Intro stays attached to first chunk instead of becoming a tiny standalone bubble.
    assert.ok(chunks[0]!.startsWith("以下是完整示例：\n\n```typescript\n"));
    assert.ok(chunks[chunks.length - 1]!.endsWith("运行即可。"));

    for (const chunk of chunks) {
      assertAllFencesBalanced(chunk);
      assert.ok(chunk.includes("```typescript\n"), `Expected language fence reopen in:\n${chunk}`);
    }

    // Verify indentation and exact line preservation across all chunks.
    const extracted = chunks
      .flatMap((c) => c.split("\n"))
      .filter((l) => l.startsWith("    const line_"));
    assert.deepEqual(extracted, codeLines);
  });

  it("supports 4-backtick outer fences wrapping 3-backtick inner fences and tilde (~~~) fences", () => {
    const innerExample = [
      "````markdown",
      "示例说明：",
      "```js",
      ...Array.from({ length: 18 }, (_, i) => `console.log("step_${i}");`),
      "```",
      "结束说明。",
      "````",
    ].join("\n");

    const mdChunks = splitQqText(innerExample, 220);
    assertValidChunks(mdChunks, 220);
    assert.ok(mdChunks.length >= 2);
    for (const chunk of mdChunks) {
      assert.ok(chunk.startsWith("````markdown\n"));
      assert.ok(chunk.endsWith("\n````"));
      assertAllFencesBalanced(chunk);
    }

    const tildeBlock = [
      "~~~python",
      ...Array.from({ length: 20 }, (_, i) => `print("\`\`\`not_a_closer_${i}\`\`\`")`),
      "~~~",
    ].join("\n");
    const tildeChunks = splitQqText(tildeBlock, 220);
    assertValidChunks(tildeChunks, 220);
    assert.ok(tildeChunks.length >= 2);
    for (const chunk of tildeChunks) {
      assert.ok(chunk.startsWith("~~~python\n"));
      assert.ok(chunk.endsWith("\n~~~"));
      assertAllFencesBalanced(chunk);
    }
  });

  it("does not misparse single-line triple-backtick inline code as an opening fence", () => {
    const text = [
      "你可以直接运行 ```bun test --timeout 20000``` 来验证结果。",
      "",
      "第二段内容。".repeat(30),
    ].join("\n");

    const chunks = splitQqText(text, 120);
    assertValidChunks(chunks, 120);
    assert.ok(chunks[0]!.includes("```bun test --timeout 20000```"));
    // Should NOT inject synthetic closing ``` fences on chunk 2.
    assert.equal(chunks[1]!.includes("```"), false);
  });

  it("splits an oversized single line inside a fenced code block cleanly with balanced fences", () => {
    const hugeJson = `{"items":[${Array.from({ length: 60 }, (_, i) => `"item_${i}"`).join(",")}]}`;
    const text = `\`\`\`json\n${hugeJson}\n\`\`\``;

    const chunks = splitQqText(text, 150);
    assertValidChunks(chunks, 150);
    assert.ok(chunks.length >= 4);
    for (const chunk of chunks) {
      assert.ok(chunk.startsWith("```json\n"));
      assert.ok(chunk.endsWith("\n```"));
      assertAllFencesBalanced(chunk);
    }
    const rebuilt = chunks
      .map((c) => c.slice("```json\n".length, c.length - "\n```".length))
      .join("");
    assert.equal(rebuilt, hugeJson);
  });

  it("keeps display math blocks intact when <= maxLen and balances $$ when oversized", () => {
    const mathSmall = "$$\n\\int_0^1 x^2 dx = \\frac{1}{3}\n$$";
    const smallDoc = `${"前面有一段说明。".repeat(15)}\n\n${mathSmall}`;
    const smallChunks = splitQqText(smallDoc, 140);
    assertValidChunks(smallChunks, 140);
    assert.ok(smallChunks.some((c) => c.includes(mathSmall)));

    const mathLarge = [
      "$$",
      ...Array.from({ length: 15 }, (_, i) => `a_{${i}} x^{${i}} + b_{${i}} y^{${i}} = c_{${i}} \\\\`),
      "$$",
    ].join("\n");
    const largeChunks = splitQqText(mathLarge, 160);
    assertValidChunks(largeChunks, 160);
    assert.ok(largeChunks.length >= 3);
    for (const chunk of largeChunks) {
      assert.ok(chunk.startsWith("$$\n"), `Expected opening $$ in:\n${chunk}`);
      assert.ok(chunk.endsWith("\n$$"), `Expected closing $$ in:\n${chunk}`);
    }
  });

  it("keeps GFM tables intact when <= maxLen and repeats headers when splitting oversized tables", () => {
    const header = "| 字段 | 类型 | 说明 |";
    const delim = "| :--- | :---: | :--- |";
    const smallTable = [
      header,
      delim,
      "| `msg_idx` | string | 当前消息引用索引 |",
      "| `ref_msg_idx` | string | 被引用消息索引 |",
    ].join("\n");

    const withIntro = `${"接口字段说明如下：".repeat(12)}\n\n${smallTable}`;
    const smallChunks = splitQqText(withIntro, 180);
    assertValidChunks(smallChunks, 180);
    assert.ok(smallChunks.some((c) => c.includes(smallTable)));

    const rows = Array.from(
      { length: 20 },
      (_, i) => `| \`field_${i}\` | \`a | b\` | 描述信息 \\| 序号 ${i} |`,
    );
    const bigTable = [header, delim, ...rows].join("\n");
    const bigChunks = splitQqText(bigTable, 260);
    assertValidChunks(bigChunks, 260);
    assert.ok(bigChunks.length >= 3);

    for (const chunk of bigChunks) {
      assert.ok(chunk.startsWith(`${header}\n${delim}\n`), `Table chunk missing header:\n${chunk}`);
    }
    const allRows = bigChunks
      .flatMap((c) => c.split("\n"))
      .filter((line) => line.startsWith("| `field_"));
    assert.deepEqual(allRows, rows);
  });

  it("preserves blockquote prefixes and nested code fences across splits", () => {
    const quoted = [
      "> 第一段引用说明，内容稍长一点。".repeat(3),
      ">",
      "> ```ts",
      ...Array.from({ length: 12 }, (_, i) => `> const q_${i} = ${i};`),
      "> ```",
      ">",
      "> 引用结尾。".repeat(4),
    ].join("\n");

    const chunks = splitQqText(quoted, 200);
    assertValidChunks(chunks, 200);
    assert.ok(chunks.length >= 2);
    for (const chunk of chunks) {
      for (const line of chunk.split("\n")) {
        assert.ok(line.startsWith(">"), `Missing blockquote prefix on line: ${line}`);
      }
      assertAllFencesBalanced(chunk);
    }
  });

  it("splits lists between items and handles indented code fences inside oversized list items", () => {
    const listText = Array.from(
      { length: 8 },
      (_, i) => `- 第 ${i + 1} 项标题\n  这是第 ${i + 1} 项的详细说明内容，用于验证多行列表项完整性。`,
    ).join("\n");

    const chunks = splitQqText(listText, 180);
    assertValidChunks(chunks, 180);
    assert.ok(chunks.length >= 2);
    for (const chunk of chunks) {
      // Every chunk starts cleanly at a list item boundary.
      assert.ok(chunk.startsWith("- 第 "), `Expected chunk to start with list item:\n${chunk}`);
    }

    const oversizedItem = [
      "- 完整执行步骤如下：",
      "  ```bash",
      ...Array.from({ length: 18 }, (_, i) => `  echo "step_${i}_output_line"`),
      "  ```",
    ].join("\n");
    const itemChunks = splitQqText(oversizedItem, 180);
    assertValidChunks(itemChunks, 180);
    assert.ok(itemChunks.length >= 3);
    for (const chunk of itemChunks) {
      assertAllFencesBalanced(chunk);
    }
  });

  it("avoids leaving orphan ATX or Setext headings at the end of a chunk", () => {
    const doc = [
      "第一节正文内容。".repeat(20), // 160 chars
      "",
      "### 第二节：关键配置",
      "",
      "这里是第二节的具体解释文字，应当和标题待在一起。",
    ].join("\n");

    const chunks = splitQqText(doc, 190);
    assertValidChunks(chunks, 190);
    assert.equal(chunks.length, 2);
    assert.equal(chunks[0]!.includes("### 第二节"), false, "Heading should not be orphaned in chunk 1");
    assert.ok(chunks[1]!.startsWith("### 第二节：关键配置\n\n这里是第二节"));

    const setextDoc = [
      "第一段内容。".repeat(25),
      "",
      "二级标题文本",
      "============",
      "",
      "标题后的正文内容。",
    ].join("\n");
    const setextChunks = splitQqText(setextDoc, 170);
    assertValidChunks(setextChunks, 170);
    assert.ok(setextChunks.some((c) => c.includes("二级标题文本\n============\n\n标题后的正文内容。")));
  });

  it("keeps inline links, images, URLs, inline code spans, and inline math intact across boundaries", () => {
    const link = "[QQ官方机器人OpenAPI文档](https://bot.q.qq.com/wiki/develop/api-v2/server-inter/message/send-receive/send.html_(v2))";
    const img = "![封面图 #208px #320px](https://cdn.example.com/images/hato_cover.png)";
    const codeSpan = "`bun test --timeout 20000 tests/qq-split.test.ts`";
    const inlineMath = "$f(x) = \\sum_{i=1}^{n} x_i^2$";

    const doc = `${"测试文本。".repeat(25)} ${link} 以及 ${img} 和 ${codeSpan} 还有 ${inlineMath} 结束。`;
    const chunks = splitQqText(doc, 160);
    assertValidChunks(chunks, 160);
    assert.ok(chunks.some((c) => c.includes(link)), "Markdown link was split");
    assert.ok(chunks.some((c) => c.includes(img)), "Markdown image was split");
    assert.ok(chunks.some((c) => c.includes(codeSpan)), "Inline code span was split");
    assert.ok(chunks.some((c) => c.includes(inlineMath)), "Inline math was split");
  });

  it("splits oversized inline code spans with balanced backtick delimiters", () => {
    const bigInline = `\`${Array.from({ length: 40 }, (_, i) => `arg_${i}=val_${i}`).join(" ")}\``;
    const chunks = splitQqText(bigInline, 120);
    assertValidChunks(chunks, 120);
    assert.ok(chunks.length >= 3);
    for (const chunk of chunks) {
      assert.ok(chunk.startsWith("`") && chunk.endsWith("`"), `Unbalanced inline code chunk: ${chunk}`);
    }

    // Valid CommonMark multi-backtick inline code containing single backticks inside (space-padded at ends).
    const multiTick = `\`\` ${Array.from({ length: 25 }, (_, i) => `cmd_\`${i}\``).join(" ")} \`\``;
    const multiChunks = splitQqText(multiTick, 90);
    assertValidChunks(multiChunks, 90);
    assert.ok(multiChunks.length >= 3);
    for (const chunk of multiChunks) {
      assert.ok(chunk.startsWith("``") && chunk.endsWith("``"), `Unbalanced multi-tick chunk: ${chunk}`);
      assert.equal(chunk.startsWith("```") || chunk.endsWith("```"), false, `Merged into triple ticks: ${chunk}`);
    }
  });

  it("keeps short inline formatting intact and balances oversized bold/strikethrough/nested spans", () => {
    // Short bold phrase crossing boundary stays intact instead of splitting.
    const shortBoldDoc = `${"普通说明文字".repeat(22)} **（重点结论请完整阅读）** 后续说明。`;
    const shortChunks = splitQqText(shortBoldDoc, 145);
    assertValidChunks(shortChunks, 145);
    assert.ok(shortChunks.some((c) => c.includes("**（重点结论请完整阅读）**")));

    // Oversized bold paragraph splits cleanly with balanced `**...**` and no trailing space before `**`.
    const bigBold = `**${Array.from({ length: 20 }, (_, i) => `第${i + 1}条非常关键的加粗提醒内容。`).join("")}**`;
    const boldChunks = splitQqText(bigBold, 120);
    assertValidChunks(boldChunks, 120);
    assert.ok(boldChunks.length >= 3);
    for (const chunk of boldChunks) {
      assert.ok(chunk.startsWith("**") && chunk.endsWith("**"), `Unbalanced bold chunk: ${chunk}`);
      assert.equal(chunk.includes("****"), false, `Empty bold markers in: ${chunk}`);
      assert.equal(/\s\*\*$/.test(chunk), false, `Whitespace before closing ** in: ${chunk}`);
      assert.equal(/^\*\*\s/.test(chunk), false, `Whitespace after opening ** in: ${chunk}`);
    }

    // Nested bold + strikethrough + link inside oversized paragraph.
    const nested = `**~~${"重点删除说明。".repeat(12)} [参考文档](https://example.com/docs/v2) ${"继续补充说明。".repeat(12)}~~**`;
    const nestedChunks = splitQqText(nested, 120);
    assertValidChunks(nestedChunks, 120);
    assert.ok(nestedChunks.some((c) => c.includes("[参考文档](https://example.com/docs/v2)")));
    for (const chunk of nestedChunks) {
      assert.ok(chunk.startsWith("**~~"), `Missing reopen **~~ in: ${chunk}`);
      assert.ok(chunk.endsWith("~~**"), `Missing close ~~** in: ${chunk}`);
    }
  });

  it("does not misparse snake_case identifiers, currency dollars, or escaped markers", () => {
    const snakeDoc = Array.from(
      { length: 25 },
      (_, i) => `field_ref_msg_idx_${i} costs $10 to $20 with \\*literal\\*`,
    ).join(" ");
    const chunks = splitQqText(snakeDoc, 150);
    assertValidChunks(chunks, 150);
    for (const chunk of chunks) {
      assert.equal(chunk.startsWith("_"), false, `False italic reopen on snake_case: ${chunk}`);
      assert.equal(chunk.endsWith("_"), false, `False italic close on snake_case: ${chunk}`);
      // Backslash escape must never be split leaving dangling trailing backslash.
      assert.equal(/(^|[^\\])\\$/.test(chunk), false, `Split across backslash escape: ${chunk}`);
    }
  });

  it("never breaks UTF-16 surrogate pairs or emoji sequences", () => {
    const emojis = "😀🎉🚀✨🔥🌟💡📦".repeat(40);
    for (const limit of [15, 16, 31, 32, 63]) {
      const chunks = splitQqText(emojis, limit);
      assertValidChunks(chunks, limit);
      assert.equal(chunks.join(""), emojis);
    }
  });

  it("handles adversarial inputs in linear time and enforces strict length bounds for tiny maxLen", () => {
    const start = Date.now();
    const adversarial = [
      "`".repeat(10_000),
      "[".repeat(10_000),
      "$".repeat(10_000),
      "*".repeat(10_000),
      "> ".repeat(30) + "deep quote",
    ].join("\n\n");
    const advChunks = splitQqText(adversarial, 500);
    const elapsedMs = Date.now() - start;
    assertValidChunks(advChunks, 500);
    assert.ok(elapsedMs < 1500, `Adversarial split took too long: ${elapsedMs}ms`);

    const complexDoc = [
      "# Title",
      "",
      "Intro with **bold**, `code`, [link](https://example.com/a_(b)), and 😀.",
      "",
      "```ts",
      "const x = 1;",
      "console.log(x);",
      "```",
      "",
      "| A | B |",
      "| --- | --- |",
      "| 1 | 2 |",
      "",
      "> Quote line",
      "> > Nested quote",
    ].join("\n");

    for (const limit of [1, 2, 5, 10, 18, 30, 60]) {
      const chunks = splitQqText(complexDoc, limit);
      assertValidChunks(chunks, limit);
      assert.ok(chunks.length >= 1);
    }
  });

  it("handles unclosed code fences, <details> blocks, multi-line bold, reference links, autolinks, and oversized table rows", () => {
    // 1. Unclosed code fence exceeding maxLen closes intermediate chunks and reopens continuations.
    const unclosedFence = `\`\`\`python\n${Array.from({ length: 25 }, (_, i) => `x_${i} = ${i}`).join("\n")}`;
    const unclosedChunks = splitQqText(unclosedFence, 120);
    assertValidChunks(unclosedChunks, 120);
    assert.ok(unclosedChunks.length >= 2);
    for (let i = 0; i < unclosedChunks.length - 1; i++) {
      assert.ok(unclosedChunks[i]!.startsWith("```python\n"));
      assert.ok(unclosedChunks[i]!.endsWith("\n```"));
    }
    assert.ok(unclosedChunks[unclosedChunks.length - 1]!.startsWith("```python\n"));

    // 2. Short <details> block stays intact; oversized <details> with code block splits fences cleanly.
    const shortDetails = "<details>\n<summary>展开详情</summary>\n\n隐藏内容。\n</details>";
    const shortDetailsDoc = `${"导语内容。".repeat(25)}\n\n${shortDetails}`;
    const shortDetailsChunks = splitQqText(shortDetailsDoc, 160);
    assertValidChunks(shortDetailsChunks, 160);
    assert.ok(shortDetailsChunks.some((c) => c.includes(shortDetails)));

    const bigDetails = [
      "<details>",
      "<summary>完整报错日志</summary>",
      "",
      "```log",
      ...Array.from({ length: 20 }, (_, i) => `ERROR [2026-12-24] stack_frame_${i} failed`),
      "```",
      "</details>",
    ].join("\n");
    const bigDetailsChunks = splitQqText(bigDetails, 240);
    assertValidChunks(bigDetailsChunks, 240);
    assert.ok(bigDetailsChunks.length >= 3);
    for (const chunk of bigDetailsChunks) {
      assertAllFencesBalanced(chunk);
    }

    // 3. Multi-line bold within a paragraph balances across soft line-break split.
    const multilineBold = `**${Array.from({ length: 12 }, (_, i) => `第${i + 1}行加粗文本内容`).join("\n")}**`;
    const mlChunks = splitQqText(multilineBold, 70);
    assertValidChunks(mlChunks, 70);
    assert.ok(mlChunks.length >= 2);
    for (const chunk of mlChunks) {
      assert.ok(chunk.startsWith("**") && chunk.endsWith("**"), `Unbalanced multiline bold:\n${chunk}`);
    }

    // 4. Reference links, nested badge links, autolinks, bare URLs stay intact.
    const refLink = "[API 规范文档][openapi-v2-spec]";
    const badgeLink = "[![CI Status](https://img.shields.io/badge/ci-pass-green)](https://github.com/0x33a/Hato)";
    const autoLink = "<https://bot.q.qq.com/wiki/develop/api-v2/>";
    const bareUrl = "https://github.com/0x33a/Hato/releases/tag/v0.1.14";
    const linkMix = `${"说明文字。".repeat(22)} ${refLink} ${badgeLink} ${autoLink} ${bareUrl} 完毕。`;
    const mixChunks = splitQqText(linkMix, 140);
    assertValidChunks(mixChunks, 140);
    assert.ok(mixChunks.some((c) => c.includes(refLink)));
    assert.ok(mixChunks.some((c) => c.includes(badgeLink)));
    assert.ok(mixChunks.some((c) => c.includes(autoLink)));
    assert.ok(mixChunks.some((c) => c.includes(bareUrl)));

    // 5. Oversized single row inside a GFM table still respects maxLen cleanly.
    const giantRowTable = [
      "| Key | Value |",
      "| --- | --- |",
      `| long_key | ${"val_".repeat(80)} |`,
      "| tail_key | ok |",
    ].join("\n");
    const rowChunks = splitQqText(giantRowTable, 120);
    assertValidChunks(rowChunks, 120);
    assert.ok(rowChunks.some((c) => c.includes("| tail_key | ok |")));
  });

  it("satisfies strict length, Unicode, and fence-balance invariants under randomized Markdown fuzzing", () => {
    const fragments = [
      "### 标题段落",
      "这是一段包含 **加粗文字**、`inline_code`、[链接](https://example.com/a_(b)) 和 😀🎉 的中文段落。",
      "**这是一段比较长的加粗描述，用来测试跨分片边界时的自动闭合与重开效果，确保每一片都是合法的 Markdown 文本。**",
      "```ts\nconst a = 1;\nconst b = 2;\nconsole.log(a + b);\n```",
      "~~~bash\necho 'hello ```world```'\nls -la\n~~~",
      "| 列1 | 列2 |\n| --- | --- |\n| `a | b` | 值1 |\n| c | 值2 |",
      "> 引用段落内容\n>\n> ```js\n> return 42;\n> ```",
      "- 列表项一\n  续行说明\n- 列表项二",
      "$$\nx^2 + y^2 = z^2\n$$",
      "---",
      "普通标识符 ref_msg_idx 与价格 $10 到 $20 元以及转义 \\*星号\\*。",
    ];

    let seed = 0x12345678;
    const nextRand = () => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return seed;
    };

    for (let trial = 0; trial < 40; trial++) {
      const count = 4 + (nextRand() % 8);
      const doc = Array.from({ length: count }, () => fragments[nextRand() % fragments.length]!).join("\n\n");
      for (const limit of [45, 90, 180, 400]) {
        const chunks = splitQqText(doc, limit);
        assertValidChunks(chunks, limit);
        for (const chunk of chunks) {
          assertAllFencesBalanced(chunk);
        }
      }
    }
  });

  it("integrates with QqAdapter.sendText so every split code-block chunk renders as valid msg_type=2 Markdown", async () => {
    const sentPayloads: Array<Record<string, unknown>> = [];
    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        if (req.url === "/app/getAppAccessToken") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ access_token: "tok_md", expires_in: 7200 }));
          return;
        }
        if (req.url === "/v2/users/owner_qq_1/messages") {
          sentPayloads.push(JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>);
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ id: `m_${sentPayloads.length}` }));
          return;
        }
        res.writeHead(404);
        res.end();
      });
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const port = (server.address() as AddressInfo).port;
    const baseUrl = `http://127.0.0.1:${port}`;

    try {
      const cfg = createDefaultHatoConfig();
      cfg.gateway.qq.base_url = baseUrl;
      cfg.owner.channels.qq.open_ids = ["owner_qq_1"];

      const adapter = new QqAdapter({
        config: cfg,
        appId: "102000001",
        clientSecret: "sec_xyz",
        proxyRouter: new ScopedProxyRouter([]),
        tokenUrl: `${baseUrl}/app/getAppAccessToken`,
        onInboundMessage: () => {},
      });

      const longCodeDoc = [
        "### 日志分析",
        "",
        "```ts",
        ...Array.from({ length: 70 }, (_, i) => `const entry_${i} = "payload_${"x".repeat(30)}_${i}";`),
        "```",
      ].join("\n");

      await adapter.sendText("owner_qq_1", longCodeDoc);

      assert.ok(sentPayloads.length >= 2);
      for (const payload of sentPayloads) {
        assert.equal(payload.msg_type, 2);
        const content = (payload.markdown as { content: string }).content;
        assert.ok(content.length <= 2000);
        assert.equal(containsQqMarkdownSyntax(content), true);
        assertAllFencesBalanced(content);
      }
    } finally {
      server.close();
    }
  });
});
