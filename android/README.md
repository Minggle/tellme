# TellMe Android APK（第二期）

轻量级原生 Kotlin Android 客户端，解决手机**锁屏或切后台时 PWA 无法推送系统通知**的问题。

## 核心能力
- **全屏暗黑 WebView**：直接复用 TellMe Hub 的实时看板 UI（分组/平铺、颜色区分、一键已读），支持屏幕常亮开关（适合放支架当副屏）。
- **后台保活通知（`TellMeMonitorService`）**：前台服务长连 Hub 的 `/api/stream?client=android` SSE 流，自动指数退避重连；收到 `waiting_input`（🟡 待审批）、`completed`（🟢 已完成）、`error`（🔴 异常）时即使锁屏也能立即弹出安卓系统通知与震动。
- **三通知渠道独立管理**：后台状态常驻（低打扰）、🟡 待审批高优震动提醒、🟢 完成/🔴 异常高优提醒，可在系统通知设置中分别调整声音与震动。
- **支持 Tailscale 与局域网**：支持直接扫码一键配对（`tellme://pair` Deep Link），也可手动填写 Tailscale 地址（如 `http://100.64.0.10:3789`）或局域网 IP，支持 `TELLME_TOKEN` 鉴权、一键测试连接与局域网 mDNS 扫描。
- **开机自启**：手机重启后自动恢复后台监控服务。

## 获取 APK（无需本机安装 Android SDK）
每次推送 `android/**` 到 GitHub `main` 分支后，GitHub Actions 会自动编译并上传 `tellme-android-debug-apk`：
1. 打开 GitHub 仓库的 **Actions** → **Build TellMe Android APK**；
2. 点击最新绿色运行记录，在底部 **Artifacts** 下载 `tellme-android-debug-apk` 并解压安装 `tellme-android-debug.apk`；
3. 安装后在 Mac/Windows 顶部状态栏或 Web 看板切到 **「📱 手机」→「🤖 安卓 APK 配对」**，用手机系统相机直接扫二维码即可自动唤起 TellMe、填入地址与 Token 并开启锁屏后台保活通知（也可点 App 右上角 **设置** 手动填写）。
