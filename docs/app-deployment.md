# Hato App 部署与反向代理配置指南

Hato 采用**分域双监听**架构，把面向公网的 App 服务与仅限内网/可信网络的运维控制台物理隔离：

- **App Listener（默认 `:3820`）**：托管新版 Web App（`/`）与 `hybrid-pqc-v1` 加密 API/WebSocket（`/api/app/v1/*`）。所有控制台、配置、日志、配对接口在 App Listener 上物理不存在（固定返回 `404`）。
- **Console Listener（默认 `:3819`）**：仅绑定 `127.0.0.1` 或 Tailscale/局域网地址，托管 Ops Console（`/console`）、配对码签发与可选的 `hatod` 运维面板（`/api/ops/hatod/*`）。

## 1. `hato.toml` 推荐配置

```toml
[app]
listen = "0.0.0.0:3820"
public_url = "https://hato.example.com"
trusted_proxies = ["127.0.0.1/32", "::1/128"]
media_max_upload_mb = 30
event_retention_days = 90
allowed_origins = ["https://hato.example.com", "tauri://localhost"]
expose_minimal_health = false

[console]
listen = "127.0.0.1:3819"
```

> 仅当反向代理运行在同机时将 `trusted_proxies` 设为 `127.0.0.1/32`；若反代位于另一台内网主机或 Docker 网桥，请填写精确 CIDR，避免伪造 `X-Forwarded-For` / `X-Forwarded-Proto`。

## 2. 反向代理参考配置（HTTPS + WSS）

公网 TLS 证书与域名终止由用户自管，只需把 HTTPS/WSS 流量转发至 App Listener（`127.0.0.1:3820`）。**不要**把 Console Listener（`3819`）暴露到公网。

### Nginx

```nginx
server {
    listen 443 ssl http2;
    server_name hato.example.com;

    ssl_certificate     /etc/letsencrypt/live/hato.example.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/hato.example.com/privkey.pem;

    client_max_body_size 35m;

    location / {
        proxy_pass http://127.0.0.1:3820;
        proxy_http_version 1.1;

        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;

        # WebSocket 支持
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";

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

- 直接将 `[console] listen` 绑定到宿主机 Tailscale IP（如 `100.x.y.z:3819`），或用 `tailscale serve` 转发：
  ```bash
  tailscale serve --https=443 http://127.0.0.1:3820
  ```
- 将 `[app] public_url` 设为 Tailscale MagicDNS HTTPS 地址，桌面端与浏览器即可免公网端口直连。

## 3. 配对设备

1. 内网打开 `/console`，在「配对 Hato App 设备」卡片生成一次性配对码（8 位，5 分钟有效），或执行：
   ```bash
   hato pair
   ```
2. 在 Hato App（网页或桌面端）输入服务地址与配对码（或粘贴 `hato://pair?...` 链接）完成 `hybrid-pqc-v1` 双向指纹钉扎配对。

## 4. 从旧版（schema v1）升级

停服后执行外部迁移脚本（零运行时兼容包袱）：

```bash
bun scripts/migrate-app-v1.ts --db /path/to/hato.db --dry-run
bun scripts/migrate-app-v1.ts --db /path/to/hato.db
```

脚本会在迁移前自动生成 SQLite 快照备份，完成后再启动新版本 `hato`。
