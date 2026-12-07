import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { expandHome } from '../src/config.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

export const CLAUDE_HOOK_EVENTS = [
  'SessionStart',
  'UserPromptSubmit',
  'Notification',
  'PermissionRequest',
  'Stop',
  'SessionEnd',
];

export const ANTIGRAVITY_HOOK_EVENTS = [
  'SessionStart',
  'PreInvocation',
  'PostInvocation',
  'Stop',
];

function resolveTargetPaths(options = {}) {
  const hasExplicitHome = Boolean(options.homeDir);
  const homeDir = hasExplicitHome
    ? path.resolve(expandHome(options.homeDir))
    : os.homedir();

  let dataDir;
  if (options.dataDir) {
    dataDir = path.resolve(expandHome(options.dataDir));
  } else if (hasExplicitHome) {
    // Strict test isolation: when --home is given, never write to real ~/.tellme
    dataDir = process.env.TELLME_DATA_DIR
      ? path.resolve(expandHome(process.env.TELLME_DATA_DIR))
      : path.join(homeDir, '.tellme');
  } else {
    dataDir = process.env.TELLME_DATA_DIR
      ? path.resolve(expandHome(process.env.TELLME_DATA_DIR))
      : path.join(os.homedir(), '.tellme');
  }

  const backupDir = path.join(dataDir, 'backups');
  const initialBackupDir = path.join(backupDir, 'initial');
  const nodePath = options.nodePath || process.execPath;

  return {
    homeDir,
    dataDir,
    backupDir,
    initialBackupDir,
    nodePath,
    claudeSettingsPath: path.join(homeDir, '.claude', 'settings.json'),
    antigravityHooksPath: path.join(homeDir, '.gemini', 'config', 'hooks.json'),
    codexConfigPath: path.join(homeDir, '.codex', 'config.toml'),
    codexUpstreamPath: path.join(dataDir, 'codex-notify-upstream.json'),
    dshProfileDir: path.join(homeDir, '.dsh', 'profiles', 'desktop'),
    claudeAdapterPath: path.join(REPO_ROOT, 'adapters', 'claude-adapter.mjs'),
    antigravityAdapterPath: path.join(REPO_ROOT, 'adapters', 'antigravity-adapter.mjs'),
    codexWrapperPath: path.join(REPO_ROOT, 'adapters', 'codex-notify-wrapper.mjs'),
    dshPluginDir: path.join(REPO_ROOT, 'adapters', 'dsh-plugin'),
  };
}

function formatBackupTimestamp(date = new Date()) {
  return date.toISOString().replace(/[:.]/g, '-');
}

function backupFile(filePath, backupName, paths, dryRun) {
  if (!fs.existsSync(filePath)) return null;
  const originalContent = fs.readFileSync(filePath, 'utf8');
  if (dryRun) {
    return {
      initialBackup: path.join(paths.initialBackupDir, backupName),
      timestampBackup: path.join(paths.backupDir, `<timestamp>-${backupName}.bak`),
      dryRun: true,
    };
  }

  fs.mkdirSync(paths.initialBackupDir, { recursive: true });
  const initialPath = path.join(paths.initialBackupDir, backupName);
  if (!fs.existsSync(initialPath)) {
    fs.writeFileSync(initialPath, originalContent, 'utf8');
  }

  const tsPath = path.join(paths.backupDir, `${formatBackupTimestamp()}-${backupName}.bak`);
  fs.writeFileSync(tsPath, originalContent, 'utf8');
  return {
    initialBackup: initialPath,
    timestampBackup: tsPath,
  };
}

function writeFileSafe(filePath, content, dryRun) {
  if (dryRun) return;
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmpPath, content, 'utf8');
  fs.renameSync(tmpPath, filePath);
}

function readJsonFileOrDefault(filePath, fallback) {
  if (!fs.existsSync(filePath)) {
    return { exists: false, raw: '', data: fallback };
  }
  const raw = fs.readFileSync(filePath, 'utf8');
  if (!raw.trim()) {
    return { exists: true, raw, data: fallback };
  }
  const parsed = JSON.parse(raw);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`Expected JSON object in ${filePath}`);
  }
  return { exists: true, raw, data: parsed };
}

