import { toggleCapture, renderCapture, renderDisplayModeButtons, updateAudioMeter } from './capture-controls.js';
import { upsertTranscript } from './state.js';
import {
  MSG,
  ASR_ENGINES,
  TRANSLATOR_ENGINES,
  ANALYZER_ENGINES,
  DISPLAY_MODES,
  SOURCE_LANGUAGES,
  TARGET_LANGUAGES,
  TRANSLATOR_LANG_LABELS,
  normalizeTranslatorLang,
} from '../shared/constants.js';
import { bindExports } from './export-controller.js';
import { bindStudy } from './study.js';
import { createList } from './transcript-list.js';
import { bindEndpoints, createSaver, fillForm, showEnginePanels } from './settings.js';
import { listSessions, getLines, deleteSession } from '../shared/history.js';
import { WINDOW_SIZE } from '../shared/constants.js';
import { forSite, loadSettings } from '../shared/storage.js';
import {
  formatTimeMMSS,
} from '../shared/export.js';
import {
  LocalModelManager,
  formatElapsedSec,
} from './model-manager.js';
import {
  analyzeSubtitleSentence,
  formatAnalysisAsMarkdown,
} from './sentence-analyzer.js';

const $ = (id) => document.getElementById(id);

let settings = null;
let bgState = {
  isCapturing: false,
  captureStatus: 'idle',
  statusDetail: '未开始',
  targetTabTitle: '',
  targetTabUrl: '',
  overlayVisible: true,
  transcripts: [],
  currentInterim: null,
  lastError: null,
  activeModelTask: null,
};

let autoScroll = true;
let searchQuery = '';
let toastTimer = null;
let archive = null;
const view = () => archive || bgState;
const list = createList($('transcript-list'), createEntryElement, following => {
  autoScroll = following;
  $('btn-scroll-bottom').classList.toggle('is-hidden', following);
});
const saveWord = bindStudy(showToast);

async function refreshHistory() {
  const menu = $('history');
  const sessions = (await listSessions()).reverse();
  menu.replaceChildren(new Option('当前记录 · 本地历史 ↓', ''));
  for (const meta of sessions) {
    if (meta.sessionStartTime === bgState.sessionStartTime && bgState.total <= WINDOW_SIZE) continue;
    const date = new Date(meta.sessionStartTime).toLocaleString();
    menu.add(new Option(date + ' · ' + meta.targetTabTitle, meta.sessionStartTime));
  }
  menu.value = archive?.sessionStartTime || '';
}

async function loadSiteSettings() {
  const tab = bgState.isCapturing ? null : (await chrome.tabs.query({active:true,lastFocusedWindow:true}))[0];
  const url = bgState.isCapturing ? bgState.targetTabUrl : tab?.url;
  return forSite(await loadSettings(), url ? new URL(url).origin : '');
}

let statsTimer;
function renderStats(m) {
  clearTimeout(statsTimer);
  const el = $('stats');
  el.hidden = !m || !!archive;
  if (el.hidden) return;
  const parts = [];
  let waiting = false;
  function timing(label, sample) {
    if (sample?.since != null && bgState.isCapturing) {
      waiting = true;
      parts.push(label + ' 等待 ' + Math.max(0, Date.now() - sample.since) + ' ms');
    } else if (sample?.ms != null) {
      parts.push(label + ' ' + sample.ms + ' ms');
    }
  }
  timing('首字估计',m.firstText);
  timing('转写请求',m.whisper);
  timing('翻译请求',m.translation);
  if (m.segmentMs != null) parts.push('分句至定稿 ' + m.segmentMs + ' ms');
  if (m.translateMs != null) parts.push('本地翻译 ' + m.translateMs + ' ms');
  if (waiting) statsTimer = setTimeout(() => renderStats(bgState.metrics), 200);
  el.title = '等待时间实时更新，完成后显示最近一次耗时。首字从首次发送疑似语音到收到首条非空字幕，含识别处理时间。接口请求从发起到响应解析完成。';
  if (m.requests) {
    parts.push(m.requests + ' 次翻译 · ' + m.tokens + ' token' + (m.missingUsage ? '（部分缺失）' : ''));
    if (settings.pricePerMillion) parts.push('约 $' + (m.tokens * settings.pricePerMillion / 1e6).toFixed(5));
  }
  el.textContent = parts.join(' · ');
  el.hidden = !parts.length;
}


let asrFilter = 'all'; // all | installed | downloadable
let transFilter = 'all';

// Cached AI vocabulary/grammar analyses keyed by entry.id
const analysisMap = new Map(); // id -> { status: 'loading'|'done'|'error', expanded, data, providerLabel, error }

const modelManager = new LocalModelManager({
  onChange: () => {
    populateLanguageSelects();
    if (settings) {
      $('quick-source-lang').value = settings.sourceLang;
      $('quick-target-lang').value = settings.targetLang;
    }
    renderGlobalProgress();
    renderBuiltinQuickStatus();
    renderModelBanner();
    renderModelsTab();
  },
  onTick: () => {
    renderGlobalProgress();
    refreshInlineProgressTimers();
  },
  onToast: (msg) => showToast(msg),
  onError: (msg) => showAlert(msg),
});

// --- Initialization ---

async function init() {
  populateLanguageSelects();
  populateAddPairSelects();
  bindEvents();

  settings = await loadSiteSettings();
  hydrateSettingsForm();
  updateEngineSubpanels();

  try {
    const resp = await chrome.runtime.sendMessage({ type: MSG.GET_STATE });
    if (resp?.ok && resp.state) {
      bgState = resp.state;
      if (bgState.activeModelTask) {
        modelManager.ingestRemoteProgress(bgState.activeModelTask);
      }
    }
  } catch {
    // Background waking up
  }

  settings = await loadSiteSettings();
  hydrateSettingsForm();
  renderAllState();
  await modelManager.scanAll(settings);
}

function populateLanguageSelects() {
  const srcSel = $('quick-source-lang');
  const tgtSel = $('quick-target-lang');
  srcSel.textContent = '';
  tgtSel.textContent = '';

  const seenSrc = new Set();
  for (const lang of SOURCE_LANGUAGES) {
    seenSrc.add(lang.code);
    const opt = document.createElement('option');
    opt.value = lang.code;
    opt.textContent = lang.label;
    srcSel.appendChild(opt);
  }
  for (const custom of modelManager.customModels?.asrLangs || []) {
    if (!custom?.code || seenSrc.has(custom.code)) continue;
    seenSrc.add(custom.code);
    const opt = document.createElement('option');
    opt.value = custom.code;
    opt.textContent = custom.label || `自定义 (${custom.code})`;
    srcSel.appendChild(opt);
  }
  for (const lang of TARGET_LANGUAGES) {
    const opt = document.createElement('option');
    opt.value = lang.code;
    opt.textContent = lang.label;
    tgtSel.appendChild(opt);
  }
}

function populateAddPairSelects() {
  const srcSel = $('add-pair-src');
  const tgtSel = $('add-pair-tgt');
  srcSel.textContent = '';
  tgtSel.textContent = '';

  for (const [code, label] of Object.entries(TRANSLATOR_LANG_LABELS)) {
    const o1 = document.createElement('option');
    o1.value = code;
    o1.textContent = `${label} (${code})`;
    srcSel.appendChild(o1);

    const o2 = document.createElement('option');
    o2.value = code;
    o2.textContent = `${label} (${code})`;
    tgtSel.appendChild(o2);
  }

  srcSel.value = 'en';
  tgtSel.value = 'zh-Hans';
}

function switchTab(target) {
  document.querySelectorAll('.tab-btn').forEach((b) => {
    b.classList.toggle('is-active', b.dataset.tab === target);
  });
  $('panel-live').classList.toggle('is-active', target === 'live');
  $('panel-models').classList.toggle('is-active', target === 'models');
  $('panel-settings').classList.toggle('is-active', target === 'settings');

  if (target === 'models' || target === 'settings') {
    modelManager.scanAll(settings).catch(() => {});
  }
}

const hydrateSettingsForm = () => fillForm(settings);
const updateEngineSubpanels = () => showEnginePanels(settings);

