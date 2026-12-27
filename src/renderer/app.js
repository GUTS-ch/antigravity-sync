const state = {
  appVersion: '1.5.0',
  theme: 'dark',
  config: null,
  status: null,
  githubStatus: null,
  nasStatus: null,
  peers: [],
  manifest: [],
  embeddedRelayRunning: false,
  selectedDiffPeerId: '',
  diffPlan: null,
  diffFilter: 'all',
  convSearch: '',
  logs: [],
  seenLogIds: new Set(),
  logFilter: 'all',
  activeTab: 'devices',
  settingsDirty: false,
};

const $ = (id) => document.getElementById(id);

const ICONS = {
  sync: '<svg class="icon" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12a9 9 0 0 0-9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/><path d="M3 3v5h5"/><path d="M3 12a9 9 0 0 0 9 9 9.75 9.75 0 0 0 6.74-2.74L21 16"/><path d="M16 16h5v5"/></svg>',
  spinner: '<svg class="icon spin" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12a9 9 0 1 1-6.219-8.56"/></svg>',
  diff: '<svg class="icon" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><circle cx="18" cy="18" r="3"/><circle cx="6" cy="6" r="3"/><path d="M13 6h3a2 2 0 0 1 2 2v7"/><path d="M11 18H8a2 2 0 0 1-2-2V9"/></svg>',
  settings: '<svg class="icon" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/></svg>',
  wrench: '<svg class="icon" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z"/></svg>',
  refresh: '<svg class="icon" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12a9 9 0 1 1-9-9c2.52 0 4.93 1 6.74 2.74L21 8"/><path d="M21 3v5h-5"/></svg>',
  activity: '<svg class="icon" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><polyline points="22 12 18 12 15 21 9 3 6 12 2 12"/></svg>',
  folderPlus: '<svg class="icon" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M12 10v6M9 13h6"/><path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z"/></svg>',
  play: '<svg class="icon" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><polygon points="6 4 20 12 6 20 6 4"/></svg>',
  square: '<svg class="icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><rect x="4" y="4" width="16" height="16" rx="2"/></svg>',
  eye: '<svg class="icon" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M2 12s3-7 10-7 10 7 10 7-3 7-10 7-10-7-10-7Z"/><circle cx="12" cy="12" r="3"/></svg>',
  eyeOff: '<svg class="icon" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M9.88 9.88a3 3 0 1 0 4.24 4.24"/><path d="M10.73 5.08A10.43 10.43 0 0 1 12 5c7 0 10 7 10 7a13.16 13.16 0 0 1-1.67 2.68"/><path d="M6.61 6.61A13.526 13.526 0 0 0 2 12s3 7 10 7a9.74 9.74 0 0 0 5.39-1.61"/><line x1="2" y1="2" x2="22" y2="22"/></svg>',
  checkCircle: '<svg class="icon" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><path d="m9 12 2 2 4-4"/></svg>',
  alertTriangle: '<svg class="icon" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3Z"/><line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/></svg>',
  xCircle: '<svg class="icon" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><line x1="15" y1="9" x2="9" y2="15"/><line x1="9" y1="9" x2="15" y2="15"/></svg>',
  info: '<svg class="icon" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><line x1="12" y1="16" x2="12" y2="12"/><line x1="12" y1="8" x2="12.01" y2="8"/></svg>',
  close: '<svg class="icon" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>',
  checkSmall: '<svg class="icon" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>',
  arrowUpRight: '<svg class="icon" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><line x1="7" y1="17" x2="17" y2="7"/><polyline points="7 7 17 7 17 17"/></svg>',
  arrowDownLeft: '<svg class="icon" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><line x1="17" y1="7" x2="7" y2="17"/><polyline points="17 17 7 17 7 7"/></svg>',
  trashSmall: '<svg class="icon" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/></svg>',
};

function setButtonContent(btn, iconKey, label) {
  if (!btn) return;
  const svg = ICONS[iconKey] || '';
  btn.innerHTML = `${svg}<span>${escapeHtml(label)}</span>`;
}

function formatBytes(bytes) {
  if (!bytes || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  let idx = 0;
  let val = bytes;
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024;
    idx += 1;
  }
  return `${val.toFixed(idx === 0 ? 0 : 1)} ${units[idx]}`;
}

function formatTime(ms) {
  if (!ms) return '-';
  const d = new Date(ms);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/* ==================== Toast & Modal Helpers ==================== */

function showToast(type, message, durationMs = 3600) {
  const container = $('toastContainer');
  if (!container) return;

  const iconMap = {
    success: ICONS.checkCircle,
    warn: ICONS.alertTriangle,
    error: ICONS.xCircle,
    info: ICONS.info,
  };

  const el = document.createElement('div');
  el.className = `toast toast-${type || 'info'}`;
  el.innerHTML = `
    <span class="toast-icon">${iconMap[type] || ICONS.info}</span>
    <span class="toast-msg">${escapeHtml(message)}</span>
    <button type="button" class="toast-close" aria-label="关闭">${ICONS.close}</button>
  `;

  const remove = () => {
    if (el.parentNode) el.remove();
  };

  el.querySelector('.toast-close').addEventListener('click', remove);
  container.appendChild(el);

  while (container.children.length > 4) {
    container.firstElementChild.remove();
  }

  if (durationMs > 0) {
    setTimeout(remove, durationMs);
  }
}

let activeModalToken = 0;

function closeModal() {
  activeModalToken += 1;
  $('modalOverlay').classList.add('hidden');
}

function openModal({ title, bodyHtml, actions = [] }) {
  const myToken = ++activeModalToken;
  $('modalTitle').textContent = title || '提示';
  $('modalBody').innerHTML = bodyHtml || '';
  const footer = $('modalFooter');
  footer.innerHTML = '';

  const list = actions.length > 0 ? actions : [{ label: '确定', variant: 'primary', onClick: closeModal }];
  for (const act of list) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `btn btn-${act.variant || 'ghost'}`;
    btn.textContent = act.label;
    btn.addEventListener('click', async () => {
      if (act.closeBeforeClick) {
        closeModal();
      }
      if (act.onClick) {
        await act.onClick();
      }
      if (act.closeOnClick !== false && activeModalToken === myToken) {
        closeModal();
      }
    });
    footer.appendChild(btn);
  }

  $('modalOverlay').classList.remove('hidden');
}

/* ==================== Theme ==================== */

function applyTheme(theme) {
  const next = theme === 'light' ? 'light' : 'dark';
  state.theme = next;
  document.documentElement.dataset.theme = next;
  $('themeIconSun').classList.toggle('hidden', next === 'light');
  $('themeIconMoon').classList.toggle('hidden', next === 'dark');
}

/* ==================== Logs ==================== */

function appendLog(entry) {
  if (!entry) return;
  if (entry.id && state.seenLogIds.has(entry.id)) return;
  if (entry.id) state.seenLogIds.add(entry.id);

  const normalized = {
    id: entry.id || null,
    ts: entry.ts || Date.now(),
    level: entry.level || 'info',
    message: String(entry.message || ''),
  };
  state.logs.push(normalized);
  if (state.logs.length > 500) {
    state.logs.shift();
  }

  if (state.logFilter === 'all' || state.logFilter === normalized.level) {
    appendLogLineToDom(normalized);
  }
}

