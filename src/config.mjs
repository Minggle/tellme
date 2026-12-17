import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export function expandHome(filePath) {
  if (typeof filePath !== 'string' || !filePath) return filePath;
  if (filePath === '~') return os.homedir();
  if (filePath.startsWith('~/') || filePath.startsWith('~\\')) {
    return path.join(os.homedir(), filePath.slice(2));
  }
  return filePath;
}

export function getDataDir(customDataDir) {
  if (customDataDir) return path.resolve(expandHome(customDataDir));
  if (process.env.TELLME_DATA_DIR) {
    return path.resolve(expandHome(process.env.TELLME_DATA_DIR));
  }
  return path.join(os.homedir(), '.tellme');
}

export function getConfigPath(customConfigPath, customDataDir) {
  if (customConfigPath) return path.resolve(expandHome(customConfigPath));
  if (process.env.TELLME_CONFIG_PATH) {
    return path.resolve(expandHome(process.env.TELLME_CONFIG_PATH));
  }
  return path.join(getDataDir(customDataDir), 'config.json');
}

export function getDbPath(customDbPath, customDataDir) {
  if (customDbPath) return path.resolve(expandHome(customDbPath));
  if (process.env.TELLME_DB_PATH) {
    return path.resolve(expandHome(process.env.TELLME_DB_PATH));
  }
  return path.join(getDataDir(customDataDir), 'tellme.db');
}

export function getBackupDir(customDataDir) {
  return path.join(getDataDir(customDataDir), 'backups');
}

export function getDefaultConfig() {
  return {
    hubUrl: 'http://127.0.0.1:3789',
    listenHost: '0.0.0.0',
    listenPort: 3789,
    token: '',
    allowLoopbackWithoutToken: true,
    hostAlias: os.hostname(),
    os: process.platform,
    muted: false,
    nativeNotifications: true,
    remoteStaleRunningMs: 30 * 60 * 1000,
    watchers: {
      codexSqlite: true,
      codexSqlitePath: path.join(os.homedir(), '.codex', 'state_5.sqlite'),
      codexPollMs: 2500,
      codexStaleRunningMs: 600_000,
      macosNotify: true,
      macosNotifyDbPath: path.join(
        os.homedir(),
        'Library',
        'Group Containers',
        'group.com.apple.usernoted',
        'db2',
        'db',
      ),
      macosNotifyPollMs: 2000,
    },
    remoteNotifiers: {
      ntfy: { enabled: false, url: '', topic: '', token: '' },
      bark: { enabled: false, url: '' },
      webhook: { enabled: false, url: '', headers: {} },
    },
    relay: {
      enabled: false,
      url: '',
      code: '',
      key: '',
    },
    upstream: {
      enabled: false,
      url: '',
      token: '',
      timeoutMs: 8000,
      pullEnabled: true,
    },
  };
}

function parseBoolEnv(value) {
  if (value === undefined || value === null || value === '') return undefined;
  const normalized = String(value).trim().toLowerCase();
  if (normalized === '0' || normalized === 'false' || normalized === 'no' || normalized === 'off') {
    return false;
  }
  if (normalized === '1' || normalized === 'true' || normalized === 'yes' || normalized === 'on') {
    return true;
  }
  return undefined;
}

function parsePort(value) {
  if (value === undefined || value === null || value === '') return undefined;
  const num = Number(value);
  if (Number.isInteger(num) && num >= 1 && num <= 65535) {
    return num;
  }
  return undefined;
}

function isPlainObject(val) {
  return Boolean(val) && typeof val === 'object' && !Array.isArray(val);
}

function deepMerge(base, ...sources) {
  const result = { ...base };
  for (const source of sources) {
    if (!isPlainObject(source)) continue;
    for (const [key, value] of Object.entries(source)) {
      if (value === undefined) continue;
      if (isPlainObject(value) && isPlainObject(result[key])) {
        result[key] = deepMerge(result[key], value);
      } else if (isPlainObject(value)) {
        result[key] = deepMerge({}, value);
      } else {
        result[key] = value;
      }
    }
  }
  return result;
}