const {save:persistSettings, flush} = createSaver(async patch => {
  const resp = await chrome.runtime.sendMessage({type:MSG.UPDATE_SETTINGS, settings:patch});
  if (!resp?.ok) throw Error(resp?.error || '保存失败');
  settings = resp.settings;
  renderStats(bgState.metrics);
  renderTranscriptList();
}, err => showAlert(err.message));
window.addEventListener('pagehide', flush);

function getEffectiveBuiltinAsrLang() {
  return !settings?.sourceLang || settings.sourceLang === 'auto' ? 'en-US' : settings.sourceLang;
}

function getEffectiveTranslatorPair() {
  const rawSrc = settings?.sourceLang === 'auto' ? 'en' : settings?.sourceLang;
  const src = normalizeTranslatorLang(rawSrc || 'en');
  const tgt = normalizeTranslatorLang(settings?.targetLang || 'zh-Hans');
  return { src, tgt };
}

// --- Global Active Download / Loading Progress Bar ---

function renderGlobalProgress() {
  const host = $('global-progress-host');
  const tabDot = $('tab-models-dot');
  const tasks = modelManager.getActiveTasks();

  const hasOngoing = tasks.some((t) => t.phase === 'downloading' || t.phase === 'loading');
  tabDot.classList.toggle('is-hidden', !hasOngoing);

  if (tasks.length === 0) {
    host.classList.add('is-hidden');
    host.textContent = '';
    return;
  }

  host.textContent = '';
  for (const task of tasks) {
    const card = document.createElement('div');
    const isOngoing = task.phase === 'downloading' || task.phase === 'loading';
    card.className = `progress-card${
      task.phase === 'ready' ? ' is-ready' : task.phase === 'error' ? ' is-error' : ''
    }`;

    const head = document.createElement('div');
    head.className = 'progress-head';

    const title = document.createElement('div');
    title.className = 'progress-title';
    if (isOngoing) {
      const spin = document.createElement('span');
      spin.className = 'progress-spinner';
      title.appendChild(spin);
    } else {
      const icon = document.createElement('span');
      icon.textContent = task.phase === 'ready' ? '✓' : '!';
      title.appendChild(icon);
    }
    const labelSpan = document.createElement('span');
    labelSpan.textContent = task.label || '本地模型';
    title.appendChild(labelSpan);

    const meta = document.createElement('div');
    meta.className = 'progress-meta';
    const pctText =
      typeof task.percent === 'number'
        ? `${task.percent}%`
        : task.phase === 'downloading'
          ? '下载中'
          : task.phase === 'loading'
            ? '加载中'
            : task.phase === 'ready'
              ? '100%'
              : '失败';
    const elapsed = formatElapsedSec(task.startedAt);
    meta.textContent = isOngoing ? `${pctText} · ${elapsed}` : pctText;

    head.append(title, meta);

    const track = document.createElement('div');
    track.className = 'progress-track';
    const fill = document.createElement('div');
    if (task.phase === 'ready') {
      fill.className = 'progress-fill is-ready';
      fill.style.width = '100%';
    } else if (task.phase === 'error') {
      fill.className = 'progress-fill is-error';
      fill.style.width = '100%';
    } else if (typeof task.percent === 'number' && task.percent > 0 && task.percent < 100) {
      fill.className = 'progress-fill';
      fill.style.width = `${task.percent}%`;
    } else {
      fill.className = 'progress-fill is-indeterminate';
    }
    track.appendChild(fill);

    card.append(head, track);

    if (task.detail) {
      const detailEl = document.createElement('div');
      detailEl.className = 'progress-detail';
      detailEl.textContent = task.detail;
      card.appendChild(detailEl);
    }
    if (task.note && isOngoing) {
      const noteEl = document.createElement('div');
      noteEl.className = 'progress-note';
      noteEl.textContent = task.note;
      card.appendChild(noteEl);
    }

    host.appendChild(card);
  }

  host.classList.remove('is-hidden');
}

// --- Built-in Status Rendering (Tab 1 Banner + Tab 3 Status Rows) ---

function renderBuiltinQuickStatus() {
  if (!settings) return;

  const asrLang = getEffectiveBuiltinAsrLang();
  const asrStatus = modelManager.getAsrStatus(asrLang);
  const asrTask = modelManager.getTask('asr', asrLang);
  const asrStatusEl = $('chrome-asr-status');
  const asrInstallBtn = $('btn-install-asr-pack');

  if (asrTask && (asrTask.phase === 'downloading' || asrTask.phase === 'loading')) {
    asrStatusEl.textContent = asrTask.detail || `正在下载语音包 (${asrLang})...`;
    asrInstallBtn.textContent = '下载中...';
    asrInstallBtn.disabled = true;
    asrInstallBtn.classList.remove('is-hidden');
  } else {
    asrInstallBtn.disabled = false;
    if (asrStatus === 'available') {
      asrStatusEl.textContent = `✓ 本地语音包 (${asrLang}) 已就绪`;
      asrInstallBtn.classList.add('is-hidden');
    } else if (asrStatus === 'downloadable') {
      asrStatusEl.textContent = `需下载本地语音包 (${asrLang})`;
      asrInstallBtn.textContent = `下载 ${asrLang}`;
      asrInstallBtn.classList.remove('is-hidden');
    } else if (asrStatus === 'downloading') {
      asrStatusEl.textContent = `Chrome 正在后台下载语音包 (${asrLang})...`;
      asrInstallBtn.classList.add('is-hidden');
    } else if (asrStatus === 'legacy') {
      asrStatusEl.textContent = 'Chrome 版本 < 139（无端侧 API，将尝试标准音频轨识别）';
      asrInstallBtn.classList.add('is-hidden');
    } else if (asrStatus === 'unsupported') {
      asrStatusEl.textContent = '浏览器不支持 Web Speech API';
      asrInstallBtn.classList.add('is-hidden');
    } else {
      asrStatusEl.textContent = `当前设备暂不支持 ${asrLang} 端侧识别`;
      asrInstallBtn.classList.add('is-hidden');
    }
  }

  const { src, tgt } = getEffectiveTranslatorPair();
  const pairKey = `${src}->${tgt}`;
  const transStatus = modelManager.getTranslatorStatus(src, tgt);
  const transTask = modelManager.getTask('translator', pairKey);
  const transStatusEl = $('chrome-trans-status');
  const transInstallBtn = $('btn-install-trans-model');

  if (transTask && (transTask.phase === 'downloading' || transTask.phase === 'loading')) {
    const pctStr = typeof transTask.percent === 'number' ? ` ${transTask.percent}%` : '';
    transStatusEl.textContent = transTask.detail || `正在下载翻译模型 (${src} → ${tgt})${pctStr}...`;
    transInstallBtn.textContent = pctStr ? `下载中${pctStr}` : '下载中...';
    transInstallBtn.disabled = true;
    transInstallBtn.classList.remove('is-hidden');
  } else {
    transInstallBtn.disabled = false;
    if (transStatus === 'same') {
      transStatusEl.textContent = `源语言与目标语言相同 (${src})，无需翻译`;
      transInstallBtn.classList.add('is-hidden');
    } else if (transStatus === 'available') {
      transStatusEl.textContent = `✓ 本地翻译模型 (${src} → ${tgt}) 已就绪`;
      transInstallBtn.classList.add('is-hidden');
    } else if (transStatus === 'downloadable') {
      transStatusEl.textContent = `需下载本地翻译模型 (${src} → ${tgt})`;
      transInstallBtn.textContent = '下载模型';
      transInstallBtn.classList.remove('is-hidden');
    } else if (transStatus === 'downloading') {
      transStatusEl.textContent = `正在下载翻译模型 (${src} → ${tgt})...`;
      transInstallBtn.classList.add('is-hidden');
    } else if (transStatus === 'unsupported') {
      transStatusEl.textContent = '当前 Chrome 未启用内置 Translator API（需 Chrome 138+）';
      transInstallBtn.classList.add('is-hidden');
    } else {
      transStatusEl.textContent = `暂不支持内置翻译 (${src} → ${tgt})，可切换 OpenAI 兼容翻译`;
      transInstallBtn.classList.add('is-hidden');
    }
  }
}