function appendLogLineToDom(entry) {
  const consoleEl = $('logConsole');
  const emptyEl = $('logEmptyState');
  if (emptyEl) emptyEl.classList.add('hidden');

  const d = new Date(entry.ts || Date.now());
  const timeStr = d.toTimeString().slice(0, 8);
  const div = document.createElement('div');
  div.className = 'log-line';
  div.innerHTML = `<span class="log-time">[${timeStr}]</span><span class="log-${escapeHtml(entry.level)}">${escapeHtml(entry.message)}</span>`;
  consoleEl.appendChild(div);

  while (consoleEl.querySelectorAll('.log-line').length > 500) {
    const first = consoleEl.querySelector('.log-line');
    if (first) first.remove();
  }
  consoleEl.scrollTop = consoleEl.scrollHeight;
}

function renderLogs() {
  const consoleEl = $('logConsole');
  consoleEl.querySelectorAll('.log-line').forEach((el) => el.remove());

  const filtered = state.logs.filter((l) => state.logFilter === 'all' || l.level === state.logFilter);
  const emptyEl = $('logEmptyState');
  if (filtered.length === 0) {
    if (emptyEl) {
      emptyEl.textContent = state.logs.length === 0 ? '暂无日志输出' : '当前筛选条件下无日志';
      emptyEl.classList.remove('hidden');
    }
    return;
  }

  if (emptyEl) emptyEl.classList.add('hidden');
  for (const entry of filtered) {
    appendLogLineToDom(entry);
  }
}

/* ==================== Navigation ==================== */

function switchTab(tabName) {
  state.activeTab = tabName;
  document.querySelectorAll('.nav-item').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.tab === tabName);
  });
  document.querySelectorAll('.tab-panel').forEach((panel) => {
    panel.classList.toggle('active', panel.id === `tab-${tabName}`);
  });
}

function scrollToSettingsCard(cardId, focusInputId) {
  switchTab('settings');
  requestAnimationFrame(() => {
    const card = $(cardId);
    if (card) {
      card.scrollIntoView({ behavior: 'smooth', block: 'center' });
      card.classList.remove('card-pulse');
      void card.offsetWidth;
      card.classList.add('card-pulse');
    }
    if (focusInputId && $(focusInputId)) {
      $(focusInputId).focus({ preventScroll: true });
    }
  });
}

/* ==================== Status & Cards Rendering ==================== */

function updateSyncAllButton() {
  const online = Boolean(state.status && state.status.running);
  const nasReady = Boolean(state.nasStatus && state.nasStatus.configured);
  const nasSyncing = Boolean(state.nasStatus && state.nasStatus.syncing);
  const ghReady = Boolean(state.githubStatus && state.githubStatus.configured);
  const ghSyncing = Boolean(state.githubStatus && state.githubStatus.syncing);
  const syncingAny = ghSyncing || nasSyncing;

  const btn = $('btnSyncAll');
  btn.disabled = ((!online || state.peers.length === 0) && !nasReady && !ghReady) || syncingAny;
  setButtonContent(btn, syncingAny ? 'spinner' : 'sync', syncingAny ? '正在同步...' : '一键全部同步');
}

function renderStatus() {
  const s = state.status;
  const cfg = state.config;
  const gh = state.githubStatus;
  const nas = state.nasStatus;
  const online = Boolean(s && s.running);

  $('appVersionPill').textContent = `v${state.appVersion}`;
  $('statusDot').className = `dot ${online ? 'online' : 'offline'}`;
  $('statusText').textContent = online ? '已上线' : '离线';
  $('subtitleText').textContent = online
    ? `${s.accountId} · 端口 ${s.listenPort}`
    : '未登录同步账号';

  $('infoDeviceName').textContent = (s && s.deviceName) || (cfg && cfg.deviceName) || '-';
  $('infoLocalIp').textContent = online ? `${s.localIp}:${s.listenPort}` : '-';
  $('infoNasState').textContent = !nas || !nas.enabled ? '未启用' : nas.syncing ? '同步中' : nas.configured ? '已就绪' : '待配置';
  $('infoGithubState').textContent = !gh || !gh.enabled ? '未启用' : gh.syncing ? '同步中' : gh.configured ? '已就绪' : '待配置';
  $('infoRelayState').textContent = !s || !s.relayUrl ? '未启用' : s.relayConnected ? '已连接' : '连接中';

  const autoModes = [];
  if (cfg && cfg.nasEnabled && cfg.nasAutoSyncOnStart) autoModes.push('NAS 启动同步');
  if (cfg && cfg.githubEnabled && cfg.githubAutoSyncOnStart) autoModes.push('GitHub 启动同步');
  if (cfg && cfg.autoSyncOnOnline) autoModes.push('对端上线同步');
  $('infoAutoSync').textContent = autoModes.length > 0 ? autoModes.join(' / ') : '手动触发';

  $('quickLoginCard').classList.toggle('hidden', online);
  $('btnStopNode').disabled = !online;
  updateSyncAllButton();
}

function renderNasCard() {
  const nas = state.nasStatus;
  const card = $('nasCloudCard');
  const badge = $('nasCardBadge');
  const meta = $('nasCardMeta');
  const btnSync = $('btnNasSyncNow');
  const btnDiff = $('btnNasDiff');
  const btnSettings = $('btnGotoNasSettings');

  if (nas && nas.configured) {
    card.classList.add('is-ready');
    const modeLabel =
      nas.lastEndpointMode === 'lan'
        ? '局域网直连'
        : nas.lastEndpointMode === 'wan'
          ? '外网线路'
          : '自动择优';
    badge.textContent = nas.syncing ? '同步中' : `已就绪 · ${modeLabel}`;
    badge.className = nas.syncing ? 'tag tag-info' : 'tag tag-success';
    $('nasCardDesc').textContent = '局域网千兆直连优先，外出自动切换外网线路；全程 AES-256-GCM 端到端加密。';
    meta.classList.remove('hidden');

    const routeText =
      nas.lastEndpointMode === 'lan'
        ? `局域网 (${nas.lanUrl})`
        : nas.lastEndpointMode === 'wan'
          ? `外网 (${nas.wanUrl})`
          : nas.lanUrl && nas.wanUrl
            ? `双线自动 (${nas.lanUrl})`
            : nas.lanUrl || nas.wanUrl || '-';
    $('nasMetaRoute').textContent = routeText;
    $('nasMetaCount').textContent = `${nas.lastCloudCount || 0} 个`;
    $('nasMetaLastSync').textContent = nas.lastSyncAt ? formatTime(nas.lastSyncAt) : '尚未同步';

    btnSync.classList.remove('hidden');
    btnSync.disabled = Boolean(nas.syncing);
    setButtonContent(btnSync, nas.syncing ? 'spinner' : 'sync', nas.syncing ? '同步中...' : '立即同步');

    btnDiff.classList.remove('hidden');
    btnDiff.disabled = Boolean(nas.syncing);
    setButtonContent(btnSettings, 'settings', '设置');
  } else {
    card.classList.remove('is-ready');
    badge.textContent = nas && nas.enabled ? '信息不完整' : '未配置';
    badge.className = nas && nas.enabled ? 'tag tag-warn' : 'tag tag-neutral';
    $('nasCardDesc').textContent = '局域网千兆直连与外网自动无缝切换，无 Base64 膨胀与限流，全量端到端加密。';
    meta.classList.add('hidden');
    btnSync.classList.add('hidden');
    btnDiff.classList.add('hidden');
    setButtonContent(btnSettings, 'settings', '配置 NAS');
  }

  refreshDiffSelectOptions();
  updateSyncAllButton();
}

