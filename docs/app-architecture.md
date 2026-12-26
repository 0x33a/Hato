# Hato App 架构与通信协议设计文档（v1.3）

> **状态**：架构与 UI/UX 均已定稿（UI/UX 详见 `docs/app-uiux.md`），可进入 Phase 0 实施  
> **修订说明（v1.3）**：在 v1.2 基础上正式合入已拍板的 4 项关键决策：  
> 1. **分域双监听（Split Listener）**：`Bun.serve` 物理隔离为 **App Listener**（默认 `127.0.0.1:3820`，仅挂载 `/`、`/api/app/v1/*`、`WSS /api/app/v1/ws`）与 **Console Listener**（默认 `127.0.0.1:3821`，仅绑可信内网/回环，挂载 `/console`、`/api/*`、`/api/app-pairing/*`、完整 `/api/health`）。  
> 2. **公网 HTTPS 与反向代理彻底解耦**：Hato 不内置、不耦合 Caddy 或任何特定反代；公网 HTTPS/WSS 由部署者自行处理（Nginx / Lucky / Caddy / Traefik / Cloudflare Tunnel / Tailscale / FRP 等），Hato 仅提供标准反代友好配置（`app_listen`、`console_listen`、`public_url`、`trusted_proxies`、25s WS 心跳）。  
> 3. **`hybrid-pqc-v1` 混合后量子双向握手**：基于 NIST FIPS 203（`ML-KEM-768`）与 FIPS 204（`ML-DSA-65`），采用 `Ed25519 + ML-DSA-65` 双向验签 + `X25519 + ML-KEM-768` 密钥封装与 `HKDF-SHA256` 派生短效会话密钥 + 配对二维码服务端混合公钥 SHA-256 指纹钉扎（TOFU + Pinning）；设备长期私钥仅占 64 字节（`32B Ed25519 seed + 32B ML-DSA-65 seed`），Tauri 端锁在 Rust 层永不进 WebView JS 内存。  
> 4. **桌面端工程收口**：v0.1 Web 与桌面端共享 IndexedDB（Dexie）本地缓存（SQLite/FTS5 留作 v0.2+ 可选升级）；v1.0 桌面端私钥通过 Rust 层独立 `0600` `vault.key` + `vault.v1.json` 认证加密文件保险箱保管（HKDF-SHA256 + Encrypt-then-MAC HMAC-SHA256 + 身份 AAD + `Zeroizing` + 原子替换，绝不暴露给 WebView JS），签名构建接入 OS Keychain / Credential Manager / Secret Service 作为后续加固项；v0.1 标配自定义标题栏、托盘与全局快捷键，Quick Ask 迷你浮窗放入 Phase 2；补充休眠唤醒假连检测（timer drift + focus ping）。  
> **历次关键修订**：v1.1 正式废弃 `"web"` 渠道并确立 App 全渠道无盲区统一时间线；v1.2 去运行时兼容改独立 Sidecar 迁移（`scripts/migrate-app-v1.ts` + `PRAGMA user_version = 2` Fail-Fast 守卫）；v1.3 物理分域双监听、反代解耦、`hybrid-pqc-v1` 混合后量子握手与桌面端工程收口。  
> **落库路径**：`docs/app-architecture.md`（配套界面规范：`docs/app-uiux.md`）  
> **适用基线**：Hato `v0.1.14+`（Bun + TypeScript + `bun:sqlite` WAL + Drizzle + React 19 + Vite 8 + Tailwind v4 + Motion）及 `hatod` 不可变版本目录体系

---

## 1. 背景、定位与已确认决策基线

当前 Hato 拥有一套运行在单端口上的 `WebConsoleServer`（`web/` SPA），将**陪伴对话、表情包、小本本**与**模型槽位、Prompt 编排、MCP/Skills、Worker CLI 探测、记忆库底层操作、实时 Traces 与原始日志**全部揉在同一个运维风格界面中。这导致日常使用体验偏重「后台管理系统」，而非专属的 Personal Agent 伴侣应用；同时也使原生客户端开发背负沉重的后台表单维护成本。

参考 Muse、Cue、Grok Bot 等 Personal Agent 应用的产品形态，本文档定义 **Hato 前后台分离架构** 与 **全平台原生客户端（Hato App）通信协议**。

### 1.1 已确认架构拍板项（SSOT）

| 维度 | 已确认决策 | 核心工程含义 |
| --- | --- | --- |
| **产品边界拆分** | **前台 Hato App（`/`）+ 后台 Hato Console（`/console`）** | App 面向日常陪伴与协作，隐藏全部工程配置与运维日志；现有 `web/` 整体迁至 `/console` 并**移除交互式聊天发送能力**（仅留只读 Traces / Trajectory / 归档会话诊断），客户端通过设置最深处入口调用系统浏览器打开内网 `/console`。 |
| **分域双监听与公网反代解耦** | **App Listener vs Console Listener 物理隔离；零反代耦合** | `Bun.serve` 起两个独立监听实例：`app_listen`（默认 `127.0.0.1:3820`，物理不含任何 Console 路由）与 `console_listen`（默认 `127.0.0.1:3821`，仅绑可信内网/回环，承载 `/console`、`/api/*`、配对与完整 `/api/health`）。公网 HTTPS/WSS 与证书续期完全交由部署者自选入口处理（Nginx / Lucky / Caddy / Traefik / Cloudflare Tunnel / Tailscale 等），Hato 仅提供 `public_url`、`trusted_proxies` 与 25s WS 心跳。 |
| **安全握手与鉴权** | **混合后量子双向握手（`hybrid-pqc-v1`）** | 抛弃长期静态 Bearer Token。配对阶段通过二维码内服务端混合公钥 SHA-256 指纹完成 TOFU + Pinning；每次 WS 建连执行 `Ed25519 + ML-DSA-65` 双向验签与 `X25519 + ML-KEM-768` 会话密钥封装（`HKDF-SHA256` 派生短效会话密钥），长期 64B 私钥种子永不出本机、永不触网（Tauri 端锁在 Rust 层）。 |
| **客户端框架** | **Tauri 2.0**（厚 React 19 前端 + 极薄 Rust 壳，共享 IndexedDB） | 一套极简 React 前端同时覆盖 **新版 Web App（`/`）+ 桌面三端（Win / macOS / Linux）+ 初期移动两端（Android / iOS）**；v0.1 Web 与桌面端共享 IndexedDB（Dexie）本地缓存，Rust 壳聚焦 64B 私钥托管、`hato-media://` 磁盘缓存、自定义标题栏、托盘、全局快捷键与原生通知；Quick Ask 迷你浮窗留至 Phase 2。 |
| **渠道模型与对话流拓扑** | **废弃 `"web"` 渠道；唯一主对话线全量呈现所有渠道信息** | 全系统收敛为 `ChannelName = "tg" \| "qq" \| "app"`（浏览器访问 `/` 与 Tauri 端共用 `"app"` 渠道，不再维护旧 `"web"` 渠道）；App 唯一主时间线完整聚合展示 **QQ / TG / App 全部渠道** 的消息、附件、贴纸、文件与实时动态，协议预留可选 `thread_id`（默认 `"main"`）以便未来扩展支线话题。 |
| **代码仓库组织** | **Monorepo 放入 Hato 主仓库** | 在主仓库新增 `app/`（前端 + `src-tauri/`）及共享契约包 `packages/protocol/`，与服务端 `src/`、控制台 `web/`、`hatod/` 同仓演进、类型强校验。 |
| **后端演进与迁移原则** | **零运行时历史兼容；跨版本变更走外部 Sidecar 迁移脚本** | 新增 `/api/app/v1/*` 与 `WSS /api/app/v1/ws`；`"app"` 取代旧 `"web"` 成为一等渠道；严格遵守 `AGENTS.md`：主程序 `src/` **不保留任何 `'web' -> 'app'` 读层映射、弃用别名或读时懒注册**，仅认现行三渠道与 `PRAGMA user_version = 2`（旧库启动 Fail-Fast 报错）；跨版本数据迁移全部由独立脚本 `scripts/migrate-app-v1.ts` 显式运行，跨 Schema 回滚依赖 `hatod` 升级前 `VACUUM INTO` 快照还原。 |

### 1.2 v1 明确非目标（Non-Goals）

- **不内置或绑定反向代理与证书管理**：Hato 不内嵌 Caddy / ACME 客户端 / DDNS，公网 HTTPS 与 TLS 终止由部署者自行负责。
- **不做多租户账号系统**：Hato 始终是单 owner（`owner.canonical_user_id`）的 Personal Agent，鉴权模型为「单主人的多设备混合后量子公私钥配对」，不引入注册/RBAC/组织架构。
- **不对媒体二进制流做应用层二次加密**：由部署者外层 TLS 负责传输保密，避免破坏浏览器 `<img>` / `<video>` 与 `Range` 播放体验；后量子算法聚焦在**端到端双向身份验签与会话密钥派生**。
- **不在客户端内嵌运维表单**：模型槽位、Prompt 层编辑、`.env` 密钥管理、Worker 权限、原始工单终端日志、远程浏览器接管和 `hatod` 升级控制全部留在内网 `/console`。
- **v1 不建自托管第三方云推送中转（APNs/FCM Relay）**：桌面端与前台移动端直接走长连 `WSS` + 系统原生通知；移动端后台静默推送作为 v2 可选插件（如自建轻 Push Relay 或 UnifiedPush）预留 `push_token` 字段。
- **v1 不做支线话题 / 多会话切换 UI**：仅保留连续主对话流（历史归档通过向上滚动分页自然回溯，无需让用户感知「压缩/新建会话」概念）。

---

## 2. 产品边界拆分：Hato App（前台）vs Hato Console（后台）

### 2.1 现有功能归属映射表

对照当前 `web/src/App.tsx` 的顶层页签，拆分后的精确边界如下：

| 现有 `web/` 模块 | 目标归属 | 在 Hato App（`/`）中的形态 | 在 Hato Console（`/console`）中的形态 |
| --- | --- | --- | --- |
| `chat`（对话） | **仅 App 主视图（Console 仅留只读诊断）** | **全渠道统一主对话流**（完整聚合展示 `app` / `qq` / `tg` 所有渠道的多气泡、流式、Markdown、图文/GIF、贴纸、文件、代码/Diff、表情包抽屉、轻量任务进度卡、轻量确认卡，带轻量来源渠道标签） | **废弃交互式聊天与 `"web"` 渠道**（移除输入框、`WebChatGateway` 与 `/api/chat/send`），仅保留只读的 **Traces / Trajectory / 统计与历史归档会话诊断视图**（`TrajectoryPanel`、`StaticsPanel`） |
| `stickers`（表情包库） | **App 内嵌抽屉 + Console 管理** | 对话输入框内的**表情包/GIF 抽屉**（一键发送、搜索、收藏/删图） | 保留完整打标状态、错误诊断、TG 贴纸包批量导入与元数据编辑 |
| `notebook`（小本本） | **App `Library` 主视图** | 画廊 + 资料墙（三视图、插画、双人图、笔记、任务产物），支持搜索、筛选、预览、保存到本机 | 保留底层索引状态（`indexStatus`）、手动 `reindex` 等维护工具 |
| 定时脚本 / 主动关怀 / 外部事件 / 后台交付 | **App `Feed` 主视图（新建）** | 汇总早报、定时提醒、后台长任务交付成果的清爽信息流（不露 cron 与原始 stdout） | 原始脚本注册表、退出码、工单详情与排错日志留在 Console |
| `overview`（概览） | **仅 Console** | 仅向 App 投影极简陪伴状态（在线 / 思考中 / 画图中 / 处理任务中） | 完整网关状态、QQ/TG 绑定、Home 配对、AGY 额度、DB 统计 |
| `memory`（记忆库） | **仅 Console** | 不暴露（由 Persona 自动润物无声回忆） | 记忆库检索、同步状态、手动同步/遗忘管理 |
| `browser`（远程浏览器） | **仅 Console** | 当 `pendingTakeover=true` 时，仅在聊天顶部浮出一条轻量提示卡「需要接管浏览器验证码 → 去处理」，点击打开内网 `/console#browser` | 完整远程浏览器画面流、人工接管与输入控制 |
| `logs`（服务日志） | **仅 Console** | 彻底隐藏 | 完整实时 SSE 日志流与过滤 |
| `models`（模型与供应商） | **仅 Console** | 彻底隐藏 | 模型槽位、Provider、上游探测、Thinking Level、成本配置 |
| `prompt`（提示词） | **仅 Console** | 彻底隐藏 | `soul.md` / `blocks/*.md` 顺序、启停与内容编辑 |
| `settings`（运行时与密钥） | **拆分** | 极简设置：连接与设备配对、主题外观、通知免打扰、桌面快捷键/托盘、缓存清理、底部隐藏入口「开发者控制台」 | 完整 `hato.toml`、`.env` 密钥、Proxy、Gateway、Worker CLI 探测、以及后续接入的 **`hatod` 更新与回滚面板** |

### 2.2 Hato App 信息架构（3 主视图 + 极简设置）

桌面端采用对标 `muse.ai` 的 **三栏伴侣工作台**（完整视觉 Token、排版与响应式细则见 `docs/app-uiux.md`）：**左侧 `58px` 极简细线图标条 + 中间无框感主画布（默认暖炭黑、青绿胶囊用户气泡、虚线选项确认气泡、底部悬浮胶囊输入框）+ 右侧 `320px` 可收起「小鸠状态与活动面板」（居中 `96px` 头像 + 实时状态 + 4 格胶囊 Tab）**。`≤ 1024px` 右栏浮层化，`< 768px` 左栏自动折叠为底部 Tab 栏。

```mermaid
flowchart LR
  subgraph Shell["Hato App Shell (Web '/' + Tauri Desktop/Mobile)"]
    Rail["左栏 (58px 极简图标条)\n对话 / 搜索(⌘K) / 小本本 / 动态 / 设置"]
    Center["中栏 (主工作画布)\n1. 对话: 全渠道主时间线 + 青绿胶囊气泡 + 虚线选项 + 悬浮胶囊输入\n2. 小本本 (Library): 画廊 / 列表 / 编辑\n3. 动态 (Feed): 早报 / 提醒 / 任务交付\n4. 设置 (Settings): 设备 / 外观 / 通知 / 缓存"]
    Panel["右栏 (320px 小鸠状态与活动面板，可收起)\n居中大头像 + 诚实实时状态\n4 格胶囊 Tab: 活动与任务 / 待确认审批 / 小本本速览 / 连接与安全"]
    DeepLink["设置底部低调入口:\n运维控制台"]
  end

  Console["Hato Console (内网 console_listen /console)\n纯运维与诊断后台（无聊天渠道）\n模型/Prompt/MCP/Worker/记忆/Traces/日志/hatod"]

  Rail --> Center
  Center <--> Panel
  Center --> DeepLink
  DeepLink -. "外部浏览器打开内网 Console 地址" .-> Console
```

#### 核心交互细节约束