function renderModelBanner() {
  if (!settings) return;
  const banner = $('model-banner');
  banner.textContent = '';

  const asrLang = getEffectiveBuiltinAsrLang();
  const { src, tgt } = getEffectiveTranslatorPair();
  const pairKey = `${src}->${tgt}`;

  const asrStatus = modelManager.getAsrStatus(asrLang);
  const transStatus = modelManager.getTranslatorStatus(src, tgt);
  const asrTask = modelManager.getTask('asr', asrLang);
  const transTask = modelManager.getTask('translator', pairKey);

  const asrBusy = asrTask && (asrTask.phase === 'downloading' || asrTask.phase === 'loading');
  const transBusy = transTask && (transTask.phase === 'downloading' || transTask.phase === 'loading');

  const needsAsrDownload =
    settings.asrEngine === ASR_ENGINES.CHROME_BUILTIN &&
    settings.chromeAsrProcessLocally &&
    asrStatus === 'downloadable' &&
    !asrBusy;

  const needsTransDownload =
    settings.translatorEngine === TRANSLATOR_ENGINES.CHROME_BUILTIN &&
    settings.displayMode !== DISPLAY_MODES.ORIGINAL_ONLY &&
    transStatus === 'downloadable' &&
    !transBusy;

  if (!needsAsrDownload && !needsTransDownload) {
    banner.classList.add('is-hidden');
    return;
  }

  const textEl = document.createElement('div');
  textEl.className = 'banner-text';
  const actionsEl = document.createElement('div');
  actionsEl.className = 'banner-actions';

  if (needsAsrDownload && needsTransDownload) {
    textEl.textContent = `当前组合（${asrLang} / ${src}→${tgt}）需下载 Chrome 本地模型（免费离线）。`;
  } else if (needsAsrDownload) {
    textEl.textContent = `首次识别 ${asrLang} 需下载 Chrome 本地语音包。`;
  } else {
    textEl.textContent = `首次使用 ${src} → ${tgt} 双语翻译需下载 Chrome 本地翻译模型。`;
  }

  if (needsAsrDownload) {
    const btn = document.createElement('button');
    btn.className = 'mini-btn is-accent';
    btn.textContent = '下载语音包';
    btn.addEventListener('click', () => modelManager.installAsrPack(asrLang, settings));
    actionsEl.appendChild(btn);
  }
  if (needsTransDownload) {
    const btn = document.createElement('button');
    btn.className = 'mini-btn is-accent';
    btn.textContent = '下载翻译模型';
    btn.addEventListener('click', () => modelManager.installTranslatorModel(src, tgt, settings));
    actionsEl.appendChild(btn);
  }

  const manageBtn = document.createElement('button');
  manageBtn.className = 'mini-btn';
  manageBtn.textContent = '管理';
  manageBtn.addEventListener('click', () => switchTab('models'));
  actionsEl.appendChild(manageBtn);

  banner.append(textEl, actionsEl);
  banner.classList.remove('is-hidden');
}

// --- Tab 2: Local Model Management Rendering ---

function statusToPillMeta(status) {
  switch (status) {
    case 'available':
      return { text: '✓ 已安装', cls: 'is-installed' };
    case 'downloadable':
      return { text: '可下载', cls: 'is-downloadable' };
    case 'downloading':
      return { text: '下载中...', cls: 'is-downloading' };
    case 'legacy':
      return { text: '需 Chrome 139+', cls: 'is-muted' };
    case 'unsupported':
      return { text: 'API 未启用', cls: 'is-muted' };
    default:
      return { text: '暂不支持', cls: 'is-muted' };
  }
}

function buildInlineProgressBlock(task) {
  const wrap = document.createElement('div');
  wrap.className = 'model-inline-progress';
  wrap.dataset.taskId = task.taskId;

  const head = document.createElement('div');
  head.className = 'model-inline-progress-head';
  const left = document.createElement('span');
  left.className = 'inline-prog-detail';
  left.textContent = task.detail || '处理中...';
  const right = document.createElement('span');
  right.className = 'inline-prog-meta';
  const pct = typeof task.percent === 'number' ? `${task.percent}% · ` : '';
  right.textContent = `${pct}${formatElapsedSec(task.startedAt)}`;
  head.append(left, right);

  const track = document.createElement('div');
  track.className = 'progress-track';
  const fill = document.createElement('div');
  if (typeof task.percent === 'number' && task.percent > 0 && task.percent < 100) {
    fill.className = 'progress-fill';
    fill.style.width = `${task.percent}%`;
  } else {
    fill.className = 'progress-fill is-indeterminate';
  }
  track.appendChild(fill);

  wrap.append(head, track);
  return wrap;
}

function refreshInlineProgressTimers() {
  document.querySelectorAll('.model-inline-progress[data-task-id]').forEach((node) => {
    const task = modelManager.tasks.get(node.dataset.taskId);
    if (!task) return;
    const meta = node.querySelector('.inline-prog-meta');
    if (meta) {
      const pct = typeof task.percent === 'number' ? `${task.percent}% · ` : '';
      meta.textContent = `${pct}${formatElapsedSec(task.startedAt)}`;
    }
  });
}

function matchesFilter(status, filter) {
  if (filter === 'installed') return status === 'available';
  if (filter === 'downloadable') return status === 'downloadable' || status === 'downloading';
  return true;
}

