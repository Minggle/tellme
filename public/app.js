import { generateQrSvg } from './qrcode.js';

function detectBasePath() {
  const match = window.location.pathname.match(/^(\/c\/[A-Za-z0-9_-]{16,128})(?:\/|$)/);
  return match ? match[1] : '';
}

const BASE_PATH = detectBasePath();
const IS_RELAY_MODE = Boolean(BASE_PATH);

function apiUrl(path) {
  const normalized = path.startsWith('/') ? path : `/${path}`;
  return `${BASE_PATH}${normalized}`;
}

const STORAGE_KEYS = {
  TOKEN: 'tellme_token',
  VIEW: 'tellme_view',
  HOST: 'tellme_host',
  MUTED: 'tellme_muted',
  NOTICE_DISMISSED: 'tellme_http_notice_dismissed',
};

const CANONICAL_TOOLS = [
  'claude',
  'antigravity',
  'agy',
  'codex',
  'deepseek_harness',
  'chatgpt',
  'kimi_code',
  'opencode',
];

const TOOL_META = {
  claude: { label: 'Claude Code', shortLabel: 'Claude' },
  antigravity: { label: 'Antigravity', shortLabel: 'Antigravity' },
  agy: { label: 'agy CLI', shortLabel: 'agy' },
  codex: { label: 'Codex', shortLabel: 'Codex' },
  deepseek_harness: { label: 'DeepSeek Harness', shortLabel: 'DSH' },
  chatgpt: { label: 'ChatGPT', shortLabel: 'ChatGPT' },
  kimi_code: { label: 'Kimi Code', shortLabel: 'Kimi' },
  opencode: { label: 'OpenCode', shortLabel: 'OpenCode' },
};

const VISUAL_STATES = {
  waiting_input: { priority: 1, key: 'waiting_input', color: '#F59E0B', label: '等待确认' },
  completed_unread: { priority: 2, key: 'completed_unread', color: '#10B981', label: '已完成·未读' },
  error_unread: { priority: 3, key: 'error_unread', color: '#EF4444', label: '异常·未读' },
  running: { priority: 4, key: 'running', color: '#3B82F6', label: '进行中' },
  read_idle: { priority: 5, key: 'read_idle', color: '#64748B', label: '已读/空闲' },
};

// ============================================================
// Protocol & Sorting Helpers (aligned with SPEC.md §3.2)
// ============================================================

function parseOptionalTimestamp(val) {
  if (val == null || val === '') return null;
  const num = Number(val);
  return Number.isFinite(num) ? num : null;
}

function normalizeSession(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const tool = TOOL_META[raw.tool] ? raw.tool : 'claude';
  const status = raw.status || 'idle';
  const meta = raw.meta && typeof raw.meta === 'object' ? raw.meta : {};
  return {
    id: String(raw.id || ''),
    rawSessionId: String(raw.rawSessionId ?? raw.raw_session_id ?? ''),
    host: String(raw.host || 'local'),
    hostOs: String(raw.hostOs ?? raw.host_os ?? 'unknown'),
    tool,
    title: String(raw.title || TOOL_META[tool]?.label || tool),
    summary: String(raw.summary || ''),
    cwd: String(raw.cwd || ''),
    model: String(raw.model ?? meta.model ?? '').trim(),
    reasoningEffort: String(
      raw.reasoningEffort ?? raw.reasoning_effort ?? meta.reasoningEffort ?? meta.effort ?? '',
    ).trim(),
    status,
    unread: Boolean(raw.unread),
    startedAt: parseOptionalTimestamp(raw.startedAt ?? raw.started_at),
    completedAt: parseOptionalTimestamp(raw.completedAt ?? raw.completed_at),
    updatedAt: parseOptionalTimestamp(raw.updatedAt ?? raw.updated_at) ?? Date.now(),
    lastEventType: String(raw.lastEventType ?? raw.last_event_type ?? ''),
  };
}

function getSessionPriority(session) {
  if (session.status === 'waiting_input') return 1;
  if (session.status === 'completed' && Boolean(session.unread)) return 2;
  if (session.status === 'error' && Boolean(session.unread)) return 3;
  if (session.status === 'running') return 4;
  return 5;
}

function getVisualState(session) {
  const p = getSessionPriority(session);
  if (p === 1) return VISUAL_STATES.waiting_input;
  if (p === 2) return VISUAL_STATES.completed_unread;
  if (p === 3) return VISUAL_STATES.error_unread;
  if (p === 4) return VISUAL_STATES.running;
  return VISUAL_STATES.read_idle;
}

function compareSessions(a, b) {
  const pa = getSessionPriority(a);
  const pb = getSessionPriority(b);
  if (pa !== pb) return pa - pb;
  if (b.updatedAt !== a.updatedAt) return b.updatedAt - a.updatedAt;
  return String(a.id).localeCompare(String(b.id));
}

function sortSessionsFlat(sessions) {
  return [...sessions].sort(compareSessions);
}

function computeCounts(sessions) {
  const counts = {
    waiting_input: 0,
    completed_unread: 0,
    error_unread: 0,
    running: 0,
    read_idle: 0,
    unreadTotal: 0,
    total: sessions.length,
  };
  for (const s of sessions) {
    const vs = getVisualState(s);
    counts[vs.key] += 1;
    if (Boolean(s.unread)) {
      counts.unreadTotal += 1;
    }
  }
  return counts;
}

function groupSessionsByTool(sessions) {
  const byTool = new Map();
  for (const s of sessions) {
    if (!byTool.has(s.tool)) byTool.set(s.tool, []);
    byTool.get(s.tool).push(s);
  }

  const groups = [];
  for (const [tool, list] of byTool.entries()) {
    const items = sortSessionsFlat(list);
    const counts = computeCounts(items);
    const minPriority = Math.min(...items.map(getSessionPriority));
    const latestUpdatedAt = Math.max(...items.map((s) => s.updatedAt || 0));
    groups.push({
      tool,
      meta: TOOL_META[tool] || { label: tool, shortLabel: tool },
      items,
      counts,
      minPriority,
      latestUpdatedAt,
    });
  }

  groups.sort((a, b) => {
    if (a.minPriority !== b.minPriority) return a.minPriority - b.minPriority;
    if (b.latestUpdatedAt !== a.latestUpdatedAt) return b.latestUpdatedAt - a.latestUpdatedAt;
    const ia = CANONICAL_TOOLS.indexOf(a.tool);
    const ib = CANONICAL_TOOLS.indexOf(b.tool);
    return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib);
  });

  return groups;
}

// ============================================================
// Formatting & Utilities
// ============================================================

function escapeHtml(str) {
  return String(str ?? '').replace(/[&<>"']/g, (ch) => (
    {
      '&': '&amp;',
      '<': '&lt;',
      '>': '&gt;',
      '"': '&quot;',
      "'": '&#39;',
    }[ch]
  ));
}