1. **主对话（Chat）——全渠道统一视图**：
   - **极简浮动顶栏**：桌面端无沉重横贯底边线；左上浮动半透明胶囊 `≡ 对话`（点击弹出 `全部 / App / QQ / TG` 渠道筛选），右上仅在右栏收起时显示 `小鸠` 胶囊一键唤回。小鸠实时自然语言状态（`正在思考` / `正在回复` / 后台任务名 / `有 N 项待确认` / `待命中`）统一由右侧状态面板呈现，不展示模型名、TTFT、Token 或 TPS。
   - **全渠道聚合展示与来源角标**：
     - 唯一主时间线**默认全量显示来自 `app`、`qq`、`tg` 所有渠道的消息与事件**，绝不按渠道割裂成多个房间；
     - 对来自 `qq` 或 `tg` 的消息在居中时间戳旁展示克制的轻量来源徽标（`QQ` / `TG`），来自 `app` 的消息保持零角标；跨平台定向投递（如 `send_message` 发往 QQ/TG）可标注轻量去向提示（`→ QQ` / `→ TG`）；
     - 无论消息由 QQ、TG 还是 App 发出，其附带的图片、GIF、贴纸、文件、语音、代码/Diff 块全部可在 App 内直接预览、播放或保存到本机，并支持直接**跨渠道引用回复**；
     - 即使当前轮次是从 QQ 或 TG 发起的，在线的 Hato App 也能实时看到用户输入、思考阶段状态、流式气泡与最终回复。
   - **消息与输入渲染**：柔炭灰 AI 气泡 + 青绿全圆角胶囊用户气泡（Dark `#26645F` / Light `#2B6E68`），自然多气泡分组、流式平滑输出、Markdown（代码高亮、一键复制）、无边框大圆角（`16px`）插画（点击放大灯箱预览与保存本机）、**虚线选项确认气泡**、悬停无边框行内操作（`引用` / `复制` / `存入小本本`）。底部为悬浮单行大圆角胶囊输入框（`+` 附件、`⌘V`/拖拽直传、自适应 `消息` 文本域、Portal 表情包抽屉、圆形发送/停止钮）。
   - **任务与审批同步（右栏聚合 + 对话内闭环）**：所有渠道（`app` / `qq` / `tg`）触发的后台工单统一投影到右栏「活动与任务」Tab（按日期折叠、进行中带实时计时与 `中止`，绝不展开原始终端日志）；`ConfirmationService` 的 Tier 1 / Tier 2 审批同步亮起右栏「待确认审批」Tab 琥珀小点（支持倒计时、变更对比、`拒绝 / 允许这次`），任意渠道处理后全局实时消隐。
2. **小本本与作品（Library）**：
   - 视图模式切换：**画廊瀑布流**（图片/图文优先）与 **资料列表**（纯文本笔记与文档）。
   - 顶部统一搜索框（服务端自动融合本地分词与语义检索）+ 筛选胶囊（`全部 / 图片 / 图文 / 笔记` + 热门标签）。
   - 支持新建小记、编辑标签/正文、收藏图片到本机、或在对话中直接右键某张图片/产物「存入小本本」。
3. **动态（Feed）**：
   - 按时间倒序汇总来自**全部渠道**的清爽结果卡片（无论早报、主动关怀、外部事件或工单交付实际推送到了 `qq`、`tg` 还是 `app`，均完整投影进 Feed 并可标注渠道角标），区分类型：`早报与定时`、`提醒与关心`、`任务交付`、`系统动态`。
   - 支持标记已读、全部已读、归档、以及「在对话中继续聊这条」（点击后带引用跳转到 Chat 输入框）。

---

## 3. 总体系统架构与 Monorepo 布局

### 3.1 系统分层拓扑

```mermaid
flowchart TD
  subgraph Clients["多端客户端层"]
    WebApp["新版 Web App\n浏览器访问 /"]
    TauriDesk["Tauri 2.0 桌面端\nWin / macOS / Linux"]
    TauriMob["Tauri 2.0 移动端\nAndroid / iOS (Phase 3)"]
    ConsoleWeb["Hato Ops Console\n内网访问 /console"]
    IM["IM 渠道\nTelegram / QQ"]
  end

  subgraph Edge["外部接入与网络分域层（零反代耦合）"]
    DeployerProxy["部署者自选公网 HTTPS/WSS 入口\n(Nginx / Lucky / Caddy / Traefik / CF Tunnel / Tailscale 等)"]
    TrustedNet["可信内网 / VPN / 回环"]
  end

  subgraph Server["Hato 主服务进程 (Bun.serve 双监听实例)"]
    AppListener["App Listener (app_listen, 默认 127.0.0.1:3820)\n仅挂载 / + /api/app/v1/* + WSS /api/app/v1/ws\n物理不含任何 Console 路由"]
    ConsoleListener["Console Listener (console_listen, 默认 127.0.0.1:3821)\n挂载 /console + /api/* + /api/app-pairing/* + 完整 /api/health"]
    PQC["hybrid-pqc-v1 鉴权网关\nEd25519 + ML-DSA-65 双向验签\nX25519 + ML-KEM-768 派生短效会话密钥"]
    EventLog["AppEventHub + SQLite app_events\n单调递增 seq 广播与补齐"]
    Core["Hato Core\nTurnOrchestrator / ActorLock / PersonaRuntime\nTicketCoordinator / ConfirmationService\nStickerService / NotebookService / Schedulers"]
    DB[("bun:sqlite (WAL)\n~/.hato/hato.db (user_version=2)")]
    FS[("用户数据目录 ~/.hato/\nmedia/ stickers/ notebook/ server-identity.key")]
  end

  subgraph Supervisor["独立守护层"]
    Hatod["hatod (Go 静态二进制)\n不可变 releases/ 原子切换 + SQLite 快照回滚"]
  end

  WebApp & TauriDesk & TauriMob --> DeployerProxy
  DeployerProxy -->|"转发 HTTPS/WSS (trusted_proxies)"| AppListener
  ConsoleWeb --> TrustedNet --> ConsoleListener
  IM --> Core

  AppListener --> PQC --> EventLog
  PQC --> Core
  ConsoleListener --> Core
  Core --> EventLog
  EventLog --> DB
  Core --> DB
  Core --> FS
  Hatod -. "探测内网 ConsoleListener /api/health & 控制进程生命周期" .-> ConsoleListener
  ConsoleListener -. "可选本机 Unix Socket 代理 /v1/*" .-> Hatod
```

### 3.2 Monorepo 目录结构（Hato 主仓库）

将前端与共享契约纳入 Bun Workspaces（根 `package.json` 增加 `"workspaces": ["packages/*", "app", "web"]`），避免三端手写重复类型定义与加密编解码逻辑：

```text
Hato/                                  # 主仓库根（0x33a/Hato）
├── package.json                       # Bun workspaces + build:app / build:console / typecheck
├── docs/
│   ├── app-architecture.md            # 本文档（v1.3 架构与协议 SSOT）
│   └── app-uiux.md                    # 桌面端与响应式 UI/UX 设计规范（v1.0）
├── src/                               # Hato 后端（Bun + TS）
│   ├── server/                        # [新增/重构] 分域双监听 Bun.serve 入口与路由分发
│   │   ├── http-server.ts             # 独立创建 App Listener 与 Console Listener + trusted_proxies 中间件
│   │   ├── ws-hub.ts                  # 原生 Bun WebSocket 连接管理、心跳、设备会话表、PQC 握手状态机
│   │   ├── pqc-identity.ts            # 服务端 64B 混合身份种子加载/生成、双签名与 KEM 封装 (@noble/post-quantum)
│   │   └── app-routes/                # App 专用 HTTP 路由（物理仅挂在 App Listener）
│   │       ├── auth.ts                # 配对兑换、短效 Media Cookie、设备查询与吊销
│   │       ├── timeline.ts            # 主时间线分页、HTTP 降级发消息、停止生成、sync ack
│   │       ├── tasks.ts               # 活跃任务卡片、审批响应、任务中止
│   │       ├── media.ts               # 流式上传、安全下载、缩略图、Range/ETag
│   │       ├── library.ts             # 小本本与作品墙视图
│   │       ├── stickers.ts            # 表情包抽屉
│   │       └── feed.ts                # 动态流查询、已读/归档
│   ├── app-sync/                      # [新增] App 渠道适配器与事件日志核心
│   │   ├── event-hub.ts               # 写 app_events(seq) + 实时 WS 广播 + 断线重放
│   │   ├── app-channel.ts             # 一等渠道 "app" 实现（ChannelCapabilities & 出站投影）
│   │   ├── media-registry.ts          # 统一 opaque media_id 映射（屏蔽本地绝对路径）
│   │   ├── feed-projector.ts          # 将主动关怀/定时脚本/外部事件/工单交付投影为 Feed
│   │   └── stream-bridge.ts           # builtin text_delta + agy bubble 混合流式桥接
│   ├── web-console/                   # 现有 Console 运维路由（物理仅挂 Console Listener；移除旧 chat-routes）
│   ├── gateway/                       # tg.ts / qq.ts / turn-orchestrator.ts（退役旧 web.ts）
│   ├── db/
│   │   ├── schema.ts                  # 现行全量表定义（含新增 6 张 App 表）
│   │   ├── client.ts                  # INIT_SQL 建表 + 新库置 PRAGMA user_version = 2 + 旧库版本 Fail-Fast 守卫
│   │   └── repos/app-repo.ts          # 设备混合公钥、配对码、事件流、媒体索引、Feed 仓储
│   └── ...                            # 现有 persona / gateway / dispatch / memory / worker
├── packages/
│   ├── protocol/                      # [新增] 前后端共享协议与 hybrid-pqc-v1 规范包
│   │   ├── src/
│   │   │   ├── common.ts              # 版本号、错误码、游标分页
│   │   │   ├── pqc.ts                 # hybrid-pqc-v1 transcript 拼接、编解码、HKDF 参数与跨语言测试向量
│   │   │   ├── http.ts                # /api/app/v1/* 请求与响应类型
│   │   │   ├── ws.ts                  # WSS 上行/下行帧判别联合类型
│   │   │   └── index.ts
│   │   └── package.json
│   └── ui-kit/                        # [可选渐进抽离] 共享基础动效与主题 Token
├── app/                               # [新增] Hato App（新版 Web App + Tauri 2.0 客户端）
│   ├── package.json                   # React 19 + Vite + Tailwind v4 + Motion + Dexie + @tauri-apps/*
│   ├── vite.config.ts                 # base: '/'，兼容浏览器构建与 Tauri 构建
│   ├── src/
│   │   ├── platform/                  # 平台桥接抽象（98% 业务代码平台无关）
│   │   │   ├── types.ts               # PlatformBridge 接口（含 identity 托管签名）
│   │   │   ├── web-adapter.ts         # 浏览器实现（@noble/post-quantum / IndexedDB / Web Notification）
│   │   │   └── tauri-adapter.ts       # Tauri 2 实现（Rust 64B 私钥壳 / 共享 IndexedDB / Tray / Cache）
│   │   ├── sync/                      # WS 状态机、PQC 握手、after_seq 补齐、IndexedDB cache.ts、Outbox、唤醒检测
│   │   ├── features/
│   │   │   ├── chat/                  # 主对话流、多气泡、流式合并、任务卡、审批卡、表情抽屉
│   │   │   ├── library/               # 小本本与作品画廊
│   │   │   ├── feed/                  # 动态流
│   │   │   ├── onboarding/            # 服务器 URL + 配对码/扫码配对（含服务端指纹核验）
│   │   │   └── settings/              # 极简设置 + 深藏的内网 /console 入口
│   │   └── App.tsx
│   └── src-tauri/                     # 极薄 Rust 原生壳（Desktop + Mobile）
│       ├── Cargo.toml
│       ├── tauri.conf.json
│       ├── capabilities/              # Tauri 2.0 细粒度 ACL 权限声明
│       └── src/
│           ├── lib.rs                 # 插件初始化（移动端/桌面端共享入口）
│           ├── main.rs                # 桌面端入口
│           ├── pqc_keys.rs            # 64B 双种子保险箱、sign_handshake、kem_decapsulate
│           ├── tray.rs                # 系统托盘（连接状态 + 未读红点）与窗口唤出
│           ├── media_cache.rs         # 内容寻址磁盘缓存 + hato-media:// 协议
│           └── capture.rs             # 桌面截屏与剪贴板辅助（Phase 2）
├── web/                               # 现有 Hato Ops Console（仅调整 Vite base: '/console/'）
│   ├── vite.config.ts                 # base: '/console/'
│   └── src/                           # 保持现有面板稳定，新增「App 设备与配对」管理卡片
├── hatod/                             # 独立 Go 守护与原子更新器
└── scripts/
    ├── migrate-app-v1.ts              # [新增] 外部 Sidecar 迁移脚本（全库 web->app、app_media 回填、user_version 推进）
    └── pack-release.sh                # 同时打包 app/dist/、web/dist/ 与 scripts/migrate-app-v1.ts
```

### 3.3 HTTP / WebSocket 底座选型：分域双监听 `Bun.serve`

经代码核查，当前 `src/web-console/server.ts` 使用 `node:http` 的 `http.createServer`，无原生 WebSocket 依赖。新架构底层采用 **两个完全独立的 `Bun.serve` 监听实例**，从进程路由表层面物理杜绝公网触达后台运维接口：

| 监听实例 | 默认绑定地址（`hato.toml`） | 挂载路由 | 静态产物 | 暴露范围 |
| --- | --- | --- | --- | --- |
| **App Listener** | `app_listen = "127.0.0.1:3820"`（按需设内网 IP 供异机反代连接） | `/api/app/v1/*`、`WSS /api/app/v1/ws`、极简可选 `GET /api/health`（仅回 `{ ok: true }`，不泄版本与 Schema 指纹） | `/` 及前端路由 → `app/dist/` | 对接部署者自选的公网 HTTPS/WSS 入口 |
| **Console Listener** | `console_listen = "127.0.0.1:3821"`（按需绑可信局域网/VPN IP） | `/api/*`、`/api/app-pairing/*`、`/api/ops/hatod/*`、完整 `GET /api/health`（供 `hatod` 探测） | `/console` 及 `/console/*` → `web/dist/` | 仅限可信内网 / VPN / 回环，严禁暴露公网 |

- **零额外 WS 依赖**：原生 C++/Zig 级高性能 WS、背压、心跳与 Topic 订阅；`bun build --compile` 单二进制 100% 原生无坑；流式上传（`Request.body` ReadableStream）零缓冲。
- **渐进桥接旧路由**：Phase 0 中 Console Listener 对旧 `src/web-console/*` 路由通过轻量 `nodeCompatAdapter` 桥接，保证现有 `tests/` 全部绿色通过。
- **显式错误处理（不做隐式兼容跳转）**：`app/dist/` 为发布包强制校验产物；若本地开发尚未构建 `app/dist/index.html`，App Listener 访问 `/` 直接返回 `503` 与明确的构建指引，不静默重定向至 `/console`。
- **防路径穿越**：两套静态目录严格 `path.resolve` + 前缀校验，`/api/*` 永不回退 HTML。

### 3.4 废弃 `"web"` 渠道、确立 `"app"` 一等渠道与全渠道无盲区同步

当前 `src/config/types.ts` 定义 `ChannelName = "tg" | "qq" | "web"`，其中 `"web"` 仅是旧控制台的受限对话通道（`supportsDirectFileUpload: false`、不能收发文件、不能接收主动关怀），且 QQ/TG 的多项出站动作并未完整持久化到统一时间线。

本次架构升级明确两条硬性原则：**正式丢弃 `"web"` 渠道** + **App 完整呈现所有渠道（`app` / `qq` / `tg`）的全部信息**。

#### 1. 正式废弃 `"web"` 渠道，收敛三渠道模型

1. **渠道枚举收敛**：
   - `ChannelName = "tg" | "qq" | "app"`（正式移除 `"web"`；浏览器访问 `/` 的新版 Web App 与 Win/macOS/Linux/Android/iOS 的 Tauri 客户端全部归属 `"app"` 渠道，仅通过设备 `platform` 字段区分形态）。
   - `ProactiveChannelOption = "tg" | "qq" | "app" | "last_active"`。
   - `APP_CHANNEL_CAPABILITIES`：
     ```ts
     export const APP_CHANNEL_CAPABILITIES: ChannelCapabilities = {
       channel: "app",
       supportsInlineConfirm: true,
       supportsDirectFileUpload: true,
     };
     ```