function renderModelsTab() {
  if (!settings) return;

  // 1. Environment pills & summary
  const asrPill = $('env-asr-pill');
  if (modelManager.env.asrLocalSupported) {
    asrPill.textContent = '✓ 已支持';
    asrPill.className = 'model-pill is-installed';
  } else if (modelManager.env.asrSupported) {
    asrPill.textContent = '需 Chrome 139+';
    asrPill.className = 'model-pill is-downloading';
  } else {
    asrPill.textContent = '不支持';
    asrPill.className = 'model-pill is-muted';
  }

  const transPill = $('env-trans-pill');
  if (modelManager.env.translatorSupported) {
    transPill.textContent = '✓ 已支持';
    transPill.className = 'model-pill is-installed';
  } else {
    transPill.textContent = '需 Chrome 138+';
    transPill.className = 'model-pill is-muted';
  }

  const detPill = $('env-det-pill');
  if (modelManager.env.detectorStatus === 'available') {
    detPill.textContent = '✓ 已就绪';
    detPill.className = 'model-pill is-installed';
  } else if (modelManager.env.detectorSupported) {
    detPill.textContent = modelManager.env.detectorStatus === 'downloadable' ? '按需下载' : '可用';
    detPill.className = 'model-pill is-downloadable';
  } else {
    detPill.textContent = '不支持';
    detPill.className = 'model-pill is-muted';
  }

  const counts = modelManager.getSummaryCounts();
  $('summary-asr-count').textContent = `语音包：已安装 ${counts.asrInstalled} / ${counts.asrTotal}`;
  $('summary-trans-count').textContent = `翻译模型：已安装 ${counts.transInstalled} / ${counts.transTotal}`;
  $('btn-refresh-models').disabled = modelManager.scanning;
  $('btn-refresh-models').textContent = modelManager.scanning ? '扫描中...' : '↻ 刷新状态';

  // 2. Render ASR models list
  const asrListEl = $('asr-model-list');
  asrListEl.textContent = '';
  const currentAsrLang = getEffectiveBuiltinAsrLang();
  const filteredAsr = modelManager.asrModels.filter((m) => matchesFilter(m.status, asrFilter));

  if (filteredAsr.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'model-empty';
    empty.textContent = modelManager.scanning ? '正在扫描本地语音包...' : '该筛选条件下暂无语音模型';
    asrListEl.appendChild(empty);
  } else {
    for (const item of filteredAsr) {
      const isCurrent = item.code === currentAsrLang;
      const task = modelManager.getTask('asr', item.code);
      const isBusy = task && (task.phase === 'downloading' || task.phase === 'loading');

      const row = document.createElement('div');
      row.className = `model-row${isCurrent ? ' is-current' : ''}`;

      const top = document.createElement('div');
      top.className = 'model-row-top';

      const info = document.createElement('div');
      info.className = 'model-info';

      const nameLine = document.createElement('div');
      nameLine.className = 'model-name-line';

      const nameEl = document.createElement('span');
      nameEl.className = 'model-name';
      nameEl.textContent = item.label;

      const pillMeta = statusToPillMeta(isBusy ? 'downloading' : item.status);
      const statusPill = document.createElement('span');
      statusPill.className = `model-pill ${pillMeta.cls}`;
      statusPill.textContent = pillMeta.text;

      nameLine.append(nameEl, statusPill);

      if (isCurrent) {
        const curPill = document.createElement('span');
        curPill.className = 'model-pill is-current-tag';
        curPill.textContent = '当前源语言';
        nameLine.appendChild(curPill);
      }

      const codeEl = document.createElement('span');
      codeEl.className = 'model-code';
      codeEl.textContent = item.code;

      info.append(nameLine, codeEl);

      const actions = document.createElement('div');
      actions.className = 'model-actions';

      if (item.status === 'downloadable' || isBusy) {
        const dlBtn = document.createElement('button');
        dlBtn.className = 'mini-btn is-accent';
        dlBtn.textContent = isBusy ? '下载中...' : '下载';
        dlBtn.disabled = Boolean(isBusy);
        dlBtn.addEventListener('click', () => modelManager.installAsrPack(item.code, settings));
        actions.appendChild(dlBtn);
      } else if (item.status === 'available') {
        if (!isCurrent) {
          const useBtn = document.createElement('button');
          useBtn.className = 'mini-btn';
          useBtn.textContent = '选用';
          useBtn.addEventListener('click', async () => {
            await persistSettings({
              asrEngine: ASR_ENGINES.CHROME_BUILTIN,
              sourceLang: item.code,
            });
            hydrateSettingsForm();
            updateEngineSubpanels();
            await modelManager.scanAll(settings);
            showToast(`已切换源语言为 ${item.code}`);
          });
          actions.appendChild(useBtn);
        }

        const testBtn = document.createElement('button');
        testBtn.className = 'mini-btn';
        testBtn.textContent = '检测';
        testBtn.addEventListener('click', () => modelManager.testAsrModel(item.code));
        actions.appendChild(testBtn);
      }

      if (item.isCustom) {
        const rmBtn = document.createElement('button');
        rmBtn.className = 'mini-btn is-danger';
        rmBtn.title = '从管理列表移除';
        rmBtn.textContent = '✕';
        rmBtn.addEventListener('click', () => modelManager.removeCustomAsrLang(item.code, settings));
        actions.appendChild(rmBtn);
      }

      top.append(info, actions);
      row.appendChild(top);

      if (isBusy) {
        row.appendChild(buildInlineProgressBlock(task));
      }

      const testRes = modelManager.testResults.get(`asr:${item.code}`);
      if (testRes) {
        const resEl = document.createElement('div');
        resEl.className = `model-test-result${testRes.ok ? '' : ' is-error'}`;
        resEl.textContent = testRes.text;
        row.appendChild(resEl);
      }

      asrListEl.appendChild(row);
    }
  }

  // 3. Render Translator models list
  const transListEl = $('trans-model-list');
  transListEl.textContent = '';
  const { src: curSrc, tgt: curTgt } = getEffectiveTranslatorPair();
  const curPairKey = `${curSrc}->${curTgt}`;
  const filteredTrans = modelManager.transModels.filter((m) => matchesFilter(m.status, transFilter));

  if (filteredTrans.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'model-empty';
    empty.textContent = modelManager.scanning ? '正在扫描本地翻译模型...' : '该筛选条件下暂无翻译模型';
    transListEl.appendChild(empty);
  } else {
    for (const item of filteredTrans) {
      const isCurrent = item.key === curPairKey;
      const task = modelManager.getTask('translator', item.key);
      const isBusy = task && (task.phase === 'downloading' || task.phase === 'loading');

      const row = document.createElement('div');
      row.className = `model-row${isCurrent ? ' is-current' : ''}`;

      const top = document.createElement('div');
      top.className = 'model-row-top';

      const info = document.createElement('div');
      info.className = 'model-info';

      const nameLine = document.createElement('div');
      nameLine.className = 'model-name-line';

      const nameEl = document.createElement('span');
      nameEl.className = 'model-name';
      nameEl.textContent = item.label;

      const pillMeta = statusToPillMeta(isBusy ? 'downloading' : item.status);
      const statusPill = document.createElement('span');
      statusPill.className = `model-pill ${pillMeta.cls}`;
      statusPill.textContent =
        isBusy && typeof task.percent === 'number' ? `${task.percent}%` : pillMeta.text;

      nameLine.append(nameEl, statusPill);

      if (isCurrent) {
        const curPill = document.createElement('span');
        curPill.className = 'model-pill is-current-tag';
        curPill.textContent = '当前方向';
        nameLine.appendChild(curPill);
      }

      const codeEl = document.createElement('span');
      codeEl.className = 'model-code';
      codeEl.textContent = `${item.src} → ${item.tgt}`;

      info.append(nameLine, codeEl);

      const actions = document.createElement('div');
      actions.className = 'model-actions';

      if (item.status === 'downloadable' || isBusy) {
        const dlBtn = document.createElement('button');
        dlBtn.className = 'mini-btn is-accent';
        dlBtn.textContent =
          isBusy && typeof task.percent === 'number'
            ? `${task.percent}%`
            : isBusy
              ? '下载中...'
              : '下载';
        dlBtn.disabled = Boolean(isBusy);
        dlBtn.addEventListener('click', () =>
          modelManager.installTranslatorModel(item.src, item.tgt, settings)
        );
        actions.appendChild(dlBtn);
      } else if (item.status === 'available') {
        if (!isCurrent) {
          const useBtn = document.createElement('button');
          useBtn.className = 'mini-btn';
          useBtn.textContent = '选用';
          useBtn.addEventListener('click', async () => {
            const matchedSrc =
              SOURCE_LANGUAGES.find((l) => normalizeTranslatorLang(l.code) === item.src)?.code ||
              settings.sourceLang;
            const matchedTgt =
              TARGET_LANGUAGES.find((l) => normalizeTranslatorLang(l.code) === item.tgt)?.code ||
              item.tgt;
            await persistSettings({
              translatorEngine: TRANSLATOR_ENGINES.CHROME_BUILTIN,
              sourceLang: matchedSrc,
              targetLang: matchedTgt,
            });
            hydrateSettingsForm();
            updateEngineSubpanels();
            await modelManager.scanAll(settings);
            showToast(`已切换翻译方向：${item.label}`);
          });
          actions.appendChild(useBtn);
        }

        const testBtn = document.createElement('button');
        testBtn.className = 'mini-btn';
        testBtn.textContent = '试译';
        testBtn.addEventListener('click', () =>
          modelManager.testTranslatorModel(item.src, item.tgt)
        );
        actions.appendChild(testBtn);
      }

      if (item.isCustom) {
        const rmBtn = document.createElement('button');
        rmBtn.className = 'mini-btn is-danger';
        rmBtn.title = '从管理列表移除';
        rmBtn.textContent = '✕';
        rmBtn.addEventListener('click', () =>
          modelManager.removeCustomTransPair(item.key, settings)
        );
        actions.appendChild(rmBtn);
      }

      top.append(info, actions);
      row.appendChild(top);

      if (isBusy) {
        row.appendChild(buildInlineProgressBlock(task));
      }

      const testRes = modelManager.testResults.get(`translator:${item.key}`);
      if (testRes) {
        const resEl = document.createElement('div');
        resEl.className = `model-test-result${testRes.ok ? '' : ' is-error'}`;
        resEl.textContent = testRes.text;
        row.appendChild(resEl);
      }

      transListEl.appendChild(row);
    }
  }
}

// --- Capture Trigger ---

function handleToggleCapture() {
  return toggleCapture({
    getState: () => bgState, getSettings: () => settings, hideAlert, showAlert, flush,
    modelManager, getEffectiveBuiltinAsrLang, getEffectiveTranslatorPair,
  });
}