function formatDuration(ms) {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const hrs = Math.floor(totalSec / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  const pad = (n) => String(n).padStart(2, '0');
  if (hrs > 0) return `${hrs}:${pad(mins)}:${pad(secs)}`;
  return `${pad(mins)}:${pad(secs)}`;
}

function formatRelativeTime(ts) {
  if (!ts) return '';
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 10) return '刚刚';
  if (diffSec < 60) return `${diffSec}秒前`;
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return `${mins}分钟前`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}小时前`;
  const days = Math.floor(hrs / 24);
  return `${days}天前`;
}

function formatHostOsTag(osName) {
  const key = String(osName || '').trim().toLowerCase();
  if (key === 'darwin' || key === 'macos' || key === 'mac') return 'Mac';
  if (key === 'win32' || key === 'windows' || key === 'win') return 'Win';
  if (key === 'linux') return 'Linux';
  return '';
}

function getHostOsBadgeClass(osName) {
  const key = String(osName || '').trim().toLowerCase();
  if (key === 'darwin' || key === 'macos' || key === 'mac') return 'os-badge-mac';
  if (key === 'win32' || key === 'windows' || key === 'win') return 'os-badge-win';
  if (key === 'linux') return 'os-badge-linux';
  return '';
}

function normalizeEffortShort(raw) {
  const s = String(raw || '').trim().toLowerCase().replace(/[\s_]+/g, '-');
  if (!s || s === 'off' || s === 'none') return '';
  if (s === 'minimal' || s === 'min') return 'min';
  if (s === 'low') return 'low';
  if (s === 'medium' || s === 'med') return 'med';
  if (s === 'high') return 'high';
  if (s === 'xhigh' || s === 'extra-high' || s === 'very-high') return 'xhigh';
  if (s === 'max') return 'max';
  if (s === 'thinking' || s === 'think') return 'think';
  return s;
}

function formatModelBadge(rawModel, rawEffort = '') {
  let m = String(rawModel || '').trim();
  let effort = normalizeEffortShort(rawEffort);
  if (!m && !effort) return '';

  // Strip provider / gateway routing prefix like "models/", "anthropic/", "auto/", "xingchiapi-com-ops/"
  const lastSlash = m.lastIndexOf('/');
  if (lastSlash > 0 && lastSlash < m.length - 1) {
    m = m.slice(lastSlash + 1).trim();
  }

  // Extract trailing parenthesized effort, e.g. "Gemini 4 Neon (Medium)"
  const parenMatch = m.match(/\s*\((minimal|min|low|medium|med|high|xhigh|extra[\s_-]?high|max|thinking)\)\s*$/i);
  if (parenMatch) {
    if (!effort) effort = normalizeEffortShort(parenMatch[1]);
    m = m.slice(0, parenMatch.index).trim();
  }

  // Extract trailing suffix effort, e.g. "gemini-4-neon-medium", "claude-opus-4-6-thinking"
  const suffixMatch = m.match(/[\s_-]+(minimal|low|medium|med|high|xhigh|extra[\s_-]?high|max|thinking)$/i);
  if (suffixMatch) {
    if (!effort) effort = normalizeEffortShort(suffixMatch[1]);
    m = m.slice(0, suffixMatch.index).trim();
  }

  // Strip date stamp suffixes like -20250929, -preview-05-06, or -free
  m = m
    .replace(/-\d{8}$/, '')
    .replace(/-preview(?:-\d{2}-\d{2})?$/i, '')
    .replace(/-free$/i, '')
    .trim();

  const lower = m.toLowerCase();
  let shortModel = '';

  const neonMatch = lower.match(/(?:gemini[\s_-]*\d*(?:\.\d+)?[\s_-]*)?neon(?:[\s_-]+([a-z0-9.]+))?/);
  if (neonMatch && lower.includes('neon')) {
    shortModel = neonMatch[1] ? `Neon ${neonMatch[1]}` : 'Neon';
  } else if (lower.startsWith('gemini')) {
    const rest = m.replace(/^gemini[\s_-]*/i, '').replace(/[-_]+/g, ' ').trim();
    const titled = rest.replace(/\b([a-z])/g, (ch) => ch.toUpperCase());
    shortModel = titled ? `Gem ${titled}` : 'Gemini';
  } else if (lower.includes('claude')) {
    const famMatch = lower.match(/(opus|sonnet|haiku)[\s_-]*(\d+(?:[.-]\d+)?)?/);
    if (famMatch) {
      const fam = famMatch[1].charAt(0).toUpperCase() + famMatch[1].slice(1);
      const ver = famMatch[2] ? famMatch[2].replace(/-/g, '.') : '';
      shortModel = ver ? `${fam} ${ver}` : fam;
    } else {
      const altMatch = lower.match(/claude[\s_-]*(\d+(?:[.-]\d+)?)[\s_-]*(opus|sonnet|haiku)/);
      if (altMatch) {
        const fam = altMatch[2].charAt(0).toUpperCase() + altMatch[2].slice(1);
        const ver = altMatch[1].replace(/-/g, '.');
        shortModel = `${fam} ${ver}`;
      } else {
        shortModel = 'Claude';
      }
    }
  } else if (/^gpt[-_\s]?/i.test(lower)) {
    const verMatch = lower.match(/^gpt[-_\s]?(\d+(?:\.\d+)?)(?:[-_\s]+(mini|nano|turbo))?/);
    if (verMatch) {
      shortModel = verMatch[2] ? `GPT-${verMatch[1]} ${verMatch[2]}` : `GPT-${verMatch[1]}`;
    } else {
      shortModel = m.toUpperCase();
    }
  } else if (/^o\d/i.test(lower)) {
    shortModel = lower;
  } else if (lower.startsWith('deepseek')) {
    if (lower.includes('reasoner') || lower.includes('r1')) shortModel = 'DS-R1';
    else if (lower.includes('v3')) shortModel = 'DS-V3';
    else if (lower.includes('chat')) shortModel = 'DS-Chat';
    else shortModel = m.replace(/^deepseek[-_\s]*/i, 'DS-');
  } else if (lower.startsWith('kimi')) {
    const rest = m.replace(/^kimi[-_\s]*/i, '').replace(/[-_]+/g, ' ').trim();
    shortModel = rest ? `Kimi ${rest.toUpperCase()}` : 'Kimi';
  } else {
    shortModel = m.length > 16 ? `${m.slice(0, 15)}…` : m;
  }

  return [shortModel, effort].filter(Boolean).join(' ');
}

function basename(p) {
  if (!p) return '';
  const cleaned = String(p).replace(/[\\/]+$/, '');
  const parts = cleaned.split(/[\\/]/);
  return parts[parts.length - 1] || cleaned;
}

function safeStorageGet(key, fallback = '') {
  try {
    const val = window.localStorage.getItem(key);
    return val === null ? fallback : val;
  } catch {
    return fallback;
  }
}

function safeStorageSet(key, val) {
  try {
    if (val === null || val === undefined || val === '') {
      window.localStorage.removeItem(key);
    } else {
      window.localStorage.setItem(key, String(val));
    }
  } catch {
    // Ignore storage quota/private mode errors
  }
}

// ============================================================
// Application State
// ============================================================

const params = new URLSearchParams(window.location.search);
const urlMode = params.get('mode') || '';
const urlTab = params.get('tab') || '';
const urlToken = params.get('token');

if (urlToken) {
  safeStorageSet(STORAGE_KEYS.TOKEN, urlToken.trim());
  params.delete('token');
  const nextQuery = params.toString();
  const cleanUrl = `${window.location.pathname}${nextQuery ? `?${nextQuery}` : ''}${window.location.hash || ''}`;
  try {
    window.history.replaceState({}, '', cleanUrl);
  } catch {
    // Ignore history error
  }
}

const isMenubarMode = urlMode === 'menubar';
const isEmbedPairMode = params.get('embed') === 'pair';
const isApkMode = urlMode === 'apk' || typeof window.TellMeAndroid !== 'undefined';
const urlTheme = (params.get('theme') || '').trim().toLowerCase();

function applyTheme(theme) {
  const normalized = theme === 'dark' ? 'dark' : 'light';
  document.body.dataset.theme = normalized;
  const colorSchemeMeta = document.querySelector('meta[name="color-scheme"]');
  if (colorSchemeMeta) {
    colorSchemeMeta.setAttribute('content', normalized);
  }
  const themeColorMeta = document.querySelector('meta[name="theme-color"]');
  if (themeColorMeta) {
    themeColorMeta.setAttribute('content', normalized === 'dark' ? '#1C1C1E' : '#F4F6FA');
  }
  return normalized;
}

function notifyHost(payload) {
  try {
    if (window.webkit?.messageHandlers?.tellme?.postMessage) {
      window.webkit.messageHandlers.tellme.postMessage(payload);
    }
  } catch {
    // Ignore macOS WKWebView bridge errors
  }
  try {
    if (window.chrome?.webview?.postMessage) {
      window.chrome.webview.postMessage(payload);
    }
  } catch {
    // Ignore Windows WebView2 bridge errors
  }
}

if (isMenubarMode) {
  document.body.classList.add('mode-menubar');
}
if (isEmbedPairMode) {
  document.body.classList.add('mode-embed-pair');
}
if (isApkMode) {
  document.body.classList.add('mode-apk');
}
if (urlTheme === 'dark' || urlTheme === 'light') {
  applyTheme(urlTheme);
}

const savedViewRaw = safeStorageGet(STORAGE_KEYS.VIEW, '');
const initialSavedView = savedViewRaw === 'flat'
  ? 'flat'
  : (savedViewRaw === 'grouped' ? 'grouped' : (isApkMode ? 'flat' : 'grouped'));
const state = {
  token: safeStorageGet(STORAGE_KEYS.TOKEN, ''),
  view: (isEmbedPairMode || urlTab === 'pair') ? 'pair' : initialSavedView,
  selectedHost: safeStorageGet(STORAGE_KEYS.HOST, 'all'),
  muted: safeStorageGet(STORAGE_KEYS.MUTED, 'false') === 'true',
  barkHasUrl: false,
  relayHasKey: false,
  sessionsMap: new Map(),
  hosts: [],
  connState: 'connecting', // 'connecting' | 'connected' | 'disconnected'
  hasSnapshot: false,
  wantWakeLock: false,
  wakeLockSentinel: null,
  qrInfo: null,
  qrChannel: 'lan',
  qrTsKind: 'tailscale',
  qrTarget: 'web', // 'web' | 'apk'
  authBlocked: false,
};

// ============================================================
// DOM References
// ============================================================

const els = {
  connPill: document.getElementById('conn-pill'),
  connLabel: document.getElementById('conn-label'),
  countWaiting: document.getElementById('count-waiting'),
  countCompleted: document.getElementById('count-completed'),
  countError: document.getElementById('count-error'),
  countRunning: document.getElementById('count-running'),
  viewGroupedBtn: document.getElementById('view-grouped-btn'),
  viewFlatBtn: document.getElementById('view-flat-btn'),
  viewPairBtn: document.getElementById('view-pair-btn'),
  pairPanel: document.getElementById('pair-panel'),
  pairModeBadge: document.getElementById('pair-mode-badge'),
  pairTargetWeb: document.getElementById('pair-target-web'),
  pairTargetApk: document.getElementById('pair-target-apk'),
  pairTargetRelay: document.getElementById('pair-target-relay'),
  pairTargetUpstream: document.getElementById('pair-target-upstream'),
  pairTargetBark: document.getElementById('pair-target-bark'),
  pairQrSection: document.getElementById('pair-qr-section'),
  pairApkDownload: document.getElementById('pair-apk-download'),
  pairApkDlQr: document.getElementById('pair-apk-dl-qr'),
  pairRelaySection: document.getElementById('pair-relay-section'),
  relayEnabledInput: document.getElementById('relay-enabled-input'),
  relayUrlInput: document.getElementById('relay-url-input'),
  relayKeyInput: document.getElementById('relay-key-input'),
  relayCodeInput: document.getElementById('relay-code-input'),
  relaySaveBtn: document.getElementById('relay-save-btn'),
  relayRegenBtn: document.getElementById('relay-regen-btn'),
  relayRefreshBtn: document.getElementById('relay-refresh-btn'),
  relayStatusText: document.getElementById('relay-status-text'),
  pairUpstreamSection: document.getElementById('pair-upstream-section'),
  upstreamEnabledInput: document.getElementById('upstream-enabled-input'),
  upstreamPullInput: document.getElementById('upstream-pull-input'),
  upstreamHostInput: document.getElementById('upstream-host-input'),
  upstreamUrlInput: document.getElementById('upstream-url-input'),
  upstreamTokenInput: document.getElementById('upstream-token-input'),
  upstreamSaveBtn: document.getElementById('upstream-save-btn'),
  upstreamTestBtn: document.getElementById('upstream-test-btn'),
  upstreamStatusText: document.getElementById('upstream-status-text'),
  upstreamQrBlock: document.getElementById('upstream-qr-block'),
  upstreamQrModeTabs: document.getElementById('upstream-qr-mode-tabs'),
  upstreamQrSvg: document.getElementById('upstream-qr-svg'),
  upstreamQrUrl: document.getElementById('upstream-qr-url'),
  upstreamQrCopyBtn: document.getElementById('upstream-qr-copy-btn'),
  pairBarkSection: document.getElementById('pair-bark-section'),
  barkEnabledInput: document.getElementById('bark-enabled-input'),
  barkUrlInput: document.getElementById('bark-url-input'),
  barkSaveBtn: document.getElementById('bark-save-btn'),
  barkTestBtn: document.getElementById('bark-test-btn'),
  barkStatusText: document.getElementById('bark-status-text'),
  pairTabLan: document.getElementById('pair-tab-lan'),
  pairTabTailscale: document.getElementById('pair-tab-tailscale'),
  pairTabRelay: document.getElementById('pair-tab-relay'),
  pairTabUpstream: document.getElementById('pair-tab-upstream'),
  pairTsSubtabs: document.getElementById('pair-ts-subtabs'),
  pairSvgContainer: document.getElementById('pair-svg-container'),
  pairUrlText: document.getElementById('pair-url-text'),
  pairCopyBtn: document.getElementById('pair-copy-btn'),
  pairHint: document.getElementById('pair-hint'),
  hostFilterSelect: document.getElementById('host-filter-select'),
  readAllBtn: document.getElementById('read-all-btn'),
  muteBtn: document.getElementById('mute-btn'),
  muteIco: document.getElementById('mute-ico'),
  muteLabel: document.getElementById('mute-label'),
  wakelockBtn: document.getElementById('wakelock-btn'),
  wakelockLabel: document.getElementById('wakelock-label'),
  apkHubHost: document.getElementById('apk-hub-host'),
  apkRefreshBtn: document.getElementById('apk-refresh-btn'),
  apkScanBtn: document.getElementById('apk-scan-btn'),
  apkSettingsBtn: document.getElementById('apk-settings-btn'),
  apkAboutBtn: document.getElementById('apk-about-btn'),
  qrBtn: document.getElementById('qr-btn'),
  tokenBtn: document.getElementById('token-btn'),
  dockReadAllBtn: document.getElementById('dock-read-all-btn'),
  dockMuteBtn: document.getElementById('dock-mute-btn'),
  dockMuteIco: document.getElementById('dock-mute-ico'),
  dockMuteTxt: document.getElementById('dock-mute-txt'),
  dockWakelockBtn: document.getElementById('dock-wakelock-btn'),
  dockWakelockTxt: document.getElementById('dock-wakelock-txt'),
  dockQrBtn: document.getElementById('dock-qr-btn'),
  capabilityNotice: document.getElementById('capability-notice'),
  capabilityNoticeText: document.getElementById('capability-notice-text'),
  capabilityNoticeClose: document.getElementById('capability-notice-close'),
  sessionsRoot: document.getElementById('sessions-root'),
  qrModal: document.getElementById('qr-modal'),
  qrCloseBtn: document.getElementById('qr-close-btn'),
  qrTabLan: document.getElementById('qr-tab-lan'),
  qrTabTailscale: document.getElementById('qr-tab-tailscale'),
  qrTabRelay: document.getElementById('qr-tab-relay'),
  qrTabUpstream: document.getElementById('qr-tab-upstream'),
  qrTsSubtabs: document.getElementById('qr-ts-subtabs'),
  qrSvgContainer: document.getElementById('qr-svg-container'),
  qrUrlText: document.getElementById('qr-url-text'),
  qrCopyBtn: document.getElementById('qr-copy-btn'),
  qrHint: document.getElementById('qr-hint'),
  tokenModal: document.getElementById('token-modal'),
  tokenCloseBtn: document.getElementById('token-close-btn'),
  tokenForm: document.getElementById('token-form'),
  tokenInput: document.getElementById('token-input'),
  tokenClearBtn: document.getElementById('token-clear-btn'),
  toastContainer: document.getElementById('toast-container'),
};

// ============================================================
// Toast Notifications
// ============================================================

function showToast(message, tone = 'info', durationMs = 3200) {
  const item = document.createElement('div');
  item.className = 'toast';
  item.dataset.tone = tone;
  item.textContent = message;
  els.toastContainer.appendChild(item);
  window.setTimeout(() => {
    item.remove();
  }, durationMs);
}

// ============================================================
// Web Audio Synthesizer & Vibration
// ============================================================

let audioCtx = null;

function ensureAudioContext() {
  const Ctx = window.AudioContext || window.webkitAudioContext;
  if (!Ctx) return null;
  if (!audioCtx) {
    try {
      audioCtx = new Ctx();
    } catch {
      return null;
    }
  }
  if (audioCtx.state === 'suspended') {
    audioCtx.resume().catch(() => {});
  }
  return audioCtx;
}

// Unlock AudioContext on first user interaction
['pointerdown', 'keydown'].forEach((evtName) => {
  window.addEventListener(evtName, () => {
    ensureAudioContext();
  }, { once: true, passive: true });
});

function playTonePair(freq1, freq2, wave = 'sine') {
  const ctx = ensureAudioContext();
  if (!ctx || ctx.state !== 'running') return;

  try {
    const now = ctx.currentTime;
    const notes = [
      { freq: freq1, start: now, dur: 0.14 },
      { freq: freq2, start: now + 0.13, dur: 0.22 },
    ];
    for (const note of notes) {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = wave;
      osc.frequency.setValueAtTime(note.freq, note.start);
      gain.gain.setValueAtTime(0.0001, note.start);
      gain.gain.exponentialRampToValueAtTime(0.14, note.start + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, note.start + note.dur);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(note.start);
      osc.stop(note.start + note.dur + 0.02);
    }
  } catch {
    // Ignore audio synthesis failures
  }
}

function triggerFeedbackForSession(session) {
  if (state.muted) return;

  if (session.status === 'waiting_input') {
    playTonePair(587.33, 880.0, 'triangle'); // D5 -> A5 attention chime
  } else if (session.status === 'error') {
    playTonePair(440.0, 349.23, 'triangle'); // A4 -> F4 alert tone
  } else if (session.status === 'completed') {
    playTonePair(659.25, 987.77, 'sine'); // E5 -> B5 completion chime
  }

  if (typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function') {
    try {
      if (session.status === 'waiting_input' || session.status === 'error') {
        navigator.vibrate([120, 60, 180]);
      } else {
        navigator.vibrate([90, 40, 90]);
      }
    } catch {
      // Ignore vibration errors
    }
  }
}

// ============================================================
// Wake Lock & HTTP Context Capability Detection
// ============================================================

const isWakeLockCapable = (
  typeof navigator !== 'undefined' &&
  'wakeLock' in navigator &&
  Boolean(navigator.wakeLock) &&
  typeof navigator.wakeLock.request === 'function' &&
  window.isSecureContext
);

function hasNativeKeepScreenOn() {
  return Boolean(
    window.TellMeAndroid &&
    typeof window.TellMeAndroid.isKeepScreenOn === 'function' &&
    typeof window.TellMeAndroid.toggleKeepScreenOn === 'function'
  );
}

function updateApkNativeUI() {
  if (!els.apkHubHost) return;
  let hostText = window.location.host || '';
  try {
    if (window.TellMeAndroid && typeof window.TellMeAndroid.getHubHost === 'function') {
      const nativeHost = String(window.TellMeAndroid.getHubHost() || '').trim();
      if (nativeHost) hostText = nativeHost;
    }
  } catch {
    // Fallback to window.location.host
  }
  els.apkHubHost.textContent = hostText;
  els.apkHubHost.title = hostText;
}

function updateWakeLockUI() {
  const nativeCapable = hasNativeKeepScreenOn();
  const capable = nativeCapable || isWakeLockCapable;
  let active = Boolean(state.wakeLockSentinel);
  if (nativeCapable) {
    try {
      active = Boolean(window.TellMeAndroid.isKeepScreenOn());
    } catch {
      active = false;
    }
  }
  const label = !capable ? '常亮受限' : (active ? '常亮开' : '常亮关');
  const dockTxt = !capable ? '受限' : (active ? '常亮开' : '常亮');

  if (els.wakelockBtn) {
    els.wakelockBtn.setAttribute('aria-pressed', String(active));
    els.wakelockBtn.classList.toggle('is-unsupported', !capable);
  }
  if (els.wakelockLabel) {
    els.wakelockLabel.textContent = label;
  }
  if (els.dockWakelockBtn) {
    els.dockWakelockBtn.setAttribute('aria-pressed', String(active));
    els.dockWakelockBtn.classList.toggle('is-unsupported', !capable);
  }
  if (els.dockWakelockTxt) {
    els.dockWakelockTxt.textContent = dockTxt;
  }
}

window.__tellmeSyncNative = () => {
  updateApkNativeUI();
  updateWakeLockUI();
};

window.__tellmeSetTheme = (theme) => {
  applyTheme(String(theme || '').trim().toLowerCase());
};

window.__tellmeSetView = (view) => {
  const next = String(view || '').trim().toLowerCase();
  if (next !== 'grouped' && next !== 'flat' && next !== 'pair') return;
  state.view = next;
  if (next === 'grouped' || next === 'flat') {
    safeStorageSet(STORAGE_KEYS.VIEW, next);
  }
  renderAll();
};

function showCapabilityNoticeIfNeeded() {
  if (isMenubarMode || isApkMode) return;
  if (isWakeLockCapable) return;
  if (safeStorageGet(STORAGE_KEYS.NOTICE_DISMISSED, '') === '1') return;

  els.capabilityNoticeText.textContent =
    'HTTP 模式下浏览器限制屏幕常亮（Wake Lock）与离线 PWA 缓存，实时监控与提示音仍正常工作。';
  els.capabilityNotice.classList.remove('hidden');
}

async function acquireWakeLock() {
  if (!isWakeLockCapable) return false;
  try {
    const sentinel = await navigator.wakeLock.request('screen');
    state.wakeLockSentinel = sentinel;
    sentinel.addEventListener('release', () => {
      if (state.wakeLockSentinel === sentinel) {
        state.wakeLockSentinel = null;
        updateWakeLockUI();
      }
    });
    updateWakeLockUI();
    return true;
  } catch {
    state.wakeLockSentinel = null;
    updateWakeLockUI();
    return false;
  }
}

async function releaseWakeLock() {
  state.wantWakeLock = false;
  if (state.wakeLockSentinel) {
    try {
      await state.wakeLockSentinel.release();
    } catch {
      // Ignore release errors
    }
    state.wakeLockSentinel = null;
  }
  updateWakeLockUI();
}

async function toggleWakeLock() {
  if (hasNativeKeepScreenOn()) {
    try {
      const next = Boolean(window.TellMeAndroid.toggleKeepScreenOn());
      updateWakeLockUI();
      showToast(next ? '已开启屏幕常亮' : '已关闭屏幕常亮', next ? 'success' : 'info', 2000);
    } catch {
      showToast('切换屏幕常亮失败', 'error', 2400);
    }
    return;
  }
  if (!isWakeLockCapable) {
    showToast('HTTP 模式下浏览器限制屏幕常亮，实时监控与提示音仍正常', 'warn', 4000);
    return;
  }
  if (state.wakeLockSentinel || state.wantWakeLock) {
    await releaseWakeLock();
    showToast('已关闭屏幕常亮', 'info', 2000);
  } else {
    state.wantWakeLock = true;
    const ok = await acquireWakeLock();
    if (ok) {
      showToast('已开启屏幕常亮（Wake Lock）', 'success', 2200);
    } else {
      state.wantWakeLock = false;
      showToast('未能获取屏幕常亮锁，请确认页面处于前台', 'warn', 3200);
    }
  }
}

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') {
    if (state.wantWakeLock && !state.wakeLockSentinel) {
      acquireWakeLock();
    }
    if (pendingDomRender) {
      renderAll();
    }
    refreshLiveTimestamps();
  }
});

// ============================================================
// API Client
// ============================================================

async function apiFetch(path, options = {}) {
  const headers = new Headers(options.headers || {});
  if (state.token) {
    headers.set('Authorization', `Bearer ${state.token}`);
    headers.set('X-TellMe-Token', state.token);
  }
  if (options.body && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }

  const res = await fetch(apiUrl(path), {
    ...options,
    headers,
  });

  if (res.status === 401) {
    state.authBlocked = true;
    openTokenModal(true);
    throw new Error('unauthorized');
  }

  const contentType = res.headers.get('content-type') || '';
  if (contentType.includes('application/json')) {
    const data = await res.json();
    if (!res.ok) {
      throw new Error(data.error || `HTTP ${res.status}`);
    }
    return data;
  }
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res;
}

// ============================================================
// SSE Connection & Reconnect
// ============================================================

let eventSource = null;
let liveWebSocket = null;
let reconnectTimer = null;
let reconnectAttempt = 0;

function setConnectionState(nextState) {
  state.connState = nextState;
  els.connPill.dataset.state = nextState;
  if (nextState === 'connected') {
    els.connLabel.textContent = '实时已连接';
  } else if (nextState === 'connecting') {
    els.connLabel.textContent = '连接中…';
  } else {
    els.connLabel.textContent = '已断开 · 重连中';
  }
}

function applySnapshotPayload(payload, { sync = false } = {}) {
  state.hasSnapshot = true;
  state.authBlocked = false;
  state.sessionsMap.clear();
  if (Array.isArray(payload.sessions)) {
    for (const raw of payload.sessions) {
      const s = normalizeSession(raw);
      if (s && s.id) state.sessionsMap.set(s.id, s);
    }
  }
  if (Array.isArray(payload.hosts)) {
    state.hosts = payload.hosts;
  }
  if (typeof payload.muted === 'boolean') {
    state.muted = payload.muted;
    safeStorageSet(STORAGE_KEYS.MUTED, String(state.muted));
  }
  if (sync) {
    renderAll();
  } else {
    scheduleRenderAll();
  }
}

function handleRealtimeEvent(eventName, payload) {
  if (!payload || typeof payload !== 'object') return;
  if (eventName === 'snapshot') {
    reconnectAttempt = 0;
    setConnectionState('connected');
    applySnapshotPayload(payload);
    return;
  }
  if (eventName === 'session_upsert') {
    const s = normalizeSession(payload.session);
    if (s && s.id) {
      state.sessionsMap.set(s.id, s);
    }
    if (Array.isArray(payload.hosts)) {
      state.hosts = payload.hosts;
    }
    if (typeof payload.muted === 'boolean') {
      state.muted = payload.muted;
      safeStorageSet(STORAGE_KEYS.MUTED, String(state.muted));
    }
    scheduleRenderAll();
    if (payload.shouldNotify && s) {
      triggerFeedbackForSession(s);
    }
    return;
  }
  if (eventName === 'state_change') {
    applySnapshotPayload(payload);
    return;
  }
  if (eventName === 'mute_change') {
    if (typeof payload.muted === 'boolean') {
      state.muted = payload.muted;
      safeStorageSet(STORAGE_KEYS.MUTED, String(state.muted));
      renderControls();
    }
  }
}

async function scheduleStreamReconnect() {
  setConnectionState('disconnected');

  // Probe /api/sessions to distinguish 401 unauthorized vs transient network drop
  try {
    await apiFetch('/api/sessions');
  } catch (err) {
    if (err && err.message === 'unauthorized') {
      return; // Token modal already opened; wait for user token submission
    }
  }

  const delay = Math.min(10000, 1000 * Math.pow(2, reconnectAttempt));
  reconnectAttempt += 1;
  reconnectTimer = window.setTimeout(() => {
    connectSSE();
  }, delay);
}

function connectRelayWebSocket() {
  const query = new URLSearchParams({ client: 'web' });
  if (state.token) {
    query.set('token', state.token);
  }
  const wsProto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  const wsUrl = `${wsProto}//${window.location.host}${apiUrl('/api/ws')}?${query.toString()}`;
  const ws = new WebSocket(wsUrl);
  liveWebSocket = ws;

  ws.onopen = () => {
    if (liveWebSocket !== ws) return;
    reconnectAttempt = 0;
    setConnectionState('connected');
  };

  ws.onmessage = (ev) => {
    if (liveWebSocket !== ws) return;
    try {
      const msg = JSON.parse(ev.data);
      if (msg && typeof msg.event === 'string') {
        handleRealtimeEvent(msg.event, msg.data);
      }
    } catch {
      // Ignore malformed WS frame
    }
  };

  ws.onclose = () => {
    if (liveWebSocket !== ws) return;
    liveWebSocket = null;
    scheduleStreamReconnect();
  };

  ws.onerror = () => {
    // onclose handles reconnect
  };
}