function readConfigFileSafe(configPath) {
  if (!configPath || !fs.existsSync(configPath)) return {};
  try {
    const raw = fs.readFileSync(configPath, 'utf8').replace(/^\uFEFF/, '');
    if (!raw.trim()) return {};
    const parsed = JSON.parse(raw);
    if (!isPlainObject(parsed)) {
      console.warn(`[tellme] Ignoring non-object config at ${configPath}`);
      return {};
    }
    return parsed;
  } catch (err) {
    console.warn(`[tellme] Failed to parse config at ${configPath}: ${err.message}; falling back to defaults.`);
    return {};
  }
}

function readEnvOverrides(env = process.env) {
  const overrides = {};
  const watchers = {};

  const hubUrl = env.TELLME_URL || env.TELLME_HUB_URL;
  if (hubUrl) overrides.hubUrl = hubUrl;
  if (env.TELLME_TOKEN !== undefined) overrides.token = env.TELLME_TOKEN;
  if (env.TELLME_HOST) overrides.listenHost = env.TELLME_HOST;

  const port = parsePort(env.TELLME_PORT);
  if (port !== undefined) overrides.listenPort = port;

  if (env.TELLME_HOST_ALIAS) overrides.hostAlias = env.TELLME_HOST_ALIAS;
  if (env.TELLME_OS) overrides.os = env.TELLME_OS;

  const allowLoopback = parseBoolEnv(env.TELLME_ALLOW_LOOPBACK_NO_TOKEN);
  if (allowLoopback !== undefined) overrides.allowLoopbackWithoutToken = allowLoopback;

  const nativeNotify = parseBoolEnv(env.TELLME_NATIVE_NOTIFY);
  if (nativeNotify !== undefined) overrides.nativeNotifications = nativeNotify;

  if (env.TELLME_REMOTE_STALE_RUNNING_MS !== undefined) {
    const parsedStaleMs = Number(env.TELLME_REMOTE_STALE_RUNNING_MS);
    if (Number.isFinite(parsedStaleMs) && parsedStaleMs >= 60_000) {
      overrides.remoteStaleRunningMs = Math.round(parsedStaleMs);
    }
  }

  if (env.TELLME_CODEX_DB) watchers.codexSqlitePath = env.TELLME_CODEX_DB;
  if (env.TELLME_USERNOTED_DB) watchers.macosNotifyDbPath = env.TELLME_USERNOTED_DB;

  const watchCodex = parseBoolEnv(env.TELLME_WATCH_CODEX);
  if (watchCodex !== undefined) watchers.codexSqlite = watchCodex;

  const watchMacosNotify = parseBoolEnv(env.TELLME_WATCH_MACOS_NOTIFY);
  if (watchMacosNotify !== undefined) watchers.macosNotify = watchMacosNotify;

  const watchHerdr = parseBoolEnv(env.TELLME_WATCH_HERDR);
  if (watchHerdr !== undefined) watchers.herdr = watchHerdr;

  const disableWatchers = parseBoolEnv(env.TELLME_DISABLE_WATCHERS);
  if (disableWatchers === true) {
    watchers.codexSqlite = false;
    watchers.macosNotify = false;
    watchers.herdr = false;
  }

  if (Object.keys(watchers).length > 0) {
    overrides.watchers = watchers;
  }

  const relay = {};
  const relayEnabled = parseBoolEnv(env.TELLME_RELAY_ENABLED);
  if (relayEnabled !== undefined) relay.enabled = relayEnabled;
  if (env.TELLME_RELAY_URL !== undefined) relay.url = env.TELLME_RELAY_URL;
  if (env.TELLME_RELAY_CODE !== undefined) relay.code = env.TELLME_RELAY_CODE;
  if (env.TELLME_RELAY_KEY !== undefined) relay.key = env.TELLME_RELAY_KEY;
  if (Object.keys(relay).length > 0) {
    overrides.relay = relay;
  }

  const upstream = {};
  const upstreamEnabled = parseBoolEnv(env.TELLME_UPSTREAM_ENABLED);
  if (upstreamEnabled !== undefined) upstream.enabled = upstreamEnabled;
  const upstreamPullEnabled = parseBoolEnv(env.TELLME_UPSTREAM_PULL_ENABLED);
  if (upstreamPullEnabled !== undefined) upstream.pullEnabled = upstreamPullEnabled;
  if (env.TELLME_UPSTREAM_URL !== undefined) upstream.url = env.TELLME_UPSTREAM_URL;
  if (env.TELLME_UPSTREAM_TOKEN !== undefined) upstream.token = env.TELLME_UPSTREAM_TOKEN;
  if (env.TELLME_UPSTREAM_TIMEOUT_MS !== undefined) {
    const parsedTimeout = Number(env.TELLME_UPSTREAM_TIMEOUT_MS);
    if (Number.isFinite(parsedTimeout) && parsedTimeout > 0) {
      upstream.timeoutMs = parsedTimeout;
    }
  }
  if (Object.keys(upstream).length > 0) {
    overrides.upstream = upstream;
  }

  return overrides;
}