function renderGithubCard() {
  const gh = state.githubStatus;
  const card = $('githubCloudCard');
  const badge = $('ghCardBadge');
  const meta = $('ghCardMeta');
  const btnSync = $('btnGithubSyncNow');
  const btnDiff = $('btnGithubDiff');
  const btnSettings = $('btnGotoGithubSettings');

  if (gh && gh.configured) {
    card.classList.add('is-ready');
    badge.textContent = gh.syncing ? '同步中' : '已就绪 · 端到端加密';
    badge.className = gh.syncing ? 'tag tag-info' : 'tag tag-success';
    $('ghCardDesc').textContent = '跨网络随时异步同步：所有对话在本地 AES-256-GCM 加密后存入你的私有仓库。';
    meta.classList.remove('hidden');
    $('ghMetaRepo').textContent = `${gh.repo} (${gh.branch || 'main'})`;
    $('ghMetaCount').textContent = `${gh.lastCloudCount || 0} 个`;
    $('ghMetaLastSync').textContent = gh.lastSyncAt ? formatTime(gh.lastSyncAt) : '尚未同步';

    btnSync.classList.remove('hidden');
    btnSync.disabled = Boolean(gh.syncing);
    setButtonContent(btnSync, gh.syncing ? 'spinner' : 'sync', gh.syncing ? '同步中...' : '立即同步');

    btnDiff.classList.remove('hidden');
    btnDiff.disabled = Boolean(gh.syncing);
    setButtonContent(btnSettings, 'settings', '设置');
  } else {
    card.classList.remove('is-ready');
    badge.textContent = gh && gh.enabled ? '信息不完整' : '未配置';
    badge.className = gh && gh.enabled ? 'tag tag-warn' : 'tag tag-neutral';
    $('ghCardDesc').textContent = '跨网络异步冷备，无需装 Git，本地加密后自动存入你的私有仓库。';
    meta.classList.add('hidden');
    btnSync.classList.add('hidden');
    btnDiff.classList.add('hidden');
    setButtonContent(btnSettings, 'settings', '配置 GitHub');
  }

  refreshDiffSelectOptions();
  updateSyncAllButton();
}

function refreshDiffSelectOptions() {
  const select = $('diffPeerSelect');
  const prevVal = state.selectedDiffPeerId || select.value;
  select.innerHTML = '<option value="">仅查看本机对话</option>';

  if (state.nasStatus && state.nasStatus.configured) {
    const opt = document.createElement('option');
    opt.value = 'nas-cloud';
    opt.textContent = '对比目标：私有 NAS 云盘';
    select.appendChild(opt);
  }

  if (state.githubStatus && state.githubStatus.configured) {
    const opt = document.createElement('option');
    opt.value = 'github-cloud';
    opt.textContent = `对比目标：GitHub (${state.githubStatus.repo})`;
    select.appendChild(opt);
  }

  for (const p of state.peers) {
    const opt = document.createElement('option');
    opt.value = p.deviceId;
    opt.textContent = `对比终端：${p.deviceName} (${p.transport.toUpperCase()})`;
    select.appendChild(opt);
  }

  if (prevVal === 'nas-cloud' && state.nasStatus?.configured) {
    select.value = prevVal;
  } else if (prevVal === 'github-cloud' && state.githubStatus?.configured) {
    select.value = prevVal;
  } else if (state.peers.some((p) => p.deviceId === prevVal)) {
    select.value = prevVal;
  } else {
    select.value = '';
    state.selectedDiffPeerId = '';
    state.diffPlan = null;
  }
}

function renderPeers() {
  const grid = $('peersGrid');
  const empty = $('emptyPeersState');
  $('peerCountBadge').textContent = String(state.peers.length);
  refreshDiffSelectOptions();
  updateSyncAllButton();

  grid.querySelectorAll('.peer-card').forEach((el) => el.remove());

  if (state.peers.length === 0) {
    empty.classList.remove('hidden');
    return;
  }
  empty.classList.add('hidden');

  for (const peer of state.peers) {
    const card = document.createElement('div');
    card.className = 'peer-card';
    const isLan = peer.transport.includes('lan');
    card.innerHTML = `
      <div class="peer-top">
        <div class="peer-name">
          <span class="dot online"></span>
          <span>${escapeHtml(peer.deviceName)}</span>
        </div>
        <span class="tag ${isLan ? 'tag-success' : 'tag-info'}">${isLan ? '局域网直连' : '中继在线'}</span>
      </div>
      <div class="peer-meta">
        <div>终端 ID：${escapeHtml(peer.deviceId.slice(0, 12))}...</div>
        <div>网络地址：${escapeHtml(peer.ip || '中继转发')}${peer.port ? ':' + peer.port : ''}</div>
        <div>对方对话数：${peer.conversationCount} 个</div>
      </div>
      <div class="peer-actions">
        <button class="btn btn-primary btn-sync-one" data-id="${escapeHtml(peer.deviceId)}" ${peer.syncing ? 'disabled' : ''}>
          ${peer.syncing ? ICONS.spinner : ICONS.sync}
          <span>${peer.syncing ? '同步中...' : '立即同步'}</span>
        </button>
        <button class="btn btn-ghost btn-diff-one" data-id="${escapeHtml(peer.deviceId)}">
          ${ICONS.diff}
          <span>差异对比</span>
        </button>
      </div>
    `;
    grid.appendChild(card);
  }

  grid.querySelectorAll('.btn-sync-one').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const peerId = btn.dataset.id;
      try {
        await window.agySync.syncPeer(peerId);
      } catch (err) {
        appendLog({ ts: Date.now(), level: 'error', message: `同步失败: ${err.message}` });
        showToast('error', `同步失败：${err.message}`);
      }
    });
  });

  grid.querySelectorAll('.btn-diff-one').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const peerId = btn.dataset.id;
      $('diffPeerSelect').value = peerId;
      switchTab('conversations');
      await loadDiffForPeer(peerId);
    });
  });
}

/* ==================== Conversations & Diff Rendering ==================== */

function matchesSearch(item, q) {
  if (!q) return true;
  const hay = `${item.title || ''} ${item.conversationId || ''}`.toLowerCase();
  return hay.includes(q);
}