function quoteCommand(nodePath, adapterPath, extraArgs = []) {
  const base = `"${nodePath}" "${adapterPath}"`;
  if (extraArgs.length === 0) return base;
  return `${base} ${extraArgs.join(' ')}`;
}

function isTellmeClaudeCommand(command, strictAdapterOnly = false) {
  if (typeof command !== 'string') return false;
  if (command.includes('claude-adapter.mjs')) return true;
  if (!strictAdapterOnly && /\btellme\b/i.test(command)) return true;
  return false;
}

function isTellmeClaudeEntry(entry, strictAdapterOnly = false) {
  if (!entry || typeof entry !== 'object') return false;
  if (typeof entry.command === 'string' && isTellmeClaudeCommand(entry.command, strictAdapterOnly)) {
    return true;
  }
  if (Array.isArray(entry.hooks)) {
    return entry.hooks.some(
      (h) => h && typeof h === 'object' && isTellmeClaudeCommand(h.command, strictAdapterOnly),
    );
  }
  return false;
}

function installClaude(paths, { dryRun }) {
  const filePath = paths.claudeSettingsPath;
  const { exists, raw, data: settings } = readJsonFileOrDefault(filePath, {});
  const next = structuredClone(settings);
  if (!next.hooks || typeof next.hooks !== 'object' || Array.isArray(next.hooks)) {
    next.hooks = {};
  }

  const command = quoteCommand(paths.nodePath, paths.claudeAdapterPath);

  for (const eventName of CLAUDE_HOOK_EVENTS) {
    const existingList = Array.isArray(next.hooks[eventName]) ? next.hooks[eventName] : [];
    let updatedExisting = false;

    const mergedList = existingList.map((entry) => {
      if (isTellmeClaudeEntry(entry, true)) {
        updatedExisting = true;
        if (Array.isArray(entry.hooks)) {
          return {
            ...entry,
            hooks: entry.hooks.map((h) =>
              h && typeof h === 'object' && isTellmeClaudeCommand(h.command, true)
                ? { ...h, type: h.type || 'command', command }
                : h,
            ),
          };
        }
        return { ...entry, type: entry.type || 'command', command };
      }
      return entry;
    });

    if (!updatedExisting) {
      mergedList.push({
        hooks: [
          {
            type: 'command',
            command,
          },
        ],
      });
    }

    next.hooks[eventName] = mergedList;
  }

  const serialized = `${JSON.stringify(next, null, 2)}\n`;
  if (exists && serialized === raw) {
    return { target: 'claude', path: filePath, action: 'unchanged' };
  }

  const backup = exists ? backupFile(filePath, 'claude-settings.json', paths, dryRun) : null;
  writeFileSafe(filePath, serialized, dryRun);
  return {
    target: 'claude',
    path: filePath,
    action: exists ? 'updated' : 'created',
    backup,
    dryRun,
  };
}