2. **退役旧 Web 聊天通道**：
   - 正式移除 `src/gateway/web.ts`（`WebChatGateway` / `WEB_CHANNEL_CAPABILITIES`）及 `src/web-console/chat-routes.ts` 中的交互式聊天接口（`/api/chat/send`、`/api/chat/stop`、`/api/chat/media`）；
   - `/console` 不再具备发送聊天消息的能力，原 `ChatPanel` 内的 `TrajectoryPanel`、`StaticsPanel` 与归档会话只读回看收口为纯只读的 **Traces & Sessions 诊断面板**；需要聊天时一律使用 `/`（Hato App）。
   - 全量清理 `src/persona/tool-host-factory.ts`、`src/persona/tools/{delivery,media,schedule,types}.ts`、`src/persona/tool-registry.ts`、`src/main.ts`、`src/gateway/turn-orchestrator.ts` 与 `src/bootstrap/ticket-notifier.ts` 中所有 `channel === "web"` 的特殊分支与降级拒绝逻辑；`src/persona/agy/agent-profile.ts` 内的提示词标签从 `[via WEB]` 改为 `[via APP]`。
3. **彻底去兼容：主代码零 `"web"` 残留，改由外部 Sidecar 脚本显式迁移**：
   - **SQLite 历史记录不留读层兼容**：主程序 `src/` 中**严禁**保留任何 `'web' -> 'app'` 的读层归一化代码（涵盖 `AppEventHub`、`GET /api/app/v1/timeline`、`trace-repo` 统计及所有仓储层）。线上已有 `hato.db` 中所有含 `'web'` 的历史表行（共涉及 `raw_messages`、`tickets`、`script_registry`、`open_loops`、`config_audit_logs`、`owners` 6 张表及待确认 JSON 载荷）全部交由外部独立迁移脚本 `scripts/migrate-app-v1.ts` 在停服升级窗口一次性原子转换完毕，并推进 `PRAGMA user_version = 2`（完整规范见 §6.3）。
   - **外部事件入口不留弃用别名**：`POST /api/internal/events`（挂载于 Console Listener）的 `channel` 参数严格收敛为 `"tg" | "qq" | "app" | "last_active"`；若外部脚本仍传入已废弃的 `"web"`，服务端**直接返回 `400 Bad Request`**，不保留运行时弃用映射逻辑。运维可在升级前使用 `scripts/migrate-app-v1.ts --scan-scripts` 静态扫描存量脚本并一次性整改。
   - **运行时仅保留轻量版本号守卫（Fail-Fast）**：`openDatabase()` 对空库直接建表并写入 `PRAGMA user_version = 2`；对已有非空库仅做 `PRAGMA user_version === 2` 整数校验（不感知、不特判 `'web'`），发现未迁移旧库立即拒绝启动并打印迁移命令；若需回滚至旧版 `v0.1.x`，通过 `hatod` 升级前创建的 `VACUUM INTO` 快照原子恢复即可。

#### 2. 全渠道无盲区同步（消除现有 5 处跨渠道盲区）

| 缺口编号 | 现有盲区 | 本架构改造方案（保证 App 100% 可见） |
| --- | --- | --- |
| **Gap 1：QQ/TG 入站附件路径不可直出** | QQ/TG 入站图片、贴纸、文件、音频仅在 `raw_messages.attachments_json` 存本地 `localPath`，无安全鉴权 ID。 | 入站落盘时实时在 `app_media` 注册不透明 `media_id` 并写入 `attachments_json`；升级前的历史存量附件、贴纸与小本本图片统一由外部迁移脚本 `scripts/migrate-app-v1.ts` 一次性扫描回填至 `app_media`（**运行时读路径零懒注册、零写副作用**），App 端统一通过 `/api/app/v1/media/:mediaId` 或 `hato-media://` 直接预览与下载。 |
| **Gap 2：QQ/TG 出站文件/贴纸/图片未完整入库** | `tool-host-factory.ts` 的 `sendFile`、`stickers.onSend`、`sendMessage`、`artifact-delivery.ts` 的 `deliverTicketFiles` 及 `sendPhotoToUser` 发往 QQ/TG 时，只调用了适配器发送（或仅记了一条纯文本 `executed_event`），没有把实际文件/贴纸/图片作为带附件消息写入 `raw_messages`。 | **统一出站审计投影**：无论目标渠道是 `tg`、`qq` 还是 `app`，所有出站文件、贴纸、图片与跨渠道文本消息在发送成功后**一律注册 `app_media`、写入 `raw_messages`（携带真实 `attachments` 与目标 `channel`）并通过 `AppEventHub` 广播 `message.created`**。在 QQ/TG 发过的每张图、每个表情包、每个文件在 App 里全部可看、可存。 |
| **Gap 3：QQ/TG 代码/Diff `verbatim_blocks` 与提示未入库** | `ticket-notifier.ts` 中 `verbatim_blocks`（代码 / `git diff`）仅在 `!outbound` 时才写进 `raw_messages`，发到 QQ/TG 时不会落库；`turn-orchestrator.ts` 的重试提示与错误提示亦仅发 IM。 | 移除 `!outbound` 限制：无论投递到 `tg`、`qq` 还是 `app`，`verbatim_blocks` 与面向用户的关键异常提示统一写入 `raw_messages` 并广播至 App。 |
| **Gap 4：QQ/TG 进行中的回复轮次在 App 无实时态** | `turn-orchestrator.ts` 仅驱动 QQ/TG 适配器，未向在线 App 推送实时流式与活动状态。 | `TurnOrchestrator` 处理 QQ/TG 轮次时同样接入 `StreamBridge` 与 `AppEventHub`，实时推送 `turn.started`（带 `origin_channel: "qq" \| "tg"`）、`turn.status`、`turn.delta` / `turn.bubble_commit`、`turn.finished`。即便在手机 QQ 聊天，旁边开着的桌面端 App 也能实时同步看到回复生成过程。 |
| **Gap 5：跨渠道审批、工单与主动消息投影割裂** | 确认卡片、主动关怀（`ProactiveCareScheduler`）和定时脚本汇报主要围绕 IM 适配器；在 QQ/TG 发起的审批未实时同步成 App 交互卡。 | 所有渠道产生的工单状态、Tier 1/2 审批卡（`AppConfirmCard`）、主动关怀、外部事件与定时交付，一律写入 `app_events` 与 `app_feed_items`（附 `origin_channel`）；用户在任意渠道（App / QQ / TG）完成确认或回复后，其他端实时消隐更新。 |

#### 3. 三渠道消息路由与主动投递规则

- **常规对话回复（触发渠道优先 + 全渠道同步）**：
  - 从 QQ 发起的对话：回复送达 QQ，同时实时直播并持久化同步至 App；
  - 从 TG 发起的对话：回复送达 TG，同时实时直播并持久化同步至 App；
  - 从 App 发起的对话：直接实时流式回复至所有在线 App 设备（带多设备焦点抑制）。
- **主动关怀 / 外部事件 / 定时交付 / 更新通知**：
  - 在 `src/db/repos/message-repo.ts` 将原仅限 IM 的 `getLastActiveImChannel()` 扩展为支持三渠道的 `getLastActiveChannel(): ChannelName | null`（涵盖 `tg` / `qq` / `app`）；
  - `outbound-router.ts` 与 `proactive-care.ts` 根据 `proactive_channel`（`"tg" | "qq" | "app" | "last_active"`）选择主投递目标：
    - 选 `"app"` 或 `last_active === "app"`（且存在已配对活跃 App 设备）：直接投递至 App 时间线与 Feed，触发客户端原生通知；
    - 主投递目标为 `"tg"` 或 `"qq"`：送达 IM 的同时**必然写入主时间线与 `app_feed_items` 并广播 `app_events`**，保证 App 中无遗漏可见；
    - 若 TG/QQ 均未绑定或不可用，自然兜底投递至 `"app"`（不再兜底至已废弃的 `"web"`）。
- **文件、贴纸与高敏审批闭环（`"app"` 作为一等渠道）**：
  - `send_file` / `deliverTicketFiles` / `send_sticker` / `send_message` / `schedule_care` / `sensitiveFileConfirm` 全部原生支持 `channel: "app"`；发送文件或贴纸给 `"app"` 时，直接注册 `app_media`、持久化带附件消息并广播，App 端即时渲染为可预览/下载/保存本机的卡片；`sensitiveFileConfirm` 在 App 内弹出带 5 分钟倒计时的 Tier 2 确认卡片。

---

## 4. Tauri 2.0 跨平台客户端架构

### 4.1 设计原则：厚共享前端 + 极薄 Rust 壳

- **共享 React 前端（`app/src/`）**：采用 React 19、TypeScript、Vite、Tailwind v4、Motion、Lucide Icons，承担全部 UI 渲染、状态管理、WS 协议状态机、IndexedDB 本地缓存与离线 Outbox 编排。
- **平台桥接接口（`PlatformBridge`）**：所有涉及原生能力与私钥托管的调用均通过单一 TS 接口隔离，运行时通过 `Boolean(window.__TAURI_INTERNALS__)` 自动装配 `TauriPlatformAdapter` 或 `WebPlatformAdapter`。

```ts
export interface DeviceIdentityRecord {
  serverId: string;
  serverUrl: string;
  deviceId: string;
  suite: "hybrid-pqc-v1";
  serverPubkeyFp: string;       // SHA-256(server_ed25519_pk || server_mldsa65_pk)
  serverEd25519Pk: string;      // base64url
  serverMldsa65Pk: string;      // base64url
}

export interface PlatformBridge {
  readonly kind: "web" | "tauri-desktop" | "tauri-mobile";
  readonly platform: "web" | "windows" | "macos" | "linux" | "android" | "ios";

  // 1. 混合后量子设备身份与握手托管（Tauri 端 64B 私钥永不进 WebView JS 内存）
  identity: {
    getDeviceRecord(serverId: string): Promise<DeviceIdentityRecord | null>;
    generateDeviceIdentity(serverId: string): Promise<{
      ed25519Pk: string;
      mldsa65Pk: string;
      keyFingerprint: string;
    }>;
    pinServerIdentity(record: DeviceIdentityRecord): Promise<void>;
    createEphemeralKem(): Promise<{
      ephX25519Pk: string;
      ephMlkem768Ek: string;
      handle: string; // Rust 内存态临时私钥句柄（Web 端为内存映射 ID）
    }>;
    verifyServerAndDeriveSession(input: {
      serverId: string;
      kemHandle: string;
      handshakeCore: Uint8Array;
      serverEphX25519Pk: string;
      mlkem768Ct: string;
      serverSigEd25519: string;
      serverSigMldsa65: string;
    }): Promise<{
      pendingKeyHandle: string; // 内存态 session_key 句柄，永不跨 IPC 暴露明文密钥
      deviceSigEd25519: string;
      deviceSigMldsa65: string;
    }>;
    activateSession(
      serverId: string,
      pendingKeyHandle: string,
      sessionId: string,
      sessionEpoch: number,
      expiresAt: number,
    ): Promise<void>;
    refreshSessionEpoch(
      serverId: string,
      sessionId: string,
      sessionEpoch: number,
      expiresAt: number,
    ): Promise<void>;
    getEphemeralSessionToken(serverId: string): Promise<string | null>;
    clearIdentity(serverId: string): Promise<void>;
  };

  // 2. 本地结构化缓存（v0.1 Web 与 Tauri 桌面端统一共享 IndexedDB via Dexie；v0.2+ 可选升级 SQLite/FTS5）
  cache: LocalCacheStore;

  // 3. 媒体解析与离线缓存（Web: Cookie 鉴权；Tauri: Rust 鉴权下载 + hato-media:// 本地 LRU 缓存）
  media: {
    resolveMediaUrl(mediaId: string, variant?: "thumb" | "orig"): Promise<string>;
    saveToDisk(mediaId: string, suggestedFilename: string): Promise<boolean>;
    clearCache(): Promise<{ freedBytes: number }>;
  };

  // 4. 系统交互（通知、剪贴板、截屏、外链浏览器）
  system: {
    notify(payload: NativeNotificationPayload): Promise<void>;
    isWindowFocused(): Promise<boolean>;
    openExternalUrl(url: string): Promise<void>; // 打开内网 /console 等外部链接
    captureScreen?(): Promise<{ bytes: Uint8Array; mimeType: string } | null>; // Phase 2 桌面端
    setGlobalShortcut?(accelerator: string | null): Promise<void>; // 桌面端 v0.1
    setCloseToTray?(enabled: boolean): Promise<void>; // 桌面端 v0.1
  };
}
```

### 4.2 Rust 壳层能力清单（`app/src-tauri/`）

Rust 层代码量严格控制在最小必要范围（约 1,000–1,500 行），优先采用 RustCrypto 与 Tauri 2.0 官方维护插件：

| 原生能力 | 适用平台 | 插件 / 实现方案 | 关键工程约束 |
| --- | --- | --- | --- |
| **64B 后量子私钥保险箱与握手密码学** | 全平台原生 | RustCrypto（`ml-dsa`、`ml-kem`、`ed25519-dalek`、`x25519-dalek`、`hkdf`、`sha2`） | 设备长期私钥以 `32B Ed25519 seed + 32B ML-DSA-65 seed = 64B` 存储，**永不暴露给 WebView JS**；v1.0 使用单文件原子替换的认证加密保险箱（`vault.v1.json` + 独立 `0600` `vault.key`，HKDF-SHA256 派生加密/MAC 子密钥 + Encrypt-then-MAC HMAC-SHA256 + `device_id\0server_id\0device_pubkey_fp` AAD + 内存 `Zeroizing` 擦除）。签名 Release 包接入系统 Keychain / Credential Manager / Secret Service 作为后续安全加固路线图。 |
| **本地媒体缓存协议** | 全平台原生 | 自定义 `register_asynchronous_uri_scheme_protocol("hato-media", ...)` | 屏蔽平台 URL 差异（macOS/Linux `hato-media://localhost/<id>`，Windows WebView2 `http://hato-media.localhost/<id>`）；Rust 层先查本地 `sha256` 磁盘缓存（默认上限 500MB LRU），未命中则携带当前短效 `session_token`（`Authorization: Bearer`）拉取并落盘。统一返回 `Content-Type`、`Content-Length`、`Cache-Control: immutable`，并预留 `206 Partial Content` Range 支持兼容 WKWebView 音视频播放。 |
| **自定义标题栏、系统托盘与全局唤出** | 桌面三端 | macOS `titleBarStyle: "Overlay"` + Windows 自定义极简栏 + `tauri-plugin-tray` + `tauri-plugin-global-shortcut` + `tauri-plugin-window-state` | v0.1 标配：交通灯融入侧边栏、托盘图标显示连接状态与未读红点、关闭窗口默认最小化到托盘、全局快捷键（如 `Cmd+Shift+H` / `Alt+Space`）一键唤出或隐藏主窗口。**Quick Ask 迷你浮窗放入 Phase 2**，避免 v0.1 引入双 WebView 争抢 WS 连接与状态同步复杂度。 |
| **原生通知与焦点抑制** | 全平台原生 | `tauri-plugin-notification` | 窗口处于前台聚焦且用户正在看 Chat 时不弹通知；点击通知自动唤醒窗口并深链跳转至对应消息 / 审批卡片 / Feed 项；自动尊重 Hato 服务端 `quiet_hours` 与本地勿扰开关。 |
| **剪贴板与文件落盘** | 桌面优先 | `tauri-plugin-clipboard-manager` + `tauri-plugin-dialog` + `tauri-plugin-fs`（截屏命令 Phase 2） | `Cmd+V` / `Ctrl+V` 粘贴图片/文件自动走流式上传；支持直接拖拽文件进聊天窗口；支持一键将小本本插画或后台交付文件保存到本机目录。 |
| **外部浏览器打开 Console** | 全平台原生 | `tauri-plugin-opener` | 点击设置底部的「打开开发者运维控制台」时，调用系统默认浏览器访问用户配置的内网 `<console_url>/console`，绝不在 Tauri WebView 内加载高危后台面板。 |
| **客户端自动更新** | 桌面三端 | `tauri-plugin-updater`（minisign 签名校验） | 独立于服务端 `hatod`，检查 GitHub Releases 的 `latest.json` 客户端清单，支持静默下载 + 重启生效（Phase 3 接入 CI 签名流水线）。 |

