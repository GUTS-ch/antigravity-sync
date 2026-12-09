const state = {
  config: null,
  status: null,
  githubStatus: null,
  peers: [],
  manifest: [],
  embeddedRelayRunning: false,
  selectedDiffPeerId: '',
  diffPlan: null,
};

const $ = (id) => document.getElementById(id);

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

function appendLog(entry) {
  const consoleEl = $('logConsole');
  const d = new Date(entry.ts || Date.now());
  const timeStr = d.toTimeString().slice(0, 8);
  const div = document.createElement('div');
  div.className = 'log-line';
  div.innerHTML = `<span class="log-time">[${timeStr}]</span><span class="log-${entry.level || 'info'}">${escapeHtml(entry.message)}</span>`;
  consoleEl.appendChild(div);
  consoleEl.scrollTop = consoleEl.scrollHeight;
}

function switchTab(tabName) {
  document.querySelectorAll('.nav-item').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.tab === tabName);
  });
  document.querySelectorAll('.tab-panel').forEach((panel) => {
    panel.classList.toggle('active', panel.id === `tab-${tabName}`);
  });
}

function updateSyncAllButton() {
  const online = Boolean(state.status && state.status.running);
  const ghReady = Boolean(state.githubStatus && state.githubStatus.configured);
  const ghSyncing = Boolean(state.githubStatus && state.githubStatus.syncing);
  $('btnSyncAll').disabled = (!online || state.peers.length === 0) && !ghReady;
  if (ghSyncing) {
    $('btnSyncAll').disabled = true;
  }
}

function renderStatus() {
  const s = state.status;
  const cfg = state.config;
  const gh = state.githubStatus;
  const online = Boolean(s && s.running);

  $('statusDot').className = `dot ${online ? 'online' : 'offline'}`;
  $('statusText').textContent = online ? '已上线监听' : '离线';
  $('subtitleText').textContent = online
    ? `账号: ${s.accountId} · 端口 ${s.listenPort}`
    : '未登录同步账号';

  $('infoDeviceName').textContent = (s && s.deviceName) || (cfg && cfg.deviceName) || '-';
  $('infoLocalIp').textContent = online ? `${s.localIp}:${s.listenPort}` : '-';
  $('infoGithubState').textContent = !gh || !gh.enabled ? '未启用' : gh.syncing ? '同步中...' : gh.configured ? '已就绪' : '待配置';
  $('infoRelayState').textContent = !s || !s.relayUrl ? '未启用' : s.relayConnected ? '已连接' : '连接中...';
  $('infoAutoSync').textContent = cfg && cfg.autoSyncOnOnline ? '上线同步1次' : '按需手动';

  $('quickLoginCard').classList.toggle('hidden', online);
  updateSyncAllButton();
}

function renderGithubCard() {
  const gh = state.githubStatus;
  const badge = $('ghCardBadge');
  const meta = $('ghCardMeta');
  const btnSync = $('btnGithubSyncNow');
  const btnDiff = $('btnGithubDiff');
  const btnSettings = $('btnGotoGithubSettings');

  if (gh && gh.configured) {
    badge.textContent = gh.syncing ? '同步中...' : '已就绪 · 端到端加密';
    badge.className = 'tag tag-cloud ready';
    $('ghCardDesc').textContent = '跨网络随时异步同步：所有对话在本地 AES-256-GCM 加密后存入你的私有仓库。';
    meta.classList.remove('hidden');
    $('ghMetaRepo').textContent = `${gh.repo} (${gh.branch || 'main'})`;
    $('ghMetaCount').textContent = String(gh.lastCloudCount || 0);
    $('ghMetaLastSync').textContent = gh.lastSyncAt ? formatTime(gh.lastSyncAt) : '尚未同步';

    btnSync.classList.remove('hidden');
    btnSync.disabled = Boolean(gh.syncing);
    btnSync.textContent = gh.syncing ? '⏳ 云端同步中...' : '☁️ 立即双向同步';
    btnDiff.classList.remove('hidden');
    btnDiff.disabled = Boolean(gh.syncing);
    btnSettings.textContent = '⚙️ 设置';
  } else {
    badge.textContent = gh && gh.enabled ? '信息不完整' : '未配置';
    badge.className = 'tag tag-cloud';
    $('ghCardDesc').textContent =
      '跨网络（公司 ↔ 家里）无需同时开机、无需装 Git，本地加密后自动上传至你的私有仓库。';
    meta.classList.add('hidden');
    btnSync.classList.add('hidden');
    btnDiff.classList.add('hidden');
    btnSettings.textContent = '⚙️ 配置 GitHub 云端';
  }

  refreshDiffSelectOptions();
  updateSyncAllButton();
}