function uninstallClaude(paths, { dryRun }) {
  const filePath = paths.claudeSettingsPath;
  if (!fs.existsSync(filePath)) {
    return { target: 'claude', path: filePath, action: 'skipped_missing' };
  }

  const { raw, data: settings } = readJsonFileOrDefault(filePath, {});
  if (!settings.hooks || typeof settings.hooks !== 'object' || Array.isArray(settings.hooks)) {
    return { target: 'claude', path: filePath, action: 'unchanged' };
  }

  const next = structuredClone(settings);
  let changed = false;

  for (const eventName of Object.keys(next.hooks)) {
    const entries = next.hooks[eventName];
    if (!Array.isArray(entries)) continue;

    const filteredEntries = [];
    for (const entry of entries) {
      if (!entry || typeof entry !== 'object') {
        filteredEntries.push(entry);
        continue;
      }

      if (typeof entry.command === 'string' && isTellmeClaudeCommand(entry.command, false)) {
        changed = true;
        continue;
      }

      if (Array.isArray(entry.hooks)) {
        const remainingHooks = entry.hooks.filter(
          (h) => !(h && typeof h === 'object' && isTellmeClaudeCommand(h.command, false)),
        );
        if (remainingHooks.length !== entry.hooks.length) {
          changed = true;
          if (remainingHooks.length > 0) {
            filteredEntries.push({ ...entry, hooks: remainingHooks });
          }
          continue;
        }
      }

      filteredEntries.push(entry);
    }

    if (filteredEntries.length === 0 && !CLAUDE_HOOK_EVENTS.includes(eventName)) {
      delete next.hooks[eventName];
    } else if (filteredEntries.length === 0) {
      delete next.hooks[eventName];
    } else {
      next.hooks[eventName] = filteredEntries;
    }
  }

  if (!changed) {
    return { target: 'claude', path: filePath, action: 'unchanged' };
  }

  const serialized = `${JSON.stringify(next, null, 2)}\n`;
  const backup = backupFile(filePath, 'claude-settings.json', paths, dryRun);
  writeFileSafe(filePath, serialized, dryRun);
  return {
    target: 'claude',
    path: filePath,
    action: 'uninstalled',
    backup,
    dryRun,
  };
}

function installAntigravity(paths, { dryRun }) {
  const filePath = paths.antigravityHooksPath;
  const { exists, raw, data: hooksJson } = readJsonFileOrDefault(filePath, {});
  const next = structuredClone(hooksJson);

  const tellmeSection = {};
  for (const eventName of ANTIGRAVITY_HOOK_EVENTS) {
    tellmeSection[eventName] = [
      {
        command: quoteCommand(paths.nodePath, paths.antigravityAdapterPath, [eventName]),
        type: 'command',
        timeout: 10,
      },
    ];
  }

  next.tellme = tellmeSection;

  const serialized = `${JSON.stringify(next, null, 2)}\n`;
  if (exists && serialized === raw) {
    return { target: 'antigravity', path: filePath, action: 'unchanged' };
  }

  const backup = exists ? backupFile(filePath, 'gemini-hooks.json', paths, dryRun) : null;
  writeFileSafe(filePath, serialized, dryRun);
  return {
    target: 'antigravity',
    path: filePath,
    action: exists ? 'updated' : 'created',
    backup,
    dryRun,
  };
}

function uninstallAntigravity(paths, { dryRun }) {
  const filePath = paths.antigravityHooksPath;
  if (!fs.existsSync(filePath)) {
    return { target: 'antigravity', path: filePath, action: 'skipped_missing' };
  }

  const { data: hooksJson } = readJsonFileOrDefault(filePath, {});
  if (!Object.prototype.hasOwnProperty.call(hooksJson, 'tellme')) {
    return { target: 'antigravity', path: filePath, action: 'unchanged' };
  }

  const next = structuredClone(hooksJson);
  delete next.tellme;

  const serialized = `${JSON.stringify(next, null, 2)}\n`;
  const backup = backupFile(filePath, 'gemini-hooks.json', paths, dryRun);
  writeFileSafe(filePath, serialized, dryRun);
  return {
    target: 'antigravity',
    path: filePath,
    action: 'uninstalled',
    backup,
    dryRun,
  };
}

function tomlEscapeBasicString(str) {
  return String(str)
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\t/g, '\\t')
    .replace(/\r/g, '\\r')
    .replace(/\n/g, '\\n');
}

function formatTomlNotifyLine(items) {
  const quoted = items.map((item) => `"${tomlEscapeBasicString(item)}"`);
  return `notify = [${quoted.join(', ')}]`;
}

function skipTomlString(text, pos) {
  const quote = text[pos];
  const isMultiline = text.slice(pos, pos + 3) === quote.repeat(3);
  if (isMultiline) {
    let i = pos + 3;
    while (i < text.length) {
      if (quote === '"' && text[i] === '\\') {
        i += 2;
        continue;
      }
      if (text.slice(i, i + 3) === quote.repeat(3)) {
        return i + 3;
      }
      i += 1;
    }
    return text.length;
  }

  let i = pos + 1;
  while (i < text.length) {
    if (quote === '"' && text[i] === '\\') {
      i += 2;
      continue;
    }
    if (text[i] === quote || text[i] === '\n') {
      return text[i] === quote ? i + 1 : i;
    }
    i += 1;
  }
  return text.length;
}

