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
- **多机云端中心 Hub 与本机异步 Upstream 转发（`src/upstream-forwarder.mjs`、`Dockerfile`、`docker-compose.yml`）**：
  - 本机 Hub 落库后通过原生 `fetch` + `AbortSignal.timeout(3000)` 异步 fire-and-forget 转发事件、单条已读/聚焦、删除以及按当前 `hostAlias` 限定作用域的 `read-all` 到中心 Hub，弱网/断连零阻塞。
  - **防环路红线**：所有上游转发请求必须附带 `X-TellMe-Upstream-Hop: 1`，中心 Hub 收到带该头的请求时绝不再次向上游转发。
  - **脱敏与热更新**：`GET /api/upstream` 仅返回脱敏状态（`hasToken`，不回传明文 Token）；`POST /api/upstream` 支持热更新 `hostAlias` 与上游配置，`POST /api/upstream/test` 校验连通性与鉴权；`GET /api/info` 暴露 `qrUrls.upstream` 供前端生成专属对接二维码。
  - **Docker 云端中心 Hub**：基于 `node:22-alpine` 非 root `node` 用户运行，默认 `TELLME_DISABLE_WATCHERS=true`、`TELLME_NATIVE_NOTIFY=false`、`TELLME_ALLOW_LOOPBACK_NO_TOKEN=false`，SQLite 持久化于 `/data` 卷；前置 Nginx 反代时 `/api/stream` 必须配置 `proxy_buffering off`。
- **Web / PWA 前端（`public/`）**：
  - 静态资源与 API 请求必须兼容根路径 `/` 与中继前缀 `/c/<code>/`（使用相对路径及 `detectBasePath()`）。
  - 在 `/c/<code>/` 中继模式下自动改用浏览器原生 `WebSocket` 连 `/api/ws`；直连局域网 / Tailscale / 云端中心 Hub 时沿用 SSE `/api/stream`。
  - `?mode=apk` 专用模式由 `body.mode-apk` 控制（隐藏顶部冗余操作与无意义的桌面「唤起」按钮 `.focus-btn`）。
  - 「📱 手机」面板提供 4 通道离线二维码（局域网 / Tailscale / 远程中继 / 云端中心 Hub）及「🖥️ 多机云端」可视化配置页（免手写 `config.json`）。
- **Windows 安装包与图标（`windows/`）**：
  - `windows/TellMeApp/app.ico` 需保持 100% 铺满画布的透明圆角设计，内置 256px PNG 与 `64/48/32/24/16` 32-bit BGRA DIB 帧。
  - `windows/installer/TellMe.iss` 桌面/开始菜单快捷方式直接指向 `{app}\windows\TellMeApp\app.ico`，并开启 `ChangesAssociations=yes` 与 `ie4uinit.exe -show` 以刷新 Windows Explorer 图标缓存。
- **Android APK（`android/`）**：
  - `TellMeMonitorService.kt` 自动识别中继地址（`/c/<code>`）：中继模式走 OkHttp WSS（`/api/ws?client=android&token=...`，配 45 秒协议层 `pingInterval` 由 Cloudflare 边缘自动回 Pong，不唤醒 DO）；局域网 / Tailscale 直连沿用 SSE。
  - `MainActivity.kt` 扫码逻辑需保留 `/c/<code>` 路径前缀，设置弹窗同时支持直连地址与「中继地址 + 连接码」组合。

## 本地验证与桌面端重启注意

- **自动化测试**：执行 `npm test`（使用 `node --test test/*.test.mjs`，数据全在临时目录隔离，不触碰真实 `~/.tellme/`）。
- **macOS 本地桌面端同步（避免双图标冲突）**：
  - 若本机已安装 `/Applications/TellMe.app`（DMG 打包版，内置 Hub 与菜单栏），更新代码后应直接同步 `src/`、`public/` 和 `adapters/` 到 `/Applications/TellMe.app/Contents/Resources/hub/` 并重启 `/Applications/TellMe.app`，**不要同时运行 `launchd/install-service.sh`**，否则会出现双菜单栏图标及 `3789` 端口占用冲突。
  - 若使用仓库源码 + `launchd` 模式（未装 `/Applications/TellMe.app`），则执行 `bash launchd/install-service.sh`。
- **提交、推送与发版规范（`.github/workflows/`）**：
  - **主动交付闭环**：完成功能开发、优化重构或缺陷修复并通过 `npm test` 后，默认直接完成 `git commit` + `git push`；若改动需要让桌面端/移动端通过「检查更新」获取（如 Hub、Web、适配器或三端客户端更新），必须**主动完成发版流程**，不要等用户提醒。
  - **7 处版本号同步清单**（升级至 `vX.Y.Z` 时须全部递增）：
    1. `package.json`（`version`）
    2. `menubar/Info.plist`（`CFBundleShortVersionString`、`CFBundleVersion`）
    3. `menubar/build-app.sh`（`APP_VERSION` 兜底值）
    4. `windows/TellMeApp/TellMe.csproj`（`Version`、`AssemblyVersion`、`FileVersion`）
    5. `windows/TellMeApp/Models.cs`（兜底版本号）
    6. `windows/installer/TellMe.iss`（`MyAppVersion`）
    7. `android/app/build.gradle.kts`（`versionCode`、`versionName`）
  - **标准发版顺序**：推送 `main` 会按改动路径自动触发三端 CI（`android-apk.yml`、`macos-dmg.yml`、`windows-exe.yml`）并 `--clobber` 上传产物到**最新** GitHub Release，因此**必须按以下顺序执行**：
    1. 提交功能/修复代码与 `chore(release): bump version to vX.Y.Z`；
    2. 打本地 tag `vX.Y.Z` 并推送该 tag 到 `origin`；
    3. 用 `gh release create vX.Y.Z --title "vX.Y.Z" --notes "..."` 先建好新版本 Release；
    4. 再推送 `main`，使三端构建产物准确落入新 Release（避免落到旧 Release）。
  - **本机 GitHub 推送凭证**：若本机默认钥匙串或 `gh` 活动账号不是仓库所有者 `Minggle`，推送时先 `gh auth switch -u Minggle`，通过 `git -c credential.helper= -c 'credential.helper=!gh auth git-credential' push origin ...` 完成推送与建 Release，结束后立即切回原 `gh` 活动账号。
- **云端中心 Hub 部署信息**：
  - 本机私有的云端中心 Hub SSH 与部署目录记录在项目根目录被 `.gitignore` 忽略的 `.tellme/deploy.md`（以及本地 `memory` 知识图谱实体 `tellme-aliyun-hub`），需要更新云端 Hub 时直接读取该文件即可，切勿将服务器 IP、SSH 密钥路径或 `.env` 提交进仓库。