> **本地结构化缓存说明（v0.1）**：Web App 与 Tauri 桌面端**统一共享 IndexedDB（Dexie）**，避免维护两套 `LocalCacheStore` 与踩 `tauri-plugin-sql` 的 JS ↔ Rust IPC 批量写入开销；冷启动加载最近 100 条消息在 WKWebView / WebView2 内通常 `< 10ms`。未来若确需本地 FTS5 全文搜索或多窗口共享存储，再在 v0.2+ 按需升级 Rust SQLite。

### 4.3 跨平台 WebView 差异与移动端适配注意点

1. **Origin 与安全协议差异**：
   - macOS / Linux Tauri WebView 发送 `Origin: tauri://localhost`；
   - Windows WebView2 / Android 发送 `Origin: http://tauri.localhost` 或 `https://tauri.localhost`；
   - 服务端 `/api/app/v1/*` CORS/Origin 白名单必须显式兼容上述 Origin（见 §5.4）。
2. **笔记本休眠唤醒假连检测（半开 TCP）**：
   - 笔记本合盖休眠再唤醒后，WebView 的 WebSocket 常停留在半开假在线状态；
   - 前端结合 **定时器漂移检测（timer drift）+ 窗口 `focus` / `visibilitychange` 事件**，唤醒后立即发射 `ping`，**3 秒内未收到 `pong` 即主动断开重连** 并携带 `after_seq` 增量补齐。
3. **移动端（Android / iOS，Phase 3）约束**：
   - iOS ATS 与 Android 9+ 默认禁止明文 HTTP/WS，生产环境移动客户端**必须通过 HTTPS / WSS** 连接；仅在 Debug 构建开放局域网明文连接。
   - 必须处理安全区（`env(safe-area-inset-top/bottom)`）与软键盘弹起时的可视视口（`visualViewport` API / `interactive-widget=resizes-content`），确保聊天输入框与滚动锚定在 iOS WKWebView 与 Android WebView 上均不跳动。
   - Linux WebKitGTK 下合理使用硬件加速并限制大量动效 GIF 同屏解码（表情包抽屉使用虚拟列表 + 视口外暂停或懒加载）。
4. **Tauri 2.0 Capability 最小权限声明**：
   - 在 `app/src-tauri/capabilities/` 中按平台拆分为 `desktop.json` 与 `mobile.json`，仅授予应用所需插件权限，禁止将任意 Shell 执行权限暴露给前端 WebView。

---

## 5. 安全模型、`hybrid-pqc-v1` 握手与部署边界

### 5.1 物理分域与权限彻底隔离

本架构采取**物理端口分域 + 密码学鉴权分离**双重红线：

| 维度 | Hato Console（`console_listen`） | Hato App（`app_listen`） |
| --- | --- | --- |
| **网络可达范围** | 仅可信内网 / VPN / `127.0.0.1` | 可对接部署者自选的公网 HTTPS/WSS 入口 |
| **可访问路由** | `/console`、`/api/*`、`/api/app-pairing/*`、`/api/ops/hatod/*`、完整 `/api/health` | 仅 `/`、`/api/app/v1/*`、`WSS /api/app/v1/ws`、可选极简 `/api/health` |
| **鉴权凭据** | Console Master Token（`.env` `web.console.auth_token_env`） | **`hybrid-pqc-v1` 设备混合公钥**（`Ed25519 + ML-DSA-65`）+ 握手派生的短效 `session_token` |
| **泄露影响半径** | 高危全权（因此严禁挂公网） | 仅能访问日常前台 App 能力，**物理上不存在任何运维/配置/日志/`.env` 路由**；可在 Console 或其他已配对设备上秒级单设备吊销并即时踢断 WS |

### 5.2 首次配对与 `hybrid-pqc-v1` 混合后量子双向握手

选用 **NIST 正式标准（FIPS 203 / 204）+ 经典算法混合（Hybrid）**：任何一边被攻破，另一边仍提供安全兜底。

| 保护目标 | 选用算法组合 | 执行位置 | 说明 |
| --- | --- | --- | --- |
| **双向身份认证（防假服/防冒充/抗量子伪造）** | **`Ed25519 + ML-DSA-65`**（FIPS 204） | WS 应用层握手 & 配对回执 | 双方各自持有混合签名密钥对，**两个签名必须同时验过（fail-closed）**才放行。 |
| **抗量子会话密钥绑定（v1 认证与令牌防伪）** | **`X25519 + ML-KEM-768`**（FIPS 203）→ `HKDF-SHA256` | WS 应用层握手 | v1 中派生密钥用于绑定 `session_token` 与握手防篡改（**HTTP/WS 业务负载机密性在 v1 仍依赖外层 TLS**，建议反代启用 TLS 1.3 `X25519MLKEM768` 防 HNDL 窃听；应用层 AEAD 帧加密预留 `hybrid-pqc-v2`）。 |

- **零 C/C++ 编译依赖**：
  - **Bun 服务端 & Web App**：`@noble/post-quantum`（纯 TS FIPS 203 `ml_kem768` + FIPS 204 `ml_dsa65`）+ `@noble/curves`（`ed25519` / `x25519`），`bun build --compile` 无痛单二进制打包。
  - **Tauri Rust 壳**：RustCrypto 官方 crate（`ml-dsa`、`ml-kem`、`ed25519-dalek`、`x25519-dalek`、`hkdf`、`sha2`）。
  - **跨语言互通测试向量**：`packages/protocol/src/pqc.ts` 固化一组固定种子与 transcript 测试向量，Phase 0 强制验证 Bun 与 Rust 两端生成的公钥、密文、双签名与派生密钥逐字节一致。
- **服务端身份私钥**：存放于 `<hatoHome>/server-identity.key`（权限 `0600`，64 字节：`32B Ed25519 seed || 32B ML-DSA-65 seed`），首次启动自动生成，严禁入库或提交 Git。

#### ① 首次配对流程（TOFU + 服务端混合公钥指纹钉扎）

因 `ML-DSA-65` 公钥约 1.95 KB，不直接塞进二维码，采用**指纹钉扎**：

```mermaid
sequenceDiagram
  autonumber
  actor Owner as 主人
  participant Console as Hato Console (内网) 或 CLI (hato pair)
  participant Server as Hato Server
  participant App as Hato App (Web / Desktop / Mobile)

  Owner->>Console: 点击「配对新设备」或执行 hato pair
  Console->>Server: POST /api/app-pairing/codes (Console Listener, Master Token)
  Server-->>Console: 返回 8 位一次性配对码 (5分钟有效) + 短二维码 URI<br/>hato://pair?v=2&s=<public_url>&c=K7M9P2XQ&fp=<server_pubkey_fp>
  Owner->>App: 扫码或粘贴地址/配对码/指纹
  App->>App: 生成设备 64B 混合种子 -> (device_ed25519_pk, device_mldsa65_pk)
  App->>Server: POST /api/app/v1/auth/pair (App Listener, 5次/分钟/IP 限流)
  Note over Server: 常量时间校验 SHA-256(code) + 原子单次消费<br/>对 length-prefixed ("hato-pair-v1" || code_hash || device_id || device_key_fp || server_id || paired_at) 双签名
  Server-->>App: 201 Created (device_id, server_id, paired_at, server_ed25519_pk, server_mldsa65_pk, pairing_sig_*)
  App->>App: 校验 SHA-256(server_ed25519_pk || server_mldsa65_pk) === qr.fp<br/>同时用 paired_at 与 device_id 验证双签名通过后永久钉死服务端公钥
  Server--)Owner: 主动安全告警 (QQ/TG + 已在线 App): 新设备已配对 (名称/平台/IP)
```

- **配对码规格**：8 位易读 Crockford Base32（去除 `0/O/1/I/L`，如 `K7M9-P2XQ`），服务端仅存 `SHA-256(code)`，TTL 默认 5 分钟，单次消费即失效，连续失败 5 次触发 IP 冷却与审计告警。
- **本机回环便捷模式**：仅当 App Listener 绑定在 `127.0.0.1` 且配置显式允许无配对本地开发（默认关闭）时，允许快速创建开发期会话；公网或绑定非回环地址时**强制配对**。

#### ② 日常 WS 建连握手（1.5 RTT 双向挑战-响应）

```mermaid
sequenceDiagram
  participant App as Hato App (持有设备私钥 + 钉死的服务端公钥)
  participant Srv as Hato Server (持有服务端私钥 + 库中设备公钥)

  Note over App,Srv: 0. 传输层连接建立 (HTTPS/WSS, 无 URL token)
  App->>Srv: auth.hello { suite: "hybrid-pqc-v1", protocol_version: 1, device_id, client_nonce(32B), eph_x25519_pk, eph_mlkem768_ek }
  Note over Srv: 1) 校验 device_id 存在且 revoked_at IS NULL<br/>2) 执行 X25519 + ML-KEM-768 封装得 (eph_srv_x25519_pk, mlkem768_ct, ss)<br/>3) 构造 transcript_srv 并用服务端双私钥签名
  Srv-->>App: auth.challenge { server_nonce(32B), eph_x25519_pk, mlkem768_ct, sig_ed25519, sig_mldsa65 }
  Note over App: 1) 用钉死的服务端公钥同时验证两个签名 (fail-closed)<br/>2) 解封装得共享密钥 -> HKDF-SHA256 派生 session_key & session_token<br/>3) 构造 transcript_cli 并用设备双私钥签名
  App->>Srv: auth.prove { sig_ed25519, sig_mldsa65, after_seq, client: {...} }
  Note over Srv: 1) 同时验证设备双签名 (fail-closed)<br/>2) 激活内存态短效 session (TTL 20m, 随 WS 心跳每 15m 静默滚转)
  Srv-->>App: auth.welcome { session_id, session_expires_at, current_seq, sync_mode, active_turn, ... }
```

- **Transcript 绑定与字节级确定性序列化（Normative）**：
  - 编码原语：`LP(b) = uint32_be(len(b)) || b`（字符串先按 UTF-8 编码再套 `LP`）；`u64be(n)` 为大端 8 字节无符号整数；所有 JSON 字段均使用无填充 RFC 4648 base64url，并在验签/解封装前严格校验解码后字节长度（`Ed25519 pk=32B / sig=64B`、`X25519 pk=32B / ss=32B`、`ML-DSA-65 pk=1952B / sig=3309B`、`ML-KEM-768 ek=1184B / ct=1088B / ss=32B`、`nonce=32B`）。
  - `canonical_origin`：由服务端 `[app].public_url` 与客户端钉扎地址各自规范化得到小写 `scheme://host[:port]`（省略默认端口 `:443`/`:80`，移除尾部 `/`、path 与 query），不采信反代改写后的 `Host` 头。
  - 配对签名原文：`pairing_transcript = SHA-256(LP("hato-pair-v1") || LP(code_hash_32B) || LP(device_id) || LP(device_key_fp_32B) || LP(server_id) || u64be(paired_at))`。
  - 握手核心域：`handshake_core = LP(canonical_origin) || LP(server_id) || LP(device_id) || LP(client_nonce_32B) || LP(server_nonce_32B) || LP(client_eph_x25519_pk_32B) || LP(client_eph_mlkem768_ek_1184B) || LP(server_eph_x25519_pk_32B) || LP(mlkem768_ct_1088B)`。
  - 双向分离签名摘要（防反射与跨消息混淆）：
    - `transcript_srv = SHA-256(LP("hato-hybrid-pqc-v1/server-challenge") || handshake_core)`（服务端双私钥签名，`auth.challenge` 携带）
    - `transcript_cli = SHA-256(LP("hato-hybrid-pqc-v1/client-prove") || handshake_core || LP(server_sig_ed25519_64B) || LP(server_sig_mldsa65_3309B))`（设备双私钥签名，`auth.prove` 携带）
- **密钥派生与 Bearer 格式**：`session_key = HKDF-SHA256(ikm = x25519_ss_32B || mlkem768_ss_32B, salt = client_nonce_32B || server_nonce_32B, info = LP("hato-app-session-v1") || transcript_cli)`；短效 HTTP/媒体 Bearer Token 格式统一为 **`<session_id>.<epoch>.<hmac_b64url>`**（其中 `hmac = HMAC-SHA256(session_key, LP("hato-http-bearer-v1") || LP(session_id) || u64be(epoch))`），仅保存在 Rust/Web 内存态保险箱与服务端会话表中，不跨 IPC 传明文 `session_key`、不写入磁盘、不进数据库。服务端每 15 分钟经在线 WS 发送 `auth.session_refresh` 递增 `epoch` 并提供 **5 分钟双代际宽限窗**（同时接受 `epoch` 与 `epoch - 1`，直至 20 分钟 TTL 到期）；`POST /api/app/v1/messages` 等 HTTP 降级接口必须持有尚未过期的短效 Bearer Token，过期后须先重连 WS 完成握手刷新。
- **主动安全告警**：新设备配对完成、设备被吊销、或公网触发限流冷却时，服务端立即向 QQ/TG 及其他在线 App 推送安全提醒（设备名、平台、经 `trusted_proxies` 解析的真实来源 IP）。

### 5.3 媒体鉴权：彻底消除 `?token=` URL 泄露

1. **Tauri 原生客户端**：
   - 前端所有媒体引用统一使用 `hato-media://localhost/<media_id>?variant=thumb|orig`（Windows 经桥接适配）；
   - Rust 自定义协议处理器附带当前短效 `session_token`（`Authorization: Bearer`）拉取并写入本地磁盘 LRU 缓存，长期私钥与短期票据均永不进入 URL、历史记录或反代日志。
2. **Web App（浏览器访问 `/`）**：
   - 握手成功后，携带短效 `session_token` 调用 `POST /api/app/v1/auth/session-cookie`；
   - 服务端下发作用域严格限定在 `Path=/api/app/v1/media/` 的 `HttpOnly; SameSite=Strict; Secure`（HTTPS 时）HMAC Cookie（`hato_app_media_session`，绑定 `device_id` + `session_id` + 短期 TTL）；
   - 浏览器 `<img src="/api/app/v1/media/<media_id>?variant=thumb">` 自动携带该 Cookie，设备一旦吊销立即失效。
3. **WS 鉴权无 URL Token**：`WSS /api/app/v1/ws` 升级 URL **不携带任何查询参数凭据**；连接建立后客户端必须在 **5 秒内** 完成 `auth.hello` → `auth.prove` 握手，超时立即以 `4001 Unauthorized` 关闭。

### 5.4 `/api/app/v1/*` 专属请求安全中间件

- **`trusted_proxies` 来源信任规则**：
  - 仅当 TCP 对端 IP 命中 `hato.toml` 中配置的 `trusted_proxies`（默认仅 `["127.0.0.1", "::1"]`）时，才采信 `X-Forwarded-For`（用于真实 IP 限流与安全告警）和 `X-Forwarded-Proto`（用于判定是否 `Secure` Cookie）；
  - 未命中 `trusted_proxies` 时直接忽略转发头，防止公网直连伪造 Header 绕过限流或降级 Cookie 策略。
- **Origin 策略**：
  - 允许无 `Origin`（原生非 WebView 请求）、同源（Web App `/`）、Tauri 合法来源白名单（`tauri://localhost`、`https://tauri.localhost`、`http://tauri.localhost`、`capacitor://localhost`）以及配置显式放行的开发源；
  - 预检 `OPTIONS` 返回严格受限的 `Access-Control-Allow-Origin`（绝不返回 `*` + `Credentials: true`）。
- **Content-Type 与上传防护**：
  - JSON 接口强制 `application/json`（上限 2MB）；
  - 媒体上传独立走 `POST /api/app/v1/media/upload`（`multipart/form-data` 或原始二进制流），直接流式落盘，单文件默认上限 50MB（可配），魔数嗅探 MIME，响应头一律带 `X-Content-Type-Options: nosniff` 与 `Content-Security-Policy: default-src 'none'; sandbox`（非安全光栅图强制 `Content-Disposition: attachment`）。