function matchesDiffFilter(item, filter) {
  if (filter === 'all') return true;
  if (filter === 'changed') return item.action !== 'in_sync';
  if (filter === 'push') return item.action === 'push' || item.action === 'update_push';
  if (filter === 'pull') return item.action === 'pull' || item.action === 'update_pull';
  if (filter === 'delete') return item.action === 'delete_remote' || item.action === 'delete_local';
  return true;
}

function renderDiffBadge(action) {
  if (action === 'push') return `<span class="badge badge-push">${ICONS.arrowUpRight}<span>待推送</span></span>`;
  if (action === 'update_push') return `<span class="badge badge-push">${ICONS.arrowUpRight}<span>推送更新</span></span>`;
  if (action === 'pull') return `<span class="badge badge-pull">${ICONS.arrowDownLeft}<span>待拉取</span></span>`;
  if (action === 'update_pull') return `<span class="badge badge-pull">${ICONS.arrowDownLeft}<span>拉取更新</span></span>`;
  if (action === 'delete_remote') return `<span class="badge badge-delete">${ICONS.trashSmall}<span>删云端</span></span>`;
  if (action === 'delete_local') return `<span class="badge badge-delete">${ICONS.trashSmall}<span>删本机</span></span>`;
  return `<span class="badge badge-synced">${ICONS.checkSmall}<span>已一致</span></span>`;
}

function renderConversations() {
  const tbody = $('convTableBody');
  const diffBar = $('diffSummaryBar');
  const query = state.convSearch.trim().toLowerCase();
  $('convCountBadge').textContent = String(state.manifest.length);

  if (state.diffPlan && state.selectedDiffPeerId) {
    const { summary, mergedView, massDeleteBlocked } = state.diffPlan;
    const label =
      state.selectedDiffPeerId === 'nas-cloud'
        ? '私有 NAS 云盘差异对比'
        : state.selectedDiffPeerId === 'github-cloud'
          ? 'GitHub 云端差异对比'
          : '对端差异对比';

    const pushTotal = summary.pushCount || 0;
    const pullTotal = summary.pullCount || 0;
    const delTotal = (summary.deleteRemoteCount || 0) + (summary.deleteLocalCount || 0);
    const changedTotal = pushTotal + pullTotal + delTotal;

    $('diffCountAll').textContent = String(summary.total || 0);
    $('diffCountChanged').textContent = String(changedTotal);
    $('diffCountPush').textContent = String(pushTotal);
    $('diffCountPull').textContent = String(pullTotal);
    $('diffCountDelete').textContent = String(delTotal);
    $('diffGuardTag').classList.toggle('hidden', !massDeleteBlocked);

    const btnSyncTarget = $('btnSyncDiffTarget');
    const targetSyncing =
      (state.selectedDiffPeerId === 'nas-cloud' && state.nasStatus?.syncing) ||
      (state.selectedDiffPeerId === 'github-cloud' && state.githubStatus?.syncing);
    btnSyncTarget.disabled = Boolean(targetSyncing);
    setButtonContent(
      btnSyncTarget,
      targetSyncing ? 'spinner' : 'sync',
      targetSyncing ? '同步中...' : changedTotal > 0 ? `同步差异 (${changedTotal})` : '立即同步此目标'
    );

    diffBar.classList.remove('hidden');
    $('convSubTitle').textContent = `${label}：共 ${summary.total} 个对话，待同步变更 ${changedTotal} 项，已一致 ${summary.inSyncCount || 0} 个。`;

    const visibleRows = mergedView.filter(
      (item) => matchesDiffFilter(item, state.diffFilter) && matchesSearch(item, query)
    );

    if (visibleRows.length === 0) {
      const msg = mergedView.length === 0 ? '双方暂无对话记录' : '当前筛选或搜索条件下无匹配对话';
      tbody.innerHTML = `<tr><td colspan="5" class="muted center">${msg}</td></tr>`;
      return;
    }

    tbody.innerHTML = visibleRows
      .map(
        (item) => `
          <tr>
            <td>
              <div class="conv-title" title="${escapeHtml(item.title)}">${escapeHtml(item.title)}</div>
              <div class="conv-sub-row">
                <span class="conv-id" data-copy-id="${escapeHtml(item.conversationId)}" title="点击复制对话 ID">${escapeHtml(item.conversationId)}</span>
                ${item.reason ? `<span class="conv-reason">· ${escapeHtml(item.reason)}</span>` : ''}
              </div>
            </td>
            <td>${item.stepCount || 0}</td>
            <td>${formatBytes(item.sizeBytes)}</td>
            <td>${formatTime(item.lastModifiedMs)}</td>
            <td>${renderDiffBadge(item.action)}</td>
          </tr>
        `
      )
      .join('');
    bindCopyIdHandlers();
    return;
  }

  diffBar.classList.add('hidden');
  const visibleLocal = state.manifest.filter((item) => matchesSearch(item, query));
  $('convSubTitle').textContent = query
    ? `本机共 ${state.manifest.length} 个对话，当前匹配 ${visibleLocal.length} 个。`
    : `本机 Antigravity 共索引 ${state.manifest.length} 个对话。`;

  if (visibleLocal.length === 0) {
    const emptyMsg =
      state.manifest.length === 0
        ? '当前数据目录下未发现 Antigravity 聊天记录'
        : '未找到匹配的对话';
    tbody.innerHTML = `<tr><td colspan="5" class="muted center">${emptyMsg}</td></tr>`;
    return;
  }

  tbody.innerHTML = visibleLocal
    .map(
      (item) => `
      <tr>
        <td>
          <div class="conv-title" title="${escapeHtml(item.title)}">${escapeHtml(item.title)}</div>
          <div class="conv-sub-row">
            <span class="conv-id" data-copy-id="${escapeHtml(item.conversationId)}" title="点击复制对话 ID">${escapeHtml(item.conversationId)}</span>
          </div>
        </td>
        <td>${item.stepCount || 0}</td>
        <td>${formatBytes(item.totalSize)}</td>
        <td>${formatTime(item.lastModifiedMs)}</td>
        <td><span class="badge badge-local">本机就绪</span></td>
      </tr>
    `
    )
    .join('');
  bindCopyIdHandlers();
}

function bindCopyIdHandlers() {
  $('convTableBody')
    .querySelectorAll('[data-copy-id]')
    .forEach((el) => {
      el.addEventListener('click', async () => {
        const id = el.dataset.copyId;
        try {
          await navigator.clipboard.writeText(id);
          showToast('info', `已复制对话 ID：${id.slice(0, 12)}...`, 2000);
        } catch {}
      });
    });
}

async function loadDiffForPeer(peerId) {
  state.selectedDiffPeerId = peerId;
  if (!peerId) {
    state.diffPlan = null;
    state.diffFilter = 'all';
    syncDiffFilterPills();
    renderConversations();
    return;
  }
  $('diffSummaryBar').classList.add('hidden');
  $('convTableBody').innerHTML = '<tr><td colspan="5" class="muted center">正在比对云端与本机差异...</td></tr>';
  try {
    state.diffPlan = await window.agySync.previewDiff(peerId);
    const s = state.diffPlan.summary || {};
    const changed = (s.pushCount || 0) + (s.pullCount || 0) + (s.deleteRemoteCount || 0) + (s.deleteLocalCount || 0);
    state.diffFilter = changed > 0 ? 'changed' : 'all';
    syncDiffFilterPills();
    renderConversations();
  } catch (err) {
    appendLog({ ts: Date.now(), level: 'error', message: `差异对比失败: ${err.message}` });
    showToast('error', `差异对比失败：${err.message}`);
    state.diffPlan = null;
    renderConversations();
  }
}

