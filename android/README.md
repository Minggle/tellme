# TellMe Android APK

轻量级原生 Kotlin Android 客户端，解决手机**锁屏或切后台时 PWA 无法推送系统通知**的问题。

## 核心能力
- **全屏 WebView 看板**：直接复用 TellMe Hub 的实时看板 UI（分组/平铺、颜色区分、一键已读），APK 模式下自动精简桌面端无用操作（隐藏「唤起」按钮），支持屏幕常亮开关（适合放支架当副屏）。
- **双模后台保活通知（`TellMeMonitorService`）**：
  - **Alma Relay 公网远程模式（`v0.0.3+`）**：识别 `/c/<code>` 中继地址时自动切换为 **OkHttp WSS**（`/api/ws?client=android&token=...`），开启 45 秒协议层 `Ping`（由 Cloudflare Workers 边缘自动应答，保活移动网络 NAT 且不唤醒 Durable Object）。
  - **局域网 / Tailscale 直连模式**：沿用原生 SSE（`/api/stream?client=android`）自动指数退避重连。
  - 收到 `waiting_input`（🟡 待审批）、`completed`（🟢 已完成）、`error`（🔴 异常）时即使锁屏也能立即弹出安卓系统通知与震动。
- **三通知渠道独立管理**：后台状态常驻（低打扰）、🟡 待审批高优震动提醒、🟢 完成/🔴 异常高优提醒，可在系统通知设置中分别调整声音与震动。
- **多通道扫码与手动配置**：支持直接扫码一键配对（`tellme://pair` 与带 `/c/<code>` 前缀的 HTTPS 链接），设置页支持局域网 mDNS 扫描、Tailscale IP 直连，或单独填写 **Alma Relay 中继地址 + 连接码** 自动组合。
- **开机自启**：手机重启后自动恢复后台监控服务。

## 获取 APK（无需本机安装 Android SDK）
每次推送 `android/**` 到 GitHub `main` 分支后，GitHub Actions 会自动编译 `TellMe-Android.apk` 并同步到最新 GitHub Release：
1. 在 Mac/Windows 顶部状态栏或 Web 看板切到 **「📱 手机」→「🤖 安卓 APK」**，直接扫描下方的 **APK 下载二维码** 即可下载安装（或前往 GitHub Releases / Actions Artifacts 下载）；
2. 安装后切到 **「📶 局域网 Wi-Fi」/「🌐 Tailscale」/「☁️ 远程中继」** 任一通道，用手机相机或 App 内「📷 扫码」扫配对二维码即可自动填入地址与 Token 并开启锁屏后台保活通知（也可点 App 右上角 **设置** 手动填写）。