function connectSSE() {
  if (reconnectTimer) {
    window.clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  if (eventSource) {
    eventSource.close();
    eventSource = null;
  }
  if (liveWebSocket) {
    const oldWs = liveWebSocket;
    liveWebSocket = null;
    try {
      oldWs.close();
    } catch {
      // ignore
    }
  }

  setConnectionState('connecting');

  if (IS_RELAY_MODE && typeof window.WebSocket === 'function') {
    connectRelayWebSocket();
    return;
  }

  const query = new URLSearchParams({ client: 'web' });
  if (state.token) {
    query.set('token', state.token);
  }
  const url = `${apiUrl('/api/stream')}?${query.toString()}`;
  const es = new EventSource(url);
  eventSource = es;

  es.onopen = () => {
    reconnectAttempt = 0;
    setConnectionState('connected');
  };

  es.addEventListener('snapshot', (ev) => {
    try {
      handleRealtimeEvent('snapshot', JSON.parse(ev.data));
    } catch {
      // Ignore malformed SSE frame
    }
  });

  es.addEventListener('session_upsert', (ev) => {
    try {
      handleRealtimeEvent('session_upsert', JSON.parse(ev.data));
    } catch {
      // Ignore malformed SSE frame
    }
  });

  es.addEventListener('state_change', (ev) => {
    try {
      handleRealtimeEvent('state_change', JSON.parse(ev.data));
    } catch {
      // Ignore malformed SSE frame
    }
  });

  es.addEventListener('mute_change', (ev) => {
    try {
      handleRealtimeEvent('mute_change', JSON.parse(ev.data));
    } catch {
      // Ignore malformed SSE frame
    }
  });

  es.onerror = async () => {
    if (eventSource !== es) return;
    es.close();
    eventSource = null;
    await scheduleStreamReconnect();
  };
}

// ============================================================
// Rendering
// ============================================================

function getAllSessions() {
  return Array.from(state.sessionsMap.values());
}

function getDerivedHosts(allSessions) {
  if (Array.isArray(state.hosts) && state.hosts.length > 0) {
    return state.hosts;
  }
  const map = new Map();
  for (const s of allSessions) {
    const existing = map.get(s.host);
    if (existing) {
      existing.count += 1;
    } else {
      map.set(s.host, { host: s.host, os: s.hostOs, count: 1 });
    }
  }
  return Array.from(map.values());
}

function getFilteredSessions(allSessions) {
  if (state.selectedHost === 'all') return allSessions;
  return allSessions.filter((s) => s.host === state.selectedHost);
}

let lastHostOptionsHtml = '';

function renderHostFilter(allSessions) {
  const hosts = getDerivedHosts(allSessions);
  const validHostNames = new Set(hosts.map((h) => h.host));

  if (state.selectedHost !== 'all' && validHostNames.size > 0 && !validHostNames.has(state.selectedHost)) {
    state.selectedHost = 'all';
    safeStorageSet(STORAGE_KEYS.HOST, 'all');
  }

  const prevValue = state.selectedHost;
  const targetValue = validHostNames.has(prevValue) || prevValue === 'all' ? prevValue : 'all';
  const optionsHtml = [
    `<option value="all">全部主机 (${allSessions.length})</option>`,
    ...hosts.map((h) => {
      const osTag = formatHostOsTag(h.os);
      const label = osTag ? `${h.host} (${osTag}) · ${h.count}` : `${h.host} · ${h.count}`;
      return `<option value="${escapeHtml(h.host)}">${escapeHtml(label)}</option>`;
    }),
  ].join('');

  if (optionsHtml !== lastHostOptionsHtml) {
    lastHostOptionsHtml = optionsHtml;
    els.hostFilterSelect.innerHTML = optionsHtml;
  }
  if (els.hostFilterSelect.value !== targetValue) {
    els.hostFilterSelect.value = targetValue;
  }
}

function renderSummaryCounts(sessions) {
  const counts = computeCounts(sessions);

  const updateChip = (el, val) => {
    const numEl = el.querySelector('.num');
    if (numEl) numEl.textContent = String(val);
    el.classList.toggle('has-items', val > 0);
  };

  updateChip(els.countWaiting, counts.waiting_input);
  updateChip(els.countCompleted, counts.completed_unread);
  updateChip(els.countError, counts.error_unread);
  updateChip(els.countRunning, counts.running);

  // Update browser tab title badge when unread/waiting exist
  const alertTotal = counts.waiting_input + counts.completed_unread + counts.error_unread;
  document.title = alertTotal > 0 ? `(${alertTotal}) TellMe — AI 会话监控中心` : 'TellMe — AI 会话监控中心';
}

function renderControls() {
  els.viewGroupedBtn.classList.toggle('active', state.view === 'grouped');
  els.viewFlatBtn.classList.toggle('active', state.view === 'flat');
  if (els.viewPairBtn) {
    els.viewPairBtn.classList.toggle('active', state.view === 'pair');
  }

  const muted = Boolean(state.muted);
  els.muteBtn.setAttribute('aria-pressed', String(muted));
  els.muteBtn.classList.toggle('is-muted', muted);
  if (els.muteIco) els.muteIco.textContent = '';
  els.muteLabel.textContent = muted ? '已静音' : '声音开';

  if (els.dockMuteBtn) {
    els.dockMuteBtn.setAttribute('aria-pressed', String(muted));
    els.dockMuteBtn.classList.toggle('is-muted', muted);
    if (els.dockMuteIco) els.dockMuteIco.textContent = '';
    els.dockMuteTxt.textContent = muted ? '已静音' : '声音';
  }

  updateWakeLockUI();
}

function formatDisplayTitle(session) {
  const rawTitle = String(session.title || '').trim();
  const project = basename(session.cwd);
  if (!project) return rawTitle || TOOL_META[session.tool]?.label || session.tool;
  if (rawTitle.startsWith('【')) return rawTitle;
  if (!rawTitle || rawTitle.toLowerCase() === project.toLowerCase()) {
    return `【${project}】新会话`;
  }
  return `【${project}】${rawTitle}`;
}

function renderSessionCardHtml(session, showToolTag) {
  const vs = getVisualState(session);
  const toolMeta = TOOL_META[session.tool] || { label: session.tool, shortLabel: session.tool };
  const osTag = formatHostOsTag(session.hostOs);
  const osBadgeClass = getHostOsBadgeClass(session.hostOs);
  const cwdShort = basename(session.cwd);
  const displayTitle = formatDisplayTitle(session);
  const summaryText = session.summary || (cwdShort ? `工作目录：${session.cwd}` : '');
  const isRunning = session.status === 'running';
  const startTs = session.startedAt || session.updatedAt;
  const elapsedText = isRunning ? formatDuration(Date.now() - startTs) : '';
  const relTime = formatRelativeTime(session.updatedAt);
  const modelBadge = formatModelBadge(session.model, session.reasoningEffort);
  const modelFullTitle = [session.model, session.reasoningEffort].filter(Boolean).join(' · ');

  const metaLine = [showToolTag ? toolMeta.label : '', session.host].filter(Boolean).join(' · ');

  return `
    <article
      class="session-card"
      data-session-id="${escapeHtml(session.id)}"
      data-visual="${vs.key}"
      tabindex="0"
      role="button"
      aria-label="${escapeHtml(displayTitle)} - ${vs.label}"
    >
      <div class="session-banner">
        <div class="session-banner-left">
          <span class="state-dot" aria-hidden="true"></span>
          <span class="state-label">${vs.label}</span>
          ${metaLine ? `<span class="banner-meta" title="${escapeHtml(metaLine)}">${escapeHtml(metaLine)}</span>` : ''}
          ${osTag ? `<span class="os-badge ${osBadgeClass}">${escapeHtml(osTag)}</span>` : ''}
        </div>
        <div class="session-right-meta">
          ${isRunning ? `<span class="elapsed-badge" data-elapsed-start="${startTs}">${elapsedText}</span>` : ''}
          <button
            type="button"
            class="dismiss-btn"
            data-action="delete"
            data-session-id="${escapeHtml(session.id)}"
            title="关闭并移除此会话记录"
            aria-label="移除会话"
          >✕</button>
        </div>
      </div>
      <div class="session-body">
        <div class="session-title" title="${escapeHtml(displayTitle)}">${escapeHtml(displayTitle)}</div>
        ${summaryText ? `<div class="session-summary">${escapeHtml(summaryText)}</div>` : ''}
        <div class="session-bottom">
          <div class="session-meta-tags">
            ${cwdShort ? `<span class="meta-pill" title="${escapeHtml(session.cwd)}">${escapeHtml(cwdShort)}</span>` : ''}
            <span class="meta-time" data-updated-at="${session.updatedAt}">${relTime}</span>
          </div>
          <div class="session-bottom-right">
            ${modelBadge ? `<span class="meta-pill model-pill" title="${escapeHtml(modelFullTitle)}">${escapeHtml(modelBadge)}</span>` : ''}
            <div class="session-actions">
              <button
                type="button"
                class="focus-btn"
                data-action="focus"
                data-session-id="${escapeHtml(session.id)}"
                title="唤起对应工具窗口并标为已读"
              >唤起</button>
            </div>
          </div>
        </div>
      </div>
    </article>
  `;
}

let lastRenderStructureKey = '';
const lastCardKeys = new Map();
let renderRafId = null;
let pendingDomRender = false;

function getSessionCardKey(session, showToolTag) {
  const vs = getVisualState(session);
  return [
    vs.key,
    showToolTag ? '1' : '0',
    session.tool,
    session.host,
    session.hostOs,
    session.status,
    session.unread ? '1' : '0',
    session.startedAt || 0,
    session.updatedAt || 0,
    session.title,
    session.cwd,
    session.summary,
    session.model,
    session.reasoningEffort,
  ].join('\0');
}

function captureFocusedCardId() {
  const active = document.activeElement;
  if (!active || !els.sessionsRoot.contains(active)) return '';
  const card = active.closest('.session-card[data-session-id]');
  return card?.dataset?.sessionId || '';
}

function restoreFocusedCard(sessionId) {
  if (!sessionId) return;
  const selectorId = typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
    ? CSS.escape(sessionId)
    : sessionId.replace(/["\\]/g, '\\$&');
  const card = els.sessionsRoot.querySelector(`.session-card[data-session-id="${selectorId}"]`);
  if (card && typeof card.focus === 'function') {
    card.focus({ preventScroll: true });
  }
}

function patchCardInPlace(session, showToolTag) {
  const nextKey = getSessionCardKey(session, showToolTag);
  if (lastCardKeys.get(session.id) === nextKey) return;
  lastCardKeys.set(session.id, nextKey);

  const selectorId = typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
    ? CSS.escape(session.id)
    : session.id.replace(/["\\]/g, '\\$&');
  const existing = els.sessionsRoot.querySelector(`.session-card[data-session-id="${selectorId}"]`);
  if (!existing) return;

  const wasFocused = Boolean(document.activeElement && existing.contains(document.activeElement));
  const template = document.createElement('template');
  template.innerHTML = renderSessionCardHtml(session, showToolTag).trim();
  const nextEl = template.content.firstElementChild;
  if (nextEl) {
    existing.replaceWith(nextEl);
    if (wasFocused && typeof nextEl.focus === 'function') {
      nextEl.focus({ preventScroll: true });
    }
  }
}

function renderSessions(filteredSessions) {
  if (!state.hasSnapshot && filteredSessions.length === 0) {
    lastRenderStructureKey = 'loading';
    lastCardKeys.clear();
    els.sessionsRoot.innerHTML = `
      <div class="empty-state">
        <div class="empty-spinner"></div>
        <p class="empty-title">正在连接 TellMe Hub…</p>
        <p class="empty-sub">正在等待实时会话快照</p>
      </div>
    `;
    return;
  }

  if (filteredSessions.length === 0) {
    const scopeHint = state.selectedHost === 'all'
      ? '尚未收到 AI 工具会话事件。运行 Claude、Codex、Antigravity、agy、DSH 或 ChatGPT 后将自动出现在这里。'
      : `主机「${state.selectedHost}」当前暂无会话记录。`;
    const emptyKey = `empty:${state.selectedHost}`;
    if (lastRenderStructureKey !== emptyKey) {
      lastRenderStructureKey = emptyKey;
      lastCardKeys.clear();
      els.sessionsRoot.innerHTML = `
        <div class="empty-state">
          <p class="empty-title">暂无会话</p>
          <p class="empty-sub">${escapeHtml(scopeHint)}</p>
        </div>
      `;
    }
    return;
  }

  if (state.view === 'flat') {
    const sorted = sortSessionsFlat(filteredSessions);
    const structureKey = `flat:${sorted.map((s) => s.id).join(',')}`;
    if (structureKey === lastRenderStructureKey) {
      for (const s of sorted) {
        patchCardInPlace(s, true);
      }
      return;
    }

    const focusedId = captureFocusedCardId();
    lastRenderStructureKey = structureKey;
    lastCardKeys.clear();
    for (const s of sorted) {
      lastCardKeys.set(s.id, getSessionCardKey(s, true));
    }
    els.sessionsRoot.innerHTML = `
      <div class="flat-list">
        ${sorted.map((s) => renderSessionCardHtml(s, true)).join('')}
      </div>
    `;
    restoreFocusedCard(focusedId);
    return;
  }

  const groups = groupSessionsByTool(filteredSessions);
  const structureKey = `grouped:${groups.map((g) => `${g.tool}[${g.items.map((s) => s.id).join(',')}]`).join('|')}`;
  if (structureKey === lastRenderStructureKey) {
    for (const group of groups) {
      const groupEl = els.sessionsRoot.querySelector(`.tool-group[data-tool="${group.tool}"]`);
      if (groupEl) {
        const unreadBadgeClass = group.counts.waiting_input > 0
          ? 'has-waiting'
          : (group.counts.error_unread > 0
            ? 'has-error'
            : (group.counts.completed_unread > 0 ? 'has-completed' : ''));
        const badgeLabel = group.counts.unreadTotal > 0
          ? `${group.counts.unreadTotal} 未读`
          : `${group.counts.total} 项`;
        const badgeEl = groupEl.querySelector('.group-unread-badge');
        if (badgeEl) {
          badgeEl.className = `group-unread-badge ${unreadBadgeClass}`.trim();
          badgeEl.textContent = badgeLabel;
        }
        const readAllBtn = groupEl.querySelector('.group-read-all-btn');
        if (readAllBtn) {
          readAllBtn.disabled = !(group.counts.unreadTotal > 0);
        }
      }
      for (const s of group.items) {
        patchCardInPlace(s, false);
      }
    }
    return;
  }

  const focusedId = captureFocusedCardId();
  lastRenderStructureKey = structureKey;
  lastCardKeys.clear();
  for (const group of groups) {
    for (const s of group.items) {
      lastCardKeys.set(s.id, getSessionCardKey(s, false));
    }
  }

  const groupsHtml = groups.map((group) => {
    const unreadBadgeClass = group.counts.waiting_input > 0
      ? 'has-waiting'
      : (group.counts.error_unread > 0
        ? 'has-error'
        : (group.counts.completed_unread > 0 ? 'has-completed' : ''));
    const unreadActionable = group.counts.unreadTotal > 0;
    const badgeLabel = group.counts.unreadTotal > 0
      ? `${group.counts.unreadTotal} 未读`
      : `${group.counts.total} 项`;

    return `
      <section class="tool-group" data-tool="${escapeHtml(group.tool)}">
        <header class="tool-group-header">
          <div class="tool-group-title-wrap">
            <span class="tool-badge">${escapeHtml(group.meta.shortLabel)}</span>
            <h2 class="tool-name">${escapeHtml(group.meta.label)}</h2>
          </div>
          <div class="tool-group-meta">
            <span class="group-unread-badge ${unreadBadgeClass}">${badgeLabel}</span>
            <button
              type="button"
              class="group-read-all-btn"
              data-action="group-read-all"
              data-tool="${escapeHtml(group.tool)}"
              ${unreadActionable ? '' : 'disabled'}
              title="将该工具下的会话全部标为已读"
            >本组已读</button>
          </div>
        </header>
        <div class="tool-group-list">
          ${group.items.map((s) => renderSessionCardHtml(s, false)).join('')}
        </div>
      </section>
    `;
  }).join('');

  els.sessionsRoot.innerHTML = `<div class="groups-grid">${groupsHtml}</div>`;
  restoreFocusedCard(focusedId);
}

function renderAll() {
  if (renderRafId !== null) {
    window.cancelAnimationFrame(renderRafId);
    renderRafId = null;
  }
  pendingDomRender = false;
  const allSessions = getAllSessions();
  renderHostFilter(allSessions);
  const filtered = getFilteredSessions(allSessions);
  renderSummaryCounts(filtered);
  renderControls();
  const isPairView = state.view === 'pair';
  if (els.pairPanel) {
    els.pairPanel.classList.toggle('hidden', !isPairView);
    els.sessionsRoot.classList.toggle('hidden', isPairView);
  }
  if (isPairView) {
    ensurePairInfoLoaded();
  } else {
    renderSessions(filtered);
  }
}

function scheduleRenderAll() {
  if (document.hidden) {
    // Keep browser tab title badge "(N)" up to date while skipping hidden DOM work
    renderSummaryCounts(getFilteredSessions(getAllSessions()));
    pendingDomRender = true;
    return;
  }
  if (renderRafId !== null) return;
  renderRafId = window.requestAnimationFrame(() => {
    renderRafId = null;
    renderAll();
  });
}

// ============================================================
// Live 1s Tick (Elapsed Time & Relative Timestamps)
// ============================================================

function refreshLiveTimestamps() {
  if (document.hidden || state.view === 'pair') return;
  const now = Date.now();
  const elapsedNodes = els.sessionsRoot.querySelectorAll('[data-elapsed-start]');
  for (const el of elapsedNodes) {
    const start = Number(el.dataset.elapsedStart);
    if (Number.isFinite(start) && start > 0) {
      el.textContent = formatDuration(now - start);
    }
  }
  const timeNodes = els.sessionsRoot.querySelectorAll('[data-updated-at]');
  for (const el of timeNodes) {
    const ts = Number(el.dataset.updatedAt);
    if (Number.isFinite(ts) && ts > 0) {
      el.textContent = formatRelativeTime(ts);
    }
  }
}

window.setInterval(refreshLiveTimestamps, 1000);

// ============================================================
// User Actions
// ============================================================

async function markSessionRead(sessionId) {
  const existing = state.sessionsMap.get(sessionId);
  if (!existing) return;

  if (existing.unread) {
    existing.unread = false;
    renderAll();
  }

  try {
    const data = await apiFetch(`/api/sessions/${encodeURIComponent(sessionId)}/read`, {
      method: 'POST',
    });
    if (data && data.session) {
      const normalized = normalizeSession(data.session);
      if (normalized) {
        state.sessionsMap.set(normalized.id, normalized);
        renderAll();
      }
    }
  } catch (err) {
    if (err.message !== 'unauthorized') {
      showToast(`标为已读失败：${err.message}`, 'error');
    }
  }
}

async function focusSessionWindow(sessionId) {
  const existing = state.sessionsMap.get(sessionId);
  if (existing && existing.unread) {
    existing.unread = false;
    renderAll();
  }

  try {
    if (isMenubarMode) {
      notifyHost({ action: 'closePopover' });
    }
    const data = await apiFetch(`/api/sessions/${encodeURIComponent(sessionId)}/focus`, {
      method: 'POST',
    });
    if (data && data.session) {
      const normalized = normalizeSession(data.session);
      if (normalized) {
        state.sessionsMap.set(normalized.id, normalized);
        renderAll();
      }
    }
    if (data && data.focused === false && data.reason === 'remote_host') {
      const hostName = data.session?.host || existing?.host || '远端主机';
      showToast(`该会话位于远端主机（${hostName}），已标为已读（无法跨机唤起本地窗口）`, 'warn', 3600);
    } else if (data && data.focused) {
      const toolLabel = TOOL_META[existing?.tool]?.label || '工具';
      showToast(`已唤起 ${toolLabel} 窗口`, 'success', 2000);
    } else {
      showToast('已标为已读（未检测到可激活的本地窗口）', 'info', 2500);
    }
  } catch (err) {
    if (err.message !== 'unauthorized') {
      showToast(`唤起窗口失败：${err.message}`, 'error');
    }
  }
}

async function markGroupReadAll(tool) {
  const hostFilter = state.selectedHost !== 'all' ? state.selectedHost : undefined;

  for (const s of state.sessionsMap.values()) {
    if (s.tool === tool && (!hostFilter || s.host === hostFilter)) {
      s.unread = false;
    }
  }
  renderAll();

  try {
    await apiFetch(`/api/tools/${encodeURIComponent(tool)}/read-all`, {
      method: 'POST',
      body: JSON.stringify(hostFilter ? { host: hostFilter } : {}),
    });
  } catch (err) {
    if (err.message !== 'unauthorized') {
      showToast(`本组已读失败：${err.message}`, 'error');
    }
  }
}

async function deleteSessionRecord(sessionId) {
  try {
    state.sessionsMap.delete(sessionId);
    renderAll();
    await apiFetch(`/api/sessions/${encodeURIComponent(sessionId)}`, { method: 'DELETE' });
  } catch (err) {
    if (err.message !== 'unauthorized') {
      showToast(`移除会话失败：${err.message}`, 'error');
    }
  }
}

async function markAllRead() {
  const hostFilter = state.selectedHost !== 'all' ? state.selectedHost : undefined;

  for (const s of state.sessionsMap.values()) {
    if (!hostFilter || s.host === hostFilter) {
      s.unread = false;
    }
  }
  renderAll();

  try {
    await apiFetch('/api/sessions/read-all', {
      method: 'POST',
      body: JSON.stringify(hostFilter ? { host: hostFilter } : {}),
    });
    showToast('已全部标为已读', 'success', 1800);
  } catch (err) {
    if (err.message !== 'unauthorized') {
      showToast(`全部已读失败：${err.message}`, 'error');
    }
  }
}

async function toggleMute() {
  const nextMuted = !state.muted;
  state.muted = nextMuted;
  safeStorageSet(STORAGE_KEYS.MUTED, String(nextMuted));
  renderControls();

  try {
    const data = await apiFetch('/api/mute', {
      method: 'POST',
      body: JSON.stringify({ muted: nextMuted }),
    });
    if (typeof data.muted === 'boolean') {
      state.muted = data.muted;
      safeStorageSet(STORAGE_KEYS.MUTED, String(state.muted));
      renderControls();
    }
    showToast(state.muted ? '已开启全局静音' : '已恢复提示音', 'info', 1800);
  } catch (err) {
    if (err.message !== 'unauthorized') {
      showToast(`切换静音失败：${err.message}`, 'error');
    }
  }
}

// ============================================================
// QR Code Modal
// ============================================================

function getActiveQrUrl() {
  const info = state.qrInfo;
  if (!info) return { url: '', reason: '正在获取地址信息…' };

  const qrUrls = info.qrUrls || info.urls || {};
  if (state.qrChannel === 'lan') {
    const url = qrUrls.lan || '';
    return {
      url,
      reason: url ? '请确保手机与电脑处于同一局域网 Wi-Fi' : '未检测到可用的局域网 Wi-Fi IP 地址',
    };
  }

  if (state.qrChannel === 'relay') {
    if (qrUrls.relay) {
      const relayState = state.qrInfo?.relay?.connected ? '已在线' : '连接中';
      return {
        url: qrUrls.relay,
        reason: `通过 Alma Relay 远程中继跨公网加密访问（隧道状态：${relayState}）`,
      };
    }
    return {
      url: '',
      reason: '尚未启用 Alma Relay 远程中继，请先切换到「远程中继」填写中继地址与密钥',
    };
  }

  if (state.qrChannel === 'upstream') {
    if (qrUrls.upstream) {
      return {
        url: qrUrls.upstream,
        reason: '直连云端中心 Hub（同时汇总监控所有上报至该中心的多台电脑）',
      };
    }
    return {
      url: '',
      reason: '尚未启用多机云端中心 Hub，请先切换到「多机云端」填写中心 Hub 地址与 Token',
    };
  }

  // Tailscale channel
  const hasTsIp = Boolean(qrUrls.tailscale);
  const hasMagic = Boolean(qrUrls.magicDns);
  if (state.qrTsKind === 'magicDns' && hasMagic) {
    return { url: qrUrls.magicDns, reason: '通过 Tailscale MagicDNS 域名跨网络加密访问' };
  }
  if (hasTsIp) {
    return { url: qrUrls.tailscale, reason: '通过 Tailscale 100.x 内网 IP 跨网络加密访问' };
  }
  if (hasMagic) {
    return { url: qrUrls.magicDns, reason: '通过 Tailscale MagicDNS 域名跨网络加密访问' };
  }
  return { url: '', reason: '当前主机未检测到运行中的 Tailscale 节点' };
}

function buildPairingPayload(rawUrl, target = state.qrTarget) {
  if (!rawUrl) return '';
  if (target !== 'apk') return rawUrl;
  try {
    const parsed = new URL(rawUrl);
    const token = parsed.searchParams.get('token') || state.token || '';
    parsed.searchParams.delete('token');
    const cleanBase = `${parsed.origin}${parsed.pathname}`.replace(/\/+$/, '');
    const qp = new URLSearchParams();
    qp.set('url', cleanBase);
    if (token) qp.set('token', token);
    return `tellme://pair?${qp.toString()}`;
  } catch {
    return rawUrl;
  }
}

function renderPairPanelContent() {
  if (!els.pairPanel) return;
  const info = state.qrInfo;
  const isApk = state.qrTarget === 'apk';
  const isRelay = state.qrTarget === 'relay';
  const isUpstream = state.qrTarget === 'upstream';
  const isBark = state.qrTarget === 'bark';
  els.pairModeBadge.textContent = isBark
    ? 'iPad / iPhone 锁屏推送'
    : isUpstream
      ? '多机云端中心 Hub'
      : isRelay
        ? 'Alma Relay 远程中继'
        : isApk
          ? '安卓 APK 一键配对'
          : 'Web / iPad PWA 副屏';
  els.pairTargetWeb.classList.toggle('active', state.qrTarget === 'web');
  els.pairTargetWeb.setAttribute('aria-selected', String(state.qrTarget === 'web'));
  els.pairTargetApk.classList.toggle('active', isApk);
  els.pairTargetApk.setAttribute('aria-selected', String(isApk));
  if (els.pairTargetRelay) {
    els.pairTargetRelay.classList.toggle('active', isRelay);
    els.pairTargetRelay.setAttribute('aria-selected', String(isRelay));
  }
  if (els.pairTargetUpstream) {
    els.pairTargetUpstream.classList.toggle('active', isUpstream);
    els.pairTargetUpstream.setAttribute('aria-selected', String(isUpstream));
  }
  if (els.pairTargetBark) {
    els.pairTargetBark.classList.toggle('active', isBark);
    els.pairTargetBark.setAttribute('aria-selected', String(isBark));
  }
  if (els.pairQrSection) {
    els.pairQrSection.classList.toggle('hidden', isBark || isRelay || isUpstream);
  }
  if (els.pairRelaySection) {
    els.pairRelaySection.classList.toggle('hidden', !isRelay);
  }
  if (els.pairUpstreamSection) {
    els.pairUpstreamSection.classList.toggle('hidden', !isUpstream);
  }
  if (els.pairBarkSection) {
    els.pairBarkSection.classList.toggle('hidden', !isBark);
  }
  if (els.pairApkDownload) {
    els.pairApkDownload.classList.toggle('hidden', !isApk);
    if (isApk && els.pairApkDlQr && !els.pairApkDlQr.dataset.rendered) {
      const apkDownloadUrl = 'https://github.com/Minggle/tellme/releases/latest/download/TellMe-Android-v0.0.8.apk';
      try {
        els.pairApkDlQr.innerHTML = generateQrSvg(apkDownloadUrl, {
          ariaLabel: `扫码下载 TellMe 安卓 APK ${apkDownloadUrl}`,
        });
        els.pairApkDlQr.dataset.rendered = '1';
      } catch (err) {
        els.pairApkDlQr.innerHTML = `<div class="qr-unavailable">下载码生成失败：${escapeHtml(err.message)}</div>`;
      }
    }
  }
  if (isRelay) {
    loadRelaySettings();
    return;
  }
  if (isUpstream) {
    loadUpstreamSettings();
    return;
  }
  if (isBark) {
    loadBarkSettings();
    return;
  }

  els.pairTabLan.classList.toggle('active', state.qrChannel === 'lan');
  els.pairTabLan.setAttribute('aria-selected', String(state.qrChannel === 'lan'));
  els.pairTabTailscale.classList.toggle('active', state.qrChannel === 'tailscale');
  els.pairTabTailscale.setAttribute('aria-selected', String(state.qrChannel === 'tailscale'));
  if (els.pairTabRelay) {
    els.pairTabRelay.classList.toggle('active', state.qrChannel === 'relay');
    els.pairTabRelay.setAttribute('aria-selected', String(state.qrChannel === 'relay'));
  }
  if (els.pairTabUpstream) {
    els.pairTabUpstream.classList.toggle('active', state.qrChannel === 'upstream');
    els.pairTabUpstream.setAttribute('aria-selected', String(state.qrChannel === 'upstream'));
  }

  const qrUrls = info?.qrUrls || info?.urls || {};
  const showTsSubtabs = state.qrChannel === 'tailscale' && Boolean(qrUrls.tailscale) && Boolean(qrUrls.magicDns);
  els.pairTsSubtabs.classList.toggle('hidden', !showTsSubtabs);
  if (showTsSubtabs) {
    for (const btn of els.pairTsSubtabs.querySelectorAll('.qr-subtab')) {
      btn.classList.toggle('active', btn.dataset.tsKind === state.qrTsKind);
    }
  }

  const { url: rawUrl, reason } = getActiveQrUrl();
  const payload = buildPairingPayload(rawUrl, state.qrTarget);
  if (payload) {
    try {
      els.pairSvgContainer.innerHTML = generateQrSvg(payload, {
        ariaLabel: isApk ? `TellMe APK 扫码配对 ${payload}` : `TellMe Web 扫码连接 ${payload}`,
      });
    } catch (err) {
      els.pairSvgContainer.innerHTML = `<div class="qr-unavailable">二维码生成失败：${escapeHtml(err.message)}</div>`;
    }
    els.pairUrlText.textContent = payload;
    els.pairCopyBtn.disabled = false;
  } else {
    els.pairSvgContainer.innerHTML = `<div class="qr-unavailable">${escapeHtml(reason)}</div>`;
    els.pairUrlText.textContent = '不可用';
    els.pairCopyBtn.disabled = true;
  }

  const targetHint = isApk
    ? '安装 TellMe APK 后，用手机系统相机扫描此码即可自动唤起 App、填入地址并开启锁屏后台通知。'
    : 'iPad / 手机用 Safari 或 Chrome 扫码打开后，点分享 →「添加到主屏幕」即可作为无地址栏副屏常驻（iPadOS 14.4 请在设置中将自动锁定设为“永不”）。';
  els.pairHint.textContent = `${reason}。${targetHint}`;
}

function formatRelayStatus(relay) {
  if (!relay?.enabled) {
    return '状态：未启用（填写 Alma Relay 地址、可选密钥并勾选启用后保存）';
  }
  if (relay.connected) {
    return `状态：🟢 已连接（协议 v${relay.protocol || 2} · 在线客户端 ${relay.clientCount || 0}）\n远程入口：${relay.clientUrl || ''}`;
  }
  if (relay.state === 'auth_failed') {
    return `状态：🔴 鉴权失败（${relay.lastError || '请检查 RELAY_REGISTRATION_KEY'}）`;
  }
  if (relay.state === 'connecting' || relay.state === 'reconnecting') {
    return `状态：🟡 ${relay.state === 'connecting' ? '连接中…' : '重连中…'}${relay.lastError ? `（${relay.lastError}）` : ''}`;
  }
  return `状态：⚪ ${relay.state || '未连接'}${relay.lastError ? `（${relay.lastError}）` : ''}`;
}

async function loadRelaySettings() {
  if (!els.relayUrlInput) return;
  try {
    const data = await apiFetch('/api/relay');
    const relay = data?.relay || {};
    state.relayHasKey = Boolean(relay.hasKey);
    els.relayEnabledInput.checked = Boolean(relay.enabled);
    if (!els.relayUrlInput.matches(':focus')) {
      els.relayUrlInput.value = relay.url || '';
    }
    if (els.relayKeyInput) {
      els.relayKeyInput.placeholder = state.relayHasKey
        ? '已保存密钥（留空保持不变，输入新值可覆盖）'
        : '中继注册密钥（可选，RELAY_REGISTRATION_KEY）';
    }
    if (!els.relayCodeInput.matches(':focus')) {
      els.relayCodeInput.value = relay.code || '';
    }
    els.relayStatusText.textContent = formatRelayStatus(relay);
  } catch (err) {
    if (err.message !== 'unauthorized') {
      els.relayStatusText.textContent = `加载远程中继配置失败：${err.message}`;
    }
  }
}

async function saveRelaySettings(regenerateCode = false) {
  const enabled = Boolean(els.relayEnabledInput?.checked);
  const url = String(els.relayUrlInput?.value || '').trim();
  const key = String(els.relayKeyInput?.value || '').trim();
  const code = String(els.relayCodeInput?.value || '').trim();
  try {
    const body = {
      enabled,
      url,
      ...(regenerateCode ? { regenerateCode: true } : { code }),
    };
    if (key) {
      body.key = key;
    }
    const data = await apiFetch('/api/relay', {
      method: 'POST',
      body: JSON.stringify(body),
    });
    const relay = data?.relay || {};
    state.relayHasKey = Boolean(relay.hasKey);
    if (els.relayKeyInput) {
      els.relayKeyInput.value = '';
      els.relayKeyInput.placeholder = state.relayHasKey
        ? '已保存密钥（留空保持不变，输入新值可覆盖）'
        : '中继注册密钥（可选，RELAY_REGISTRATION_KEY）';
    }
    if (els.relayCodeInput) {
      els.relayCodeInput.value = relay.code || '';
    }
    els.relayStatusText.textContent = formatRelayStatus(relay);
    state.qrInfo = null; // Force refresh QR URLs on next tab switch
    showToast(regenerateCode ? '已重新生成中继连接码' : '远程中继配置已保存', 'success', 2200);
    // Refresh status shortly after connect handshake completes
    if (enabled) {
      window.setTimeout(() => {
        if (state.qrTarget === 'relay') loadRelaySettings();
      }, 1500);
    }
  } catch (err) {
    els.relayStatusText.textContent = `保存失败：${err.message}`;
  }
}

let upstreamQrMode = 'apk';

function formatUpstreamStatus(upstream, hostAlias) {
  if (!upstream?.enabled) {
    return '状态：未启用（填写本机显示名称、中心 Hub 地址与 Token 并勾选启用后保存）';
  }
  const parts = [`状态：🟢 已启用（本机名称：${hostAlias || '未设置'}）`];
  if (upstream.pullEnabled) {
    const pullBadge = upstream.pullConnected ? '🟢 已连接' : upstream.pullState === 'connecting' || upstream.pullState === 'reconnecting' ? '🟡 连接中' : '⚪ 未连接';
    parts.push(`双向拉取：${pullBadge}`);
  }
  if (upstream.sentCount > 0 || upstream.failedCount > 0) {
    parts.push(`已上报 ${upstream.sentCount} 次${upstream.failedCount ? ` / 失败 ${upstream.failedCount} 次` : ''}`);
  }
  if (upstream.lastError) {
    parts.push(`最近错误：${upstream.lastError}`);
  }
  return parts.join(' · ');
}

function renderUpstreamQrBlock() {
  if (!els.upstreamQrBlock) return;
  const rawUrl = state.qrInfo?.qrUrls?.upstream || '';
  if (!rawUrl) {
    els.upstreamQrBlock.classList.add('hidden');
    return;
  }
  els.upstreamQrBlock.classList.remove('hidden');
  if (els.upstreamQrModeTabs) {
    for (const btn of els.upstreamQrModeTabs.querySelectorAll('.qr-subtab')) {
      btn.classList.toggle('active', btn.dataset.upstreamQrMode === upstreamQrMode);
    }
  }
  const payload = buildPairingPayload(rawUrl, upstreamQrMode);
  try {
    els.upstreamQrSvg.innerHTML = generateQrSvg(payload, {
      ariaLabel: `云端中心 Hub 扫码对接 ${payload}`,
    });
  } catch (err) {
    els.upstreamQrSvg.innerHTML = `<div class="qr-unavailable">二维码生成失败：${escapeHtml(err.message)}</div>`;
  }
  els.upstreamQrUrl.textContent = payload;
}

async function loadUpstreamSettings() {
  if (!els.upstreamUrlInput) return;
  try {
    const [data, info] = await Promise.all([
      apiFetch('/api/upstream'),
      apiFetch('/api/info').catch(() => null),
    ]);
    if (info) state.qrInfo = info;
    const upstream = data?.upstream || {};
    const hostAlias = data?.hostAlias || info?.host || '';
    els.upstreamEnabledInput.checked = Boolean(upstream.enabled);
    if (els.upstreamPullInput) {
      els.upstreamPullInput.checked = upstream.pullEnabled !== false;
    }
    if (els.upstreamHostInput && !els.upstreamHostInput.matches(':focus')) {
      els.upstreamHostInput.value = hostAlias;
    }
    if (!els.upstreamUrlInput.matches(':focus')) {
      els.upstreamUrlInput.value = upstream.url || '';
    }
    if (els.upstreamTokenInput) {
      els.upstreamTokenInput.placeholder = upstream.hasToken
        ? '已保存 Token（留空保持不变，输入新值可覆盖）'
        : '中心 Hub 访问 Token（TELLME_TOKEN）';
    }
    els.upstreamStatusText.textContent = formatUpstreamStatus(upstream, hostAlias);
    renderUpstreamQrBlock();
  } catch (err) {
    if (err.message !== 'unauthorized') {
      els.upstreamStatusText.textContent = `加载云端同步配置失败：${err.message}`;
    }
  }
}

async function saveUpstreamSettings() {
  const enabled = Boolean(els.upstreamEnabledInput?.checked);
  const pullEnabled = els.upstreamPullInput ? Boolean(els.upstreamPullInput.checked) : true;
  const hostAlias = String(els.upstreamHostInput?.value || '').trim();
  const url = String(els.upstreamUrlInput?.value || '').trim();
  const token = String(els.upstreamTokenInput?.value || '').trim();
  try {
    const body = { enabled, pullEnabled, url };
    if (hostAlias) body.hostAlias = hostAlias;
    if (token) body.token = token;
    const data = await apiFetch('/api/upstream', {
      method: 'POST',
      body: JSON.stringify(body),
    });
    if (els.upstreamTokenInput) {
      els.upstreamTokenInput.value = '';
    }
    const info = await apiFetch('/api/info').catch(() => null);
    if (info) state.qrInfo = info;
    els.upstreamStatusText.textContent = formatUpstreamStatus(data?.upstream, data?.hostAlias);
    renderUpstreamQrBlock();
    showToast('多机云端同步配置已保存', 'success', 2200);
    if (enabled && pullEnabled) {
      window.setTimeout(() => {
        if (state.qrTarget === 'upstream') loadUpstreamSettings();
      }, 1500);
    }
  } catch (err) {
    els.upstreamStatusText.textContent = `保存失败：${err.message}`;
  }
}

async function testUpstreamSettings() {
  const url = String(els.upstreamUrlInput?.value || '').trim();
  const token = String(els.upstreamTokenInput?.value || '').trim();
  els.upstreamTestBtn.disabled = true;
  els.upstreamStatusText.textContent = '正在测试云端中心 Hub 连通性与鉴权…';
  try {
    const body = {};
    if (url) body.url = url;
    if (token) body.token = token;
    const res = await apiFetch('/api/upstream/test', {
      method: 'POST',
      body: JSON.stringify(body),
    });
    if (res?.ok) {
      const hostName = res.health?.host || 'Cloud Hub';
      els.upstreamStatusText.textContent = `连接并鉴权成功！（${hostName} · 延迟 ${res.latencyMs || 0}ms）`;
    } else {
      els.upstreamStatusText.textContent = `连接失败：${res?.error || '请检查地址和 Token'}`;
    }
  } catch (err) {
    els.upstreamStatusText.textContent = `连接失败：${err.message}`;
  } finally {
    els.upstreamTestBtn.disabled = false;
  }
}

async function loadBarkSettings() {
  if (!els.barkUrlInput) return;
  try {
    const data = await apiFetch('/api/bark');
    const bark = data?.bark || {};
    state.barkHasUrl = Boolean(bark.hasUrl);
    els.barkEnabledInput.checked = Boolean(bark.enabled);
    if (els.barkUrlInput) {
      els.barkUrlInput.placeholder = state.barkHasUrl
        ? `已保存：${bark.urlMasked || '***'}（留空保持不变，输入新值可覆盖）`
        : 'Bark 推送地址或 Device Key（如 https://api.day.app/你的Key）';
    }
    els.barkStatusText.textContent = bark.enabled && state.barkHasUrl
      ? '状态：已启用 Bark 锁屏推送'
      : '状态：未启用（填写 Bark 地址或 Key 并勾选启用后保存）';
  } catch (err) {
    if (err.message !== 'unauthorized') {
      els.barkStatusText.textContent = `加载 Bark 配置失败：${err.message}`;
    }
  }
}

async function saveBarkSettings() {
  const enabled = Boolean(els.barkEnabledInput?.checked);
  const url = String(els.barkUrlInput?.value || '').trim();
  const { url: dashUrl } = getActiveQrUrl();
  try {
    const body = { enabled, dashboardUrl: dashUrl || '' };
    if (url) {
      body.url = url;
    }
    const data = await apiFetch('/api/bark', {
      method: 'POST',
      body: JSON.stringify(body),
    });
    const bark = data?.bark || {};
    state.barkHasUrl = Boolean(bark.hasUrl);
    if (els.barkUrlInput) {
      els.barkUrlInput.value = '';
      els.barkUrlInput.placeholder = state.barkHasUrl
        ? `已保存：${bark.urlMasked || '***'}（留空保持不变，输入新值可覆盖）`
        : 'Bark 推送地址或 Device Key（如 https://api.day.app/你的Key）';
    }
    els.barkStatusText.textContent = enabled && state.barkHasUrl ? '已保存并立即生效！' : '已保存（当前未启用推送）';
    showToast('Bark 推送配置已保存', 'success', 2000);
  } catch (err) {
    els.barkStatusText.textContent = `保存失败：${err.message}`;
  }
}

async function sendBarkTest() {
  const url = String(els.barkUrlInput?.value || '').trim();
  if (!url && !state.barkHasUrl) {
    els.barkStatusText.textContent = '请先填写 Bark 推送地址或 Device Key';
    return;
  }
  els.barkTestBtn.disabled = true;
  els.barkStatusText.textContent = '正在通过苹果 APNs 发送测试通知…';
  try {
    const { url: dashUrl } = getActiveQrUrl();
    const body = { dashboardUrl: dashUrl || '' };
    if (url) body.url = url;
    const res = await apiFetch('/api/bark/test', {
      method: 'POST',
      body: JSON.stringify(body),
    });
    if (res?.ok) {
      els.barkStatusText.textContent = '测试通知已发出，请查看您的 iPad / iPhone！';
    } else {
      els.barkStatusText.textContent = '推送失败，请检查 Bark 地址或 Key 是否正确。';
    }
  } catch (err) {
    els.barkStatusText.textContent = `推送失败：${err.message}`;
  } finally {
    els.barkTestBtn.disabled = false;
  }
}

async function ensurePairInfoLoaded(forceRefresh = false) {
  if (!els.pairPanel) return;
  if (state.qrInfo && !forceRefresh) {
    renderPairPanelContent();
    return;
  }
  els.pairSvgContainer.innerHTML = '<div class="qr-unavailable">正在生成离线二维码…</div>';
  els.pairUrlText.textContent = '加载中…';
  try {
    const info = await apiFetch('/api/info');
    state.qrInfo = info;
    const qrUrls = info.qrUrls || info.urls || {};
    if (!qrUrls.lan && (qrUrls.tailscale || qrUrls.magicDns)) {
      state.qrChannel = 'tailscale';
    }
    renderPairPanelContent();
  } catch (err) {
    if (err.message !== 'unauthorized') {
      els.pairSvgContainer.innerHTML = `<div class="qr-unavailable">获取网络信息失败：${escapeHtml(err.message)}</div>`;
      els.pairHint.textContent = '';
    }
  }
}

function renderQrModalContent() {
  const info = state.qrInfo;
  els.qrTabLan.classList.toggle('active', state.qrChannel === 'lan');
  els.qrTabLan.setAttribute('aria-selected', String(state.qrChannel === 'lan'));
  els.qrTabTailscale.classList.toggle('active', state.qrChannel === 'tailscale');
  els.qrTabTailscale.setAttribute('aria-selected', String(state.qrChannel === 'tailscale'));
  if (els.qrTabRelay) {
    els.qrTabRelay.classList.toggle('active', state.qrChannel === 'relay');
    els.qrTabRelay.setAttribute('aria-selected', String(state.qrChannel === 'relay'));
  }
  if (els.qrTabUpstream) {
    els.qrTabUpstream.classList.toggle('active', state.qrChannel === 'upstream');
    els.qrTabUpstream.setAttribute('aria-selected', String(state.qrChannel === 'upstream'));
  }

  const qrUrls = info?.qrUrls || info?.urls || {};
  const showTsSubtabs = state.qrChannel === 'tailscale' && Boolean(qrUrls.tailscale) && Boolean(qrUrls.magicDns);
  els.qrTsSubtabs.classList.toggle('hidden', !showTsSubtabs);
  if (showTsSubtabs) {
    for (const btn of els.qrTsSubtabs.querySelectorAll('.qr-subtab')) {
      btn.classList.toggle('active', btn.dataset.tsKind === state.qrTsKind);
    }
  }

  const { url, reason } = getActiveQrUrl();
  if (url) {
    try {
      els.qrSvgContainer.innerHTML = generateQrSvg(url, {
        ariaLabel: `TellMe 扫码连接 ${url}`,
      });
    } catch (err) {
      els.qrSvgContainer.innerHTML = `<div class="qr-unavailable">二维码生成失败：${escapeHtml(err.message)}</div>`;
    }
    els.qrUrlText.textContent = url;
    els.qrCopyBtn.disabled = false;
  } else {
    els.qrSvgContainer.innerHTML = `<div class="qr-unavailable">${escapeHtml(reason)}</div>`;
    els.qrUrlText.textContent = '不可用';
    els.qrCopyBtn.disabled = true;
  }

  if (info?.authRequired && url && !url.includes('token=') && !state.token) {
    els.qrHint.textContent = `${reason}。提示：当前 Hub 已启用 Token 鉴权，建议先输入 Token 再扫码以便自动免输密码。`;
  } else {
    els.qrHint.textContent = reason;
  }
}

async function openQrModal() {
  els.qrModal.classList.remove('hidden');
  els.qrSvgContainer.innerHTML = '<div class="qr-unavailable">正在生成离线二维码…</div>';
  els.qrUrlText.textContent = '加载中…';

  try {
    const info = await apiFetch('/api/info');
    state.qrInfo = info;
    const qrUrls = info.qrUrls || info.urls || {};
    if (!qrUrls.lan && (qrUrls.tailscale || qrUrls.magicDns)) {
      state.qrChannel = 'tailscale';
    }
    renderQrModalContent();
  } catch (err) {
    if (err.message !== 'unauthorized') {
      els.qrSvgContainer.innerHTML = `<div class="qr-unavailable">获取网络信息失败：${escapeHtml(err.message)}</div>`;
      els.qrHint.textContent = '';
    } else {
      closeQrModal();
    }
  }
}

function closeQrModal() {
  els.qrModal.classList.add('hidden');
}

async function copyActiveQrUrl() {
  const { url } = getActiveQrUrl();
  if (!url) return;

  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(url);
    } else {
      const textarea = document.createElement('textarea');
      textarea.value = url;
      textarea.style.position = 'fixed';
      textarea.style.opacity = '0';
      document.body.appendChild(textarea);
      textarea.select();
      document.execCommand('copy');
      textarea.remove();
    }
    showToast('连接地址已复制到剪贴板', 'success', 2000);
  } catch {
    showToast('复制失败，请手动选中链接复制', 'warn', 2400);
  }
}

// ============================================================
// Token Modal
// ============================================================

function openTokenModal(fromUnauthorized = false) {
  els.tokenInput.value = state.token || '';
  const desc = document.getElementById('token-desc');
  if (desc) {
    desc.textContent = fromUnauthorized
      ? '鉴权未通过（401 Unauthorized），请输入正确的 TellMe 访问 Token。'
      : '配置访问 TellMe Hub 的认证 Token（仅保存在当前浏览器 localStorage）。';
  }
  els.tokenModal.classList.remove('hidden');
  window.setTimeout(() => els.tokenInput.focus(), 50);
}

function closeTokenModal() {
  els.tokenModal.classList.add('hidden');
}

// ============================================================
// Event Listeners
// ============================================================

els.viewGroupedBtn.addEventListener('click', () => {
  state.view = 'grouped';
  safeStorageSet(STORAGE_KEYS.VIEW, 'grouped');
  renderAll();
});

els.viewFlatBtn.addEventListener('click', () => {
  state.view = 'flat';
  safeStorageSet(STORAGE_KEYS.VIEW, 'flat');
  renderAll();
});

if (els.viewPairBtn) {
  els.viewPairBtn.addEventListener('click', () => {
    state.view = 'pair';
    renderAll();
  });
}

if (els.pairTargetWeb && els.pairTargetApk) {
  els.pairTargetWeb.addEventListener('click', () => {
    state.qrTarget = 'web';
    renderPairPanelContent();
  });
  els.pairTargetApk.addEventListener('click', () => {
    state.qrTarget = 'apk';
    renderPairPanelContent();
  });
  if (els.pairTargetRelay) {
    els.pairTargetRelay.addEventListener('click', () => {
      state.qrTarget = 'relay';
      renderPairPanelContent();
    });
  }
  if (els.relaySaveBtn) {
    els.relaySaveBtn.addEventListener('click', () => saveRelaySettings(false));
  }
  if (els.relayRegenBtn) {
    els.relayRegenBtn.addEventListener('click', () => saveRelaySettings(true));
  }
  if (els.relayRefreshBtn) {
    els.relayRefreshBtn.addEventListener('click', loadRelaySettings);
  }
  if (els.pairTargetUpstream) {
    els.pairTargetUpstream.addEventListener('click', () => {
      state.qrTarget = 'upstream';
      renderPairPanelContent();
    });
  }
  if (els.upstreamSaveBtn) {
    els.upstreamSaveBtn.addEventListener('click', saveUpstreamSettings);
  }
  if (els.upstreamTestBtn) {
    els.upstreamTestBtn.addEventListener('click', testUpstreamSettings);
  }
  if (els.upstreamQrModeTabs) {
    els.upstreamQrModeTabs.addEventListener('click', (e) => {
      const btn = e.target.closest('.qr-subtab[data-upstream-qr-mode]');
      if (!btn) return;
      upstreamQrMode = btn.dataset.upstreamQrMode || 'apk';
      renderUpstreamQrBlock();
    });
  }
  if (els.upstreamQrCopyBtn) {
    els.upstreamQrCopyBtn.addEventListener('click', async () => {
      const text = els.upstreamQrUrl?.textContent || '';
      if (!text) return;
      try {
        await navigator.clipboard.writeText(text);
        showToast('已复制云端中心 Hub 配对链接', 'success', 2000);
      } catch {
        showToast('复制失败，请手动选中复制', 'warn', 2400);
      }
    });
  }
  if (els.pairTargetBark) {
    els.pairTargetBark.addEventListener('click', () => {
      state.qrTarget = 'bark';
      renderPairPanelContent();
    });
  }
  if (els.barkSaveBtn) {
    els.barkSaveBtn.addEventListener('click', saveBarkSettings);
  }
  if (els.barkTestBtn) {
    els.barkTestBtn.addEventListener('click', sendBarkTest);
  }
  els.pairTabLan.addEventListener('click', () => {
    state.qrChannel = 'lan';
    renderPairPanelContent();
  });
  els.pairTabTailscale.addEventListener('click', () => {
    state.qrChannel = 'tailscale';
    renderPairPanelContent();
  });
  if (els.pairTabRelay) {
    els.pairTabRelay.addEventListener('click', () => {
      state.qrChannel = 'relay';
      ensurePairInfoLoaded(true);
    });
  }
  if (els.pairTabUpstream) {
    els.pairTabUpstream.addEventListener('click', () => {
      state.qrChannel = 'upstream';
      ensurePairInfoLoaded(true);
    });
  }
  els.pairTsSubtabs.addEventListener('click', (e) => {
    const btn = e.target.closest('.qr-subtab[data-ts-kind]');
    if (!btn) return;
    state.qrTsKind = btn.dataset.tsKind;
    renderPairPanelContent();
  });
  els.pairCopyBtn.addEventListener('click', async () => {
    const { url: rawUrl } = getActiveQrUrl();
    const payload = buildPairingPayload(rawUrl, state.qrTarget);
    if (!payload) return;
    try {
      await navigator.clipboard.writeText(payload);
      showToast(state.qrTarget === 'apk' ? '已复制 APK 配对链接' : '已复制访问链接', 'success', 2000);
    } catch {
      showToast('复制失败，请手动选中复制', 'warn', 2400);
    }
  });
}

els.hostFilterSelect.addEventListener('change', (e) => {
  state.selectedHost = e.target.value || 'all';
  safeStorageSet(STORAGE_KEYS.HOST, state.selectedHost);
  renderAll();
});

els.readAllBtn.addEventListener('click', markAllRead);
els.dockReadAllBtn.addEventListener('click', markAllRead);

els.muteBtn.addEventListener('click', toggleMute);
els.dockMuteBtn.addEventListener('click', toggleMute);

els.wakelockBtn.addEventListener('click', toggleWakeLock);
els.dockWakelockBtn.addEventListener('click', toggleWakeLock);

if (els.apkRefreshBtn) {
  els.apkRefreshBtn.addEventListener('click', () => {
    if (window.TellMeAndroid && typeof window.TellMeAndroid.reload === 'function') {
      window.TellMeAndroid.reload();
    } else {
      window.location.reload();
    }
  });
}

if (els.apkScanBtn) {
  els.apkScanBtn.addEventListener('click', () => {
    if (window.TellMeAndroid && typeof window.TellMeAndroid.scanQr === 'function') {
      window.TellMeAndroid.scanQr();
    } else {
      openQrModal();
    }
  });
}

if (els.apkSettingsBtn) {
  els.apkSettingsBtn.addEventListener('click', () => {
    if (window.TellMeAndroid && typeof window.TellMeAndroid.openSettings === 'function') {
      window.TellMeAndroid.openSettings();
    } else {
      openTokenModal(false);
    }
  });
}

if (els.apkAboutBtn) {
  els.apkAboutBtn.addEventListener('click', () => {
    if (window.TellMeAndroid && typeof window.TellMeAndroid.openAbout === 'function') {
      window.TellMeAndroid.openAbout();
    } else {
      window.open('https://github.com/Minggle/tellme/releases/latest', '_blank', 'noopener,noreferrer');
    }
  });
}

els.qrBtn.addEventListener('click', openQrModal);
els.dockQrBtn.addEventListener('click', openQrModal);

els.tokenBtn.addEventListener('click', () => openTokenModal(false));

els.capabilityNoticeClose.addEventListener('click', () => {
  els.capabilityNotice.classList.add('hidden');
  safeStorageSet(STORAGE_KEYS.NOTICE_DISMISSED, '1');
});

// Delegated session & group clicks
els.sessionsRoot.addEventListener('click', (e) => {
  const groupBtn = e.target.closest('[data-action="group-read-all"]');
  if (groupBtn) {
    e.stopPropagation();
    const tool = groupBtn.dataset.tool;
    if (tool) markGroupReadAll(tool);
    return;
  }

  const deleteBtn = e.target.closest('[data-action="delete"]');
  if (deleteBtn) {
    e.stopPropagation();
    const sessionId = deleteBtn.dataset.sessionId;
    if (sessionId) deleteSessionRecord(sessionId);
    return;
  }

  const focusBtn = e.target.closest('[data-action="focus"]');
  if (focusBtn) {
    e.stopPropagation();
    const sessionId = focusBtn.dataset.sessionId;
    if (sessionId) focusSessionWindow(sessionId);
    return;
  }

  const card = e.target.closest('.session-card[data-session-id]');
  if (card) {
    const sessionId = card.dataset.sessionId;
    if (sessionId) markSessionRead(sessionId);
  }
});

els.sessionsRoot.addEventListener('keydown', (e) => {
  if (e.key !== 'Enter' && e.key !== ' ') return;
  const card = e.target.closest('.session-card[data-session-id]');
  if (!card || e.target.closest('button')) return;
  e.preventDefault();
  const sessionId = card.dataset.sessionId;
  if (sessionId) markSessionRead(sessionId);
});

// QR Modal events
els.qrCloseBtn.addEventListener('click', closeQrModal);
els.qrModal.addEventListener('click', (e) => {
  if (e.target === els.qrModal) closeQrModal();
});
els.qrTabLan.addEventListener('click', () => {
  state.qrChannel = 'lan';
  renderQrModalContent();
});
els.qrTabTailscale.addEventListener('click', () => {
  state.qrChannel = 'tailscale';
  renderQrModalContent();
});
if (els.qrTabRelay) {
  els.qrTabRelay.addEventListener('click', () => {
    state.qrChannel = 'relay';
    renderQrModalContent();
  });
}
if (els.qrTabUpstream) {
  els.qrTabUpstream.addEventListener('click', () => {
    state.qrChannel = 'upstream';
    renderQrModalContent();
  });
}
els.qrTsSubtabs.addEventListener('click', (e) => {
  const btn = e.target.closest('.qr-subtab[data-ts-kind]');
  if (!btn) return;
  state.qrTsKind = btn.dataset.tsKind;
  renderQrModalContent();
});
els.qrCopyBtn.addEventListener('click', copyActiveQrUrl);

// Token Modal events
els.tokenCloseBtn.addEventListener('click', closeTokenModal);
els.tokenModal.addEventListener('click', (e) => {
  if (e.target === els.tokenModal) closeTokenModal();
});
els.tokenClearBtn.addEventListener('click', () => {
  state.token = '';
  els.tokenInput.value = '';
  safeStorageSet(STORAGE_KEYS.TOKEN, '');
  closeTokenModal();
  connectSSE();
});
els.tokenForm.addEventListener('submit', (e) => {
  e.preventDefault();
  const val = els.tokenInput.value.trim();
  state.token = val;
  safeStorageSet(STORAGE_KEYS.TOKEN, val);
  state.authBlocked = false;
  closeTokenModal();
  connectSSE();
});

window.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    if (!els.qrModal.classList.contains('hidden')) {
      closeQrModal();
      return;
    }
    if (!els.tokenModal.classList.contains('hidden')) {
      closeTokenModal();
      return;
    }
    if (isMenubarMode) {
      notifyHost({ action: 'closePopover' });
    }
  }
});

// ============================================================
// Service Worker Registration (Secure Context Only)
// ============================================================

if ('serviceWorker' in navigator && window.isSecureContext) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register(apiUrl('/sw.js')).catch(() => {
      // Non-fatal if SW registration fails
    });
  });
}

// ============================================================
// Boot
// ============================================================

if (isApkMode) {
  updateApkNativeUI();
  try {
    if (window.TellMeAndroid && typeof window.TellMeAndroid.notifyReady === 'function') {
      window.TellMeAndroid.notifyReady();
    }
  } catch {
    // Ignore native bridge error
  }
}
renderAll();
showCapabilityNoticeIfNeeded();
connectSSE();
