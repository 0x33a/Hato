import assert from "node:assert/strict";
import { describe, it } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import {
  ConsolePageHeader,
  ConsoleSection,
} from "@/components/console/ConsolePrimitives";

describe("ConsolePrimitives SSR smoke", () => {
  it("renders ConsolePageHeader title, description, badges, and actions", () => {
    const html = renderToStaticMarkup(
      <ConsolePageHeader
        title="模型配置"
        description="管理服务商与功能槽位"
        badges={<span>已连接</span>}
        actions={<button type="button">保存</button>}
      />,
    );
    assert.ok(html.includes("模型配置"));
    assert.ok(html.includes("管理服务商与功能槽位"));
    assert.ok(html.includes("已连接"));
    assert.ok(html.includes("保存"));
  });

  it("renders ConsoleSection title, description, actions, and children", () => {
    const html = renderToStaticMarkup(
      <ConsoleSection
        title="基础设置"
        description="调整核心参数"
        actions={<button type="button">重置</button>}
      >
        <div>section-body</div>
      </ConsoleSection>,
    );
    assert.ok(html.includes("基础设置"));
    assert.ok(html.includes("调整核心参数"));
    assert.ok(html.includes("重置"));
    assert.ok(html.includes("section-body"));
  });
});
