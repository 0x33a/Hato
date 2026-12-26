# Hato App 部署与反向代理配置指南

Hato 采用**分域双监听**架构，把面向公网的 App 服务与仅限内网/可信网络的运维控制台物理隔离：

- **App Listener（默认 `127.0.0.1:3820`）**：托管新版 Web App（`/`）与 `hybrid-pqc-v1` 加密 API/WebSocket（`/api/app/v1/*`）。所有控制台、配置、日志、配对接口在 App Listener 上物理不存在（固定返回 `404`）。
- **Console Listener（默认 `127.0.0.1:3821`）**：仅绑定 `127.0.0.1` 或 Tailscale/局域网地址，托管 Ops Console（`/console`）、探活端点（`/api/health`）、配对码签发与可选的 `hatod` 运维面板（`/api/ops/hatod/*`）。
- **`hatod` 守护进程（可选）**：默认使用 Unix Socket（`/opt/hato/state/hatod.sock`），如需本地 TCP 接口请绑定 `127.0.0.1:3822` 并配置强鉴权令牌。

## 1. `hato.toml` 与 `hatod.toml` 推荐配置

```toml
[app]
listen = "127.0.0.1:3820"
public_url = "https://hato.example.com"
trusted_proxies = ["127.0.0.1/32", "::1"]
media_max_upload_mb = 50
event_retention_days = 30
allowed_origins = ["https://hato.example.com", "tauri://localhost"]
expose_minimal_health = false

[web.console]
enabled = true
host = "127.0.0.1"
port = 3821
# 绑定非回环地址（如 Tailscale/LAN）时必须配置 auth_token_env：
# auth_token_env = "HATO_CONSOLE_AUTH_TOKEN"
```

若使用 `hatod` 管理进程与升级，请显式指定探活地址指向 Console Listener：

```toml
health_url = "http://127.0.0.1:3821/api/health"
# 可选：若启用本地 TCP 控制 API，请避开 3820/3821
# http_listen = "127.0.0.1:3822"
```

> 仅当反向代理运行在同机时将 `trusted_proxies` 设为 `["127.0.0.1/32", "::1"]`；若反代位于另一台内网主机或 Docker 网桥，请填写精确 CIDR，避免伪造 `X-Forwarded-For` / `X-Forwarded-Proto`。

## 2. 反向代理参考配置（HTTPS + WSS）

公网 TLS 证书与域名终止由用户自管，只需把 HTTPS/WSS 流量转发至 App Listener（`127.0.0.1:3820`）。**不要**把 Console Listener（`3821`）或 `hatod` TCP（`3822`）暴露到公网。

### Nginx

```nginx
map $http_upgrade $connection_upgrade {
    default upgrade;
    ''      close;
}

server {
    listen 443 ssl;
    http2 on;
    server_name hato.example.com;

    ssl_certificate     /etc/letsencrypt/live/hato.example.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/hato.example.com/privkey.pem;

    client_max_body_size 55m;

    location / {
        proxy_pass http://127.0.0.1:3820;
        proxy_http_version 1.1;

        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        # 使用 $remote_addr 覆盖客户端伪造头；若前方还有 CDN，请改为可信 realip 配置
        proxy_set_header X-Forwarded-For $remote_addr;
        proxy_set_header X-Forwarded-Proto $scheme;

        # WebSocket 支持
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection $connection_upgrade;

        proxy_read_timeout 3600s;
        proxy_send_timeout 3600s;
    }
}
```

### Caddy

```caddyfile
hato.example.com {
    reverse_proxy 127.0.0.1:3820
}
```

Caddy 默认自动处理 TLS、HTTP/2 与 WebSocket 升级头。

### Lucky（家庭公网面板）

在 Lucky Web 服务规则中新建子规则：
- **监听类型**：TCP + TLS（绑定域名证书）
- **前端域名**：`hato.example.com`
- **后端地址**：`http://127.0.0.1:3820`
- **WebSocket 支持**：开启
- **透传 `Host` / `X-Forwarded-For` / `X-Forwarded-Proto`**：保持开启

### Tailscale（无需公网域名）

- **Console Listener（运维控制台）**：直接绑定到宿主机 Tailscale IP（如 `100.x.y.z:3821`），并且**必须**设置 `auth_token_env`（例如 `HATO_CONSOLE_AUTH_TOKEN`）；切勿与公网入口混用。
- **App Listener（客户端入口）**：保持监听 `127.0.0.1:3820`，使用 `tailscale serve` 转发：
  ```bash
  tailscale serve --https=443 http://127.0.0.1:3820
  ```
  并将 `[app] public_url` 设为 Tailscale MagicDNS HTTPS 地址，桌面端与浏览器即可免公网端口直连。

## 3. 配对设备

1. 内网打开 Console（如 `http://127.0.0.1:3821/console`），在「配对 Hato App 设备」卡片生成一次性配对码（8 位，5 分钟有效），或执行：
   ```bash
   hato pair
   ```
2. 在 Hato App（网页或桌面端）输入服务地址与配对码（或粘贴 `hato://pair?...` 链接）完成 `hybrid-pqc-v1` 双向指纹钉扎配对。

## 4. 从旧版（schema v1）升级

停服后执行外部迁移脚本（零运行时兼容包袱）：

```bash
bun scripts/migrate-app-v1.ts --db /path/to/hato.db --data-dir /path/to/hato --config /path/to/hato.toml --dry-run
bun scripts/migrate-app-v1.ts --db /path/to/hato.db --data-dir /path/to/hato --config /path/to/hato.toml
```

脚本会在迁移前自动生成 SQLite 快照备份（并在修改 `hato.toml` 前保留备份），完成后再启动新版本 `hato`。