// --- Rendering ---

function renderAllState() {
  refreshHistory().catch(err => showAlert(err.message));
  renderStats(bgState.metrics);
  renderCapture(bgState);
  renderTranscriptList();
  if (bgState.lastError) {
    showAlert(bgState.lastError);
  } else {
    hideAlert();
  }
}

function refreshSingleEntryCard(entryId) {
  list.refresh(entryId);
}

async function maybePauseTabMedia() {
  if (archive || settings?.pauseMediaOnAnalyze === false) return false;
  try {
    const resp = await chrome.runtime.sendMessage({ type: MSG.PAUSE_TAB_MEDIA });
    return Boolean(resp?.ok && resp.count > 0);
  } catch {
    return false;
  }
}

async function handleAnalyzeEntry(entry, forceRefresh = false) {
  if (!entry || !entry.id) return;

  const existing = analysisMap.get(entry.id);
  if (!forceRefresh && existing) {
    if (existing.status === 'loading') return;
    if (existing.status === 'done') {
      const willExpand = !existing.expanded;
      existing.expanded = willExpand;
      if (willExpand) {
        list.follow(false);
        const paused = await maybePauseTabMedia();
        if (paused) existing.pausedMedia = true;
      }
      refreshSingleEntryCard(entry.id);
      return;
    }
  }

  // Pause video/audio playback on the target/current tab when user starts analysis
  const pausePromise = maybePauseTabMedia();

  // Pause auto-scroll so reading an older sentence analysis doesn't jump away
  list.follow(false);

  const initialState = {
    status: 'loading',
    startedAt: performance.now(),
    expanded: true,
    pausedMedia: false,
    data: null,
    providerLabel: '',
    error: '',
  };
  analysisMap.set(entry.id, initialState);
  refreshSingleEntryCard(entry.id);

  pausePromise.then((paused) => {
    if (paused) {
      const cur = analysisMap.get(entry.id);
      if (cur) {
        cur.pausedMedia = true;
        refreshSingleEntryCard(entry.id);
      }
    }
  });

  // Pull neighboring sentences as context
  const idx = view().transcripts.findIndex((t) => t.id === entry.id);
  const prevSentence = idx > 0 ? view().transcripts[idx - 1]?.original || '' : '';
  const nextSentence =
    idx >= 0 && idx < view().transcripts.length - 1
      ? view().transcripts[idx + 1]?.original || ''
      : '';

  try {
    const result = await analyzeSubtitleSentence({
      sentence: entry.original,
      translation: entry.translated,
      prevSentence,
      nextSentence,
      settings: {...settings, sourceLang:entry.sourceLang || settings.sourceLang},
      onModelProgress: (progress) => modelManager.ingestRemoteProgress(progress),
    });

    const prevPaused = Boolean(analysisMap.get(entry.id)?.pausedMedia);
    analysisMap.set(entry.id, {
      status: 'done',
      expanded: true,
      pausedMedia: prevPaused,
      data: result.data,
      providerLabel: result.providerLabel,
      requestMs: result.requestMs,
      error: '',
    });
  } catch (err) {
    const prevPaused = Boolean(analysisMap.get(entry.id)?.pausedMedia);
    analysisMap.set(entry.id, {
      status: 'error',
      expanded: true,
      pausedMedia: prevPaused,
      data: null,
      providerLabel: '',
      error: err?.message || String(err),
    });
  }

  refreshSingleEntryCard(entry.id);
}

function buildAnalysisBox(entry, state) {
  const box = document.createElement('div');
  box.className = 'analysis-box';

  const header = document.createElement('div');
  header.className = 'analysis-header';

  const titleWrap = document.createElement('div');
  titleWrap.className = 'analysis-title';
  const titleText = document.createElement('span');
  titleText.textContent = '✨ AI 词汇与语法分析';
  titleWrap.appendChild(titleText);

  if (state.providerLabel) {
    const prov = document.createElement('span');
    prov.className = 'analysis-provider';
    prov.textContent = state.providerLabel;
    if (state.requestMs != null) prov.append(' · ' + state.requestMs + ' ms');
    titleWrap.appendChild(prov);
  }

  const hdrBtns = document.createElement('div');
  hdrBtns.className = 'analysis-header-btns';

  if (state.pausedMedia) {
    const resumeBtn = document.createElement('button');
    resumeBtn.className = 'analysis-mini-btn is-resume';
    resumeBtn.title = '恢复刚才暂停的视频/音频播放';
    resumeBtn.textContent = '▶ 继续播放';
    resumeBtn.addEventListener('click', async () => {
      await chrome.runtime.sendMessage({ type: MSG.RESUME_TAB_MEDIA }).catch(() => {});
      state.pausedMedia = false;
      refreshSingleEntryCard(entry.id);
    });
    hdrBtns.appendChild(resumeBtn);
  }

  if (state.status === 'done' && state.data) {
    const copyNoteBtn = document.createElement('button');
    copyNoteBtn.className = 'analysis-mini-btn';
    copyNoteBtn.title = '复制 Markdown 格式学习笔记';
    copyNoteBtn.textContent = '复制笔记';
    copyNoteBtn.addEventListener('click', () => {
      const md = formatAnalysisAsMarkdown(entry.original, entry.translated, state.data);
      navigator.clipboard.writeText(md).then(() => showToast('已复制词汇与语法笔记'));
    });
    hdrBtns.appendChild(copyNoteBtn);
  }

  if (state.status !== 'loading') {
    const retryBtn = document.createElement('button');
    retryBtn.className = 'analysis-mini-btn';
    retryBtn.title = '重新分析该句';
    retryBtn.textContent = '↻ 重试';
    retryBtn.addEventListener('click', () => handleAnalyzeEntry(entry, true));
    hdrBtns.appendChild(retryBtn);
  }

  const closeBtn = document.createElement('button');
  closeBtn.className = 'analysis-mini-btn';
  closeBtn.title = '收起分析';
  closeBtn.textContent = '收起';
  closeBtn.addEventListener('click', () => {
    state.expanded = false;
    refreshSingleEntryCard(entry.id);
  });
  hdrBtns.appendChild(closeBtn);

  header.append(titleWrap, hdrBtns);
  box.appendChild(header);

  if (state.status === 'loading') {
    const loading = document.createElement('div');
    loading.className = 'analysis-loading';
    const spin = document.createElement('span');
    spin.className = 'progress-spinner';
    const txt = document.createElement('span');
    const updateElapsed = () => {
      const seconds = ((performance.now() - state.startedAt) / 1000).toFixed(1);
      txt.textContent = '正在分析词汇与语法 · ' + seconds + ' 秒';
      if (txt.isConnected) setTimeout(updateElapsed, 200);
    };
    txt.textContent = '正在分析词汇与语法…';
    setTimeout(updateElapsed, 200);
    loading.append(spin, txt);
    box.appendChild(loading);
    return box;
  }

  if (state.status === 'error') {
    const errWrap = document.createElement('div');
    errWrap.className = 'analysis-error';
    const errMsg = document.createElement('div');
    errMsg.textContent = state.error || '分析失败';
    errWrap.appendChild(errMsg);

    if ((state.error || '').includes('设置')) {
      const gotoBtn = document.createElement('button');
      gotoBtn.className = 'mini-btn is-accent';
      gotoBtn.style.alignSelf = 'flex-start';
      gotoBtn.textContent = '前往设置配置 AI 分析接口 →';
      gotoBtn.addEventListener('click', () => switchTab('settings'));
      errWrap.appendChild(gotoBtn);
    }

    box.appendChild(errWrap);
    return box;
  }

  const data = state.data || {};

  if (data.rawFallback) {
    const rawEl = document.createElement('div');
    rawEl.className = 'analysis-raw';
    rawEl.textContent = data.rawFallback;
    box.appendChild(rawEl);
    return box;
  }

  if (data.summary) {
    const sumSec = document.createElement('div');
    sumSec.className = 'analysis-section';
    const sumLabel = document.createElement('div');
    sumLabel.className = 'analysis-sec-label';
    sumLabel.textContent = '💡 句意与表达';
    const sumEl = document.createElement('div');
    sumEl.className = 'analysis-summary';
    sumEl.textContent = data.summary;
    sumSec.append(sumLabel, sumEl);
    box.appendChild(sumSec);
  }

  if (data.vocabulary?.length > 0) {
    const vocabSec = document.createElement('div');
    vocabSec.className = 'analysis-section';
    const vocabLabel = document.createElement('div');
    vocabLabel.className = 'analysis-sec-label';
    vocabLabel.textContent = '📚 核心词汇与短语';
    if (data.vocabulary.some(v => v.jlpt)) vocabLabel.append(' · JLPT 估计');
    const vocabList = document.createElement('div');
    vocabList.className = 'vocab-list';

    for (const v of data.vocabulary) {
      const item = document.createElement('div');
      item.className = 'vocab-item';

      const top = document.createElement('div');
      top.className = 'vocab-top';

      const wordEl = document.createElement('span');
      wordEl.className = 'vocab-word';
      wordEl.textContent = v.word;
      const star = document.createElement('button');
      star.className = 'mini-btn';
      star.textContent = '☆ 收藏';
      star.onclick = () => saveWord(v,entry.original).catch(err => showToast(err.message));
      top.appendChild(wordEl);
      if (v.jlpt) {
        const badge = document.createElement('span');
        badge.className = 'jlpt-level';
        badge.dataset.level = v.jlpt;
        badge.textContent = v.jlpt;
        badge.title = 'AI 估计的 JLPT 词汇难度，N5 最基础，N1 最难';
        top.appendChild(badge);
      }
      top.appendChild(star);

      if (v.phonetic) {
        const phEl = document.createElement('span');
        const isKana = /[\u3040-\u309F]/.test(v.phonetic);
        phEl.className = isKana ? 'vocab-phonetic is-kana' : 'vocab-phonetic';
        phEl.textContent = isKana ? `（${v.phonetic}）` : v.phonetic;
        top.appendChild(phEl);
      }

      if (v.pos) {
        const posEl = document.createElement('span');
        posEl.className = 'vocab-pos';
        posEl.textContent = v.pos;
        top.appendChild(posEl);
      }

      item.appendChild(top);

      if (v.meaning) {
        const meanEl = document.createElement('div');
        meanEl.className = 'vocab-meaning';
        meanEl.textContent = v.meaning;
        item.appendChild(meanEl);
      }

      if (v.note) {
        const noteEl = document.createElement('div');
        noteEl.className = 'vocab-note';
        noteEl.textContent = v.note;
        item.appendChild(noteEl);
      }

      vocabList.appendChild(item);
    }

    vocabSec.append(vocabLabel, vocabList);
    box.appendChild(vocabSec);
  }

  if (data.grammar?.length > 0) {
    const gramSec = document.createElement('div');
    gramSec.className = 'analysis-section';
    const gramLabel = document.createElement('div');
    gramLabel.className = 'analysis-sec-label';
    gramLabel.textContent = '🧩 句型与语法结构';
    const gramList = document.createElement('div');
    gramList.className = 'grammar-list';

    for (const g of data.grammar) {
      const item = document.createElement('div');
      item.className = 'grammar-item';

      const top = document.createElement('div');
      top.className = 'grammar-top';

      const ptEl = document.createElement('span');
      ptEl.className = 'grammar-point';
      ptEl.textContent = g.point;
      top.appendChild(ptEl);

      if (g.excerpt) {
        const exEl = document.createElement('span');
        exEl.className = 'grammar-excerpt';
        exEl.textContent = g.excerpt;
        top.appendChild(exEl);
      }

      if (g.reading) {
        const rdEl = document.createElement('span');
        rdEl.className = 'grammar-reading';
        rdEl.textContent = `（${g.reading}）`;
        top.appendChild(rdEl);
      }

      item.appendChild(top);

      if (g.explanation) {
        const expEl = document.createElement('div');
        expEl.className = 'grammar-exp';
        expEl.textContent = g.explanation;
        item.appendChild(expEl);
      }

      gramList.appendChild(item);
    }

    gramSec.append(gramLabel, gramList);
    box.appendChild(gramSec);
  }

  return box;
}