export function loadConfig(overrides = {}) {
  const safeOverrides = isPlainObject(overrides) ? overrides : {};
  const configPath = getConfigPath(safeOverrides.configPath, safeOverrides.dataDir);
  const defaults = getDefaultConfig();
  const fileConfig = readConfigFileSafe(configPath);
  const envOverrides = readEnvOverrides(process.env);

  const merged = deepMerge(defaults, fileConfig, envOverrides, safeOverrides);

  // Validate listenPort after merge
  const validPort = parsePort(merged.listenPort);
  merged.listenPort = validPort !== undefined ? validPort : defaults.listenPort;

  // Normalize expanded watcher paths
  if (merged.watchers?.codexSqlitePath) {
    merged.watchers.codexSqlitePath = expandHome(merged.watchers.codexSqlitePath);
  }
  if (merged.watchers?.macosNotifyDbPath) {
    merged.watchers.macosNotifyDbPath = expandHome(merged.watchers.macosNotifyDbPath);
  }

  // Ensure token is string
  merged.token = merged.token == null ? '' : String(merged.token);
  merged.hostAlias = merged.hostAlias ? String(merged.hostAlias) : os.hostname();
  merged.os = merged.os ? String(merged.os) : process.platform;
  merged.allowLoopbackWithoutToken = merged.allowLoopbackWithoutToken !== false;
  merged.nativeNotifications = merged.nativeNotifications !== false;
  merged.muted = Boolean(merged.muted);

  return merged;
}

export function saveConfig(patch = {}, configPath) {
  const targetPath = getConfigPath(configPath);
  const dir = path.dirname(targetPath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });

  const existingFile = readConfigFileSafe(targetPath);
  const defaults = getDefaultConfig();
  const nextData = deepMerge(defaults, existingFile, isPlainObject(patch) ? patch : {});

  const tmpPath = `${targetPath}.tmp.${process.pid}.${Date.now()}`;
  const serialized = `${JSON.stringify(nextData, null, 2)}\n`;
  fs.writeFileSync(tmpPath, serialized, { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmpPath, targetPath);
  try {
    fs.chmodSync(targetPath, 0o600);
  } catch {
    // Windows / restricted FS ignore chmod errors
  }

  return loadConfig({ configPath: targetPath });
}

export function ensureToken(configPath, options = {}) {
  if (options?.disabled || parseBoolEnv(process.env.TELLME_DISABLE_TOKEN) === true) {
    return '';
  }
  const targetPath = getConfigPath(configPath);
  const existing = readConfigFileSafe(targetPath);
  const envToken = process.env.TELLME_TOKEN;
  if (envToken && String(envToken).trim()) {
    return String(envToken).trim();
  }
  if (existing.token && String(existing.token).trim()) {
    return String(existing.token).trim();
  }
  const token = crypto.randomBytes(16).toString('hex');
  saveConfig({ token }, targetPath);
  return token;
}