### 5.5 部署边界：公网 HTTPS 由部署者自行处理

Hato **不内置、不管理、不耦合** Caddy 或任何特定反向代理/隧道工具。部署者根据自身网络环境自由选择公网 HTTPS/WSS 入口（如 Nginx、OpenWrt Lucky、Caddy、Traefik、Cloudflare Tunnel、Tailscale Serve、FRP 等），将公网流量转发至 Hato 的 `app_listen` 即可；`console_listen` 始终留在可信内网。

`hato.toml` 新增配置示例：

```toml
[app]
# App Listener：物理上只挂载 /、/api/app/v1/* 与 WSS /api/app/v1/ws
listen = "127.0.0.1:3820"
# 外部公网入口 URL（仅用于生成配对二维码与客户端提示，Hato 自身不终结 TLS）
public_url = "https://hato.example.com:28443"
# 仅采信来自这些 IP/CIDR 反向代理的 X-Forwarded-For / X-Forwarded-Proto
trusted_proxies = ["127.0.0.1", "::1"]
media_max_upload_mb = 50
event_retention_days = 30
allowed_origins = []
# 是否在 App Listener 暴露无敏感信息的极简 GET /api/health（仅回 {"ok":true}）
expose_minimal_health = false

[console]
# Console Listener：仅绑可信内网 / VPN / 回环，严禁端口转发到公网
listen = "127.0.0.1:3821"
```

- **三端口规划（避免与 `hatod` 冲突）**：`app_listen = 127.0.0.1:3820`、`console_listen = 127.0.0.1:3821`（完整 `/api/health`，供 `hatod` 探活）、`hatod` 优先使用 Unix Socket（`<root>/state/hatod.sock`），若启用可选回环 TCP 管理接口则固定使用 **`127.0.0.1:3822`**。

- **客户端传输策略**：桌面端与移动端默认强制要求 `https://` / `wss://` 并校验系统受信任 CA 证书；仅 `localhost` / `127.0.0.1` 或用户在引导页显式勾选「局域网开发模式」时才允许明文 `http://`（并在设置页显示未加密连接提示）。
- **反向代理兼容性**：WS 默认 25 秒 `ping/pong` 心跳，天然兼容 Nginx 默认 60s 超时与 Cloudflare 100s 超时；SSE/流式下载不依赖特定反代私有头（附录中后续可提供 Nginx / Lucky / Caddy / Tailscale 通用参考片段，但代码层零绑定）。

---

## 6. 数据模型扩展、客户端缓存与外部 Sidecar 迁移规范

### 6.1 服务端 SQLite 现行表结构与 Schema 版本守卫

严格遵守 `AGENTS.md` 中的 *Migration & Version Compatibility Rule*（不在主程序运行时内嵌历史数据/Schema/配置迁移代码，也不保留历史渠道兼容分支），`src/db/schema.ts` 与 `src/db/client.ts` 仅定义当前版本（`CURRENT_SCHEMA_VERSION = 2`，对应 `v0.1.x` 的基线 `0`）的最终状态：

- **空库初始化**：目标数据库为全新空库时，`openDatabase()` 执行全量 `INIT_SQL`（既有 15 张表 + 下述 6 张 App 表）并立即写入 `PRAGMA user_version = 2;`。
- **已有非空库启动守卫（Fail-Fast）**：先读取 `PRAGMA user_version`：
  - `user_version === 2`：正常放行启动（幂等 `CREATE TABLE IF NOT EXISTS` 确保索引完整）；
  - `user_version !== 2`：**直接抛出致命错误并拒绝启动**（提示 `Database schema version <actual> does not match required version 2. Run external migration script: bun scripts/migrate-app-v1.ts --db <path> --config <hato.toml>`）。

新增的 6 张 App 核心表与唯一幂等索引定义如下：

```sql
-- 1. 已配对客户端设备表（只存混合公钥，零静态 Bearer Token / 零私钥）
CREATE TABLE IF NOT EXISTS app_devices (
  device_id TEXT PRIMARY KEY,              -- dev_<ulid/hex>
  canonical_user_id TEXT NOT NULL,
  name TEXT NOT NULL,                      -- 如 "MacBook Pro" / "Pixel 9" / "Chrome (Desktop)"
  platform TEXT NOT NULL,                  -- "web" | "windows" | "macos" | "linux" | "android" | "ios"
  app_version TEXT NOT NULL DEFAULT '',
  suite TEXT NOT NULL DEFAULT 'hybrid-pqc-v1',
  ed25519_pk TEXT NOT NULL,                -- base64url (32B)
  mldsa65_pk TEXT NOT NULL,                -- base64url (1952B)
  key_fingerprint TEXT NOT NULL UNIQUE,    -- sha256(ed25519_pk_bytes || mldsa65_pk_bytes) hex
  push_token TEXT,                         -- v2 预留移动端推送令牌
  last_ack_seq INTEGER NOT NULL DEFAULT 0, -- 该设备已确认消费的最大事件 seq
  last_seen_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  revoked_at INTEGER                       -- 非 NULL 表示已吊销
);
CREATE INDEX IF NOT EXISTS idx_app_devices_user ON app_devices (canonical_user_id, revoked_at);

-- 2. 一次性配对码表
CREATE TABLE IF NOT EXISTS app_pairing_tokens (
  id TEXT PRIMARY KEY,                     -- pair_<hex>
  canonical_user_id TEXT NOT NULL,
  code_hash TEXT NOT NULL UNIQUE,          -- sha256(normalized_code)
  label TEXT NOT NULL DEFAULT '',          -- 可选备注，如 "新手机"
  created_by TEXT NOT NULL DEFAULT 'console', -- "console" | "cli"
  expires_at INTEGER NOT NULL,
  consumed_at INTEGER,
  consumed_device_id TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_app_pairing_exp ON app_pairing_tokens (expires_at);

-- 3. 持久化增量事件日志表（驱动 WS 断线补齐与多端强一致）
CREATE TABLE IF NOT EXISTS app_events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,   -- 全局严格单调递增序列号
  canonical_user_id TEXT NOT NULL,
  thread_id TEXT NOT NULL DEFAULT 'main',  -- v1 固定 "main"，预留未来支线扩展
  event_type TEXT NOT NULL,                -- 如 "message.created", "task.card.upsert" 等
  entity_id TEXT NOT NULL,                 -- 对应消息/工单/Feed/Library ID
  payload_json TEXT NOT NULL,              -- 完整增量载荷（仅含持久状态，不含 token delta）
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_app_events_user_seq ON app_events (canonical_user_id, seq);
CREATE INDEX IF NOT EXISTS idx_app_events_created ON app_events (created_at);

-- 4. 统一媒体与附件注册表（屏蔽服务器绝对文件路径）
CREATE TABLE IF NOT EXISTS app_media (
  id TEXT PRIMARY KEY,                     -- med_<base36ts>_<6hex>
  canonical_user_id TEXT NOT NULL,
  kind TEXT NOT NULL,                      -- "image" | "gif" | "sticker" | "file" | "audio"
  filename TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  byte_size INTEGER NOT NULL,
  sha256 TEXT NOT NULL,
  width INTEGER,
  height INTEGER,
  duration_ms INTEGER,
  local_path TEXT NOT NULL,                -- 仅服务端内部使用，严禁下发给客户端
  thumb_path TEXT,                         -- 可选预生成缩略图路径
  source_type TEXT NOT NULL,               -- "inbound" | "outbound" | "sticker" | "notebook" | "artifact"
  source_id TEXT,                          -- 关联 msgId / stickerId / notebookId / ticketId
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_app_media_user_source ON app_media (canonical_user_id, source_type, source_id);
CREATE INDEX IF NOT EXISTS idx_app_media_sha256 ON app_media (canonical_user_id, sha256);

-- 5. Feed 动态与事项投影表
CREATE TABLE IF NOT EXISTS app_feed_items (
  id TEXT PRIMARY KEY,                     -- feed_<base36ts>_<6hex>
  canonical_user_id TEXT NOT NULL,
  kind TEXT NOT NULL,                      -- "briefing" | "reminder" | "task_delivery" | "event" | "update"
  origin_channel TEXT,                     -- "app" | "qq" | "tg"（记录触发或主投递渠道，便于全渠道溯源）
  title TEXT NOT NULL,
  summary TEXT NOT NULL,                   -- 1-3 句自然摘要，不含原始日志
  body_md TEXT NOT NULL DEFAULT '',        -- 展开可读 Markdown 正文
  attachments_json TEXT NOT NULL DEFAULT '[]', -- AppMediaRef[]
  source_ref_type TEXT,                    -- "ticket" | "open_loop" | "script_run" | "external_event" | "release"
  source_ref_id TEXT,
  related_msg_id TEXT,                     -- 可选：跳转主对话中对应消息的锚点
  read_at INTEGER,
  archived_at INTEGER,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_app_feed_user_time ON app_feed_items (canonical_user_id, archived_at, created_at DESC);

-- 6. App 入站消息严格幂等键表（与 raw_messages + app_events 同一事务提交）
CREATE TABLE IF NOT EXISTS app_idempotency_keys (
  canonical_user_id TEXT NOT NULL,
  device_id TEXT NOT NULL,
  client_msg_id TEXT NOT NULL,
  msg_id TEXT NOT NULL,
  turn_id TEXT,
  event_seq INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (canonical_user_id, device_id, client_msg_id)
);

-- 数据库级局部唯一索引，防止同一 App 消息经 WS/HTTP 重放重复落库
CREATE UNIQUE INDEX IF NOT EXISTS idx_raw_messages_app_idempotency
  ON raw_messages (canonical_user_id, channel, platform_msg_id)
  WHERE channel = 'app' AND platform_msg_id IS NOT NULL;
```

**存储与 GC 策略**：
- **短效会话态仅存内存**：`hybrid-pqc-v1` 派生的 `session_id` / `session_key` / `session_token`（TTL 20 分钟，随在线 WS 每 15 分钟滚转）仅驻留内存，服务端重启后客户端自动重走 1.5 RTT 握手无感恢复。
- **客户端发消息数据库级强幂等**：既有普通索引 `idx_raw_messages_platform_msg (channel, platform_msg_id)` **不具备唯一性**；App v1 在 `raw_messages`（`platform_msg_id = app:<device_id>:<client_msg_id>`）上建立局部唯一索引 `idx_raw_messages_app_idempotency`，并配套 `app_idempotency_keys` 表。规范强制：`raw_messages` 写入、`app_events`（`message.created`）写入与 `app_idempotency_keys` 写入**必须在单个 `BEGIN IMMEDIATE ... COMMIT` 事务内原子提交后**才可触发生成轮次/副作用；重复 `client_msg_id`（无论来自 WS 重连重放还是 HTTP 降级通道）一律直接返回已存 `{ msg_id, turn_id, seq, duplicate: true }`，禁止重复执行轮次。
- **`app_events` 保留窗口**：纳入 `cleanupExpiredRuntimeStorage`（`src/bootstrap/schedulers.ts`）定期清理，保留最近 **30 天或最近 50,000 条** 事件。清理后记下当前最小存活 `min_retained_seq`，客户端若 `after_seq < min_retained_seq - 1` 则收到 `sync.reset_required` 走全量分页重水合。
- **不写流式碎片进 SQLite**：`turn.delta` 与 `turn.status` 属于瞬态内存事件，仅走 WS 实时推流，不入 `app_events`。

### 6.2 客户端本地缓存逻辑 Schema（v0.1 统一共享 IndexedDB / Dexie）

v0.1 中 **Web App 与 Tauri 桌面端统一使用 IndexedDB（Dexie）** 落库以下逻辑表（未来若需要本地 FTS5 或跨多窗口共享存储，可无痛切换至 SQLite 实现同一 `LocalCacheStore` 接口）：

- `sync_state`: `{ server_id (PK), last_seq, oldest_loaded_msg_id, has_more_history, updated_at }`
- `cached_messages`: `{ id (PK), client_msg_id, thread_id, role, channel ("app"|"qq"|"tg"), bubbles_json, attachments_json, reply_to_json, send_state ("pending"|"sending"|"sent"|"failed"), created_at }`（复合索引 `[created_at+id]`）
- `outbox_queue`: `{ client_msg_id (PK), payload_json, retry_count, next_retry_at, created_at }`
- `cached_library`: `{ id (PK), kind, title, summary, tags_json, media_id, updated_at, raw_json }`
- `cached_feed`: `{ id (PK), kind, read_at, archived_at, created_at, raw_json }`
- `cached_stickers`: `{ id (PK), media_id, caption, emotions_json, use_count, last_used_at, raw_json }`

> **注意**：客户端本地缓存**不存放设备长期私钥**。Tauri 原生端将 64B 种子保存在 Rust 层加密保险箱（`vault.v1.json` + 独立 `0600` `vault.key`，HKDF-SHA256 + Encrypt-then-MAC HMAC-SHA256，后续加固接入 OS Keychain / Credential Manager）；Web App 因浏览器 Web Crypto 不支持不可导出的 `ML-DSA-65` 密钥，只能将 64B 种子经 WebCrypto `AES-GCM` 封装密钥加密后保存到受保护存储（非缓存 IndexedDB，浏览器不支持时 Fail-Closed 拒绝明文降级），并依赖严格 CSP（`script-src 'self'`、零内联脚本、`object-src 'none'`）与同源隔离缓解 XSS 提取风险。

### 6.3 外部 Sidecar 迁移规范（`scripts/migrate-app-v1.ts`）

所有从旧版 `v0.1.x`（含 `"web"` 渠道、`PRAGMA user_version = 0`、无 `app_media` 索引）升级至 App v1 架构的数据与配置转换，**全部收口到独立外部 Sidecar 迁移脚本 `scripts/migrate-app-v1.ts`**，与仓库既有 `scripts/migrate-bubble-delimiter.ts`、`scripts/backfill-memory-endpoints.ts` 保持同一工程范式：

#### 1. 脚本定位与 CLI 接口

- **零第三方 npm 依赖**：仅使用 Bun 内置 `bun:sqlite` 与 `node:*` 标准模块，支持在解压后的发布包目录直接执行，不依赖 `node_modules`。
- **标准用法**：
  ```bash
  # 第一步：预演审查（只读，不修改 DB 与配置，输出各表待迁移行数、待回填媒体数、缺失文件与旧脚本告警）
  bun scripts/migrate-app-v1.ts \
    --db ~/.hato/hato.db \
    --config ~/.hato/hato.toml \
    --scan-scripts /path/to/scripts \
    --dry-run

  # 第二步：停服窗口内正式执行（默认先 VACUUM INTO 生成迁移前备份快照，再在单个 BEGIN IMMEDIATE 事务中原子迁移）
  bun scripts/migrate-app-v1.ts \
    --db ~/.hato/hato.db \
    --config ~/.hato/hato.toml \
    --backup-dir ~/.hato/backups \
    --scan-scripts /path/to/scripts
  ```
- **核心参数**：
  - `--db <path>`（必填）：目标 `hato.db` 路径。
  - `--config <path>`（可选）：目标 `hato.toml` 路径，用于检查并更新 `[owner].proactive_channel` 与提示新增 `[app]` / `[console]` 分域配置（**绝不读取或修改 `.env` 密钥文件**）。
  - `--backup-dir <dir>`（可选，默认与 `--db` 同级 `backups/`）：迁移前自动通过 `VACUUM INTO` 创建 WAL 一致性快照并跑 `PRAGMA quick_check` 校验；传入 `--skip-backup` 仅用于外部已由 `hatod backup` 备份的场景。
  - `--scan-scripts <dir>`（可选，可重复）：静态扫描指定目录及 `script_registry.script_path` 中的外部脚本，报告仍向 `/api/internal/events` 硬编码 `"channel": "web"` 的位置（只读告警，不擅自改写用户脚本）。
  - `--dry-run`：完整跑完检查、扫描与统计但不落盘写入。
  - `--allow-live`：默认拒绝在检测到活跃写入锁/服务未停止时直接写库，须在停服窗口运行；仅应急场景显式开启。