export function parseTomlStringArray(arrayText) {
  const items = [];
  let i = 0;
  const len = arrayText.length;

  while (i < len && /\s/.test(arrayText[i])) i += 1;
  if (arrayText[i] !== '[') {
    throw new Error('Expected "[" at start of TOML array');
  }
  i += 1;

  while (i < len) {
    const ch = arrayText[i];
    if (/\s/.test(ch) || ch === ',') {
      i += 1;
      continue;
    }
    if (ch === '#') {
      while (i < len && arrayText[i] !== '\n') i += 1;
      continue;
    }
    if (ch === ']') {
      return items;
    }
    if (ch === '"' || ch === "'") {
      const isMulti = arrayText.slice(i, i + 3) === ch.repeat(3);
      const quoteLen = isMulti ? 3 : 1;
      i += quoteLen;
      if (isMulti && arrayText[i] === '\r' && arrayText[i + 1] === '\n') {
        i += 2;
      } else if (isMulti && arrayText[i] === '\n') {
        i += 1;
      }

      let val = '';
      while (i < len) {
        if (isMulti && arrayText.slice(i, i + 3) === ch.repeat(3)) {
          i += 3;
          break;
        }
        if (!isMulti && arrayText[i] === ch) {
          i += 1;
          break;
        }
        if (ch === '"' && arrayText[i] === '\\') {
          const next = arrayText[i + 1];
          if (next === 'n') {
            val += '\n';
            i += 2;
          } else if (next === 'r') {
            val += '\r';
            i += 2;
          } else if (next === 't') {
            val += '\t';
            i += 2;
          } else if (next === '\\') {
            val += '\\';
            i += 2;
          } else if (next === '"') {
            val += '"';
            i += 2;
          } else if (next === 'b') {
            val += '\b';
            i += 2;
          } else if (next === 'f') {
            val += '\f';
            i += 2;
          } else if (next === 'u' && /^[0-9a-fA-F]{4}/.test(arrayText.slice(i + 2, i + 6))) {
            val += String.fromCodePoint(Number.parseInt(arrayText.slice(i + 2, i + 6), 16));
            i += 6;
          } else if (next === 'U' && /^[0-9a-fA-F]{8}/.test(arrayText.slice(i + 2, i + 10))) {
            val += String.fromCodePoint(Number.parseInt(arrayText.slice(i + 2, i + 10), 16));
            i += 10;
          } else {
            val += next || '';
            i += 2;
          }
          continue;
        }
        val += arrayText[i];
        i += 1;
      }
      items.push(val);
      continue;
    }

    throw new Error(`Unexpected token in TOML notify array near: ${arrayText.slice(i, i + 20)}`);
  }

  throw new Error('Unterminated TOML array');
}