function createEntryElement(entry, isInterim = false) {
  const analysisState = !isInterim ? analysisMap.get(entry.id) : null;
  const isExpanded = Boolean(analysisState?.expanded);
  const isAnalyzing = analysisState?.status === 'loading';

  const card = document.createElement('article');
  card.className = [
    'entry-card',
    isInterim ? 'is-interim' : '',
    isExpanded ? 'has-analysis-open' : '',
    isAnalyzing ? 'is-analyzing' : '',
  ]
    .filter(Boolean)
    .join(' ');
  card.dataset.id = entry.id;

  const head = document.createElement('div');
  head.className = 'entry-head';

  const timeEl = document.createElement(isInterim ? 'span' : 'button');
  timeEl.className = 'entry-time';
  timeEl.textContent = formatTimeMMSS((entry.startOffsetMs ?? 0) + settings.offsetMs);
  if (!isInterim) {
    timeEl.title = '跳转到视频中的这一句';
    timeEl.onclick = async () => {
      if (!Number.isFinite(entry.mediaTime)) return showToast('此句没有可跳转的媒体时间');
      const result = await chrome.runtime.sendMessage({type:'SEEK',url:entry.mediaUrl,
        time:entry.mediaTime + settings.offsetMs / 1000});
      if (!result?.ok) showToast('请在原视频页打开并授权插件');
    };
  }

  if (isInterim) {
    const tag = document.createElement('span');
    tag.className = 'entry-tag';
    tag.textContent = '识别中...';
    head.append(timeEl, tag);
  } else {
    const actions = document.createElement('div');
    actions.className = 'entry-actions';

    const analyzeBtn = document.createElement('button');
    analyzeBtn.className = 'entry-action-btn is-analyze';
    analyzeBtn.title = '使用 AI 分析这句话的核心词汇与语法结构';
    if (isAnalyzing) {
      analyzeBtn.textContent = '分析中...';
      analyzeBtn.disabled = true;
    } else if (isExpanded) {
      analyzeBtn.textContent = '收起分析';
    } else if (analysisState?.status === 'done') {
      analyzeBtn.textContent = '✨ 查看分析';
    } else {
      analyzeBtn.textContent = '✨ 分析';
    }
    analyzeBtn.addEventListener('click', () => handleAnalyzeEntry(entry, false));

    const copyBtn = document.createElement('button');
    copyBtn.className = 'entry-action-btn';
    copyBtn.textContent = '复制';
    copyBtn.addEventListener('click', () => {
      const text = [entry.original, entry.translated].filter(Boolean).join('\n');
      navigator.clipboard.writeText(text).then(() => showToast('已复制该句字幕'));
    });

    actions.append(analyzeBtn, copyBtn);
    head.append(timeEl, actions);
  }

  card.appendChild(head);

  const mode = settings?.displayMode || DISPLAY_MODES.BILINGUAL;
  const showOrig =
    mode === DISPLAY_MODES.BILINGUAL ||
    mode === DISPLAY_MODES.ORIGINAL_ONLY ||
    (mode === DISPLAY_MODES.TRANSLATED_ONLY && !entry.translated);
  const showTrans =
    (mode === DISPLAY_MODES.BILINGUAL || mode === DISPLAY_MODES.TRANSLATED_ONLY) &&
    Boolean(entry.translated);

  if (showOrig && entry.original) {
    const origEl = document.createElement('div');
    origEl.className = 'entry-orig';
    origEl.textContent = entry.original;
    card.appendChild(origEl);
  }

  if (showTrans && entry.translated) {
    const transEl = document.createElement('div');
    transEl.className = 'entry-trans';
    transEl.textContent = entry.translated;
    card.appendChild(transEl);
  }

  if (isExpanded && analysisState) {
    card.appendChild(buildAnalysisBox(entry, analysisState));
  }

  return card;
}