function syncDiffFilterPills() {
  $('diffFilterPills')
    .querySelectorAll('.filter-pill')
    .forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.filter === state.diffFilter);
    });
}

/* ==================== Settings Form & Dirty State ==================== */

function readSettingsForm() {
  return {
    accountId: $('cfgAccountId').value.trim(),
    syncKey: $('cfgSyncKey').value,
    deviceName: $('cfgDeviceName').value.trim(),
    nasEnabled: $('cfgNasEnabled').checked,
    nasLanUrl: $('cfgNasLanUrl').value.trim(),
    nasWanUrl: $('cfgNasWanUrl').value.trim(),
    nasToken: $('cfgNasToken').value.trim(),
    nasAutoSyncOnStart: $('cfgNasAutoSync').checked,
    githubEnabled: $('cfgGithubEnabled').checked,
    githubToken: $('cfgGithubToken').value.trim(),
    githubRepo: $('cfgGithubRepo').value.trim(),
    githubBranch: $('cfgGithubBranch').value.trim() || 'main',
    githubAutoSyncOnStart: $('cfgGithubAutoSync').checked,
    syncDeletes: $('cfgSyncDeletes').checked,
    relayUrl: $('cfgRelayUrl').value.trim(),
    listenPort: Number($('cfgListenPort').value) || 19527,
    enableLanDiscovery: $('cfgEnableLan').checked,
    dataDir: $('cfgDataDir').value.trim(),
    conflictPolicy: $('cfgConflictPolicy').value,
    autoSyncOnOnline: $('cfgAutoSync').checked,
    includeBrain: $('cfgIncludeBrain').checked,
    minimizeToTray: $('cfgMinimizeToTray').checked,
  };
}

function updateSettingsSectionStates() {
  $('nasSettingsBody').classList.toggle('is-disabled', !$('cfgNasEnabled').checked);
  $('githubSettingsBody').classList.toggle('is-disabled', !$('cfgGithubEnabled').checked);
}

function checkSettingsDirty() {
  if (!state.config) return;
  const cur = readSettingsForm();
  const cfg = state.config;
  const keys = Object.keys(cur);
  let dirty = false;
  for (const k of keys) {
    const baseVal =
      k === 'githubBranch'
        ? cfg[k] || 'main'
        : k === 'listenPort'
          ? Number(cfg[k]) || 19527
          : k === 'syncDeletes' || k === 'enableLanDiscovery' || k === 'includeBrain' || k === 'minimizeToTray'
            ? cfg[k] !== false
            : k === 'conflictPolicy'
              ? cfg[k] || 'newest'
              : typeof cur[k] === 'boolean'
                ? Boolean(cfg[k])
                : String(cfg[k] || '');
    if (cur[k] !== baseVal) {
      dirty = true;
      break;
    }
  }
  state.settingsDirty = dirty;
  $('settingsDirtyBadge').classList.toggle('hidden', !dirty);
  $('btnResetSettings').classList.toggle('hidden', !dirty);
  $('navSettingsDirty').classList.toggle('hidden', !dirty);
}

function populateSettings(cfg) {
  if (!cfg) return;
  $('cfgAccountId').value = cfg.accountId || '';
  $('cfgSyncKey').value = cfg.syncKey || '';
  $('cfgDeviceName').value = cfg.deviceName || '';

  $('cfgNasEnabled').checked = Boolean(cfg.nasEnabled);
  $('cfgNasLanUrl').value = cfg.nasLanUrl || '';
  $('cfgNasWanUrl').value = cfg.nasWanUrl || '';
  $('cfgNasToken').value = cfg.nasToken || '';
  $('cfgNasAutoSync').checked = Boolean(cfg.nasAutoSyncOnStart);

  $('cfgGithubEnabled').checked = Boolean(cfg.githubEnabled);
  $('cfgGithubToken').value = cfg.githubToken || '';
  $('cfgGithubRepo').value = cfg.githubRepo || '';
  $('cfgGithubBranch').value = cfg.githubBranch || 'main';
  $('cfgGithubAutoSync').checked = Boolean(cfg.githubAutoSyncOnStart);
  $('cfgSyncDeletes').checked = cfg.syncDeletes !== false;

  $('cfgRelayUrl').value = cfg.relayUrl || '';
  $('cfgListenPort').value = cfg.listenPort || 19527;
  $('cfgEnableLan').checked = cfg.enableLanDiscovery !== false;
  $('cfgDataDir').value = cfg.dataDir || '';
  $('cfgConflictPolicy').value = cfg.conflictPolicy || 'newest';
  $('cfgAutoSync').checked = Boolean(cfg.autoSyncOnOnline);
  $('cfgIncludeBrain').checked = cfg.includeBrain !== false;
  $('cfgMinimizeToTray').checked = cfg.minimizeToTray !== false;

  $('quickAccountId').value = cfg.accountId || '';
  $('quickSyncKey').value = cfg.syncKey || '';
  $('quickDeviceName').value = cfg.deviceName || '';

  updateSettingsSectionStates();
  checkSettingsDirty();
}

function showInlineResult(elId, type, text) {
  const el = $(elId);
  el.classList.remove('hidden', 'warn', 'error');
  if (type === 'warn') el.classList.add('warn');
  if (type === 'error') el.classList.add('error');
  el.textContent = text;
}

function updateRelayButton() {
  setButtonContent(
    $('btnToggleRelay'),
    state.embeddedRelayRunning ? 'square' : 'play',
    state.embeddedRelayRunning ? '停止本机中继' : '启动本机中继'
  );
}

function setupPasswordToggles() {
  document.querySelectorAll('.btn-eye').forEach((btn) => {
    btn.innerHTML = ICONS.eye;
    btn.addEventListener('click', () => {
      const target = $(btn.dataset.target);
      if (!target) return;
      const reveal = target.type === 'password';
      target.type = reveal ? 'text' : 'password';
      btn.innerHTML = reveal ? ICONS.eyeOff : ICONS.eye;
    });
  });
}

async function saveSettingsAction() {
  const payload = readSettingsForm();
  if (!payload.accountId || !payload.syncKey) {
    showToast('warn', '请先填写同步账号和同步密钥');
    return;
  }
  const btn = $('btnSaveSettings');
  btn.disabled = true;
  setButtonContent(btn, 'spinner', '保存中...');
  try {
    const res = await window.agySync.saveAndStart(payload);
    state.config = res.config;
    state.status = res.status;
    state.githubStatus = res.githubStatus;
    state.nasStatus = res.nasStatus;
    state.peers = res.peers;
    state.manifest = res.manifest;
    populateSettings(state.config);
    renderStatus();
    renderNasCard();
    renderGithubCard();
    renderPeers();
    renderConversations();
    showToast('success', '配置已保存并生效');
    switchTab('devices');
  } catch (err) {
    showToast('error', `保存并上线失败：${err.message}`);
  } finally {
    btn.disabled = false;
    btn.innerHTML = `<svg class="icon" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12" /></svg><span>保存并上线</span>`;
  }
}