export function findTopLevelCodexNotify(tomlText) {
  let i = 0;
  const len = tomlText.length;

  while (i < len) {
    const lineStart = i;
    while (i < len && (tomlText[i] === ' ' || tomlText[i] === '\t')) {
      i += 1;
    }

    if (i >= len) break;
    const ch = tomlText[i];

    // Blank line
    if (ch === '\r' || ch === '\n') {
      i += ch === '\r' && tomlText[i + 1] === '\n' ? 2 : 1;
      continue;
    }

    // Full-line comment
    if (ch === '#') {
      while (i < len && tomlText[i] !== '\n') i += 1;
      if (i < len) i += 1;
      continue;
    }

    // Section header -> top-level keys cannot appear after this
    if (ch === '[') {
      return null;
    }

    // Match key = ...
    const keySlice = tomlText.slice(i);
    const notifyMatch = /^notify(?=[ \t]*=)/.exec(keySlice);
    if (notifyMatch) {
      let j = i + notifyMatch[0].length;
      while (j < len && (tomlText[j] === ' ' || tomlText[j] === '\t')) j += 1;
      if (tomlText[j] === '=') {
        j += 1;
        while (j < len && (tomlText[j] === ' ' || tomlText[j] === '\t')) j += 1;
        if (tomlText[j] !== '[') {
          throw new Error('Top-level "notify" in Codex config.toml is not an array');
        }
        const arrayStart = j;
        let depth = 0;
        while (j < len) {
          const c = tomlText[j];
          if (c === '"' || c === "'") {
            j = skipTomlString(tomlText, j);
            continue;
          }
          if (c === '#') {
            while (j < len && tomlText[j] !== '\n') j += 1;
            continue;
          }
          if (c === '[') {
            depth += 1;
          } else if (c === ']') {
            depth -= 1;
            if (depth === 0) {
              const arrayEnd = j + 1;
              let end = arrayEnd;
              while (end < len && (tomlText[end] === ' ' || tomlText[end] === '\t')) {
                end += 1;
              }
              if (tomlText[end] === '#') {
                while (end < len && tomlText[end] !== '\r' && tomlText[end] !== '\n') {
                  end += 1;
                }
              }
              const arrayText = tomlText.slice(arrayStart, arrayEnd);
              const values = parseTomlStringArray(arrayText);
              return {
                start: lineStart,
                end,
                arrayStart,
                arrayEnd,
                values,
              };
            }
          }
          j += 1;
        }
        throw new Error('Unterminated top-level "notify" array in Codex config.toml');
      }
    }

    // Skip rest of this top-level statement (including multiline values)
    let bracketDepth = 0;
    let braceDepth = 0;
    while (i < len) {
      const c = tomlText[i];
      if (c === '"' || c === "'") {
        i = skipTomlString(tomlText, i);
        continue;
      }
      if (c === '#') {
        while (i < len && tomlText[i] !== '\n') i += 1;
        if (bracketDepth === 0 && braceDepth === 0) {
          if (i < len) i += 1;
          break;
        }
        continue;
      }
      if (c === '[') bracketDepth += 1;
      else if (c === ']' && bracketDepth > 0) bracketDepth -= 1;
      else if (c === '{') braceDepth += 1;
      else if (c === '}' && braceDepth > 0) braceDepth -= 1;
      else if (c === '\n' && bracketDepth === 0 && braceDepth === 0) {
        i += 1;
        break;
      }
      i += 1;
    }
  }

  return null;
}

function installCodex(paths, { dryRun }) {
  const filePath = paths.codexConfigPath;
  const upstreamPath = paths.codexUpstreamPath;
  const exists = fs.existsSync(filePath);
  const raw = exists ? fs.readFileSync(filePath, 'utf8') : '';
  const eol = raw.includes('\r\n') ? '\r\n' : '\n';
  const wrapperNotifyLine = formatTomlNotifyLine([paths.nodePath, paths.codexWrapperPath]);

  const found = raw ? findTopLevelCodexNotify(raw) : null;

  if (found && found.values.some((v) => v.includes('codex-notify-wrapper.mjs'))) {
    if (!fs.existsSync(upstreamPath) && !dryRun) {
      writeFileSafe(upstreamPath, 'null\n', dryRun);
    }
    return {
      target: 'codex',
      path: filePath,
      upstreamPath,
      action: 'unchanged',
      dryRun,
    };
  }

  let nextToml;
  let upstreamData;

  if (found) {
    upstreamData = found.values;
    nextToml = `${raw.slice(0, found.start)}${wrapperNotifyLine}${raw.slice(found.end)}`;
  } else {
    upstreamData = null;
    nextToml = raw ? `${wrapperNotifyLine}${eol}${raw}` : `${wrapperNotifyLine}\n`;
  }

  const backup = exists ? backupFile(filePath, 'codex-config.toml', paths, dryRun) : null;
  writeFileSafe(upstreamPath, `${JSON.stringify(upstreamData, null, 2)}\n`, dryRun);
  writeFileSafe(filePath, nextToml, dryRun);

  return {
    target: 'codex',
    path: filePath,
    upstreamPath,
    upstream: upstreamData,
    action: exists ? 'updated' : 'created',
    backup,
    dryRun,
  };
}