#### 2. 逐表 / 逐项原子迁移清单（对照真实 `src/db/schema.ts`）

以下 SQLite 写入全部包裹在**单个 `BEGIN IMMEDIATE ... COMMIT` 原子事务**中，任一步失败自动 `ROLLBACK`：

| 迁移步骤 | 作用对象（真实表/字段/文件） | 精确迁移动作与不变量约束 |
| --- | --- | --- |
| **Step 1：建新表** | `app_devices`, `app_pairing_tokens`, `app_events`, `app_media`, `app_feed_items`, `app_idempotency_keys` 及索引 | 执行幂等 `CREATE TABLE IF NOT EXISTS` 与 `CREATE INDEX IF NOT EXISTS`，为后续 `app_media` 历史回填与消息幂等记录准备目标表。 |
| **Step 2：主消息表迁移与幂等索引** | `raw_messages.channel` & `idx_raw_messages_app_idempotency` | `UPDATE raw_messages SET channel = 'app' WHERE channel = 'web'`。**严格保留原 `id`、`platform_msg_id` 与 `reply_to_id`**，确保引用链 100% 不断链；随后检查 `(canonical_user_id, 'app', platform_msg_id)` 无重复并创建局部唯一索引 `idx_raw_messages_app_idempotency`（若存在重复则显式告警并保留最新一条关联幂等或中止待人工处理）。 |
| **Step 3：工单与待确认迁移** | `tickets.origin_channel` & `tickets.result_json` | `UPDATE tickets SET origin_channel = 'app' WHERE origin_channel = 'web'`；同时扫描 `status = 'awaiting_confirm'` 且 `result_json` 非空的记录，若其确认载荷 JSON 内包含 `payload.channel === 'web'`（如 `send_env_file` / `self_config`），同步更新为 `'app'`。 |
| **Step 4：常驻脚本与主动跟进** | `script_registry.notify_channel` & `open_loops.notify_channel` | `UPDATE script_registry SET notify_channel = 'app' WHERE notify_channel = 'web'`；`UPDATE open_loops SET notify_channel = 'app' WHERE notify_channel = 'web'`。 |
| **Step 5：审计日志与 Owner 兜底** | `config_audit_logs.channel` & `owners.proactive_channel` | `UPDATE config_audit_logs SET channel = 'app' WHERE channel = 'web'`；`UPDATE owners SET proactive_channel = 'app' WHERE proactive_channel = 'web'`。 |
| **Step 6：零残留提交前断言** | 上述全部 6 张表 | 事务内逐表执行 `SELECT COUNT(*) ... WHERE <col> = 'web'`，任一表计数 `> 0` 立即 `ROLLBACK` 并返回非零退出码。 |
| **Step 7：历史媒体索引回填** | `raw_messages.attachments_json`、`stickers.local_path`、`notebook_entries.image_path` → `app_media` | ① 全渠道历史附件若文件存在则计算 `sha256`/`byte_size`/`mime_type`，幂等插入 `app_media` 并回写 `media_id`（已删文件记入 `missingMediaFiles` 跳过）；② `stickers` 幂等回填 `app_media`（`source_type='sticker'`）；③ `notebook_entries` 非空 `image_path` 幂等回填 `app_media`（`source_type='notebook'`）。 |
| **Step 8：推进版本号与校验** | `PRAGMA user_version` | 事务末尾执行 `PRAGMA user_version = 2;`；`COMMIT` 后运行 `PRAGMA quick_check;`。 |
| **Step 9：配置归一化与外部脚本审计** | `hato.toml` & 外部定时脚本 | 若 `[owner].proactive_channel = "web"`，原子写回为 `"app"`；**同步检查并归一化相对 `./data/*` 路径**（将 `paths.sqlite`、`paths.workspaces_dir`、`paths.skills_dir`、`web.browser.profile_dir` 转为持久数据目录下的绝对路径，满足 `hatod` 对不可变版本目录的强校验）；只读扫描 `script_registry.script_path` 与 `--scan-scripts` 目录，列出仍使用 `"channel": "web"` 的脚本路径与行号。 |

#### 3. 幂等性与结构化报告

- **严格幂等**：若数据库已处于 `PRAGMA user_version = 2`、6 张表 `'web'` 计数均为 `0` 且历史媒体均已具备 `app_media` 索引，重复执行返回 `alreadyMigrated: true`（退出码 `0`）。
- **结构化 JSON 输出**：标准输出打印 `dryRun`, `alreadyMigrated`, `backupPath`, `beforeUserVersion`, `afterUserVersion`, `migratedRows`, `appMediaBackfilled`, `missingMediaFiles`, `configUpdated`, `scriptWarnings`。

#### 4. 与 `hatod` 升级及回滚机制的协同剧本

1. **现行 `hatod` 可执行维护操作流（依赖 `maintenance` + `--backup-id` + `--health-url`）**：
   - `hatod maintenance on --reason "app-v1 migration"`（优雅停止旧版 Hato，并持久化暂停 `watchLoop`，防止迁移期间自动拉起且跨 daemon 重启生效）；
   - `hatod backup`（在写入完全静止后生成权威 `user_version=0` 快照，记录 `<pre-migrate-backup>`）；
   - 运行 `bun scripts/migrate-app-v1.ts --db <abs_db> --config <hato.toml> --dry-run` 预演审查；
   - 运行 `bun scripts/migrate-app-v1.ts --db <abs_db> --config <hato.toml> --skip-backup`（`user_version` 由 `0` 推进至 `2`，并归一化 `hato.toml` 中的相对 `./data/*` 路径为绝对路径）；
   - 执行 `hatod upgrade --archive <v0.2.0> --backup-id <pre-migrate-backup> --health-url http://127.0.0.1:3821/api/health`（Step 2 复用并只读校验 `<pre-migrate-backup>` 而非拍迁移后快照；Step 4 仅针对候选 v0.2.0 探测 Console Listener `:3821/api/health`；**若 v0.2.0 验收失败**，Step 5 自动回滚会停候选、还原旧软链、恢复 `<pre-migrate-backup>` Schema 0 快照并在旧 `health_url` `:3820/api/health` 验收旧版 v0.1.x；**若成功**，自动退出维护模式）；
   - 升级成功后立即将 `hatod.toml` 的 `health_url` 永久更新为 `http://127.0.0.1:3821/api/health`（若启用 `http_listen`，须改为 `127.0.0.1:3822`）并重载/重启 `hatod`；
   - **若升级后需要人工回滚旧版 `v0.1.x`**：执行 `hatod rollback --target v0.1.x --restore-db always --backup-id <pre-migrate-backup>`（并同步将 `hatod.toml` 的 `health_url` 恢复为 `:3820/api/health`），原子恢复旧版二进制与升级前 SQLite 快照，并将已迁移库移入 `backups/quarantine-*` 留存。
2. **`hatod` 后续可选自动化演进（Pre-Start Migration Hook）**：
   - 复用 `hatod` 的 `manifest.json` 既有字段 `db_schema_version: 2`，并可选补充声明 `migration_script: "scripts/migrate-app-v1.ts"`；在 Step 2 快照、Step 3 切软链后、启新进程前按显式授权自动执行，失败时依赖 `SchemaFingerprint` 变更自动回滚。

---

## 7. 通信协议规范（HTTP REST + WebSocket）

### 7.1 通用约定与版本协商

- **协议版本号**：`protocol_version = 1`（整型递进，不兼容变更才升级 `/api/app/v2/`）。
- **加密套件标识**：`suite = "hybrid-pqc-v1"`（`Ed25519 + ML-DSA-65` 双向签名，`X25519 + ML-KEM-768` 密钥封装，`HKDF-SHA256` 派生）。
- **时间格式**：统一使用 Unix 毫秒时间戳（`number`，UTC epoch ms）。
- **统一响应包络（HTTP）**：
  ```ts
  // 成功
  { ok: true, ...data }

  // 失败
  {
    ok: false,
    error: {
      code:
        | "UNAUTHORIZED"
        | "DEVICE_REVOKED"
        | "PAIRING_INVALID"
        | "PAIRING_EXPIRED"
        | "HANDSHAKE_FAILED"
        | "SUITE_UNSUPPORTED"
        | "RATE_LIMITED"
        | "INVALID_REQUEST"
        | "NOT_FOUND"
        | "CONFLICT"
        | "PAYLOAD_TOO_LARGE"
        | "UNSUPPORTED_MEDIA_TYPE"
        | "CONFIRM_EXPIRED"
        | "SERVICE_UNAVAILABLE"
        | "INTERNAL_ERROR",
      message: string,
      retryable?: boolean,
      details?: Record<string, unknown>
    }
  }
  ```
- **核心领域对象（`packages/protocol` 共享定义）**：
  ```ts
  // 全系统仅保留三个一等渠道（"web" 已彻底废弃并由外部迁移脚本转为 "app"，运行时零兼容映射）
  export type AppChannel = "app" | "qq" | "tg";

  export interface AppMediaRef {
    media_id: string;
    kind: "image" | "gif" | "sticker" | "file" | "audio";
    filename: string;
    mime_type: string;
    byte_size: number;
    width?: number;
    height?: number;
    duration_ms?: number;
    sha256: string;
    has_thumb: boolean;
    sticker_id?: string; // 仅表情包附件携带
  }

  export interface AppMessage {
    id: string;                             // 服务端 raw_messages.id
    client_msg_id?: string;                 // 回传客户端幂等 ID 供乐观消息无缝替换
    thread_id: "main" | string;             // v1 恒为 "main"
    role: "user" | "assistant" | "system_card";
    origin_channel: AppChannel;             // 触发/来源渠道（"app" | "qq" | "tg"）
    delivered_channels?: AppChannel[];      // 可选：跨渠道定向投递时的实际送达渠道列表
    bubbles: string[];                      // 已按 [SPLIT] 规范切分好的最终气泡数组
    attachments: AppMediaRef[];             // 包含所有渠道入站与出站的图片/贴纸/文件/音频
    reply_to?: {
      msg_id: string;
      preview: string;
    };
    interactive_options?: {
      group_id: string;
      options: Array<{ id: string; label: string }>;
      selected_option_id?: string | null;
    };
    created_at: number;
  }

  export interface AppTaskCard {
    ticket_id: string;
    origin_channel: AppChannel;             // 任务发起渠道（QQ/TG 发起的任务同样实时投影到 App）
    title: string;                          // 面向用户的清晰标题（不露底层 backend/CLI 名）
    category: "image_gen" | "research" | "coding" | "general";
    status: "queued" | "running" | "awaiting_confirm" | "needs_input" | "done" | "failed" | "cancelled";
    stage_text: string;                     // 温和的人类可读进度文案，如 "正在生成插画…"
    can_abort: boolean;
    started_at: number;
    updated_at: number;
    console_url_hint?: string;              // 仅供排错跳内网 /console，App UI 默认折叠不显眼
  }

  export interface AppConfirmCard {
    ticket_id: string;
    origin_channel: AppChannel;             // 审批发起渠道（支持在 App 中直接批准/拒绝 QQ/TG 发起的高敏操作）
    title: string;
    tier: 1 | 2;                            // Tier 2 展示高敏标识与倒计时
    prompt_text: string;
    diff?: Array<{ field: string; before: string; after: string }>;
    confirm_token: string;                  // App 端按钮点击时自动提交，用户无感
    expires_at?: number;                    // ms，存在时客户端渲染倒计时
    status: "pending" | "approved" | "cancelled" | "expired";
    created_at: number;
  }

  export interface AppFeedItem {
    id: string;
    kind: "briefing" | "reminder" | "task_delivery" | "event" | "update";
    origin_channel?: AppChannel;            // 触发或主投递渠道（全渠道动态均汇聚至 Feed）
    title: string;
    summary: string;
    body_md: string;
    attachments: AppMediaRef[];
    related_msg_id?: string;
    read_at: number | null;
    archived_at: number | null;
    created_at: number;
  }
  ```

### 7.2 HTTP REST API 完整契约

> 除非特别注明「Console Listener」，下列接口均物理挂载于 **App Listener**；HTTP 鉴权使用的「`session_token`」均由 `hybrid-pqc-v1` WS 握手派生（短效内存票据，不落盘）。

#### A. 健康探测与元数据（免鉴权）

| Listener | Method | Path | 说明 |
| --- | --- | --- | --- |
| Console Listener | `GET` | `/api/health` | **保持与 `hatod` 现有契约 100% 兼容**（`ok`, `version`, `uptimeSec`, `authRequired`, `pendingTakeover` 等），增量补充 `schemaVersion: 2` 与 `appProtocol: { min: 1, max: 1 }`。 |
| App Listener | `GET` | `/api/health` | 默认关闭；开启 `expose_minimal_health = true` 时仅返回 `{ ok: true }`，不暴露版本号与内部状态指纹。 |
| App Listener | `GET` | `/api/app/v1/meta` | 返回 `{ ok, server_id, server_pubkey_fp, supported_suites: ["hybrid-pqc-v1"], protocol_range: [1, 1], companion: { name, avatar_media_id }, pairing_required }`，供 App 首次输入 URL 时探测连通性与套件兼容性。 |

#### B. 配对与设备鉴权

| Listener | Method | Path | 鉴权 | 请求 / 响应要点 |
| --- | --- | --- | --- | --- |
| Console Listener | `POST` | `/api/app-pairing/codes` | **Console Master Token** | 请求 `{ label?, ttl_sec?: 300 }`；响应 `{ code, qr_uri, server_pubkey_fp, expires_at }`（`qr_uri` 形如 `hato://pair?v=2&s=<public_url>&c=<code>&fp=<server_pubkey_fp>`）。 |
| App Listener | `POST` | `/api/app/v1/auth/pair` | 免凭据（限流 5次/分/IP） | 请求 `{ code, device_name, platform, app_version, suite: "hybrid-pqc-v1", device_ed25519_pk, device_mldsa65_pk }`；响应 `201 { device_id, server_id, paired_at, server_ed25519_pk, server_mldsa65_pk, pairing_sig_ed25519, pairing_sig_mldsa65 }`（`paired_at` 为 Unix ms，与 `device_id` 一并纳入双签名原文）。 |
| App Listener | `POST` | `/api/app/v1/auth/session-cookie` | 短效 `session_token` | 为浏览器 Web App `/` 下发 `HttpOnly; SameSite=Strict; Path=/api/app/v1/media/` 的媒体会话 Cookie；响应 `{ ok: true, expires_at }`。 |
| App / Console | `GET` | `/api/app/v1/devices`（Console 为 `/api/app-pairing/devices`） | 短效 `session_token` 或 Console Token | 列出已配对设备（含 `device_id`, `name`, `platform`, `key_fingerprint`, `is_current`, `online`, `last_seen_at`）。 |
| App / Console | `PATCH` | `/api/app/v1/devices/:deviceId` | 短效 `session_token` 或 Console Token | 修改设备名称或更新 `push_token`（预留）。 |
| App / Console | `DELETE` | `/api/app/v1/devices/:deviceId` | 短效 `session_token` 或 Console Token | 立即吊销该设备（置 `revoked_at`），清空其内存态会话并向其全部活跃 WS 发送 `device.revoked` 后关闭连接。**权限边界**：App 端仅可直接吊销当前设备自身（self-revoke）；吊销**其他**设备须经 Console Listener（Master Token）或通过一次新鲜的 Tier 2 确认 / 重新签名授权。 |

#### C. 主对话时间线、消息发送与任务/审批交互

