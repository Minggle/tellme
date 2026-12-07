# TellMe — Agent & Developer Guide

本文件面向参与 `tellme` 仓库开发的 AI Agent 与开发者，记录核心架构约束、关键防线与常见踩坑点。

## 核心设计约束

1. **后端零第三方 npm 依赖**：
   - 仅使用 Node.js `>= 22` 原生模块（`node:http`、`node:sqlite`、`node:crypto`、全局原生 `WebSocket` / `fetch`）。
   - 严禁向 `package.json` 引入运行时 `dependencies`。
2. **运行期数据与密钥严格隔离**：
   - 配置文件（`~/.tellme/config.json`）、SQLite 数据库（`~/.tellme/tellme.db`）和备份目录（`~/.tellme/backups/`）全部存于用户主目录，**绝不提交进仓库**。
   - 严禁将个人域名、`TELLME_TOKEN`、`RELAY_REGISTRATION_KEY`、Bark Key 或中继连接码硬编码到代码或文档中。
3. **适配器弱网/断连零阻塞**：
   - `adapters/*` 上报默认 `1500ms` 超时静默失败，进程退出码恒为 `0`，绝不能阻塞宿主 AI 工具（Claude Code / Codex / Antigravity / DSH 等）。
   - `adapters/install-adapters.mjs` 必须保持无损共存（保留 `herdr`、`SkyComputerUseClient` 等既有配置）。

## 架构要点

- **Hub 服务端（`src/server.mjs`）**：
  - 本地 HTTP + SSE（`/api/stream`）+ SQLite WAL 持久化（`src/store.mjs`）。
  - 五态优先级模型定义在 `src/protocol.mjs`：`waiting_input` > `completed+unread` > `error+unread` > `running` > `read/idle`。
  - 本地回环默认可免密（`allowLoopbackWithoutToken: true`），但只要检测到 `X-Forwarded-For` / `Forwarded` / `X-Real-IP` / `X-Forwarded-Host` 即强制校验 `TELLME_TOKEN`。
- **Alma Relay 远程中继客户端（`src/relay-client.mjs`）**：
  - 桌面端主动出站连接 `wss://<relay>/agent?th=<sha256(code)>`（兼容 `alma-relay` 协议 v2 与断线 `resume`），无需公网 IP 或 Tailscale。
  - **安全红线**：`relay-client.mjs` 将 `hreq` 转发给 `127.0.0.1:<port>` 时，**必须强制附带 `X-Forwarded-For` 头**，绝不能触发本机回环免密绕过。
  - **Cloudflare Workers Hibernation 优化**：中继路径下的长连实时流统一走 `/api/ws` 虚拟 WebSocket（在 Hub 进程内直连事件广播，不另起本地 WS 服务），避免长连 SSE 锁死 Durable Object 无法休眠；`/api/ws` 鉴权通过 URL 查询参数 `?token=` 完成（`alma-relay` 的 `wopen` 帧仅转发 `path` 不转发请求头）。
  - 配置支持 `~/.tellme/config.json` 的 `relay` 字段、环境变量 `TELLME_RELAY_*` 以及 Web 面板 `GET/POST /api/relay` 动态热更新。
- **Web / PWA 前端（`public/`）**：
  - 静态资源与 API 请求必须兼容根路径 `/` 与中继前缀 `/c/<code>/`（使用相对路径及 `detectBasePath()`）。
  - 在 `/c/<code>/` 中继模式下自动改用浏览器原生 `WebSocket` 连 `/api/ws`；直连局域网 / Tailscale 时沿用 SSE `/api/stream`。
  - `?mode=apk` 专用模式由 `body.mode-apk` 控制（隐藏顶部冗余操作与无意义的桌面「唤起」按钮 `.focus-btn`）。
- **Android APK（`android/`）**：
  - `TellMeMonitorService.kt` 自动识别中继地址（`/c/<code>`）：中继模式走 OkHttp WSS（`/api/ws?client=android&token=...`，配 45 秒协议层 `pingInterval` 由 Cloudflare 边缘自动回 Pong，不唤醒 DO）；局域网 / Tailscale 直连沿用 SSE。
  - `MainActivity.kt` 扫码逻辑需保留 `/c/<code>` 路径前缀，设置弹窗同时支持直连地址与「中继地址 + 连接码」组合。

## 本地验证与桌面端重启注意

- **自动化测试**：执行 `npm test`（使用 `node --test test/*.test.mjs`，数据全在临时目录隔离，不触碰真实 `~/.tellme/`）。
- **macOS 本地桌面端同步（避免双图标冲突）**：
  - 若本机已安装 `/Applications/TellMe.app`（DMG 打包版，内置 Hub 与菜单栏），更新代码后应直接同步 `src/` 和 `public/` 到 `/Applications/TellMe.app/Contents/Resources/hub/` 并重启 `/Applications/TellMe.app`，**不要同时运行 `launchd/install-service.sh`**，否则会出现双菜单栏图标及 `3789` 端口占用冲突。
  - 若使用仓库源码 + `launchd` 模式（未装 `/Applications/TellMe.app`），则执行 `bash launchd/install-service.sh`。
- **发版与 CI（`.github/workflows/`）**：
  - 推送 `main` 分支会按改动路径自动触发三端构建（`android-apk.yml`、`macos-dmg.yml`、`windows-exe.yml`），并自动 `--clobber` 同步产物到最新 GitHub Release。