function uninstallCodex(paths, { dryRun }) {
  const filePath = paths.codexConfigPath;
  const upstreamPath = paths.codexUpstreamPath;

  if (!fs.existsSync(filePath)) {
    return { target: 'codex', path: filePath, action: 'skipped_missing' };
  }

  const raw = fs.readFileSync(filePath, 'utf8');
  const found = findTopLevelCodexNotify(raw);
  if (!found) {
    return { target: 'codex', path: filePath, action: 'unchanged' };
  }

  if (!fs.existsSync(upstreamPath)) {
    return { target: 'codex', path: filePath, action: 'skipped_no_upstream' };
  }

  const upstreamRaw = fs.readFileSync(upstreamPath, 'utf8').trim();
  const upstreamData = upstreamRaw ? JSON.parse(upstreamRaw) : null;

  let nextToml;
  if (Array.isArray(upstreamData) && upstreamData.length > 0) {
    const restoredLine = formatTomlNotifyLine(upstreamData);
    nextToml = `${raw.slice(0, found.start)}${restoredLine}${raw.slice(found.end)}`;
  } else {
    let removeEnd = found.end;
    if (raw.slice(removeEnd, removeEnd + 2) === '\r\n') {
      removeEnd += 2;
    } else if (raw[removeEnd] === '\n') {
      removeEnd += 1;
    }
    nextToml = `${raw.slice(0, found.start)}${raw.slice(removeEnd)}`;
  }

  if (nextToml === raw) {
    return { target: 'codex', path: filePath, action: 'unchanged' };
  }

  const backup = backupFile(filePath, 'codex-config.toml', paths, dryRun);
  writeFileSafe(filePath, nextToml, dryRun);
  return {
    target: 'codex',
    path: filePath,
    upstreamPath,
    restoredUpstream: upstreamData,
    action: 'uninstalled',
    backup,
    dryRun,
  };
}

