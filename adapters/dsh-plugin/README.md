# @tellme/dsh-plugin

DeepSeek Harness (DSH) 与 **TellMe Hub** 集成适配器，提供两种接入方式。插件不会破坏任何已有 `dsh-notify-me` 配置。

---

## 方式 A：安装本地 Cordis 插件（推荐，实时支持全量状态）

插件通过订阅 Cordis 的 `session/event`（`session/title`、`turn/start`、`turn/end`、`approval/asked`、`approval/resolved`）与 `session/disposed`，以 `1.5s` 短超时异步推送至 TellMe Hub 的 `POST /api/events`（默认自动读取 `~/.tellme/config.json` 与 `TELLME_URL` / `TELLME_TOKEN`）。

1. 将本地插件链接到 DSH desktop profile（macOS / Linux）：
   ```bash
   cd ~/.dsh/profiles/desktop
   pnpm add /Volumes/Data-SSD/coding-space/tellme/adapters/dsh-plugin
   ```
   （Windows 上将路径替换为实际仓库路径，如 `C:\tellme\adapters\dsh-plugin`。）

2. 在 `~/.dsh/profiles/desktop/cordis.patch.yml` 中追加以下片断（若使用远程 Hub，请填入局域网 / Tailscale `hubUrl` 与 `token`）：
   ```yaml
   - insert:
       - id: tellme-dsh
         name: '@tellme/dsh-plugin'
         config:
           hubUrl: 'http://127.0.0.1:3789'
           token: ''
           timeoutMs: 1500
           includeSubagents: false
   ```

3. 重启 DeepSeek Harness 即可生效。

---

## 方式 B：复用已安装的 `dsh-notify-me` `hostFallback`（零额外插件安装）

如果本机已经安装了 `dsh-notify-me`，无需安装新插件，直接在 `~/.dsh/profiles/desktop/cordis.patch.yml` 中修改 `notify-me` 的 `hostFallback.target` 指向 TellMe Hub 的 `/api/events` 即可：

```yaml
- id: notify-me
  config:
    hostFallback:
      enabled: true
      target: 'http://127.0.0.1:3789/api/events'
      events: ['turn/end', 'approval/asked']
      includeSubagents: false
```

若 Hub 启用了 `TELLME_TOKEN` 鉴权（跨机通过 Tailscale 连接时），可在 `~/.tellme/dsh-credentials.json`（权限 `0600`）写入：
```json
{
  "authorization": "Bearer <你的 TELLME_TOKEN>"
}
```
并在 `hostFallback.credentialsFile` 中引用该文件。