function renderTranscriptList() {
  const data = view();
  $('btn-scroll-bottom').classList.toggle('is-hidden', autoScroll);
  const count = list.update(data.transcripts, data.currentInterim, searchQuery, autoScroll,
    settings?.displayMode + ':' + settings?.offsetMs);
  $('count-badge').textContent = (searchQuery ? count + ' / ' : '') + (data.total || data.transcripts.length) + ' 句';
  $('empty-state').classList.toggle('is-hidden', count > 0);
  $('empty-state').querySelector('.empty-title').textContent = searchQuery ? '未找到匹配字幕' : '准备就绪';
}

function showAlert(text) {
  $('alert-text').textContent = text;
  $('alert-banner').classList.remove('is-hidden');
}

function hideAlert() {
  $('alert-banner').classList.add('is-hidden');
}

function showToast(text) {
  const toast = $('toast');
  toast.textContent = text;
  toast.classList.remove('is-hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    toast.classList.add('is-hidden');
  }, 2400);
}

// --- Events ---

function bindEvents() {
  // Header Tabs
  document.querySelectorAll('.tab-btn').forEach((btn) => {
    btn.addEventListener('click', () => switchTab(btn.dataset.tab));
  });

  // Shortcuts from Settings to Models tab
  document.querySelectorAll('.btn-goto-models').forEach((btn) => {
    btn.addEventListener('click', () => switchTab('models'));
  });

  // Main Capture Button
  $('btn-toggle-capture').addEventListener('click', handleToggleCapture);
  $('btn-cancel-auto').onclick = async () => {
    await chrome.runtime.sendMessage({type:MSG.STOP_CAPTURE, cancelAuto:true});
  };

  // Quick controls
  $('quick-source-lang').addEventListener('change', async (e) => {
    await persistSettings({ sourceLang: e.target.value });
    await modelManager.scanAll(settings);
  });

  $('quick-target-lang').addEventListener('change', async (e) => {
    await persistSettings({ targetLang: e.target.value });
    await modelManager.scanAll(settings);
  });

  $('display-mode-group').addEventListener('click', async (e) => {
    const btn = e.target.closest('.seg-btn');
    if (!btn) return;
    const mode = btn.dataset.mode;
    renderDisplayModeButtons(mode);
    await persistSettings({ displayMode: mode });
    renderTranscriptList();
    renderModelBanner();
  });

  $('toggle-overlay').addEventListener('change', async (e) => {
    const visible = e.target.checked;
    const resp = await chrome.runtime.sendMessage({
      type: MSG.TOGGLE_OVERLAY,
      visible,
    });
    if (visible && resp && resp.isCapturing === false) {
      showToast('已开启悬浮字幕，开始捕获后将显示');
    }
  });

  $('btn-dismiss-alert').addEventListener('click', hideAlert);

  // Transcript search & auto-scroll tracking
  $('search-input').addEventListener('input', (e) => {
    searchQuery = e.target.value;
    renderTranscriptList();
  });

  $('btn-scroll-bottom').addEventListener('click', () => list.follow(true));

  bindExports(view, () => settings, showToast);
  bindEndpoints(persistSettings, () => settings, showToast);
  $('history').onchange = async () => {
    const id = Number($('history').value);
    const meta = id && (await listSessions()).find(s => s.sessionStartTime === id);
    const rows = meta ? await getLines(id) : [];
    if (id !== Number($('history').value)) return;
    archive = meta ? {...meta, transcripts:rows} : null;
    autoScroll = true;
    renderTranscriptList();
    renderStats(bgState.metrics);
  };
  $('btn-clear').onclick = async () => {
    if (!view().transcripts.length && !view().currentInterim) return;
    if (!confirm('确定删除这次会话的全部字幕和本机历史记录？')) return;
    analysisMap.clear();
    if (!archive || archive.sessionStartTime === bgState.sessionStartTime) {
      const response = await chrome.runtime.sendMessage({type:MSG.CLEAR_TRANSCRIPTS});
      if (!response.ok) return showToast(response.error);
    } else await deleteSession(archive.sessionStartTime);
    archive = null;
    renderAllState();
    showToast('已清空所选会话');
  };
  $('capture-mode').onchange = async e => {
    const control = e.target;
    control.disabled = true;
    try {
      await persistSettings({captureMode:control.value});
      control.value = settings.captureMode;
      renderCapture(bgState);
    } finally { control.disabled = false; }
  };
  const refreshMode = async () => {
    const cfg = await loadSiteSettings();
    $('capture-mode').value = cfg.captureMode;
    renderCapture(bgState);
  };
  chrome.tabs.onActivated?.addListener(() => { if (!bgState.isCapturing) refreshMode(); });
  $('keep-history').onchange = e => persistSettings({keepHistory:e.target.checked});
  $('remember-site').onchange = async e => {
    await persistSettings({rememberSite:e.target.checked});
    hydrateSettingsForm();
  };
  $('offset').onchange = e => {
    const offsetMs = Math.max(-10000, Math.min(10000, Number(e.target.value)||0));
    e.target.value = offsetMs;
    persistSettings({offsetMs});
  };
  $('glossary').onchange = e => persistSettings({glossary:e.target.value.trim()});
  $('price').onchange = e => persistSettings({pricePerMillion:Math.max(0,Number(e.target.value)||0)});

  // --- Models Tab Events ---

  $('btn-refresh-models').addEventListener('click', async () => {
    await modelManager.scanAll(settings);
    showToast('本地模型状态已刷新');
  });

  $('asr-filter-group').addEventListener('click', (e) => {
    const btn = e.target.closest('.filter-btn');
    if (!btn) return;
    asrFilter = btn.dataset.filter;
    $('asr-filter-group')
      .querySelectorAll('.filter-btn')
      .forEach((b) => b.classList.toggle('is-active', b === btn));
    renderModelsTab();
  });

  $('trans-filter-group').addEventListener('click', (e) => {
    const btn = e.target.closest('.filter-btn');
    if (!btn) return;
    transFilter = btn.dataset.filter;
    $('trans-filter-group')
      .querySelectorAll('.filter-btn')
      .forEach((b) => b.classList.toggle('is-active', b === btn));
    renderModelsTab();
  });

  $('form-add-asr-lang').addEventListener('submit', async (e) => {
    e.preventDefault();
    const input = $('input-custom-asr-lang');
    const ok = await modelManager.addCustomAsrLang(input.value, settings);
    if (ok) input.value = '';
  });

  $('form-add-trans-pair').addEventListener('submit', async (e) => {
    e.preventDefault();
    await modelManager.addCustomTransPair(
      $('add-pair-src').value,
      $('add-pair-tgt').value,
      settings
    );
  });

  document.querySelectorAll('[data-chrome-url]').forEach((btn) => {
    btn.addEventListener('click', () => {
      modelManager.openChromeInternalPage(btn.dataset.chromeUrl);
    });
  });

  // Built-in model download buttons in Settings tab
  $('btn-install-asr-pack').addEventListener('click', () =>
    modelManager.installAsrPack(getEffectiveBuiltinAsrLang(), settings)
  );
  $('btn-install-trans-model').addEventListener('click', () => {
    const { src, tgt } = getEffectiveTranslatorPair();
    modelManager.installTranslatorModel(src, tgt, settings);
  });

  // Settings Tab bindings — ASR
  $('set-asr-engine').addEventListener('change', async (e) => {
    await persistSettings({ asrEngine: e.target.value });
    updateEngineSubpanels();
    renderBuiltinQuickStatus();
    renderModelBanner();
  });

  $('set-chrome-local').addEventListener('change', async (e) => {
    await persistSettings({ chromeAsrProcessLocally: e.target.checked });
    renderBuiltinQuickStatus();
    renderModelBanner();
  });

  $('set-oai-rt-model').addEventListener('change', (e) =>
    persistSettings({ openaiRealtimeModel: e.target.value })
  );
  $('set-oai-rt-silence').addEventListener('change', (e) =>
    persistSettings({ openaiRealtimeSilenceMs: Math.max(200, Number(e.target.value) || 500) })
  );
  $('set-oai-rt-prompt').addEventListener('input', (e) =>
    persistSettings({ openaiRealtimePrompt: e.target.value.trim() }, false)
  );

  $('set-dg-key').addEventListener('input', (e) =>
    persistSettings({ deepgramApiKey: e.target.value.trim() }, false)
  );
  $('set-dg-model').addEventListener('change', (e) =>
    persistSettings({ deepgramModel: e.target.value })
  );

  $('set-whisper-model').addEventListener('input', (e) =>
    persistSettings({ whisperModel: e.target.value.trim() }, false)
  );
  $('set-whisper-max-sec').addEventListener('change', (e) =>
    persistSettings({ whisperChunkMaxSec: Math.max(3, Number(e.target.value) || 8) })
  );
  $('set-whisper-silence').addEventListener('change', (e) =>
    persistSettings({ whisperSilenceMs: Math.max(300, Number(e.target.value) || 700) })
  );

  document.querySelectorAll('[data-whisper-preset]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const p = btn.dataset.whisperPreset;
      let patch;
      if (p === 'groq') {
        patch = {
          whisperBaseUrl: 'https://api.groq.com/openai/v1',
          whisperModel: 'whisper-large-v3-turbo',
        };
      } else if (p === 'local') {
        patch = {
          whisperBaseUrl: 'http://127.0.0.1:8000/v1',
          whisperModel: 'Systran/faster-whisper-small',
        };
      } else {
        patch = {
          whisperBaseUrl: 'https://api.openai.com/v1',
          whisperModel: 'whisper-1',
        };
      }
      if (p === 'local') {
        if (!await chrome.permissions.request({origins:['http://127.0.0.1/*']})) return showToast('未授权本地服务');
      }
      await persistSettings(patch);
      hydrateSettingsForm();
      showToast('已应用 Whisper 预设');
    });
  });

  // Settings Tab bindings — Translator
  $('set-translator-engine').addEventListener('change', async (e) => {
    await persistSettings({ translatorEngine: e.target.value });
    updateEngineSubpanels();
    renderBuiltinQuickStatus();
    renderModelBanner();
  });

  $('set-translate-interim').addEventListener('change', (e) =>
    persistSettings({ translateInterim: e.target.checked })
  );

  $('set-trans-model').addEventListener('input', (e) =>
    persistSettings({ translateModel: e.target.value.trim() }, false)
  );

  document.querySelectorAll('[data-trans-preset]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const p = btn.dataset.transPreset;
      let patch;
      if (p === 'deepseek') {
        patch = {
          translateBaseUrl: 'https://api.deepseek.com/v1',
          translateModel: 'deepseek-chat',
        };
      } else if (p === 'ollama') {
        patch = {
          translateBaseUrl: 'http://127.0.0.1:11434/v1',
          translateModel: 'qwen2.5:7b',
        };
      } else {
        patch = {
          translateBaseUrl: 'https://api.openai.com/v1',
          translateModel: 'gpt-4o-mini',
        };
      }
      if (p === 'ollama') {
        if (!await chrome.permissions.request({origins:['http://127.0.0.1/*']})) return showToast('未授权本地服务');
      }
      await persistSettings(patch);
      hydrateSettingsForm();
      showToast('已应用翻译接口预设');
    });
  });

  // Settings Tab bindings — AI Vocabulary & Grammar Analyzer
  $('set-analyzer-engine').addEventListener('change', async (e) => {
    await persistSettings({ analyzerEngine: e.target.value });
    updateEngineSubpanels();
  });
  $('set-pause-on-analyze').addEventListener('change', (e) =>
    persistSettings({ pauseMediaOnAnalyze: e.target.checked })
  );
  $('set-analyze-model').addEventListener('input', (e) =>
    persistSettings({ analyzeModel: e.target.value.trim() }, false)
  );

  document.querySelectorAll('[data-analyze-preset]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const p = btn.dataset.analyzePreset;
      let patch;
      if (p === 'deepseek') {
        patch = {
          analyzeBaseUrl: 'https://api.deepseek.com/v1',
          analyzeModel: 'deepseek-chat',
        };
      } else if (p === 'ollama') {
        patch = {
          analyzeBaseUrl: 'http://127.0.0.1:11434/v1',
          analyzeModel: 'qwen2.5:7b',
        };
      } else {
        patch = {
          analyzeBaseUrl: 'https://api.openai.com/v1',
          analyzeModel: 'gpt-4o-mini',
        };
      }
      if (p === 'ollama') {
        if (!await chrome.permissions.request({origins:['http://127.0.0.1/*']})) return showToast('未授权本地服务');
      }
      await persistSettings(patch);
      hydrateSettingsForm();
      showToast('已应用 AI 分析接口预设');
    });
  });

  // Overlay style sliders & inputs
  const updateStyle = (patch, immediate = false) =>
    persistSettings({ overlayStyle: patch }, immediate);

  $('set-orig-size').addEventListener('input', (e) => {
    const val = Number(e.target.value);
    $('val-orig-size').textContent = `${val}px`;
    updateStyle({ fontSize: val }, false);
  });
  $('set-trans-size').addEventListener('input', (e) => {
    const val = Number(e.target.value);
    $('val-trans-size').textContent = `${val}px`;
    updateStyle({ translatedFontSize: val }, false);
  });
  $('set-bg-opacity').addEventListener('input', (e) => {
    const val = Number(e.target.value);
    $('val-bg-opacity').textContent = `${Math.round(val * 100)}%`;
    updateStyle({ bgOpacity: val }, false);
  });
  $('set-width').addEventListener('input', (e) => {
    const val = Number(e.target.value);
    $('val-width').textContent = `${val}%`;
    updateStyle({ widthPercent: val }, false);
  });
  $('set-max-lines').addEventListener('change', (e) =>
    updateStyle({ maxLines: Number(e.target.value) }, true)
  );
  $('set-orig-color').addEventListener('input', (e) =>
    updateStyle({ originalColor: e.target.value }, false)
  );
  $('set-trans-color').addEventListener('input', (e) =>
    updateStyle({ translatedColor: e.target.value }, false)
  );
  $('set-overlay-locked').addEventListener('change', (e) =>
    updateStyle({ locked: e.target.checked }, true)
  );
  $('btn-reset-pos').addEventListener('click', async () => {
    await chrome.runtime.sendMessage({ type: MSG.RESET_OVERLAY_POS });
    showToast('已重置悬浮字幕条位置');
  });

  // Runtime push updates from Background
  chrome.runtime.onMessage.addListener((message) => {
    if (!message || !message.type) return;

    if (message.type === MSG.STATE_SYNC && message.state) {
      if (message.state.isCapturing && message.state.sessionStartTime !== bgState.sessionStartTime) {
        archive = null;
        autoScroll = true;
        analysisMap.clear();
      }
      bgState = message.state;
      renderAllState();
      loadSiteSettings().then((s) => {
        settings = s;
        $('capture-mode').value = s.captureMode;
        renderCapture(bgState);
        renderDisplayModeButtons(settings.displayMode);
        renderTranscriptList();
        $('set-overlay-locked').checked = Boolean(settings.overlayStyle.locked);
      });
    } else if (message.type === MSG.MODEL_PROGRESS && message.progress) {
      modelManager.ingestRemoteProgress(message.progress);
    } else if (message.type === MSG.AUDIO_LEVEL) {
      if (bgState.isCapturing) {
        updateAudioMeter(message.level || 0);
      }
    } else if (message.type === 'STATS') {
      bgState.metrics = message.metrics;
      renderStats(message.metrics);
    } else if (message.type === 'MEDIA_CLOCK') {
      const row = bgState.transcripts.find(t => t.id === message.id);
      if (row) Object.assign(row,{mediaTime:message.mediaTime,mediaUrl:message.mediaUrl});
    } else if (message.type === MSG.TRANSCRIPT_UPDATE) {
      const { entry, currentInterim } = message;
      const evicted = upsertTranscript(bgState, entry, currentInterim);
      if (evicted) analysisMap.delete(evicted.id);
      if (entry?.seq === WINDOW_SIZE + 1) refreshHistory().catch(err => showAlert(err.message));
      if (!archive) renderTranscriptList();
    } else if (message.type === MSG.NOTIFICATION && message.text) {
      showToast(message.text);
    }
  });
}

init();