const DSH_TELLME_BLOCK_RE = /\r?\n?- insert:\r?\n(?:\s*# tellme\r?\n)?\s*- id:\s*tellme-dsh[\s\S]*?(?=\r?\n- insert:|\s*$)/;

function installDsh(paths, { dryRun }) {
  const detected = fs.existsSync(paths.dshProfileDir);
  const patchPath = path.join(paths.dshProfileDir, 'cordis.patch.yml');
  const notifyMeDir = path.join(paths.dshProfileDir, 'node_modules', 'dsh-notify-me');
  const targetPluginDir = path.join(paths.dshProfileDir, 'node_modules', '@tellme', 'dsh-plugin');

  if (!detected) {
    return {
      target: 'dsh',
      detected: false,
      profileDir: paths.dshProfileDir,
      hasPatchFile: false,
      hasDshNotifyMe: false,
      pluginDir: paths.dshPluginDir,
      action: 'skipped_missing',
      dryRun,
    };
  }

  let backup = null;
  let action = 'unchanged';

  if (!dryRun && fs.existsSync(paths.dshPluginDir)) {
    fs.mkdirSync(path.dirname(targetPluginDir), { recursive: true });
    fs.cpSync(paths.dshPluginDir, targetPluginDir, { recursive: true, force: true });
  }

  const hasPatchFile = fs.existsSync(patchPath);
  const raw = hasPatchFile ? fs.readFileSync(patchPath, 'utf8') : '';
  if (!/id:\s*tellme-dsh\b/.test(raw)) {
    const snippet = [
      '',
      '- insert:',
      '    # tellme',
      '    - id: tellme-dsh',
      '      name: "@tellme/dsh-plugin"',
      '      config:',
      '        hubUrl: "http://127.0.0.1:3789"',
      '        token: ""',
      '        timeoutMs: 1500',
      '        includeSubagents: false',
      '',
    ].join('\n');
    if (hasPatchFile) {
      backup = backupFile(patchPath, 'dsh-cordis.patch.yml', paths, dryRun);
    }
    const nextContent = raw ? `${raw.replace(/\s*$/, '')}\n${snippet}` : snippet.trimStart();
    writeFileSafe(patchPath, nextContent, dryRun);
    action = hasPatchFile ? 'updated' : 'created';
  }

  return {
    target: 'dsh',
    detected: true,
    profileDir: paths.dshProfileDir,
    hasPatchFile: true,
    hasDshNotifyMe: fs.existsSync(notifyMeDir),
    pluginDir: targetPluginDir,
    action,
    backup,
    dryRun,
  };
}

function uninstallDsh(paths, { dryRun }) {
  const detected = fs.existsSync(paths.dshProfileDir);
  const patchPath = path.join(paths.dshProfileDir, 'cordis.patch.yml');
  const targetPluginDir = path.join(paths.dshProfileDir, 'node_modules', '@tellme', 'dsh-plugin');

  if (!detected) {
    return { target: 'dsh', detected: false, action: 'skipped_missing', dryRun };
  }

  let backup = null;
  let changed = false;

  if (fs.existsSync(patchPath)) {
    const raw = fs.readFileSync(patchPath, 'utf8');
    if (/id:\s*tellme-dsh\b/.test(raw)) {
      backup = backupFile(patchPath, 'dsh-cordis.patch.yml', paths, dryRun);
      const next = raw.replace(DSH_TELLME_BLOCK_RE, '');
      writeFileSafe(patchPath, next.endsWith('\n') || !next ? next : `${next}\n`, dryRun);
      changed = true;
    }
  }

  if (fs.existsSync(targetPluginDir)) {
    if (!dryRun) {
      fs.rmSync(targetPluginDir, { recursive: true, force: true });
    }
    changed = true;
  }

  return {
    target: 'dsh',
    detected: true,
    profileDir: paths.dshProfileDir,
    action: changed ? 'uninstalled' : 'unchanged',
    backup,
    dryRun,
  };
}

export function installAdapters(options = {}) {
  const dryRun = Boolean(options.dryRun);
  const paths = resolveTargetPaths(options);

  const results = {
    mode: 'install',
    dryRun,
    homeDir: paths.homeDir,
    dataDir: paths.dataDir,
    backupDir: paths.backupDir,
    claude: installClaude(paths, { dryRun }),
    antigravity: installAntigravity(paths, { dryRun }),
    codex: installCodex(paths, { dryRun }),
    dsh: installDsh(paths, { dryRun }),
  };

  return results;
}

export function uninstallAdapters(options = {}) {
  const dryRun = Boolean(options.dryRun);
  const paths = resolveTargetPaths(options);

  const results = {
    mode: 'uninstall',
    dryRun,
    homeDir: paths.homeDir,
    dataDir: paths.dataDir,
    backupDir: paths.backupDir,
    claude: uninstallClaude(paths, { dryRun }),
    antigravity: uninstallAntigravity(paths, { dryRun }),
    codex: uninstallCodex(paths, { dryRun }),
    dsh: uninstallDsh(paths, { dryRun }),
  };

  return results;
}

function parseCliArgs(argv) {
  const opts = {
    dryRun: false,
    uninstall: false,
    yes: false,
    homeDir: undefined,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--dry-run') {
      opts.dryRun = true;
    } else if (arg === '--uninstall') {
      opts.uninstall = true;
    } else if (arg === '--yes' || arg === '-y') {
      opts.yes = true;
    } else if (arg === '--home' && i + 1 < argv.length) {
      opts.homeDir = argv[i + 1];
      i += 1;
    } else if (arg.startsWith('--home=')) {
      opts.homeDir = arg.slice('--home='.length);
    }
  }

  return opts;
}

function runCli() {
  const opts = parseCliArgs(process.argv.slice(2));
  const summary = opts.uninstall ? uninstallAdapters(opts) : installAdapters(opts);
  process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
}

const isMain =
  process.argv[1] &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isMain) {
  runCli();
}