| Method | Path | 鉴权 | 请求 / 响应要点 |
| --- | --- | --- | --- |
| `GET` | `/api/app/v1/profile` | 短效 `session_token` | 返回陪伴体基础资料（名称、头像 `media_id`、当前状态）、`pending_takeover`（布尔）、`unread_feed_count`。 |
| `GET` | `/api/app/v1/timeline` | 短效 `session_token` | 游标分页拉取**全渠道统一主时间线**（默认返回 `app` + `qq` + `tg` 所有渠道消息，跨归档会话无缝向上回溯，不暴露 `sessionId`）：Query `thread_id=main&before_id=<msg_id>&limit=40`（默认 40，上限 100；可选 `channel=app\|qq\|tg` 仅用于搜索/筛选视图）；响应 `{ messages: AppMessage[], has_more, next_before_id, current_seq }`。 |
| `POST` | `/api/app/v1/messages` | 短效 `session_token` | **HTTP 幂等发送通道**（WS 短暂不可用时降级）：请求 `{ client_msg_id, thread_id?: "main", text?, media_ids?: string[], sticker_id?, reply_to_msg_id? }`；单事务提交 `raw_messages` + `app_events` + `app_idempotency_keys`，返回 `202 { accepted: true, message: AppMessage, turn_id, seq, duplicate?: boolean }`（重复 `client_msg_id` 零副作用幂等回放）。 |
| `POST` | `/api/app/v1/turns/:turnId/stop` | 短效 `session_token` | 取消进行中的生成轮次（支持中止由 App、QQ 或 TG 触发的当前活跃轮次），返回 `{ ok, turn_id, status }`。 |
| `GET` | `/api/app/v1/tasks/active` | 短效 `session_token` | 拉取当前进行中的任务卡片 `AppTaskCard[]` 与待处理审批卡片 `AppConfirmCard[]`。 |
| `POST` | `/api/app/v1/confirmations/:ticketId/respond` | 短效 `session_token` | 请求 `{ approved: boolean, confirm_token: string }`；调用 `ConfirmationService.handleConfirmActionDetailed`，自动广播 `confirm.resolved`；响应 `{ ok, outcome, message }`。 |
| `POST` | `/api/app/v1/tasks/:ticketId/abort` | 短效 `session_token` | 请求中止指定后台任务；响应 `{ ok, outcome, message }`。 |
| `POST` | `/api/app/v1/sync/ack` | 短效 `session_token` | 上报设备已消费的 `last_ack_seq`。 |
| `GET` | `/api/app/v1/search` | 短效 `session_token` | 支撑 `⌘K` 全局搜索：Query `q`, `scope=all\|messages\|library\|feed`, `channel?`, `limit=20`；返回 `{ messages: AppMessage[], library: AppLibraryItem[], feed: AppFeedItem[] }`。 |

#### D. 媒体、表情包抽屉、Library（小本本）与 Feed（动态）

| Method | Path | 鉴权 | 请求 / 响应要点 |
| --- | --- | --- | --- |
| `POST` | `/api/app/v1/media/upload` | 短效 `session_token` | `multipart/form-data`（字段 `file`, `purpose?: "chat"|"library"|"sticker"`）流式落盘至 `<dataDir>/media/inbound/`，按 `sha256` 去重并注册 `app_media`；响应 `201 { media: AppMediaRef }`。 |
| `GET` | `/api/app/v1/media/:mediaId` | 短效 `session_token` 或 App Media Cookie | Query `variant=orig|thumb`（图片支持按需生成/缓存 WebP 缩略图）；支持 `ETag` / `If-None-Match`（`304`）、大文件 `Range` 分片下载、安全响应头 `nosniff` + `sandbox CSP`。 |
| `GET` | `/api/app/v1/stickers` | 短效 `session_token` | Query `q`, `emotion`, `sort=recent|popular|newest`, `limit=60`, `cursor`；返回 `{ stickers: Array<{ id, media: AppMediaRef, caption, emotions, emoji, is_animated, use_count }> }`。 |
| `POST` | `/api/app/v1/stickers` | 短效 `session_token` | 从已上传的 `media_id` 收藏到表情包库并触发后台视觉打标；返回 `201 { sticker }`。 |
| `DELETE` | `/api/app/v1/stickers/:id` | 短效 `session_token` | 删除表情包并广播 `sticker.deleted`。 |
| `GET` | `/api/app/v1/library` | 短效 `session_token` | 面向作品与小本本画廊：Query `q`, `kind=all|image|mixed|text`, `tag`, `cursor`, `limit=30`；后端复用 `NotebookService.searchEntries`（本地+语义），直接读取已入库的 `app_media` 索引返回不透明 `media: AppMediaRef`。 |
| `GET` | `/api/app/v1/library/:id` | 短效 `session_token` | 获取单条完整 Markdown 正文与大图 `media`。 |
| `POST` | `/api/app/v1/library` | 短效 `session_token` | 创建小记/收藏作品：`{ title?, summary, reason?, content?, tags?, media_id? }`。 |
| `PATCH` | `/api/app/v1/library/:id` | 短效 `session_token` | 更新标题、摘要、正文、标签或替换/移除图片。 |
| `DELETE` | `/api/app/v1/library/:id` | 短效 `session_token` | 删除条目并广播 `library.item.deleted`。 |
| `GET` | `/api/app/v1/feed` | 短效 `session_token` | Query `filter=all|unread|archived`, `kind`, `before_id`, `limit=30`；响应 `{ items: AppFeedItem[], unread_count, has_more, next_before_id }`。 |
| `POST` | `/api/app/v1/feed/:id/read` | 短效 `session_token` | 标记单条已读并广播 `feed.item.updated`。 |
| `POST` | `/api/app/v1/feed/read-all` | 短效 `session_token` | 一键全部已读（带 `until_ts` 防竞态误标新到达项）。 |
| `POST` | `/api/app/v1/feed/:id/archive` | 短效 `session_token` | 归档或取消归档 `{ archived: boolean }`。 |

---

### 7.3 WebSocket 实时协议与增量同步状态机（`WSS /api/app/v1/ws`）

#### 1. 建连、`hybrid-pqc-v1` 双向握手与 `after_seq` 断线补齐流程

```mermaid
sequenceDiagram
  participant Client as Hato App Client
  participant WS as Bun WS Hub (/api/app/v1/ws)
  participant Hub as AppEventHub (SQLite app_events)

  Client->>WS: Upgrade WSS /api/app/v1/ws (无 URL token)
  Client->>WS: auth.hello { suite: "hybrid-pqc-v1", protocol_version: 1, device_id, client_nonce, eph_x25519_pk, eph_mlkem768_ek }
  WS->>WS: 查 device_id 未吊销 -> KEM 封装 -> 双签名 transcript
  WS-->>Client: auth.challenge { server_nonce, eph_x25519_pk, mlkem768_ct, sig_ed25519, sig_mldsa65 }
  Client->>Client: 验服务端双签名 (钉死公钥) -> 解封装派生 session_key -> 设备双签名 transcript
  Client->>WS: auth.prove { sig_ed25519, sig_mldsa65, after_seq: 1042, client: {...} }
  WS->>Hub: 验设备双签名 -> 激活短效 session -> 查询 min_retained_seq, current_seq (假设=1048)

  alt after_seq == null 或 (min_retained_seq > 0 且 after_seq < min_retained_seq - 1) 或 after_seq > current_seq
    WS-->>Client: auth.welcome { session_id, session_expires_at, current_seq: 1048, min_retained_seq: 500, sync_mode: "reset_required", ... }
    Client->>WS: 并行通过 HTTP GET /api/app/v1/timeline & /tasks/active & /feed 全量水合
    Client->>Client: 本地 sync_state.last_seq = 1048
  else min_retained_seq == 0 或 (min_retained_seq - 1 <= after_seq <= current_seq)
    WS-->>Client: auth.welcome { session_id, session_expires_at, current_seq: 1048, min_retained_seq: 500, sync_mode: "delta", active_turn, active_tasks, pending_confirmations, unread_feed_count }
    Note over WS: 服务端先将此连接挂入 live 缓冲队列，再查询 (1042, 1048] 历史事件
    WS-->>Client: sync.batch { events: [seq 1043..1048] }
    WS-->>Client: sync.caught_up { seq: 1048 }
    Note over WS: Flush 期间到达的实时事件 (seq > 1048) 并切入直推模式
  end

  loop 保活心跳 (25s) 与会话静默滚转 (15m)
    Client->>WS: { type: "ping", ts }
    WS-->>Client: { type: "pong", ts, server_ts }
    WS-->>Client: { type: "auth.session_refresh", session_epoch, expires_at }
  end
```

**关键防丢防重不变量**：
- 服务端在查询 `(after_seq, snapshot_seq]` 之前就将该连接注册为订阅者并先缓存在连接内存队列中；待 `sync.batch` 发送完毕后，剔除队列中 `seq <= snapshot_seq` 的重复事件，再顺序 Flush `seq > snapshot_seq` 的新事件并下发 `sync.caught_up`。
- 客户端本地处理所有持久事件均按 `seq` **幂等合并**：若 `event.seq <= local_last_seq` 直接跳过；每批处理完写入本地 IndexedDB 后更新 `local_last_seq` 并防抖（每 2s 或每 20 条）回传 `sync.ack`。

#### 2. 完整 WS 帧类型目录

##### 客户端 → 服务端（Upbound Frames）

```ts
export type ClientWsFrame =
  | {
      type: "auth.hello";
      suite: "hybrid-pqc-v1";
      protocol_version: 1;
      device_id: string;
      client_nonce: string;      // base64url (32B CSPRNG)
      eph_x25519_pk: string;     // base64url (32B)
      eph_mlkem768_ek: string;   // base64url (1184B)
    }
  | {
      type: "auth.prove";
      sig_ed25519: string;       // base64url (64B)
      sig_mldsa65: string;       // base64url (3309B)
      after_seq: number | null;  // 首次水合传 null；已完成空库水合后传 0
      client: {
        app_version: string;
        platform: "web" | "windows" | "macos" | "linux" | "android" | "ios";
        timezone?: string;
      };
    }
  | { type: "ping"; ts: number }
  | {
      type: "chat.send";
      client_msg_id: string;        // 客户端生成 UUIDv7，强幂等键
      thread_id?: "main";           // 默认 "main"
      text?: string;
      media_ids?: string[];         // 先经 HTTP /media/upload 获取
      sticker_id?: string;          // 表情包抽屉一键发送
      reply_to_msg_id?: string;
    }
  | { type: "chat.stop"; turn_id: string }
  | { type: "chat.select_option"; msg_id: string; group_id: string; option_id: string; client_msg_id: string }
  | { type: "confirm.respond"; ticket_id: string; confirm_token: string; approved: boolean }
  | { type: "task.abort"; ticket_id: string }
  | { type: "sync.ack"; seq: number }
  | { type: "presence.focus"; focused: boolean; active_view: "chat" | "library" | "feed" | "settings" };
```

##### 服务端 → 客户端：瞬态控制与流式帧（Ephemeral，无 `seq`，不写 `app_events`）

```ts
export type ServerEphemeralFrame =
  | {
      type: "auth.challenge";
      server_nonce: string;      // base64url (32B CSPRNG)
      eph_x25519_pk: string;     // base64url (32B)
      mlkem768_ct: string;       // base64url (1088B)
      sig_ed25519: string;       // base64url (64B)
      sig_mldsa65: string;       // base64url (3309B)
    }
  | {
      type: "auth.welcome";
      protocol_version: 1;
      server_version: string;
      device_id: string;
      session_id: string;
      session_epoch: number;
      session_expires_at: number; // ms，默认 +20m
      current_seq: number;
      min_retained_seq: number;
      sync_mode: "live" | "delta" | "reset_required";
      companion: {
        name: string;
        avatar_media_id: string | null;
        status: PresenceStatus;
      };
      active_turn: ActiveTurnSnapshot | null;
      active_tasks: AppTaskCard[];
      pending_confirmations: AppConfirmCard[];
      pending_takeover: boolean;
      unread_feed_count: number;
    }
  | { type: "auth.session_refresh"; session_epoch: number; session_expires_at: number }
  | {
      type: "auth.error";
      code: "UNAUTHORIZED" | "DEVICE_REVOKED" | "HANDSHAKE_FAILED" | "SUITE_UNSUPPORTED" | "PROTOCOL_UNSUPPORTED";
      message: string;
    }
  | { type: "pong"; ts: number; server_ts: number }
  | { type: "sync.batch"; events: ServerDurableEvent[] }
  | { type: "sync.caught_up"; seq: number }
  | { type: "sync.reset_required"; current_seq: number; reason: "compacted" | "initial" }
  | {
      type: "chat.ack";
      client_msg_id: string;
      accepted: boolean;
      msg_id?: string;
      turn_id?: string;
      steered?: boolean;            // true 表示命中了活跃轮次插话（steer）
      error?: { code: string; message: string };
    }
  | { type: "presence.state"; status: PresenceStatus; detail_text?: string }
  | { type: "turn.started"; turn_id: string; thread_id: "main"; origin_channel: AppChannel; trigger_msg_id?: string }
  | { type: "turn.status"; turn_id: string; phase: "thinking" | "searching" | "drawing" | "working" | "replying"; label: string }
  | { type: "turn.delta"; turn_id: string; bubble_index: number; delta: string }
  | { type: "turn.bubble_commit"; turn_id: string; bubble_index: number; text: string }
  | { type: "turn.finished"; turn_id: string; final_msg_id?: string }
  | { type: "turn.aborted"; turn_id: string; queued?: boolean }
  | { type: "turn.error"; turn_id: string; message: string; retryable: boolean };

export interface ActiveTurnSnapshot {
  turn_id: string;
  thread_id: "main";
  origin_channel: AppChannel;
  trigger_msg_id?: string;
  phase: "thinking" | "searching" | "drawing" | "working" | "replying";
  label: string;
  committed_bubbles: string[];
  streaming_bubble: string;
}

export type PresenceStatus = "online" | "thinking" | "replying" | "working" | "away";
```

##### 服务端 → 客户端：持久状态增量事件（Durable，严格携带单调递增 `seq`）

```ts
export type ServerDurableEvent =
  | { seq: number; ts: number; thread_id: "main"; type: "message.created"; message: AppMessage }
  | { seq: number; ts: number; thread_id: "main"; type: "message.updated"; message: AppMessage }
  | { seq: number; ts: number; type: "task.card.upsert"; task: AppTaskCard }
  | { seq: number; ts: number; type: "confirm.required"; confirm: AppConfirmCard }
  | { seq: number; ts: number; type: "confirm.resolved"; ticket_id: string; outcome: "approved" | "cancelled" | "expired" | "failed"; summary?: string }
  | { seq: number; ts: number; type: "feed.item.created"; item: AppFeedItem; unread_count: number }
  | { seq: number; ts: number; type: "feed.item.updated"; item: AppFeedItem; unread_count: number }
  | { seq: number; ts: number; type: "library.item.upserted"; item: AppLibraryItem }
  | { seq: number; ts: number; type: "library.item.deleted"; id: string }
  | { seq: number; ts: number; type: "sticker.upserted"; sticker: AppStickerItem }
  | { seq: number; ts: number; type: "sticker.deleted"; id: string }
  | { seq: number; ts: number; type: "takeover.changed"; pending: boolean }
  | { seq: number; ts: number; type: "device.revoked"; device_id: string };
```

#### 3. 混合流式输出与 `[SPLIT]` 防闪烁协议设计

Hato 后端存在两种 Persona 运行循环（`src/persona/agent.ts` 的 `builtin` 与 `src/persona/agy/runtime.ts` 的 `agy`），二者的输出粒度不同，但必须对客户端呈现**一致丝滑的体验**：