/* ==================== App Initialization ==================== */

async function init() {
  setupPasswordToggles();

  // Modal close handlers
  $('btnModalClose').addEventListener('click', closeModal);
  $('modalOverlay').addEventListener('click', (e) => {
    if (e.target === $('modalOverlay')) closeModal();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !$('modalOverlay').classList.contains('hidden')) {
      closeModal();
    }
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's' && state.activeTab === 'settings') {
      e.preventDefault();
      saveSettingsAction();
    }
  });

  // Navigation
  document.querySelectorAll('.nav-item').forEach((btn) => {
    btn.addEventListener('click', () => switchTab(btn.dataset.tab));
  });

  $('btnProgressViewLog').addEventListener('click', () => switchTab('logs'));

  // Theme toggle
  $('btnToggleTheme').addEventListener('click', async () => {
    const next = state.theme === 'dark' ? 'light' : 'dark';
    applyTheme(next);
    try {
      await window.agySync.setTheme(next);
    } catch {}
  });

  // Live IPC listeners (attach before getInitState so no events are missed)
  window.agySync.onPeersUpdated((peers) => {
    state.peers = peers;
    renderPeers();
  });

  window.agySync.onStatusChanged((status) => {
    state.status = status;
    renderStatus();
  });

  window.agySync.onNasStatusChanged((nasStatus) => {
    state.nasStatus = nasStatus;
    renderStatus();
    renderNasCard();
    if (state.selectedDiffPeerId === 'nas-cloud') renderConversations();
  });

  window.agySync.onGithubStatusChanged((ghStatus) => {
    state.githubStatus = ghStatus;
    renderStatus();
    renderGithubCard();
    if (state.selectedDiffPeerId === 'github-cloud') renderConversations();
  });

  window.agySync.onLocalChanged((manifest) => {
    state.manifest = manifest;
    renderConversations();
  });

  let hideProgressTimer = null;
  window.agySync.onSyncProgress((prog) => {
    const banner = $('progressBanner');
    banner.classList.remove('hidden');
    $('progressText').textContent = prog.message || '正在同步...';
    $('progressPercent').textContent = `${prog.percent || 0}%`;
    $('progressFill').style.width = `${prog.percent || 0}%`;

    if (hideProgressTimer) clearTimeout(hideProgressTimer);
    if (prog.phase === 'done') {
      hideProgressTimer = setTimeout(() => banner.classList.add('hidden'), 3200);
    }
  });

  window.agySync.onSyncComplete((stats) => {
    if (stats) {
      const parts = [];
      if (stats.pulled > 0) parts.push(`拉取 ${stats.pulled}`);
      if (stats.pushed > 0) parts.push(`推送 ${stats.pushed}`);
      if (stats.deletedRemote > 0) parts.push(`删云端 ${stats.deletedRemote}`);
      if (stats.deletedLocal > 0) parts.push(`删本机 ${stats.deletedLocal}`);
      if (parts.length > 0) {
        showToast('success', `同步完成：${parts.join(' · ')}`);
      } else {
        showToast('info', '同步完成，所有对话已保持一致');
      }
    }
    if (state.selectedDiffPeerId) {
      loadDiffForPeer(state.selectedDiffPeerId);
    }
  });

  window.agySync.onLog((entry) => appendLog(entry));

  // Initial state hydration (instant, non-blocking)
  const initData = await window.agySync.getInitState();
  state.appVersion = initData.appVersion || '1.5.0';
  state.config = initData.config;
  state.status = initData.status;
  state.githubStatus = initData.githubStatus;
  state.nasStatus = initData.nasStatus;
  state.peers = initData.peers || [];
  state.manifest = initData.manifest || [];
  state.embeddedRelayRunning = Boolean(initData.embeddedRelayRunning);

  applyTheme(state.config?.theme || 'dark');

  if (Array.isArray(initData.initialLogs)) {
    for (const log of initData.initialLogs) {
      appendLog(log);
    }
  }

  populateSettings(state.config);
  updateRelayButton();
  renderStatus();
  renderNasCard();
  renderGithubCard();
  renderPeers();
  renderConversations();

  // Settings form change tracking
  $('settingsForm').addEventListener('input', () => {
    updateSettingsSectionStates();
    checkSettingsDirty();
  });
  $('settingsForm').addEventListener('change', () => {
    updateSettingsSectionStates();
    checkSettingsDirty();
  });

  $('btnResetSettings').addEventListener('click', () => {
    populateSettings(state.config);
    showToast('info', '已还原未保存的修改');
  });

  // Quick Login
  $('btnQuickLogin').addEventListener('click', async () => {
    const accountId = $('quickAccountId').value.trim();
    const syncKey = $('quickSyncKey').value;
    const deviceName = $('quickDeviceName').value.trim();
    if (!accountId || !syncKey) {
      showToast('warn', '请输入同步账号和同步密钥');
      return;
    }
    const btn = $('btnQuickLogin');
    btn.disabled = true;
    setButtonContent(btn, 'spinner', '正在上线...');
    try {
      const res = await window.agySync.saveAndStart({ accountId, syncKey, deviceName });
      state.config = res.config;
      state.status = res.status;
      state.githubStatus = res.githubStatus;
      state.nasStatus = res.nasStatus;
      state.peers = res.peers;
      state.manifest = res.manifest;
      populateSettings(state.config);
      renderStatus();
      renderNasCard();
      renderGithubCard();
      renderPeers();
      renderConversations();
      showToast('success', '已登录并上线');
    } catch (err) {
      showToast('error', `上线失败：${err.message}`);
    } finally {
      btn.disabled = false;
      btn.innerHTML = `<svg class="icon" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round"><path d="M15 3h4a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2h-4"/><polyline points="10 17 15 12 10 7"/><line x1="15" y1="12" x2="3" y2="12"/></svg><span>登录并上线</span>`;
    }
  });

  // NAS Cloud Card actions
  $('btnGotoNasSettings').addEventListener('click', () => {
    scrollToSettingsCard('settingsNasCard', 'cfgNasLanUrl');
  });

  $('btnNasSyncNow').addEventListener('click', async () => {
    try {
      await window.agySync.nasSyncNow();
    } catch (err) {
      appendLog({ ts: Date.now(), level: 'error', message: `NAS 云盘同步失败: ${err.message}` });
      showToast('error', `NAS 同步失败：${err.message}`, 5000);
    }
  });

  $('btnNasDiff').addEventListener('click', async () => {
    $('diffPeerSelect').value = 'nas-cloud';
    switchTab('conversations');
    await loadDiffForPeer('nas-cloud');
  });

  // NAS Connection Test
  $('btnTestNas').addEventListener('click', async () => {
    const btn = $('btnTestNas');
    btn.disabled = true;
    setButtonContent(btn, 'spinner', '检测中...');
    try {
      const res = await window.agySync.nasTestConnection({
        nasLanUrl: $('cfgNasLanUrl').value.trim(),
        nasWanUrl: $('cfgNasWanUrl').value.trim(),
        nasToken: $('cfgNasToken').value.trim(),
      });
      if (!res.lan.configured && !res.wan.configured) {
        showInlineResult('nasTestResult', 'error', '请至少填写一个局域网地址或外网地址');
        return;
      }
      const lines = [];
      if (res.lan.configured) {
        lines.push(
          res.lan.ok
            ? `局域网可用 (${res.lan.url}, ${res.lan.latencyMs}ms)`
            : `局域网不可达 (${res.lan.error})`
        );
      }
      if (res.wan.configured) {
        lines.push(
          res.wan.ok
            ? `外网可用 (${res.wan.url}, ${res.wan.latencyMs}ms)`
            : `外网不可达 (${res.wan.error})`
        );
      }
      if (res.diskFreeBytes !== null && res.diskFreeBytes !== undefined) {
        lines.push(`剩余空间 ${formatBytes(res.diskFreeBytes)}`);
      }
      if (res.vaultId) {
        lines.push(`VaultID ${res.vaultId.slice(0, 8)}...`);
      }
      if (res.activeMode) {
        const bothConfigured = res.lan.configured && res.wan.configured;
        const partialWarn = bothConfigured && (!res.lan.ok || !res.wan.ok);
        showInlineResult('nasTestResult', partialWarn ? 'warn' : 'ok', lines.join(' · '));
      } else {
        showInlineResult('nasTestResult', 'error', lines.join(' · '));
      }
    } catch (err) {
      showInlineResult('nasTestResult', 'error', `测试失败：${err.message}`);
    } finally {
      btn.disabled = false;
      setButtonContent(btn, 'activity', '测试 NAS 连接');
    }
  });

  // GitHub Cloud Card actions
  $('btnGotoGithubSettings').addEventListener('click', () => {
    scrollToSettingsCard('settingsGithubCard', 'cfgGithubToken');
  });

  $('btnGithubSyncNow').addEventListener('click', async () => {
    try {
      await window.agySync.githubSyncNow();
    } catch (err) {
      appendLog({ ts: Date.now(), level: 'error', message: `GitHub 云端同步失败: ${err.message}` });
      showToast('error', `GitHub 同步失败：${err.message}`, 5000);
    }
  });

  $('btnGithubDiff').addEventListener('click', async () => {
    $('diffPeerSelect').value = 'github-cloud';
    switchTab('conversations');
    await loadDiffForPeer('github-cloud');
  });

  // GitHub Connection Test
  $('btnTestGithub').addEventListener('click', async () => {
    const btn = $('btnTestGithub');
    btn.disabled = true;
    setButtonContent(btn, 'spinner', '测试中...');
    try {
      const res = await window.agySync.githubTestConnection({
        githubToken: $('cfgGithubToken').value.trim(),
        githubRepo: $('cfgGithubRepo').value.trim(),
      });
      if (!res.repoFullName) {
        showInlineResult('ghTestResult', 'ok', `Token 有效，已认证为 @${res.login}。请填写仓库名或点击「一键创建私有仓库」。`);
      } else if (!res.repoExists) {
        showInlineResult('ghTestResult', 'warn', `已认证为 @${res.login}，但仓库 ${res.repoFullName} 尚未存在，可点击右侧按钮自动创建。`);
      } else if (!res.isPrivate) {
        showInlineResult('ghTestResult', 'warn', `已连通 ${res.repoFullName}（分支 ${res.defaultBranch}），但该仓库当前为公开仓库，建议切换为 Private。`);
      } else {
        showInlineResult('ghTestResult', 'ok', `连接成功：已认证 @${res.login}，私有仓库 ${res.repoFullName}（分支 ${res.defaultBranch}）可正常读写。`);
        if (!$('cfgGithubBranch').value.trim()) {
          $('cfgGithubBranch').value = res.defaultBranch;
          checkSettingsDirty();
        }
      }
    } catch (err) {
      showInlineResult('ghTestResult', 'error', `连接失败：${err.message}`);
    } finally {
      btn.disabled = false;
      setButtonContent(btn, 'activity', '测试连接');
    }
  });

  $('btnCreateGithubVault').addEventListener('click', async () => {
    const token = $('cfgGithubToken').value.trim();
    if (!token) {
      showInlineResult('ghTestResult', 'error', '请先填写 GitHub Personal Access Token（需具备 repo 权限）');
      return;
    }
    const btn = $('btnCreateGithubVault');
    btn.disabled = true;
    setButtonContent(btn, 'spinner', '创建中...');
    try {
      const currentSlug = $('cfgGithubRepo').value.trim();
      const suggestedName = currentSlug.includes('/') ? currentSlug.split('/')[1] : currentSlug || 'antigravity-chat-vault';
      const res = await window.agySync.githubCreateVault({ token, repoName: suggestedName });
      $('cfgGithubRepo').value = res.fullName;
      $('cfgGithubBranch').value = res.defaultBranch || 'main';
      $('cfgGithubEnabled').checked = true;
      updateSettingsSectionStates();
      checkSettingsDirty();
      showInlineResult(
        'ghTestResult',
        'ok',
        res.alreadyExisted
          ? `仓库 ${res.fullName} 已存在（${res.isPrivate ? '私有' : '公开'}），已自动填入，请点击底部「保存并上线」。`
          : `已创建私有仓库 ${res.fullName}（分支 ${res.defaultBranch}），请点击底部「保存并上线」。`
      );
    } catch (err) {
      showInlineResult('ghTestResult', 'error', `创建仓库失败：${err.message}`);
    } finally {
      btn.disabled = false;
      setButtonContent(btn, 'folderPlus', '一键创建私有仓库');
    }
  });

  // Save & Stop Settings
  $('btnSaveSettings').addEventListener('click', saveSettingsAction);

  $('btnStopNode').addEventListener('click', () => {
    openModal({
      title: '确认下线断开',
      bodyHtml: '<p>下线后将停止本机局域网监听与中继连接，但不会影响随时手动触发 NAS 或 GitHub 云端同步。</p>',
      actions: [
        { label: '取消', variant: 'ghost' },
        {
          label: '确认下线',
          variant: 'danger',
          onClick: async () => {
            const res = await window.agySync.stopSyncNode();
            state.status = res.status;
            state.peers = [];
            renderStatus();
            renderPeers();
            showToast('info', '同步节点已下线');
          },
        },
      ],
    });
  });

  // Topbar Sync All
  $('btnSyncAll').addEventListener('click', async () => {
    try {
      await window.agySync.syncAll();
    } catch (err) {
      appendLog({ ts: Date.now(), level: 'error', message: `一键同步失败: ${err.message}` });
      showToast('error', `一键同步失败：${err.message}`, 5000);
    }
  });

  // Dashboard Refresh
  $('btnRefreshAll').addEventListener('click', async () => {
    const btn = $('btnRefreshAll');
    btn.disabled = true;
    setButtonContent(btn, 'spinner', '刷新中...');
    try {
      state.manifest = await window.agySync.refreshLocal();
      renderConversations();
      showToast('info', `已刷新本机状态，共 ${state.manifest.length} 个对话`, 2200);
    } catch (err) {
      showToast('error', `刷新失败：${err.message}`);
    } finally {
      btn.disabled = false;
      setButtonContent(btn, 'refresh', '刷新状态');
    }
  });

  // Repair Local Paths (with clean confirmation & structured result modal)
  $('btnRepairPaths').addEventListener('click', () => {
    openModal({
      title: '修复本机文件路径',
      bodyHtml:
        '<p>该操作将扫描本机所有 Antigravity 对话数据库与 <code>brain/</code> 附件，把来自其他终端用户名的绝对路径重映射为当前电脑路径，并自动修复历史受损的嵌套 Protobuf 字段。</p><p style="margin-top:8px;">修改前会自动备份原文件至 <code>.sync_backups</code>。</p>',
      actions: [
        { label: '取消', variant: 'ghost' },
        {
          label: '开始扫描并修复',
          variant: 'primary',
          closeBeforeClick: true,
          onClick: async () => {
            const btn = $('btnRepairPaths');
            btn.disabled = true;
            setButtonContent(btn, 'spinner', '修复中...');
            try {
              const report = await window.agySync.repairLocalPaths();
              openModal({
                title: '路径修复完成',
                bodyHtml: `
                  <p>${report.repairedConversations > 0 ? '已完成跨终端路径重映射，重启或刷新 Antigravity 后生效。' : '所有本机对话路径均已正常，无需修改。'}</p>
                  <div class="modal-stats-grid">
                    <div class="modal-stat"><div class="modal-stat-label">扫描对话</div><div class="modal-stat-value">${report.scannedConversations}</div></div>
                    <div class="modal-stat"><div class="modal-stat-label">修复对话</div><div class="modal-stat-value">${report.repairedConversations}</div></div>
                    <div class="modal-stat"><div class="modal-stat-label">数据库路径重映射</div><div class="modal-stat-value">${report.modifiedDbFields}</div></div>
                    <div class="modal-stat"><div class="modal-stat-label">附件文本重映射</div><div class="modal-stat-value">${report.modifiedBrainFiles}</div></div>
                  </div>
                `,
                actions: [
                  {
                    label: '打开数据目录',
                    variant: 'ghost',
                    onClick: async () => {
                      try {
                        await window.agySync.openPath(state.config?.dataDir);
                      } catch {}
                    },
                  },
                  { label: '完成', variant: 'primary' },
                ],
              });
            } catch (err) {
              showToast('error', `路径修复失败：${err.message}`, 5000);
            } finally {
              btn.disabled = false;
              setButtonContent(btn, 'wrench', '修复本机文件路径');
            }
          },
        },
      ],
    });
  });

  // Conversations Search, Diff Select, Filter & Sync Target
  $('convSearchInput').addEventListener('input', (e) => {
    state.convSearch = e.target.value;
    renderConversations();
  });

  $('diffPeerSelect').addEventListener('change', (e) => {
    loadDiffForPeer(e.target.value);
  });

  $('diffFilterPills').addEventListener('click', (e) => {
    const btn = e.target.closest('.filter-pill');
    if (!btn) return;
    state.diffFilter = btn.dataset.filter;
    syncDiffFilterPills();
    renderConversations();
  });

  $('btnSyncDiffTarget').addEventListener('click', async () => {
    if (!state.selectedDiffPeerId) return;
    try {
      await window.agySync.syncPeer(state.selectedDiffPeerId);
    } catch (err) {
      appendLog({ ts: Date.now(), level: 'error', message: `同步失败: ${err.message}` });
      showToast('error', `同步失败：${err.message}`, 5000);
    }
  });

  $('btnRefreshConvs').addEventListener('click', async () => {
    const btn = $('btnRefreshConvs');
    btn.disabled = true;
    setButtonContent(btn, 'spinner', '扫描中...');
    try {
      state.manifest = await window.agySync.refreshLocal();
      if (state.selectedDiffPeerId) {
        await loadDiffForPeer(state.selectedDiffPeerId);
      } else {
        renderConversations();
      }
      showToast('info', `扫描完成，共 ${state.manifest.length} 个对话`, 2200);
    } catch (err) {
      showToast('error', `扫描失败：${err.message}`);
    } finally {
      btn.disabled = false;
      setButtonContent(btn, 'refresh', '重新扫描');
    }
  });

  // Directory picker & Explorer shortcut
  $('btnChooseDir').addEventListener('click', async () => {
    const dir = await window.agySync.chooseDataDir();
    if (dir) {
      $('cfgDataDir').value = dir;
      checkSettingsDirty();
    }
  });

  $('btnOpenDataDir').addEventListener('click', async () => {
    try {
      await window.agySync.openPath($('cfgDataDir').value.trim() || state.config?.dataDir);
    } catch (err) {
      showToast('error', `无法打开目录：${err.message}`);
    }
  });

  // Embedded Relay
  $('btnToggleRelay').addEventListener('click', async () => {
    try {
      const res = await window.agySync.toggleEmbeddedRelay({
        enable: !state.embeddedRelayRunning,
        port: 19529,
      });
      state.embeddedRelayRunning = res.running;
      updateRelayButton();
      if (res.running && !$('cfgRelayUrl').value.trim()) {
        $('cfgRelayUrl').value = `ws://127.0.0.1:${res.port}`;
        checkSettingsDirty();
      }
      showToast('success', res.running ? `本机中继已启动（端口 ${res.port}）` : '本机中继已停止');
    } catch (err) {
      showToast('error', `操作本机中继失败：${err.message}`);
    }
  });

  // Logs Filter, Copy & Clear
  $('logFilterPills').addEventListener('click', (e) => {
    const btn = e.target.closest('.filter-pill');
    if (!btn) return;
    state.logFilter = btn.dataset.level;
    $('logFilterPills')
      .querySelectorAll('.filter-pill')
      .forEach((b) => b.classList.toggle('active', b.dataset.level === state.logFilter));
    renderLogs();
  });

  $('btnCopyLogs').addEventListener('click', async () => {
    const filtered = state.logs.filter((l) => state.logFilter === 'all' || l.level === state.logFilter);
    if (filtered.length === 0) {
      showToast('info', '当前没有可复制的日志');
      return;
    }
    const text = filtered
      .map((l) => `[${new Date(l.ts).toTimeString().slice(0, 8)}] [${l.level.toUpperCase()}] ${l.message}`)
      .join('\n');
    try {
      await navigator.clipboard.writeText(text);
      showToast('success', `已复制 ${filtered.length} 条日志到剪贴板`);
    } catch {
      showToast('error', '复制失败');
    }
  });

  $('btnClearLogs').addEventListener('click', () => {
    state.logs = [];
    renderLogs();
  });
}

init();