function refreshDiffSelectOptions() {
  const select = $('diffPeerSelect');
  const prevVal = select.value;
  select.innerHTML = '<option value="">仅查看本机对话</option>';

  if (state.githubStatus && state.githubStatus.configured) {
    const opt = document.createElement('option');
    opt.value = 'github-cloud';
    opt.textContent = `☁️ GitHub 云端 (${state.githubStatus.repo})`;
    select.appendChild(opt);
  }

  for (const p of state.peers) {
    const opt = document.createElement('option');
    opt.value = p.deviceId;
    opt.textContent = `对比差异：${p.deviceName} (${p.transport.toUpperCase()})`;
    select.appendChild(opt);
  }

  if (prevVal === 'github-cloud' && state.githubStatus?.configured) {
    select.value = prevVal;
  } else if (state.peers.some((p) => p.deviceId === prevVal)) {
    select.value = prevVal;
  }
}

function renderPeers() {
  const grid = $('peersGrid');
  const empty = $('emptyPeersState');
  $('peerCountBadge').textContent = String(state.peers.length);
  refreshDiffSelectOptions();
  updateSyncAllButton();

  // Clear old peer cards (keep empty state node)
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
        <span class="tag ${isLan ? 'tag-lan' : 'tag-relay'}">${isLan ? '局域网直连' : '中继在线'}</span>
      </div>
      <div class="peer-meta">
        <div>终端 ID：${escapeHtml(peer.deviceId.slice(0, 12))}...</div>
        <div>地址：${escapeHtml(peer.ip || '中继转发')}${peer.port ? ':' + peer.port : ''}</div>
        <div>对方对话数：${peer.conversationCount} 个</div>
      </div>
      <div class="peer-actions">
        <button class="btn btn-primary btn-sync-one" data-id="${escapeHtml(peer.deviceId)}" ${peer.syncing ? 'disabled' : ''}>
          ${peer.syncing ? '⏳ 同步中...' : '⚡ 立即同步'}
        </button>
        <button class="btn btn-ghost btn-diff-one" data-id="${escapeHtml(peer.deviceId)}">
          🔍 差异对比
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

function renderConversations() {
  const tbody = $('convTableBody');
  $('convCountBadge').textContent = String(state.manifest.length);

  if (state.diffPlan && state.selectedDiffPeerId) {
    const { summary, mergedView, massDeleteBlocked } = state.diffPlan;
    const label = state.selectedDiffPeerId === 'github-cloud' ? 'GitHub 云端差异对比' : '对端差异对比';
    const statParts = [
      `待推送 ${summary.pushCount || 0}`,
      `待拉取 ${summary.pullCount || 0}`,
    ];
    if (summary.deleteRemoteCount > 0) statParts.push(`删云端 ${summary.deleteRemoteCount}`);
    if (summary.deleteLocalCount > 0) statParts.push(`删本机 ${summary.deleteLocalCount}`);
    statParts.push(`已一致 ${summary.inSyncCount || 0}`);
    const guardNote = massDeleteBlocked ? ' ｜ ⚠️ 已触发防误删保护' : '';
    $('convSubTitle').textContent = `${label}：共 ${summary.total} 个对话（${statParts.join(' · ')}）${guardNote}`;

    if (mergedView.length === 0) {
      tbody.innerHTML = '<tr><td colspan="5" class="muted center">双方暂无对话记录</td></tr>';
      return;
    }

    tbody.innerHTML = mergedView
      .map((item) => {
        let badgeCls = 'badge-synced';
        let badgeTxt = '✓ 已一致';
        if (item.action === 'push') {
          badgeCls = 'badge-push';
          badgeTxt = '→ 待推送';
        } else if (item.action === 'update_push') {
          badgeCls = 'badge-push';
          badgeTxt = '↑ 推送更新';
        } else if (item.action === 'pull') {
          badgeCls = 'badge-pull';
          badgeTxt = '← 待拉取';
        } else if (item.action === 'update_pull') {
          badgeCls = 'badge-pull';
          badgeTxt = '↓ 拉取更新';
        } else if (item.action === 'delete_remote') {
          badgeCls = 'badge-delete';
          badgeTxt = '🗑️ 删云端';
        } else if (item.action === 'delete_local') {
          badgeCls = 'badge-delete';
          badgeTxt = '🗑️ 删本机';
        }
        return `
          <tr>
            <td>
              <div class="conv-title" title="${escapeHtml(item.title)}">${escapeHtml(item.title)}</div>
              <div class="conv-id">${escapeHtml(item.conversationId)} · ${escapeHtml(item.reason)}</div>
            </td>
            <td>${item.stepCount || 0}</td>
            <td>${formatBytes(item.sizeBytes)}</td>
            <td>${formatTime(item.lastModifiedMs)}</td>
            <td><span class="badge ${badgeCls}">${badgeTxt}</span></td>
          </tr>
        `;
      })
      .join('');
    return;
  }

  $('convSubTitle').textContent = `本机 Antigravity 共扫描到 ${state.manifest.length} 个对话。`;
  if (state.manifest.length === 0) {
    tbody.innerHTML = '<tr><td colspan="5" class="muted center">当前数据目录下未发现 Antigravity 聊天记录</td></tr>';
    return;
  }

  tbody.innerHTML = state.manifest
    .map(
      (item) => `
      <tr>
        <td>
          <div class="conv-title" title="${escapeHtml(item.title)}">${escapeHtml(item.title)}</div>
          <div class="conv-id">${escapeHtml(item.conversationId)}</div>
        </td>
        <td>${item.stepCount || 0}</td>
        <td>${formatBytes(item.totalSize)}</td>
        <td>${formatTime(item.lastModifiedMs)}</td>
        <td><span class="badge badge-local">本机就绪</span></td>
      </tr>
    `
    )
    .join('');
}

async function loadDiffForPeer(peerId) {
  state.selectedDiffPeerId = peerId;
  if (!peerId) {
    state.diffPlan = null;
    renderConversations();
    return;
  }
  $('convTableBody').innerHTML = '<tr><td colspan="5" class="muted center">正在比对差异...</td></tr>';
  try {
    state.diffPlan = await window.agySync.previewDiff(peerId);
    renderConversations();
  } catch (err) {
    appendLog({ ts: Date.now(), level: 'error', message: `差异对比失败: ${err.message}` });
    state.diffPlan = null;
    renderConversations();
  }
}

function populateSettings(cfg) {
  if (!cfg) return;
  $('cfgAccountId').value = cfg.accountId || '';
  $('cfgSyncKey').value = cfg.syncKey || '';
  $('cfgDeviceName').value = cfg.deviceName || '';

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
}

function showGithubTestResult(type, text) {
  const el = $('ghTestResult');
  el.classList.remove('hidden', 'warn', 'error');
  if (type === 'warn') el.classList.add('warn');
  if (type === 'error') el.classList.add('error');
  el.textContent = text;
}

function updateRelayButton() {
  $('btnToggleRelay').textContent = state.embeddedRelayRunning ? '⏹️ 停止本机中继' : '🚀 启动本机中继';
}

async function init() {
  // Navigation
  document.querySelectorAll('.nav-item').forEach((btn) => {
    btn.addEventListener('click', () => switchTab(btn.dataset.tab));
  });

  const initData = await window.agySync.getInitState();
  state.config = initData.config;
  state.status = initData.status;
  state.githubStatus = initData.githubStatus;
  state.peers = initData.peers || [];
  state.manifest = initData.manifest || [];
  state.embeddedRelayRunning = Boolean(initData.embeddedRelayRunning);

  populateSettings(state.config);
  updateRelayButton();
  renderStatus();
  renderGithubCard();
  renderPeers();
  renderConversations();

  // Quick Login button
  $('btnQuickLogin').addEventListener('click', async () => {
    const accountId = $('quickAccountId').value.trim();
    const syncKey = $('quickSyncKey').value;
    const deviceName = $('quickDeviceName').value.trim();
    if (!accountId || !syncKey) {
      alert('请输入同步账号和同步密钥');
      return;
    }
    try {
      const res = await window.agySync.saveAndStart({ accountId, syncKey, deviceName });
      state.config = res.config;
      state.status = res.status;
      state.githubStatus = res.githubStatus;
      state.peers = res.peers;
      state.manifest = res.manifest;
      populateSettings(state.config);
      renderStatus();
      renderGithubCard();
      renderPeers();
      renderConversations();
    } catch (err) {
      alert(`上线失败: ${err.message}`);
    }
  });

  // GitHub Cloud Card actions
  $('btnGotoGithubSettings').addEventListener('click', () => {
    switchTab('settings');
    $('cfgGithubToken').focus();
  });

  $('btnGithubSyncNow').addEventListener('click', async () => {
    try {
      await window.agySync.githubSyncNow();
    } catch (err) {
      appendLog({ ts: Date.now(), level: 'error', message: `GitHub 云端同步失败: ${err.message}` });
      alert(`GitHub 云端同步失败: ${err.message}`);
    }
  });

  $('btnGithubDiff').addEventListener('click', async () => {
    $('diffPeerSelect').value = 'github-cloud';
    switchTab('conversations');
    await loadDiffForPeer('github-cloud');
  });

  // GitHub Settings helpers
  $('btnTestGithub').addEventListener('click', async () => {
    const btn = $('btnTestGithub');
    btn.disabled = true;
    btn.textContent = '⏳ 测试中...';
    try {
      const res = await window.agySync.githubTestConnection({
        githubToken: $('cfgGithubToken').value.trim(),
        githubRepo: $('cfgGithubRepo').value.trim(),
      });
      if (!res.repoFullName) {
        showGithubTestResult('ok', `✓ Token 有效！已认证为 GitHub 用户 @${res.login}。请填写仓库名或点击右侧「一键创建私有同步仓库」。`);
      } else if (!res.repoExists) {
        showGithubTestResult('warn', `✓ 已认证为 @${res.login}，但仓库 ${res.repoFullName} 尚未存在。可点击「一键创建私有同步仓库」自动创建。`);
      } else if (!res.isPrivate) {
        showGithubTestResult('warn', `⚠️ 已连通 ${res.repoFullName}（分支 ${res.defaultBranch}），但该仓库当前为公开仓库！虽然聊天内容均已 AES-256-GCM 加密，仍强烈建议改为 Private 私有仓库。`);
      } else {
        showGithubTestResult('ok', `✓ 连接成功！已认证为 @${res.login}，私有仓库 ${res.repoFullName}（默认分支 ${res.defaultBranch}）可正常读写。`);
        if (!$('cfgGithubBranch').value.trim()) {
          $('cfgGithubBranch').value = res.defaultBranch;
        }
      }
    } catch (err) {
      showGithubTestResult('error', `✗ 连接失败：${err.message}`);
    } finally {
      btn.disabled = false;
      btn.textContent = '🔍 测试连接';
    }
  });

  $('btnCreateGithubVault').addEventListener('click', async () => {
    const token = $('cfgGithubToken').value.trim();
    if (!token) {
      showGithubTestResult('error', '请先在上方填写 GitHub Personal Access Token（需勾选 repo 权限）');
      return;
    }
    const btn = $('btnCreateGithubVault');
    btn.disabled = true;
    btn.textContent = '⏳ 创建中...';
    try {
      const currentSlug = $('cfgGithubRepo').value.trim();
      const suggestedName = currentSlug.includes('/') ? currentSlug.split('/')[1] : currentSlug || 'antigravity-chat-vault';
      const res = await window.agySync.githubCreateVault({ token, repoName: suggestedName });
      $('cfgGithubRepo').value = res.fullName;
      $('cfgGithubBranch').value = res.defaultBranch || 'main';
      $('cfgGithubEnabled').checked = true;
      showGithubTestResult(
        'ok',
        res.alreadyExisted
          ? `✓ 仓库 ${res.fullName} 已存在（${res.isPrivate ? '私有' : '公开'}），已自动填入！别忘了点击底部「💾 保存并上线」。`
          : `✓ 已成功创建私有同步仓库 ${res.fullName}（分支 ${res.defaultBranch}）！别忘了点击底部「💾 保存并上线」。`
      );
    } catch (err) {
      showGithubTestResult('error', `✗ 创建仓库失败：${err.message}`);
    } finally {
      btn.disabled = false;
      btn.textContent = '✨ 一键创建私有同步仓库';
    }
  });

  // Save Settings button
  $('btnSaveSettings').addEventListener('click', async () => {
    const payload = {
      accountId: $('cfgAccountId').value.trim(),
      syncKey: $('cfgSyncKey').value,
      deviceName: $('cfgDeviceName').value.trim(),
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
    try {
      const res = await window.agySync.saveAndStart(payload);
      state.config = res.config;
      state.status = res.status;
      state.githubStatus = res.githubStatus;
      state.peers = res.peers;
      state.manifest = res.manifest;
      renderStatus();
      renderGithubCard();
      renderPeers();
      renderConversations();
      switchTab('devices');
    } catch (err) {
      alert(`保存并上线失败: ${err.message}`);
    }
  });

  $('btnStopNode').addEventListener('click', async () => {
    const res = await window.agySync.stopSyncNode();
    state.status = res.status;
    state.peers = [];
    renderStatus();
    renderPeers();
  });

  $('btnSyncAll').addEventListener('click', async () => {
    try {
      await window.agySync.syncAll();
    } catch (err) {
      appendLog({ ts: Date.now(), level: 'error', message: `一键同步失败: ${err.message}` });
      alert(`一键同步失败: ${err.message}`);
    }
  });

  $('btnRefreshAll').addEventListener('click', async () => {
    state.manifest = await window.agySync.refreshLocal();
    renderConversations();
  });

  $('btnRepairPaths').addEventListener('click', async () => {
    const btn = $('btnRepairPaths');
    btn.disabled = true;
    btn.textContent = '🔧 修复中...';
    try {
      const report = await window.agySync.repairLocalPaths();
      alert(
        `路径修复完成！\n扫描对话：${report.scannedConversations} 个\n修复对话：${report.repairedConversations} 个\n重映射数据库路径：${report.modifiedDbFields} 处\n重映射网页/附件文件：${report.modifiedBrainFiles} 个\n\n请重启或刷新 Antigravity 查看修复后的文件链接。`
      );
    } catch (err) {
      alert(`路径修复失败: ${err.message}`);
    } finally {
      btn.disabled = false;
      btn.textContent = '🔧 修复本机文件路径';
    }
  });

  $('btnRefreshConvs').addEventListener('click', async () => {
    state.manifest = await window.agySync.refreshLocal();
    if (state.selectedDiffPeerId) {
      await loadDiffForPeer(state.selectedDiffPeerId);
    } else {
      renderConversations();
    }
  });

  $('diffPeerSelect').addEventListener('change', (e) => {
    loadDiffForPeer(e.target.value);
  });

  $('btnChooseDir').addEventListener('click', async () => {
    const dir = await window.agySync.chooseDataDir();
    if (dir) $('cfgDataDir').value = dir;
  });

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
      }
    } catch (err) {
      alert(`操作本机中继失败: ${err.message}`);
    }
  });

  $('btnClearLogs').addEventListener('click', () => {
    $('logConsole').innerHTML = '';
  });

  // Live IPC listeners
  window.agySync.onPeersUpdated((peers) => {
    state.peers = peers;
    renderPeers();
  });

  window.agySync.onStatusChanged((status) => {
    state.status = status;
    renderStatus();
  });

  window.agySync.onGithubStatusChanged((ghStatus) => {
    state.githubStatus = ghStatus;
    renderStatus();
    renderGithubCard();
  });

  window.agySync.onLocalChanged((manifest) => {
    state.manifest = manifest;
    renderConversations();
  });

  let hideProgressTimer = null;
  window.agySync.onSyncProgress((prog) => {
    const banner = $('progressBanner');
    banner.classList.remove('hidden');
    $('progressText').textContent = prog.message || '同步中...';
    $('progressPercent').textContent = `${prog.percent || 0}%`;
    $('progressFill').style.width = `${prog.percent || 0}%`;

    if (hideProgressTimer) clearTimeout(hideProgressTimer);
    if (prog.phase === 'done') {
      hideProgressTimer = setTimeout(() => banner.classList.add('hidden'), 3500);
    }
  });

  window.agySync.onSyncComplete(() => {
    if (state.selectedDiffPeerId) {
      loadDiffForPeer(state.selectedDiffPeerId);
    }
  });

  window.agySync.onLog((entry) => appendLog(entry));
}

init();