1. **`builtin` 循环（`pi-agent-core`）**：
   - 在 `src/persona/turn-telemetry.ts` 监听 `ev.type === "message_update"` 时，新增可选回调 `onTextDelta?: (delta: string) => void`（仅透传 `sub.type === "text_delta"`，绝不泄露 `thinking_delta` 内部思考内容）。
   - `stream-bridge.ts` 维护前缀滑窗缓冲器：
     - 正常字符立即通过 `turn.delta { turn_id, bubble_index, delta }` 推送（按 30–50ms 合并微小 chunk）；
     - 遇到 `[` 时最多缓冲 `delimiter.length`（默认 `[SPLIT]` 共 7 字符）或 `[NO_REPLY]`（10 字符）：匹配 `[SPLIT]`（且不在未闭合代码块内）立即提交 `turn.bubble_commit` 并递增 `bubble_index`；匹配 `[NO_REPLY]` 静默丢弃；失配立即冲刷为 `turn.delta`。
     - 工具调用前产生的 `early_bubbles` 按序发射 `turn.bubble_commit` 并切换 `turn.status`。
2. **`agy` 循环（`AgyPersonaRuntime`）**：
   - `agy` 通过 MCP `reply` 工具按气泡吐出回复，直接映射为 `turn.bubble_commit { turn_id, bubble_index, text }`（前端配以轻微淡入/过渡动效）。
3. **流式草稿 → 持久消息的无缝收敛**：
   - 轮次结束持久化 `raw_messages` 后，服务端先广播 `message.created { seq, message }`，再发 `turn.finished { turn_id, final_msg_id }`；客户端原地替换流式草稿，**零闪烁、零重复气泡**。

#### 4. 断线重连、离线发消息与多设备通知仲裁

- **重连策略**：指数退避 + 随机抖动（`0.5s → 1s → 2s → 4s → 8s → 15s` 上限），同时监听操作系统网络恢复事件（`online`）以及 §4.3 的休眠唤醒/焦点 `ping` 探测，一旦触发立即归零退避重连。
- **离线 Outbox**：网络断开时消息以 `send_state: "pending"` 落入本地 IndexedDB `cached_messages` 与 `outbox_queue`；WS 握手并 `sync.caught_up` 后按序通过 `chat.send`（原 `client_msg_id`）补发；有附件时先补传 `/media/upload`。
- **多设备通知抑制**：服务端依据各设备上报的 `presence.focus` 状态抑制重复弹窗（桌面端聚焦在 `chat` 视图时，次设备静默或延迟 5s 判断 `sync.ack`）。

---

## 8. 与现有 Hato 后端及 `hatod` 的联动改造清单

### 8.1 后端关键改造点（对应真实代码路径）

| 模块路径 | 现状问题 | 改造内容 |
| --- | --- | --- |
| `src/config/types.ts` & `src/config/app.ts` | `ChannelName` 为 `"tg" \| "qq" \| "web"`；无分域双监听与反代配置。 | 收敛为 `ChannelName = "tg" \| "qq" \| "app"`（**正式移除 `"web"`**）；`ProactiveChannelOption` 改为 `"tg" \| "qq" \| "app" \| "last_active"`；新增 `[app]`（`listen`, `public_url`, `trusted_proxies`, `media_max_upload_mb`, `event_retention_days`, `allowed_origins`, `expose_minimal_health`）与 `[console]`（`listen`）配置节。 |
| `src/db/schema.ts` & `src/db/client.ts` | 仅有控制台与 IM 表，未启用 `PRAGMA user_version`。 | 定义 6 张 App 现行表（含 `app_idempotency_keys` 与局部唯一索引 `idx_raw_messages_app_idempotency`）与 `CURRENT_SCHEMA_VERSION = 2`；空库建表写入 `user_version = 2`，已有非空库 Fail-Fast 守卫。 |
| `scripts/migrate-app-v1.ts`（新增） | 尚无 App v1 跨版本外部迁移脚本。 | **独立外部 Sidecar 迁移脚本**（零第三方依赖）：停服窗口内原子完成 6 张表 `'web' -> 'app'` 转换、待确认 JSON 修正、历史附件/贴纸/小本本 `app_media` 回填、`PRAGMA user_version = 2` 推进、`hato.toml` 检查与外部脚本静态审计（支持 `--dry-run`、自动 `VACUUM INTO` 备份与幂等重入）。 |
| `src/gateway/web.ts` & `src/web-console/chat-routes.ts` | 维护旧 `"web"` 渠道的 `WebChatGateway` 与 `/api/chat/send`、`/api/chat/stop`、`/api/chat/media`。 | **正式退役移除**交互式 Web 聊天网关与路由；将原归档会话与 Trace 只读查询收口至 `/api/sessions/*` 与 `/api/traces/*` 供 Console Listener 诊断使用。 |
| `src/web-console/server.ts` → `src/server/` | 单口 `node:http`，无原生 WS，根路径 `/` 托管 Console。 | 重构为 **双监听 `Bun.serve` 实例**（`app_listen` + `console_listen`）+ `trusted_proxies` 中间件 + `pqc-identity.ts`（`hybrid-pqc-v1`）+ `ws-hub.ts`；`/api/internal/events`（仅 Console Listener）的 `channel` 严格拒绝 `"web"`（`400`）。 |
| `packages/protocol/`（新增） | 无前后端共享契约包。 | 输出 HTTP/WS 类型、`AppChannel = "app" \| "qq" \| "tg"`、`hybrid-pqc-v1` transcript 编解码与 Bun ↔ Rust 跨语言测试向量。 |
| `src/gateway/turn-orchestrator.ts` | 存在 `originChannel === "web"` 特判；QQ/TG 轮次未直播至 App。 | 移除 `"web"` 特判；接入 `AppEventHub` / `StreamBridge`，实时直播 QQ/TG 轮次状态与流式气泡至 App，并将 `sendPhotoToUser` 与关键异常提示带附件落库。 |
| `src/persona/runtime-interface.ts` & `src/persona/turn-telemetry.ts` | 未向上层透出 `text_delta` 与工具阶段状态。 | `PersonaHandleUserBatchOptions` 新增可选 `onTextDelta` 与 `onActivityPhase` 回调。 |
| `src/persona/tool-host-factory.ts` & `src/persona/tools/*` & `src/persona/tool-registry.ts` & `src/persona/agy/agent-profile.ts` | 大量 `channel === "web"` 禁用分支；QQ/TG 出站不带附件写 `raw_messages`。 | 全量清理 `"web"` 分支，`[via WEB]` → `[via APP]`；补齐全渠道出站落库投影（`app_media` + `raw_messages` + `AppEventHub`）。 |
| `src/worker/builtin-pi/tools.ts` & `src/memory/open-loop-extractor.ts` & `src/main.ts` | 枚举缺 `"app"`；`send_env_file` 拒绝 `"web"`。 | 全部收敛/扩展为 `"tg" \| "qq" \| "app"`，原生支持 `"app"` 通道。 |
| `src/bootstrap/ticket-notifier.ts` & `src/dispatch/artifact-delivery.ts` | 多处兜底 `"web"`；`verbatim_blocks` 仅在 `!outbound` 入库；交付文件不入时间线。 | 兜底改为 `"app"`；全渠道统一落库 `verbatim_blocks`、交付文件、工单状态与审批卡并广播 `AppEventHub` + `FeedProjector`。 |
| `src/bootstrap/outbound-router.ts` & `src/dispatch/proactive-care.ts` & `src/bootstrap/schedulers.ts` & `src/db/repos/message-repo.ts` | `getLastActiveImChannel()` 仅看 `tg/qq`；主动消息未投影 Feed。 | 扩展为 `getLastActiveChannel()`（覆盖 `tg`/`qq`/`app`）；投递 QQ/TG 时同步写入主时间线与 `app_feed_items`。 |
| `src/db/repos/trace-repo.ts` & `src/web-console/stats-routes.ts` | `byChannel` 写死 `{ tg, qq, web }`；`/api/health` 缺字段。 | `byChannel` 改为 `{ tg, qq, app }`；Console Listener `/api/health` 补充 `schemaVersion: 2` 与 `appProtocol: { min: 1, max: 1 }`。 |
| `web/vite.config.ts` & `web/src/App.tsx` & `web/src/components/console/{ChatPanel,OverviewPanel}.tsx` | Vite `base` 为 `'/'`；Console 含交互式 Chat 页签。 | `vite.config.ts` 设 `base: '/console/'`；移除 Console 交互聊天，保留只读 **Traces & Sessions**；Overview 改为 `tg / qq / app`，新增「配对 Hato App 设备」（含二维码与公钥指纹展示）。 |

### 8.2 与 `hatod` 不可变版本目录与发布管线的衔接

1. **服务端自包含压缩包布局更新**：
   ```text
   /opt/hato/releases/v0.2.0/
   ├── manifest.json                 # 声明 db_schema_version: 2, app_protocol_version: 1（可选 migration_script）
   ├── bin/hato                      # bun build --compile --external playwright-core
   ├── app/dist/                     # [新增] Hato App 新版 Web SPA 静态产物 (App Listener /)
   ├── web/dist/                     # Hato Ops Console 静态产物 (Console Listener /console)
   ├── scripts/migrate-app-v1.ts     # [新增] 零依赖外部 Sidecar 迁移脚本
   ├── prompts/
   └── node_modules/playwright-core/
   ```
   `scripts/pack-release.sh` 与 `hatod/scripts/pack-binary-release.sh` 同步纳入 `app/dist/`（必填校验）与 `scripts/migrate-app-v1.ts` 打包检查。
2. **前后端独立升级、跨 Schema 迁移与安全回滚**：
   - 服务端由 `hatod` 探测 **Console Listener** `http://127.0.0.1:3821/api/health`（不依赖对公 App Listener `:3820`，且 `hatod` 可选 TCP 管理端口固定避让至 `127.0.0.1:3822`）执行原子升级与回滚；跨 Schema 升级按 §6.3 先快照后迁移，回滚旧版靠 `VACUUM INTO` 快照与 `SchemaFingerprint` 原子还原数据库。
   - 桌面客户端由 `tauri-plugin-updater` 独立检查 GitHub Releases 的客户端构建产物（`latest.json`）。
3. **`hatod` 运维面板仅驻留于内网 `/console`**：
   - 后续在 Console Listener 增加受 Console Master Token 保护的 `/api/ops/hatod/*`（内部仅通过 `<root>/state/hatod.sock` 转发到 `hatod`）；该能力物理不存在于 App Listener 上。

---

## 9. 分阶段实施路线图与验收门禁

### Phase 0：底座拆分、分域双监听、`hybrid-pqc-v1` 协议与外部 Sidecar 迁移
- **交付物**：
  - 主仓库启用 Bun workspaces，建立 `packages/protocol`（完整 HTTP + WS 契约 + `hybrid-pqc-v1` transcript 编解码与 Bun ↔ Rust 跨语言测试向量）。
  - 重构 `src/server/` 实现物理分域双监听 `Bun.serve`（`app_listen` vs `console_listen`）与 `trusted_proxies` 中间件；实现 `pqc-identity.ts`（服务端 64B 混合身份种子、`Ed25519 + ML-DSA-65` 双签名、`X25519 + ML-KEM-768` 封装、主动安全告警）。
  - 正式移除 `"web"` 渠道，退役 `src/gateway/web.ts` 与 `/api/chat/send`；现有 `web/` 迁至 `/console/`（`base: '/console/'`）并切为只读 `Traces & Sessions` 诊断后台，新增「配对 Hato App 设备」二维码/指纹卡片与 `hato pair` CLI；`/api/internal/events` 严格拒绝 `"web"`（`400`）。
  - 交付独立外部 Sidecar 迁移脚本 `scripts/migrate-app-v1.ts` 与 `openDatabase()` 的 `PRAGMA user_version === 2` Fail-Fast 守卫。
- **验收门禁**：
  - `bun run typecheck`、`bun run typecheck:tests`、`bun test` 全绿；
  - **物理分域隔离测试**：向 App Listener 请求任意 `/console`、`/api/config/*`、`/api/logs/*`、`/api/app-pairing/*`、`/api/internal/events` 一律返回 `404`；
  - **`trusted_proxies` 防伪造测试**：非可信 IP 携带伪造 `X-Forwarded-For` / `X-Forwarded-Proto` 被严格忽略；
  - **`hybrid-pqc-v1` 跨语言向量测试**：Bun 与 Rust 对固定种子与 transcript 产出的公钥、密文、双签名与派生 `session_key` 逐字节一致，篡改任一字节均 fail-closed 拒连；
  - **零 `"web"` 残留与迁移脚本闭环单测**：验证 `--dry-run`、原子回滚、幂等重入、零 `'web'` 断言、`PRAGMA quick_check`、未迁移旧库启动 Fail-Fast 拒绝及单设备吊销 1 秒内踢断 WS。

### Phase 1：MVP 闭环（全渠道统一主时间线 + Web App `/` + Tauri 2.0 桌面端 v0.1）
- **交付物**：
  - 完成 `/api/app/v1/*` 核心对话、媒体上传/安全下载、表情包抽屉、任务卡与审批卡、以及 `WSS /api/app/v1/ws`（`hybrid-pqc-v1` 握手 + `after_seq` 增量补齐 + 混合流式输出 + `[SPLIT]` 防闪烁）。
  - 补齐 §3.4 中的 5 处全渠道同步盲区。
  - 完成 `app/` 主对话视图（带 `QQ` / `TG` 轻量来源角标）、极简设置视图、扫码/配对码引导页，以及 Web 与桌面端共享的 IndexedDB（Dexie）缓存与休眠唤醒假连检测。
  - 跑通 Tauri 2.0 桌面三端壳（Rust 64B 私钥加密保险箱 `vault.v1.json` + `0600` `vault.key`、`hato-media://` 本地磁盘 LRU 缓存、macOS Overlay / Windows 自定义标题栏、系统托盘 + 未读红点、关闭最小化到托盘、全局快捷键、原生通知与焦点抑制、`tauri-plugin-opener` 跳内网 `/console`）。
- **验收门禁**：
  - **全渠道无盲区验收**：QQ / TG 收发文本、图片、贴纸、文件、代码 Diff、后台任务与 Tier 2 确认卡 100% 实时投影到 Hato App 并可交互；
  - 断网/合盖休眠期间发 10 条消息后恢复网络，带 `after_seq` 零丢失零重复补齐；
  - 桌面端冷启动秒渲染本地 IndexedDB 缓存，WebView JS 运行时无法接触 64B 设备私钥种子。

### Phase 2：Library 作品墙、Feed 动态流与桌面体验打磨（v0.2）
- **交付物**：
  - 完成 `Library` 视图（小本本画廊/资料墙、语义+本地搜索、对话图片一键收藏、文件本机保存）。
  - 完成 `Feed` 视图（`FeedProjector` 聚合早报/定时脚本摘要/主动关怀/外部事件/任务交付、未读角标、一键转入对话续聊）。
  - 桌面专属增强：一键截屏发图、Quick Ask 迷你浮窗（设计单一真源 WS 状态桥接）、拖拽多文件上传；文档附录补充常见外部反代（Nginx / Lucky / Caddy / Tailscale）配置参考片段。
- **验收门禁**：Feed 中不泄露原始 cron 表达式或堆栈日志；Library 图片走缩略图懒加载 + 本地缓存；交付产物在 App 内可预览与下载。

### Phase 3：移动端 Tauri 2.0（Android / iOS）与自动化发布（v0.3）
- **交付物**：
  - 完成移动端响应式底栏、安全区与软键盘视口适配、摄像头扫码配对（含指纹钉扎核验）。
  - GitHub Actions 跨平台构建与签名发布流水线（Win/macOS/Linux + `tauri-plugin-updater` `latest.json` + Android APK/AAB + iOS 构建）。
  - Console Listener `/console` 接入 `hatod` 安全升级与回滚管理面板；`scripts/pack-release.sh` 与 `hatod/scripts/pack-binary-release.sh` 同步纳入 `app/dist/`、`web/dist/` 与 `scripts/migrate-app-v1.ts`。
- **验收门禁**：移动端经用户外部 HTTPS/WSS 入口全链路跑通配对、切后台恢复重连补齐、看图/GIF 与审批交互；桌面端端到端验证一次签名自动更新。
