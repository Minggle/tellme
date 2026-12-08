# TellMe

轻量、本地优先、跨平台（**macOS** / **Windows** / **Android** / **iOS Web & Bark**）的多 AI 工具会话进度监控与完成通知聚合中心。

- **一站式监控 6 类 AI 工具**：统一聚合 Claude Code、Antigravity、agy CLI、Codex、DeepSeek Harness 与 ChatGPT 桌面端的运行进度、待审批提醒与完成通知。
- **开箱即用，三端原生安装包**：直接从 Releases 下载 macOS 菜单栏应用（`.dmg`）、Windows 安装包（`.exe`）与 Android 推送客户端（`.apk`），免手动折腾脚本。
- **多端多机灵活同步**：支持局域网 Wi-Fi、Tailscale、Alma Relay 免费公网中继、自建 Docker 云端中心 Hub 与 iPad/iPhone Bark 锁屏推送，看板内扫码即可配对。
- **零侵入、弱网零阻塞**：工具适配器自动备份原配置无损共存，默认 `1500ms` 超时静默失败，绝不卡顿 AI 工具；后端基于 Node.js `>= 22` 零第三方依赖，运行数据与密钥严格隔离在用户主目录 `~/.tellme/`。

---

## 快速安装（推荐）

直接前往 [**GitHub Releases**](https://github.com/Minggle/tellme/releases/latest) 下载对应平台的最新安装包即可（桌面端运行 Hub 需本机已安装 Node.js `>= 22`）：

| 平台 | 下载文件 | 安装与使用方式 |
| :--- | :--- | :--- |
| **macOS** (13+) | `TellMe-macOS.dmg` | 打开 DMG 将 `TellMe.app` 拖入「应用程序」并双击启动（内置 Hub、菜单栏小组件与工具适配器） |
| **Windows** (10/11) | `TellMe-Setup.exe` | 运行安装向导一键完成安装（内置 Hub、系统托盘、工具适配器与开机自启）；若仅连远程 Hub 可直接用免安装 `TellMe.exe` |
| **Android** | `TellMe-Android.apk` | 安装后打开桌面端看板 **「📱 手机」**，扫码一键配对并后台保活接收推送 |
| **iPhone / iPad** | 无需安装包 | 扫码用 Safari 打开 Web/PWA 看板，或在桌面端 **「📱 手机 → 🍎 iPad Bark」** 填入 Bark Device Key 接收锁屏推送 |

### macOS 首次启动说明
- 菜单栏出现 TellMe 状态圆点即启动成功：悬停 `0.2s` 弹出紧凑看板，左键钉住弹窗，右键可打开完整 Web 看板、设置开机自启、静音或退出。
- 由于应用为 ad-hoc 签名，首次打开若提示「无法验证开发者」，可在 **系统设置 → 隐私与安全性** 点击「仍要打开」，或在终端执行一次：
  ```bash
  xattr -dr com.apple.quarantine /Applications/TellMe.app
  ```
- **可选（仅监听 ChatGPT 桌面通知）**：在 **系统设置 → 隐私与安全性 → 完全磁盘访问权限** 中勾选 `TellMe.app`（或运行 Hub 的 `node`）；未授权时会自动安全降级，不影响其他 5 类工具。

### Windows 首次启动说明
- 安装完成后会自动启动并在右下角系统托盘显示五态圆点图标，单击可打开紧凑看板，右键可进入设置或打开完整 Web 看板。
- **可选（仅监听 ChatGPT 桌面通知）**：如首次提示通知访问权限受限，请在 **Windows 设置 → 隐私和安全性 → 通知** 中开启「允许应用访问你的通知」。

---

## 目录

- [快速安装（推荐）](#快速安装推荐)
- [五态优先级模型](#五态优先级模型)
- [支持接入的 6 类 AI 工具](#支持接入的-6-类-ai-工具)
- [多端与多机接入方案总览](#多端与多机接入方案总览)
- [多机云端中心 Hub（Docker 部署 + 本机异步同步）](#多机云端中心-hubdocker-部署--本机异步同步)
- [macOS + Windows 通过 Tailscale 多机汇总](#macos--windows-通过-tailscale-多机汇总)
- [通过 Alma Relay 实现公网远程推送（无需 Tailscale）](#通过-alma-relay-实现公网远程推送无需-tailscale)
- [Web / PWA 看板与手机扫码](#web--pwa-看板与手机扫码)
- [远程推送扩展口与移动端客户端](#远程推送扩展口与移动端客户端)
- [开发者指南（从源码运行与构建）](#开发者指南从源码运行与构建)
- [License](#license)

---

## 五态优先级模型

TellMe 将不同 AI 工具的生命周期归一化为统一 **5 级优先级状态**，同时支持「**按工具分组（默认）**」与「**全局优先级列表**」视图及主机筛选：

| 优先级 | 状态标识 | 视觉圆点 | 颜色 | 含义与触发行为 |
| :---: | :--- | :---: | :--- | :--- |
| **P1** | `waiting_input` | 🟡 | `#F59E0B` | **等待审批 / 确认**：需要人工干预（如工具权限审批、提问阻塞），置顶提醒 |
| **P2** | `completed` + `unread` | 🟢 | `#10B981` | **已完成 · 未读**：任务/回合结束且尚未查看，触发系统通知与提示音 |
| **P3** | `error` + `unread` | 🔴 | `#EF4444` | **异常 · 未读**：工具执行出错或中断，尚未查看 |
| **P4** | `running` | 🔵 | `#3B82F6` | **进行中**：AI 正在思考、执行工具或生成输出（实时显示已耗时） |
| **P5** | `completed`/`error` + `read` 或 `idle` | ⚪ | `#64748B` | **已读 / 空闲**：已点击确认或尚未开始新任务的会话 |

- 点击单条会话可**标为已读**（保留最近活跃时间顺序，状态色回落为 ⚪），在桌面端同时支持一键**唤起对应工具窗口**（`/api/sessions/:id/focus`）。
- 同一组内按 `优先级 -> 最近活跃时间倒序 -> id` 排列；分组视图中按组内最高优先级（`minPriority`）与最新活跃时间排序。

---

## 支持接入的 6 类 AI 工具

| 工具 | 规范名 (`tool`) | 接入机制 | 无损共存与特殊说明 |
| :--- | :--- | :--- | :--- |
| **Claude Code** | `claude` | `~/.claude/settings.json` Hooks (`claude-adapter.mjs`) | 仅追加 TellMe hook 条目，完整保留既有配置；卸载可精准剥离或回滚备份 |
| **Antigravity** | `antigravity` | `~/.gemini/config/hooks.json` (`antigravity-adapter.mjs`) | 仅新增/更新顶层 `"tellme"` 键，不触碰其他工具配置；所有退出路径向 `stdout` 输出 `{}` |
| **agy CLI** | `agy` | `~/.gemini/config/hooks.json` (`antigravity-adapter.mjs`) | 根据 `transcriptPath` 含 `antigravity-cli` 自动识别归类为 `agy` |
| **Codex** | `codex` | `codex-notify-wrapper.mjs` + `~/.codex/state_5.sqlite` 只读轮询 | 自动备份 `~/.codex/config.toml`，将原 `notify` 命令保存至 `~/.tellme/codex-notify-upstream.json` 并**优先透传执行**后再异步上报；SQLite 仅使用只读短连接轮询 |
| **DeepSeek Harness** | `deepseek_harness` | `adapters/dsh-plugin/` (Cordis 插件) 或 `dsh-notify-me` Webhook | 原生监听 `session/event` 与 `session/disposed`；也可直接将 Webhook 指向 `http://127.0.0.1:3789/api/events`，详见 [adapters/dsh-plugin/README.md](./adapters/dsh-plugin/README.md) |
| **ChatGPT 桌面端** | `chatgpt` | macOS `usernoted` 只读监听 / Windows `win-notify-watcher.ps1` | **macOS** 需授予完全磁盘访问权限（未授权时安全降级）；**Windows** 通过 WinRT `UserNotificationListener` 过滤 ChatGPT 通知 |

---

## 多端与多机接入方案总览

TellMe 原生支持按不同网络环境与设备数量灵活组合 5 种接入方式，全部可在看板 **「📱 手机」** 面板中可视化配置并生成对应离线二维码：

| 接入通道 / 方案 | 适用场景 | 是否需要公网服务器 | 实时传输 | 配置入口 |
| :--- | :--- | :---: | :--- | :--- |
| **📶 局域网 Wi-Fi** | 手机与单台电脑在同一 Wi-Fi 下 | 不需要 | HTTP + SSE (`/api/stream`) | 看板 → 📱 手机 → 局域网 Wi-Fi 扫码 |
| **🌐 Tailscale 组网** | 多台电脑/手机均安装 Tailscale（含主从汇总） | 不需要 | HTTP + SSE (`/api/stream`) | 看板 → 📱 手机 → Tailscale 扫码 |
| **☁️ Alma Relay 远程中继** | 单台电脑在公司/家里内网，手机不装 Tailscale 远程收推送 | 免费 Cloudflare Workers | WSS (`/api/ws`, 45s 无唤醒 Ping) | 看板 → 📱 手机 → ☁️ 远程中继 |
| **🖥️ 多机云端中心 Hub（推荐多地多机）** | **两台及以上电脑分布在不同地点、各自开关机**，一部手机同时监控并保留离线历史 | 自建 VPS / ECS / NAS（Docker） | HTTPS + SSE (`/api/stream`) | 看板 → 📱 手机 → 🖥️ 多机云端 |
| **🍎 iPad / iPhone Bark** | iOS / iPadOS 锁屏通过苹果 APNs 秒收通知（无需开发者账号） | 免费 Bark 服务 | APNs 推送 | 看板 → 📱 手机 → 🍎 iPad Bark |

---

## 多机云端中心 Hub（Docker 部署 + 本机异步同步）

如果你有多台电脑分布在不同地点（例如公司 Mac + 家里 Windows，彼此会各自合盖/关机），且希望通过**同一部手机**实时监控全部电脑并在电脑关机后仍可查阅历史，推荐使用 **Docker 云端中心 Hub + 本机异步 Upstream 转发**：

```text
公司电脑 (本机 Hub + 菜单栏) ──异步 HTTPS POST──┐
                                                 ├──▶ 云端中心 Hub (ECS / NAS Docker) ◀── 手机 APK / Web / iPad
家里电脑 (本机 Hub + 菜单栏) ──异步 HTTPS POST──┘
```

- **本机体验零损失**：每台电脑依然保留本机 Hub（菜单栏秒开、一键唤起本地窗口、断网完全不影响 AI 工具）；本机落库后自动以 `3000ms` 超时异步同步事件、已读与删除状态到中心 Hub。
- **隔离与防环路**：本机执行「全部已读」时自动限定当前 `hostAlias`（绝不误清其他电脑未读）；转发请求携带 `X-TellMe-Upstream-Hop: 1` 彻底杜绝环路。

### 1. 在云服务器（ECS / VPS / NAS）一键 Docker 部署

```bash
# 1) 复制环境变量模板并生成强随机 Token
cp .env.example .env
# 编辑 .env，将 TELLME_TOKEN 替换为 `openssl rand -hex 24` 生成的随机密钥
# 若前置 Nginx / Caddy HTTPS 反代，建议将 TELLME_PUBLISH_BIND 设为 127.0.0.1

# 2) 构建并后台启动（基于 node:22-alpine，零第三方 npm 依赖，数据持久化在 /data 卷）
docker compose up -d --build

# 3) 验证健康状态（未带 Token 访问 /api/sessions 将返回 401）
curl -sf http://127.0.0.1:3789/api/health
```

若使用 Nginx 挂 HTTPS 域名反代，**务必为 `/api/stream` 关闭缓冲并延长超时**（避免 SSE 被缓冲或 60s 掐断）：

```nginx
location = /api/stream {
    proxy_pass http://127.0.0.1:3789;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header Connection "";
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_buffering off;
    proxy_cache off;
    chunked_transfer_encoding on;
    proxy_read_timeout 3600s;
}

location / {
    proxy_pass http://127.0.0.1:3789;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
}
```

### 2. 在每台电脑的看板中可视化配置（无需手写配置文件）

打开本机 TellMe 看板 → **「📱 手机」→「🖥️ 多机云端」**：
1. 勾选 **「启用多机云端中心 Hub 异步同步」**；
2. 填入 **本机显示名称**（用于手机端区分不同电脑，如 `公司-Mac`、`家里-Win`）；
3. 填入 **云端中心 Hub 地址**（如 `https://tellme.example.com`）与云端 `.env` 中的 **`TELLME_TOKEN`**；
4. 点击 **「🔍 测试连通」** 确认地址与鉴权通过后，点击 **「保存并启用」**；
5. 下方会自动生成 **云端中心 Hub 专属手机对接二维码**（支持切换 **🤖 安卓 APK 扫码** 与 **🌐 Web / iPad 扫码**），直接拿手机扫码即可同时监控所有电脑（也可在「🤖 安卓 APK」/「🌐 Web / iPad」的 **「🖥️ 云端中心 Hub」** 通道扫码）。

> 同样支持在 `~/.tellme/config.json` 中配置 `upstream: { enabled, url, token, timeoutMs }` 或使用环境变量 `TELLME_UPSTREAM_ENABLED` / `TELLME_UPSTREAM_URL` / `TELLME_UPSTREAM_TOKEN` / `TELLME_UPSTREAM_TIMEOUT_MS`。

---

## macOS + Windows 通过 Tailscale 多机汇总

将 Mac 设为统一 Hub，Windows 笔记本/台式机通过 Tailscale 内网 IP 或 MagicDNS 实时汇总到同一看板：

### 1. 生成共享鉴权 Token（推荐）

由于 Hub 默认监听 `0.0.0.0:3789` 对 Tailscale / 局域网开放，跨机汇总建议配置共享 `token`（本机回环 `127.0.0.1` 默认可免密访问，远程访问需通过 `Authorization: Bearer <token>`、`X-TellMe-Token` 或 `?token=<token>` 鉴权）。

在 Mac 与 Windows 的 `~/.tellme/config.json` 中分别配置：

**Mac 端（Hub 主机）`~/.tellme/config.json`**：
```json
{
  "hubUrl": "http://127.0.0.1:3789",
  "listenHost": "0.0.0.0",
  "listenPort": 3789,
  "token": "replace-with-your-32-hex-token",
  "allowLoopbackWithoutToken": true,
  "hostAlias": "Mac-Mini",
  "muted": false,
  "nativeNotifications": true
}
```

**Windows 端（远程上报机）`%USERPROFILE%\.tellme\config.json`**：
```json
{
  "hubUrl": "http://100.x.y.z:3789",
  "token": "replace-with-your-32-hex-token",
  "hostAlias": "Windows-PC"
}
```

也可通过环境变量覆盖（优先级高于配置文件）：
- `TELLME_URL` / `TELLME_HUB_URL`：覆盖 `hubUrl`（如 Tailscale IP `http://100.x.y.z:3789` 或 MagicDNS `http://your-mac.tailnet.ts.net:3789`）
- `TELLME_TOKEN`：覆盖 `token`
- `TELLME_HOST_ALIAS`：覆盖当前主机显示名称

多台电脑即使同时出现同名会话（如 `"default"`），Hub 会按 `(host, tool, rawSessionId)` 自动生成确定性复合主键，互不覆盖且可在看板顶部按主机一键筛选。

---

## 通过 Alma Relay 实现公网远程推送（无需 Tailscale）

如果手机不想常驻 Tailscale，可结合自建的 **[Alma Relay](https://github.com/yetone/alma-relay)**（支持 **Cloudflare Workers 免费套餐** 或 **Docker / VPS**），由桌面端 TellMe Hub 主动建立加密出站隧道：

```text
TellMe Hub (Mac/Win) ──出站 WSS /agent──▶ Alma Relay ◀──WSS /c/<code>/api/ws── TellMe APK / Web
```

### 1. 在看板中一键配置（推荐）

打开 TellMe 看板 → **「📱 手机」→「☁️ 远程中继」**：
1. 勾选 **「启用 Alma Relay 远程中继隧道」**；
2. 填入你的中继地址（例如 `https://alma-relay.example.com`）；
3. 若中继启用了 `RELAY_REGISTRATION_KEY`，将其填入密钥框；
4. 连接码留空点击 **「保存并连接」**，Hub 会自动生成 256 位随机连接码并建立连接，状态变为 **🟢 已连接** 后，切回 **「🤖 安卓 APK」** 或 **「🌐 Web / iPad」** 下的 **「☁️ 远程中继」** 通道扫码即可配对。

### 2. 也支持配置文件或环境变量

在 `~/.tellme/config.json` 中配置（或使用环境变量 `TELLME_RELAY_ENABLED` / `TELLME_RELAY_URL` / `TELLME_RELAY_CODE` / `TELLME_RELAY_KEY`）：

```json
{
  "relay": {
    "enabled": true,
    "url": "https://alma-relay.example.com",
    "code": "留空首次启动自动生成",
    "key": "你的 RELAY_REGISTRATION_KEY（可选）"
  }
}
```

> **Cloudflare Workers 免费版省电/休眠优化**：中继模式下，Web 看板与 Android APK（`v0.0.3+`）均自动走 **WebSocket（`/api/ws`）** 替代长连 SSE，且 APK 使用 45 秒协议层 `Ping`（由 Cloudflare 边缘自动应答，不唤醒 Durable Object），实现零服务器成本与极低功耗远程推送。

---

## Web / PWA 看板与手机扫码

启动 Hub 后，直接访问 `http://127.0.0.1:3789/`：

- **4 种响应式布局**：宽屏副屏多列网格（`>= 960px`）、桌面窄边栏单列、手机竖屏触控大按钮，以及菜单栏超紧凑模式（`/?mode=menubar`）。
- **4 通道离线二维码切换**：点击顶栏「扫码」或「📱 手机」面板，可一键切换 **📶 局域网 Wi-Fi**、**🌐 Tailscale (`100.x` / MagicDNS)**、**☁️ 远程中继** 与 **🖥️ 云端中心 Hub** 离线 SVG 二维码；若启用了 `token`，二维码会自动携带免密凭证（APK 模式下自动封装为 `tellme://pair?url=...&token=...` 一键配对）。
- **提示音与震动**：内置 Web Audio API 合成双音调完成/待审批提示音（无需外部音频文件），移动端支持 `navigator.vibrate`。
- **HTTP 与 HTTPS 安全上下文说明**：
  - 通过局域网 HTTP（`http://192.168.x.x:3789`）或 Tailscale HTTP（`http://100.x.y.z:3789`）打开时，现代浏览器会限制非安全上下文下的 `Service Worker` 与 `Screen Wake Lock`（屏幕常亮）；前端已做完整能力检测，**不会报错**，实时 SSE 推送、状态渲染与提示音功能均可正常使用。
  - 若通过 HTTPS（如 `tailscale serve`）访问，即可启用完整 PWA 安装与 Wake Lock 防息屏。

---

## 远程推送扩展口与移动端客户端

- **远程推送钩子 (`src/notifier-hook.mjs`)**：内置 `ntfy`、`bark`、`webhook` 通道与 `registerNotifier(name, handler)` 扩展口。iPhone / iPad 可直接在看板 **「📱 手机」→「🍎 iPad Bark」** 填入 Bark Device Key，实现锁屏 APNs 秒达通知。
- **Android 原生客户端 (`android/`)**：支持局域网 / Tailscale（SSE）与 Alma Relay 公网中继（OkHttp WSS + 45s 边缘无唤醒 Ping）两种后台保活推送模式，支持扫码一键配对与自动开机恢复，详见 [android/README.md](./android/README.md)。

---

## 开发者指南（从源码运行与构建）

普通用户直接从 [Releases](https://github.com/Minggle/tellme/releases/latest) 安装即可；如需二次开发、调试或自行打包，可按以下步骤从源码运行（需 Node.js `>= 22.0.0`）：

```bash
# 1) 运行全部单元测试与端到端测试（临时目录隔离，不触碰 ~/.tellme）
npm test

# 2) 安装 / 卸载本机 6 类 AI 工具适配器（加 --dry-run 可仅预览）
npm run install:adapters
npm run uninstall:adapters

# 3) 本地启动 Hub（http://127.0.0.1:3789）
npm start
```

各平台打包与服务脚本：
- **macOS 独立应用与 DMG**：`bash menubar/build-app.sh`（输出 `dist/TellMe-macOS.dmg`，加 `--install` 可直接覆盖安装到 `/Applications/TellMe.app`）；若以源码 + `launchd` 模式托管，可执行 `bash launchd/install-service.sh` / `bash launchd/uninstall-service.sh`（勿与 `/Applications/TellMe.app` 同时运行）。
- **Windows 托盘脚本与自启**：见 `windows/install-startup.ps1`、`windows/uninstall-startup.ps1` 与 `windows/installer/TellMe.iss`。
- **Android APK**：见 [android/README.md](./android/README.md)。

<details>
<summary>仓库目录结构</summary>

```text
tellme/
├── package.json                 # Node.js >= 22, type: module, 0 第三方依赖
├── Dockerfile / docker-compose.yml / .env.example  # 云端中心 Hub Docker 部署
├── src/                         # Hub 服务端、SQLite 持久化、Relay、Upstream 与 Watchers
├── adapters/                    # 6 类 AI 工具适配器、dsh-plugin 与安装/卸载脚本
├── public/                      # 统一 Web / PWA 前端（支持 /c/<code>/ 前缀与 WS）
├── menubar/                     # macOS TellMe.app (Swift 6 + AppKit + WKWebView)
├── launchd/                     # macOS LaunchAgents 安装与卸载脚本
├── windows/                     # Windows 客户端、托盘、通知监听与 Inno Setup 安装脚本
├── android/                     # 原生 Kotlin Android APK（支持 SSE 与中继 WSS 保活）
└── test/                        # node:test 自动化测试套件
```

</details>

### 常见问题

1. **检查 Hub 健康状态与 Watcher 状态**：
   ```bash
   curl -s http://127.0.0.1:3789/api/health
   curl -s http://127.0.0.1:3789/api/info
   ```
2. **Codex 原有通知失效？**
   检查 `~/.tellme/codex-notify-upstream.json` 是否正确记录了原命令；`codex-notify-wrapper.mjs` 会优先透传执行原命令，与 Hub 是否在线无关。
3. **手机扫码连接不上？**
   确认 Mac/Windows 防火墙允许 `3789` 端口入站；跨网段请切换到扫码面板的 **Tailscale**、**远程中继** 或 **云端中心 Hub** 标签页。
4. **开启适配器调试日志**：
   设置 `TELLME_DEBUG=1` 后运行对应命令，错误详情会输出到 `stderr`（退出码仍恒为 `0`，不阻塞工具）。

---

## License

[MIT](./LICENSE)
