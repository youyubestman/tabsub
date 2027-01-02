import { isLiveTranslation } from '../shared/qwen.js';
import { bindQwenAuth } from './qwen-auth.js';
import { details, replayAt, transition } from './follow.js';
import { isPlaybackSuspended, WINDOW_SIZE, MSG, DISPLAY_MODES } from '../shared/constants.js';
import { forSite, loadSettings, saveSettings } from '../shared/storage.js';

import { listSessions, lastLines, saveLine, deleteSession } from '../shared/history.js';
chrome.runtime.onConnect?.addListener(bindQwenAuth);
const OFFSCREEN_PATH = 'src/offscreen/offscreen.html';
chrome.storage.local.setAccessLevel({accessLevel: 'TRUSTED_CONTEXTS'});
const MAX_TRANSCRIPTS = WINDOW_SIZE;
let sequence = 0, stopping, persist = true, delay = 0;
const delayed = new Set();
function cancelDelayed() {
  delayed.forEach(clearTimeout);
  delayed.clear();
}
function origin(url) { try { return new URL(url).origin; } catch { return ''; } }
function historyError(err) {
  state.lastError = '本地历史记录读写失败：' + (err?.message || '请检查磁盘空间');
  broadcastState();
}
function archive(entry) {
  if (persist) saveLine(state, entry).catch(historyError);
}


const state = {
  isCapturing: false,
  captureStatus: 'idle', // idle | starting | listening | reconnecting | error
  statusDetail: '未开始',
  targetTabId: null,
  targetTabTitle: '',
  targetTabUrl: '',
  sessionStartTime: null,
  overlayVisible: true,
  transcripts: [],
  currentInterim: null,
  lastError: null,
  activeModelTask: null,
  pendingStartAfterAuth: false,
  pendingStartRequestedAt: 0,
};

let watcher = null, player = {}, overlayFloor = 0, replay = null, replayTimer;
let playerTasks = Promise.resolve(), languages = '';
const pair = settings => [settings.sourceLang,settings.targetLang,isLiveTranslation(settings) ? 'qwen-live' : settings.translatorEngine].join('|');
function saveLive() {
  const {sessionStartTime,targetTabId,targetTabTitle,targetTabUrl,privateTab} = state;
  return chrome.storage.session.set({live:{sessionStartTime,targetTabId,targetTabTitle,targetTabUrl,
    privateTab,watcher,player,overlayFloor}});
}
function endReplay() {
  clearInterval(replayTimer);
  replay = null;
}
function clearScreen() {
  cancelDelayed();
  state.currentInterim = null;
  overlayFloor = sequence;
  sendToOverlay(state.targetTabId,{type:MSG.OVERLAY_SUBTITLE,finals:[],interim:null});
}
async function followCommand(command) {
  const result = await chrome.runtime.sendMessage({type:'FOLLOW_PLAYBACK',...command});
  if (!result?.ok) throw Error(result?.error || '无法同步播放器状态');
}
async function watchPlayer(smart, initial = false) {
  const old = watcher;
  watcher = smart ? crypto.randomUUID() : null;
  endReplay();
  if (old) await sendToOverlay(state.targetTabId,{type:'WATCH_PLAYER',token:null});
  if (!state.isCapturing || stopping) return;
  if (!smart) {
    if (old) await followCommand({playing:true});
    player = {};
    await saveLive();
    return;
  }
  if (!initial) await followCommand({playing:false,phase:'waiting',detail:details.waiting});
  await saveLive();
  try {
    const res = await chrome.tabs.sendMessage(state.targetTabId,{type:'WATCH_PLAYER',token:watcher});
    if (!res?.ok) throw Error();
  } catch {
    state.lastError = '无法检测此页的播放器，请切换手动模式或重新授权。';
    broadcastState();
  }
}
function queuePlayer(event) {
  playerTasks = playerTasks.then(async () => {
    await ready;
    if (!state.isCapturing || stopping || !watcher || event.token !== watcher) return;
    if (event.tick && (!replay || player.phase !== 'playing')) return;
    const next = transition(player,event);
    if (next.changed) {
      await followCommand({playing:false,phase:'ended',detail:details.ended});
      if (stopping || event.token !== watcher) return;
      state.sessionStartTime = Math.max(Date.now(),state.sessionStartTime + 1);
      state.targetTabTitle = event.title || state.targetTabTitle;
      state.transcripts = [];
      state.metrics = null;
      sequence = 0;
    }
    const seekPending = !next.changed && (event.seek || !!replay || player.seekPending || player.phase === 'seeking');
    const cached = next.playing && seekPending
      ? replayAt(state.transcripts,event.time,next.key,languages) : null;
    if (event.tick && cached) {
      if (cached.id !== replay.id) {
        replay = cached;
        pushLatestSubtitleToOverlay(state.targetTabId);
      }
      return;
    }
    const holdReplay = replay && next.phase === 'paused' && !next.reset;
    const leavingReplay = !!replay && !holdReplay;
    if (holdReplay) clearInterval(replayTimer);
    else endReplay();
    player = {key:next.key,phase:next.phase,seekPending:!next.playing && !!seekPending};
    if (next.reset || leavingReplay) clearScreen();
    if (cached) {
      replay = cached;
      const token = watcher;
      let busy = false;
      replayTimer = setInterval(async () => {
        if (busy || !replay) return;
        busy = true;
        try {
          const clock = await chrome.tabs.sendMessage(state.targetTabId,{type:'MEDIA_TIME'});
          queuePlayer({tick:true,token,phase:'playing',time:clock?.time,key:player.key});
        } catch { queuePlayer({token,phase:'waiting'}); }
        finally { busy = false; }
      }, 200);
      pushLatestSubtitleToOverlay(state.targetTabId);
    }
    const phase = cached ? 'replay' : next.phase;
    await followCommand({playing:next.playing && !cached,phase,detail:details[phase],
      reset:!!next.reset,startTime:next.changed ? state.sessionStartTime : null});
    if (stopping || event.token !== watcher) return;
    if (next.reset || next.changed) broadcastState();
    await saveLive();
  }).catch(err => {
    if (!stopping && state.isCapturing) {
      state.lastError = err.message;
      broadcastState();
    }
  });
  return playerTasks;
}

const ready = (async () => {
  const settings = await loadSettings();
  const { live } = await chrome.storage.session.get('live');
  const active = live && (await chrome.runtime.getContexts({contextTypes:['OFFSCREEN_DOCUMENT']})).length;
  const meta = active ? live : settings.keepHistory && (await listSessions()).at(-1);
  if (!meta) return;
  Object.assign(state, meta);
  languages = pair(settings);
  watcher = meta.watcher || null;
  player = meta.player || {};
  overlayFloor = meta.overlayFloor || 0;
  if (active) Object.assign(state, {isCapturing:true, captureStatus:details[player.phase] ? player.phase : 'listening',
    statusDetail:details[player.phase] || '已恢复捕获'});
  persist = settings.keepHistory && !meta.privateTab;
  delay = settings.offsetMs;
  state.overlayVisible = settings.showOverlay;
  state.transcripts = await lastLines(meta.sessionStartTime, WINDOW_SIZE);
  sequence = state.transcripts.at(-1)?.seq || 0;
})().catch(historyError);

let creatingOffscreenPromise = null;
const injectingOverlayTabs = new Map();

async function purgeOrphanedOverlays(tabId) {
  if (!tabId) return;
  try {
    const tab = await chrome.tabs.get(tabId);
    if (!tab || isRestrictedUrl(tab.url)) return;
    await chrome.scripting.executeScript({
      target: { tabId },
      func: () => {
        document
          .querySelectorAll('#tabsub-floating-subtitle-host, [data-tabsub-host="1"]')
          .forEach((el) => el.remove());
      },
    });
  } catch {
    // Restricted or closed tab
  }
}

async function hideOverlayOnTabs(tabIds) {
  const uniqueIds = Array.from(new Set(tabIds.filter(Boolean)));
  for (const tabId of uniqueIds) {
    let hidLive = false;
    try {
      await chrome.tabs.sendMessage(tabId, { type: MSG.OVERLAY_HIDE });
      hidLive = true;
    } catch {
      // No live content script (could still have zombie DOM nodes from a previous extension reload)
    }
    if (!hidLive) {
      await purgeOrphanedOverlays(tabId);
    }
  }
}

function isRestrictedUrl(url = '') {
  if (!url) return true;
  return (
    url.startsWith('chrome://') ||
    url.startsWith('chrome-extension://') ||
    url.startsWith('edge://') ||
    url.startsWith('about:') ||
    url.startsWith('devtools://') ||
    url.startsWith('view-source:')
  );
}

async function getActiveTab() {
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  return tab || null;
}

function getSerializableState() {
  return {
    isCapturing: state.isCapturing,
    captureStatus: state.captureStatus,
    statusDetail: state.statusDetail,
    targetTabId: state.targetTabId,
    targetTabTitle: state.targetTabTitle,
    targetTabUrl: state.targetTabUrl,
    sessionStartTime: state.sessionStartTime,
    overlayVisible: state.overlayVisible,
    transcripts: state.transcripts,
    total: sequence,
    metrics: state.metrics,
    currentInterim: state.currentInterim,
    lastError: state.lastError,
    activeModelTask: state.activeModelTask,
  };
}

function broadcastToRuntime(message) {
  chrome.runtime.sendMessage(message).catch(() => {
    // Sidepanel or offscreen may not be open — safe to ignore
  });
}

function broadcastState() {
  broadcastToRuntime({
    type: MSG.STATE_SYNC,
    state: getSerializableState(),
  });
}

function updateActionBadge() {
  if (state.isCapturing && !isPlaybackSuspended(state.captureStatus)) {
    chrome.action.setBadgeText({ text: 'REC' }).catch(() => {});
    chrome.action.setBadgeBackgroundColor({ color: '#ef4444' }).catch(() => {});
  } else {
    chrome.action.setBadgeText({ text: '' }).catch(() => {});
  }
}

async function ensureOffscreenDocument() {
  const offscreenUrl = chrome.runtime.getURL(OFFSCREEN_PATH);
  const contexts = await chrome.runtime.getContexts({
    contextTypes: ['OFFSCREEN_DOCUMENT'],
    documentUrls: [offscreenUrl],
  });
  if (contexts.length > 0) {
    return;
  }

  if (creatingOffscreenPromise) {
    await creatingOffscreenPromise;
    return;
  }

  creatingOffscreenPromise = chrome.offscreen
    .createDocument({
      url: OFFSCREEN_PATH,
      reasons: ['USER_MEDIA'],
      justification: '捕获标签页音频并运行语音识别与实时双语翻译',
    })
    .finally(() => {
      creatingOffscreenPromise = null;
    });

  await creatingOffscreenPromise;
}

async function closeOffscreenDocument() {
  try {
    const offscreenUrl = chrome.runtime.getURL(OFFSCREEN_PATH);
    const contexts = await chrome.runtime.getContexts({
      contextTypes: ['OFFSCREEN_DOCUMENT'],
      documentUrls: [offscreenUrl],
    });
    if (contexts.length > 0) {
      await chrome.offscreen.closeDocument();
    }
  } catch {
    // Ignore close errors
  }
}

async function controlTabMedia(action, requestedTabId = null) {
  const tabId = requestedTabId || state.targetTabId || (await getActiveTab())?.id;
  if (!tabId) return { ok: false, count: 0 };
  if (watcher && tabId === state.targetTabId) {
    try { return await chrome.tabs.sendMessage(tabId,{type:'PLAYER_CONTROL',action}); }
    catch { return {ok:false,count:0}; }
  }

  try {
    const tab = await chrome.tabs.get(tabId);
    if (!tab || isRestrictedUrl(tab.url)) return { ok: false, count: 0 };

    const results = await chrome.scripting.executeScript({
      target: { tabId, allFrames: true },
      args: [action],
      func: (mode) => {
        const collectMedia = (root, out = []) => {
          if (!root) return out;
          const nodes = root.querySelectorAll('video, audio');
          for (const el of nodes) out.push(el);
          const all = root.querySelectorAll('*');
          for (const el of all) {
            if (el.shadowRoot) collectMedia(el.shadowRoot, out);
          }
          return out;
        };

        const mediaEls = collectMedia(document);
        let count = 0;
        if (mode === 'pause') {
          for (const el of mediaEls) {
            try {
              if (!el.paused && !el.ended) {
                el.dataset.tabsubPaused = '1';
                el.pause();
                count += 1;
              }
            } catch {}
          }
        } else if (mode === 'resume') {
          for (const el of mediaEls) {
            try {
              if (el.dataset.tabsubPaused === '1') {
                delete el.dataset.tabsubPaused;
                if (el.paused && !el.ended) {
                  el.play().catch(() => {});
                  count += 1;
                }
              }
            } catch {}
          }
        }
        return count;
      },
    });

    const total = (results || []).reduce((sum, r) => sum + (Number(r?.result) || 0), 0);
    return { ok: true, count: total };
  } catch {
    return { ok: false, count: 0 };
  }
}

async function ensureOverlayInjected(tabId) {
  if (!tabId) return false;
  if (injectingOverlayTabs.has(tabId)) {
    return injectingOverlayTabs.get(tabId);
  }

  const task = (async () => {
    try {
      const tab = await chrome.tabs.get(tabId);
      if (!tab || isRestrictedUrl(tab.url)) return false;
    } catch {
      return false;
    }

    try {
      await chrome.tabs.sendMessage(tabId, { type: MSG.OVERLAY_PING });
      return true;
    } catch {
      try {
        await chrome.scripting.executeScript({
          target: { tabId },
          files: ['src/content/playback.js', 'src/content/overlay.js'],
        });
        return true;
      } catch {
        return false;
      }
    }
  })().finally(() => {
    injectingOverlayTabs.delete(tabId);
  });

  injectingOverlayTabs.set(tabId, task);
  return task;
}

async function sendToOverlay(tabId, message) {
  if (!tabId) return;
  try {
    await chrome.tabs.sendMessage(tabId, message);
  } catch {
    // Tab might be reloading or restricted
  }
}

async function syncOverlayFull(tabId, settings) {
  if (!tabId) return;
  const ok = await ensureOverlayInjected(tabId);
  if (!ok) return;

  const cfg = forSite(settings || (await loadSettings()), origin(state.targetTabUrl));
  await sendToOverlay(tabId, {
    type: MSG.OVERLAY_STYLE,
    style: cfg.overlayStyle,
    displayMode: cfg.displayMode,
  });

  if (state.isCapturing && state.overlayVisible) {
    await sendToOverlay(tabId, {
      type: MSG.OVERLAY_SHOW,
      style: cfg.overlayStyle,
      displayMode: cfg.displayMode,
    });
    await sendToOverlay(tabId, {
      type: MSG.OVERLAY_STATUS,
      captureStatus: state.captureStatus,
      statusDetail: state.statusDetail,
    });
    pushLatestSubtitleToOverlay(tabId);
  } else {
    await sendToOverlay(tabId, { type: MSG.OVERLAY_HIDE });
  }
}

function pushLatestSubtitleToOverlay(tabId) {
  if (!tabId || !state.overlayVisible) return;
  const recentFinals = replay ? [replay] : state.transcripts.slice(-2).filter(t => t.seq > overlayFloor);
  const message = {type: MSG.OVERLAY_SUBTITLE, finals:recentFinals, interim:state.currentInterim};
  if (delay > 0) message.finals = structuredClone(recentFinals);
  if (delay <= 0) return sendToOverlay(tabId, message);
  const timer = setTimeout(() => {
    delayed.delete(timer);
    if (state.isCapturing && state.overlayVisible) sendToOverlay(tabId, message);
  }, delay);
  delayed.add(timer);
}

function getTabMediaStreamId(targetTabId) {
  return new Promise((resolve, reject) => {
    chrome.tabCapture.getMediaStreamId({ targetTabId }, (streamId) => {
      if (chrome.runtime.lastError) {
        reject(new Error(chrome.runtime.lastError.message));
        return;
      }
      if (!streamId) {
        reject(new Error('未能获取到标签页音频流 ID'));
        return;
      }
      resolve(streamId);
    });
  });
}

async function startCapture(requestedTabId = null, autoplay = false) {
  await ready;
  if (stopping) await stopping;
  const settings = await loadSettings();
  let tab = null;
  if (requestedTabId) {
    try {
      tab = await chrome.tabs.get(requestedTabId);
    } catch {
      if (autoplay) return {ok:false,error:'原标签页已关闭，请重新选择播放页。'};
      tab = null;
    }
  }
  if (!tab) {
    tab = await getActiveTab();
  }

  if (!tab || !tab.id) {
    return { ok: false, error: '未找到可捕获的活动标签页。' };
  }

  if (!tab.url) {
    state.pendingStartAfterAuth = true;
    state.pendingPlayTab = autoplay ? tab.id : null;
    state.pendingStartRequestedAt = Date.now();
    return {ok:false, code:'NEEDS_INVOCATION', error:'请点击工具栏 TabSub 图标授权此页面并启动'};
  }
  if (isRestrictedUrl(tab.url)) {
    return {
      ok: false,
      error: '当前页面是浏览器受限内部页面（chrome:// 等），请切换到视频、会议或播客网页后再试。',
    };
  }

  // Stop any existing capture first
  if (state.isCapturing) {
    await stopCapture(false);
  }

  let streamId;
  try {
    streamId = await getTabMediaStreamId(tab.id);
  } catch (err) {
    const rawMsg = err?.message || String(err);
    if (rawMsg.includes('not been invoked') || rawMsg.includes('activeTab')) {
      state.pendingStartAfterAuth = true;
      state.pendingPlayTab = autoplay ? tab.id : null;
      state.pendingStartRequestedAt = Date.now();
      state.lastError =
        '当前标签页尚未授权：请点击浏览器右上角 TabSub 图标（或按 Alt+Shift+S）授权并立即开始。';
      broadcastState();
      return { ok: false, code: 'NEEDS_INVOCATION', error: state.lastError };
    }
    state.lastError = `无法捕获标签页音频: ${rawMsg}`;
    broadcastState();
    return { ok: false, error: state.lastError };
  }

  state.pendingStartAfterAuth = false;
  state.isCapturing = true;
  state.captureStatus = 'starting';
  state.statusDetail = '正在初始化音频采集与识别引擎...';
  state.targetTabId = tab.id;
  state.targetTabTitle = tab.title || '当前标签页';
  state.targetTabUrl = tab.url || '';
  state.sessionStartTime = Date.now();
  sequence = 0;
  state.transcripts = [];
  state.metrics = null;
  state.privateTab = Boolean(tab.incognito);
  persist = settings.keepHistory && !state.privateTab;
  delay = settings.offsetMs;
  watcher = null;
  player = {};
  overlayFloor = 0;
  languages = pair(settings);
  const smart = forSite(settings,origin(tab.url)).captureMode === 'smart';
  await saveLive();
  state.overlayVisible = settings.showOverlay !== false;
  state.currentInterim = null;
  state.lastError = null;

  updateActionBadge();
  broadcastState();

  try {
    await ensureOffscreenDocument();
  } catch (err) {
    state.isCapturing = false;
    state.captureStatus = 'error';
    await chrome.storage.session.remove('live');
    state.statusDetail = '后台文档启动失败';
    state.lastError = `无法创建后台音频处理环境: ${err?.message || err}`;
    updateActionBadge();
    broadcastState();
    return { ok: false, error: state.lastError };
  }

  if (state.overlayVisible) {
    await syncOverlayFull(tab.id, settings);
  } else await ensureOverlayInjected(tab.id);

  try {
    let resp = null;
    let lastErr = null;
    for (let attempt = 0; attempt < 10; attempt++) {
      try {
        resp = await chrome.runtime.sendMessage({
          type: MSG.OFFSCREEN_START,
          streamId,
          waitForPlayer:smart,
          settings,
          sessionStartTime: state.sessionStartTime,
        });
        lastErr = null;
        break;
      } catch (e) {
        lastErr = e;
        await new Promise((r) => setTimeout(r, 80));
      }
    }
    if (lastErr) throw lastErr;
    if (resp && resp.ok === false) {
      throw new Error(resp.error || '启动识别引擎失败');
    }
    if (smart) {
      await watchPlayer(true,true);
      // Only an explicit Start click should play media, never a watcher rebind.
      if (autoplay && watcher && !stopping && state.targetTabId === tab.id) {
        const token = watcher;
        const result = await controlTabMedia('play', tab.id);
        if (!result?.count && watcher === token && !stopping) {
          broadcastToRuntime({type:MSG.NOTIFICATION,text:'未能自动播放，请在网页点播放，字幕会自动跟随。'});
        }
      }
    }
    return { ok: true };
  } catch (err) {
    const errMsg = err?.message || String(err);
    await stopCapture(false);
    state.captureStatus = 'error';
    state.statusDetail = '启动失败';
    state.lastError = errMsg;
    broadcastState();
    return { ok: false, error: errMsg };
  }
}

async function stopCapture(clearError = true, extraTabId = null, pausePlayer = false) {
  return stopping ||= finishCapture(clearError, extraTabId, pausePlayer).finally(() => { stopping = null; });
}

async function finishCapture(clearError, extraTabId, pausePlayer) {
  await ready;
  const prevTabId = state.targetTabId;
  // Keep the watcher until the pause is delivered to the tracked tab. The
  // stopping guard ignores the resulting pause event and prevents re-arming.
  if (watcher && pausePlayer && state.isCapturing && prevTabId &&
      (extraTabId == null || extraTabId === prevTabId)) {
    const paused = await controlTabMedia('pause', prevTabId);
    if (!paused?.ok) {
      broadcastToRuntime({type:MSG.NOTIFICATION, text:'无法控制原网页播放器，字幕跟随已停止'});
    }
  }
  if (watcher) await sendToOverlay(prevTabId,{type:'WATCH_PLAYER',token:null});
  watcher = null;
  endReplay();
  const activeTab = await getActiveTab();
  state.captureStatus = 'stopping';
  state.statusDetail = '正在保存最后的字幕…';
  broadcastState();
  try {
    await chrome.runtime.sendMessage({ type: MSG.OFFSCREEN_STOP });
  } catch {}
  cancelDelayed();
  await chrome.storage.session.remove('live');
  state.isCapturing = false;
  state.captureStatus = 'idle';
  state.statusDetail = '已停止';
  state.currentInterim = null;
  state.activeModelTask = null;
  if (clearError) {
    state.lastError = null;
  }

  updateActionBadge();

  await closeOffscreenDocument();
  await hideOverlayOnTabs([prevTabId, extraTabId, activeTab?.id]);

  broadcastState();
  return { ok: true };
}

async function rememberMediaTime(entry) {
  const tabId = state.targetTabId, url = state.targetTabUrl;
  const elapsed = Date.now() - state.sessionStartTime - entry.startOffsetMs;
  const playerKey = player.key, lang = languages;
  try {
    const result = await chrome.tabs.sendMessage(tabId, {type: 'MEDIA_TIME'});
    if (!Number.isFinite(result?.time) || !state.transcripts.includes(entry)) return;
    entry.mediaTime = Math.max(0, result.time - elapsed * result.rate / 1000);
    entry.mediaUrl = url;
    entry.playerKey = playerKey;
    entry.languages = lang;
    entry.mediaEnd = Math.min(result.time,entry.mediaTime +
      Math.max(0,entry.endOffsetMs - entry.startOffsetMs) * result.rate / 1000);
    archive(entry);
    broadcastToRuntime({type:'MEDIA_CLOCK', id:entry.id, mediaTime:entry.mediaTime, mediaUrl:url});
  } catch {}
}

function handleOffscreenTranscript(msg) {
  if (!state.isCapturing) return;

  const entry = {
    id: msg.id,
    sourceLang: msg.sourceLang,
    original: (msg.original || '').trim(),
    translated: (msg.translated || '').trim(),
    isFinal: Boolean(msg.isFinal),
    startOffsetMs: msg.startOffsetMs ?? Math.max(0, Date.now() - (state.sessionStartTime || Date.now())),
    endOffsetMs: msg.endOffsetMs ?? null,
    timestamp: msg.timestamp || Date.now(),
  };

  if (!entry.original && !entry.translated) return;

  if (entry.isFinal) {
    const existingIdx = state.transcripts.findIndex((t) => t.id === entry.id);
    if (existingIdx >= 0) {
      state.transcripts[existingIdx] = {
        ...state.transcripts[existingIdx],
        ...entry,
        translated: entry.translated || state.transcripts[existingIdx].translated,
      };
    } else {
      entry.seq = ++sequence;
      state.transcripts.push(entry);
      if (state.transcripts.length > MAX_TRANSCRIPTS) {
        state.transcripts.splice(0, state.transcripts.length - MAX_TRANSCRIPTS);
      }
    }
    const saved = existingIdx < 0 ? entry : state.transcripts[existingIdx];
    archive(saved);
    Object.assign(entry, saved);
    rememberMediaTime(saved);
    if (state.currentInterim && state.currentInterim.id === entry.id) {
      state.currentInterim = null;
    }
  } else {
    state.currentInterim = {
      ...entry,
      translated:
        entry.translated ||
        (state.currentInterim && state.currentInterim.id === entry.id
          ? state.currentInterim.translated
          : ''),
    };
  }

  broadcastToRuntime({
    type: MSG.TRANSCRIPT_UPDATE,
    entry,
    currentInterim: state.currentInterim,
  });
  pushLatestSubtitleToOverlay(state.targetTabId);
}

function handleOffscreenTranslation(msg) {
  const { id, translated, isFinal } = msg;
  if (!id || typeof translated !== 'string') return;

  let updatedEntry = null;
  if (isFinal) {
    const target = state.transcripts.find((t) => t.id === id);
    if (target) {
      target.translated = translated.trim();
      updatedEntry = target;
      archive(target);
    }
  } else if (state.currentInterim && state.currentInterim.id === id) {
    state.currentInterim.translated = translated.trim();
    updatedEntry = state.currentInterim;
  }

  if (updatedEntry) {
    broadcastToRuntime({
      type: MSG.TRANSCRIPT_UPDATE,
      entry: updatedEntry,
      currentInterim: state.currentInterim,
      translationOnly: true,
    });
    pushLatestSubtitleToOverlay(state.targetTabId);
  }
}

// --- Event Listeners ---

chrome.action.onClicked.addListener((tab) => {
  // Call sidePanel.open synchronously inside click handler to preserve user gesture
  if (tab?.windowId !== undefined) {
    chrome.sidePanel.open({ windowId: tab.windowId }).catch(() => {});
  }

  // If user recently hit NEEDS_INVOCATION (within 30s), start capture automatically right now
  const isRecentAuthRetry =
    state.pendingStartAfterAuth && Date.now() - state.pendingStartRequestedAt < 30000;
  if (isRecentAuthRetry && tab?.id && !isRestrictedUrl(tab.url)) {
    state.pendingStartAfterAuth = false;
    state.pendingStartRequestedAt = 0;
    startCapture(tab.id, state.pendingPlayTab === tab.id);
  } else {
    state.pendingStartAfterAuth = false;
    state.pendingStartRequestedAt = 0;
    broadcastToRuntime({
      type: MSG.NOTIFICATION,
      level: 'info',
      text: tab?.id ? `已授权当前标签页：${tab.title || ''}` : '侧边栏已打开',
    });
  }
});

chrome.commands.onCommand.addListener(async (command) => {
  await ready;
  if (command === 'toggle-capture') {
    if (state.isCapturing) {
      await stopCapture();
    } else {
      const tab = await getActiveTab();
      await startCapture(tab?.id || null);
    }
  } else if (command === 'toggle-overlay') {
    const settings = await loadSettings();
    const nextVisible = !state.overlayVisible;
    state.overlayVisible = nextVisible;
    await saveSettings({ showOverlay: nextVisible });
    const activeTab = await getActiveTab();
    if (nextVisible && state.isCapturing && state.targetTabId) {
      await syncOverlayFull(state.targetTabId, { ...settings, showOverlay: true });
    } else if (!nextVisible) {
      await hideOverlayOnTabs([state.targetTabId, activeTab?.id]);
    }
    broadcastState();
  }
});

chrome.tabs.onRemoved.addListener(async (tabId) => {
  await ready;
  if (state.isCapturing && state.targetTabId === tabId) {
    stopCapture();
  }
});

chrome.tabs.onUpdated.addListener(async (tabId, changeInfo, tab) => {
  await ready;
  if (state.isCapturing && state.targetTabId === tabId) {
    if (changeInfo.title) {
      state.targetTabTitle = changeInfo.title;
      broadcastState();
    }
    if (changeInfo.url) {
      if (watcher && origin(changeInfo.url) !== origin(state.targetTabUrl)) return stopCapture();
      state.targetTabUrl = changeInfo.url;
    }
    if (changeInfo.status === 'loading' && watcher) queuePlayer({token:watcher,phase:'waiting'});
    if (changeInfo.status === 'complete' && !isRestrictedUrl(tab?.url)) {
      if (state.overlayVisible) await syncOverlayFull(tabId, await loadSettings());
      else await ensureOverlayInjected(tabId);
      if (watcher) await watchPlayer(true);
    }
  }
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || !message.type) return false;

  const content = sender.tab && !sender.url?.startsWith(chrome.runtime.getURL(''));
  if (message.type === 'PLAYER_EVENT') {
    if (!content || sender.frameId !== 0) return false;
    ready.then(() => {
      if (sender.tab.id === state.targetTabId && (message.phase === 'playing' || Object.hasOwn(details,message.phase))) {
        return queuePlayer({...message,tick:false});
      }
    }).then(() => sendResponse({ok:true}));
    return true;
  }
  if (content && !['GET_POSITION','SAVE_POSITION',MSG.OVERLAY_USER_HIDE,MSG.OVERLAY_USER_STOP,
    MSG.OVERLAY_USER_OPEN_PANEL, MSG.OVERLAY_USER_TOGGLE_DISPLAY_MODE, MSG.UPDATE_SETTINGS].includes(message.type)) return false;
  switch (message.type) {
    case 'GET_POSITION':
    case 'SAVE_POSITION': {
      const key = 'pos:' + origin(sender.url);
      const task = message.type === 'GET_POSITION' ?
        chrome.storage.local.get(key).then(r => ({position:r[key]})) :
        chrome.storage.local.set({[key]:message.position}).then(() => ({ok:true}));
      task.then(sendResponse);
      return true;
    }
    case 'METRICS':
      state.metrics = message.metrics;
      broadcastToRuntime({type:'STATS', metrics:state.metrics});
      return false;
    case 'SEEK': {
      (async () => {
        let tab = await getActiveTab();
        if (tab?.url !== message.url && state.targetTabId) tab = await chrome.tabs.get(state.targetTabId);
        if (!tab?.url || tab.url !== message.url || !await ensureOverlayInjected(tab.id)) return {ok:false};
        return chrome.tabs.sendMessage(tab.id, {type:'MEDIA_SEEK', time:message.time});
      })().then(sendResponse, () => sendResponse({ok:false}));
      return true;
    }
    case MSG.GET_STATE: {
      (async () => {
        await ready;
        if (!state.isCapturing) {
          const cfg = await loadSettings();
          state.overlayVisible = cfg.showOverlay !== false;
        }
        sendResponse({ ok: true, state: getSerializableState() });
      })();
      return true;
    }

    case MSG.START_CAPTURE: {
      startCapture(message.tabId || null, true).then(sendResponse);
      return true;
    }

    case MSG.STOP_CAPTURE: {
      stopCapture(true, null, !message.cancelAuto).then(sendResponse);
      return true;
    }

    case MSG.CLEAR_TRANSCRIPTS: {
      cancelDelayed();
      overlayFloor = 0;
      if (replay) queuePlayer({token:watcher,phase:'playing'});
      const removed = state.sessionStartTime ? deleteSession(state.sessionStartTime) : Promise.resolve();
      sequence = 0;
      state.transcripts = [];
      state.currentInterim = null;
      if (state.targetTabId && state.overlayVisible) {
        sendToOverlay(state.targetTabId, {
          type: MSG.OVERLAY_SUBTITLE,
          finals: [],
          interim: null,
        });
      }
      removed.then(() => {
        broadcastState();
        sendResponse({ok:true});
      }, err => {historyError(err); sendResponse({ok:false,error:err.message});});
      return true;
    }

    case MSG.TOGGLE_OVERLAY: {
      (async () => {
        const nextVisible =
          typeof message.visible === 'boolean' ? message.visible : !state.overlayVisible;
        state.overlayVisible = nextVisible;
        const settings = await saveSettings({ showOverlay: nextVisible });
        const activeTab = await getActiveTab();
        if (nextVisible) {
          const showTabId = state.isCapturing ? state.targetTabId : null;
          if (showTabId) {
            await syncOverlayFull(showTabId, settings);
          }
        } else {
          await hideOverlayOnTabs([state.targetTabId, activeTab?.id]);
        }
        broadcastState();
        sendResponse({
          ok: true,
          overlayVisible: nextVisible,
          isCapturing: state.isCapturing,
        });
      })();
      return true;
    }

    case MSG.RESET_OVERLAY_POS: {
      (async () => {
        const tabId = state.targetTabId || (await getActiveTab())?.id;
        if (tabId) {
          await ensureOverlayInjected(tabId);
          await sendToOverlay(tabId, { type: MSG.OVERLAY_RESET_POS });
        }
        sendResponse({ ok: true });
      })();
      return true;
    }

    case MSG.PAUSE_TAB_MEDIA: {
      controlTabMedia('pause', message.tabId || null).then(sendResponse);
      return true;
    }

    case 'PLAY_AND_FOLLOW': {
      ready.then(() => {
        if (!watcher || !state.isCapturing || stopping) return {count:0};
        return controlTabMedia('play');
      }).then(sendResponse);
      return true;
    }
    case MSG.RESUME_TAB_MEDIA: {
      controlTabMedia('resume', message.tabId || null).then(sendResponse);
      return true;
    }

    case MSG.UPDATE_SETTINGS: {
      (async () => {
        await ready;
        const patch = content ? {overlayStyle:{locked:!!message.settings?.overlayStyle?.locked}} : message.settings || {};
        const site = origin(state.isCapturing ? state.targetTabUrl : (await getActiveTab())?.url);
        const settings = await saveSettings(patch, site);
        persist = settings.keepHistory && !state.privateTab;
        languages = pair(settings);
        if (delay !== settings.offsetMs) cancelDelayed();
        delay = settings.offsetMs;
        state.overlayVisible = settings.showOverlay !== false;
        const targetTab = sender?.tab?.id || state.targetTabId;
        if (targetTab) {
          await sendToOverlay(targetTab, {
            type: MSG.OVERLAY_STYLE,
            style: settings.overlayStyle,
            displayMode: settings.displayMode,
          });
          if (state.isCapturing) {
            if (state.overlayVisible) {
              await ensureOverlayInjected(targetTab);
              await sendToOverlay(targetTab, {
                type: MSG.OVERLAY_SHOW,
                style: settings.overlayStyle,
                displayMode: settings.displayMode,
              });
              pushLatestSubtitleToOverlay(targetTab);
            } else {
              await hideOverlayOnTabs([targetTab]);
            }
          }
        }
        if (state.isCapturing) {
          broadcastToRuntime({type: MSG.OFFSCREEN_UPDATE_SETTINGS, settings});
          if (patch.captureMode && (settings.captureMode === 'smart') !== !!watcher) {
            await watchPlayer(settings.captureMode === 'smart');
          }
        }
        broadcastState();
        sendResponse(content ? {ok:true} : { ok: true, settings });
      })().catch(err => sendResponse({ok:false, error:err.message}));
      return true;
    }

    case MSG.OFFSCREEN_STATUS: {
      // Restore the session first if the worker slept during a pause.
      ready.then(() => {
        if (state.isCapturing || message.captureStatus === 'error') {
          state.captureStatus = message.captureStatus || state.captureStatus;
          state.statusDetail = message.statusDetail || state.statusDetail;
          updateActionBadge();
          if (message.captureStatus === 'listening') {
            state.lastError = null;
          }
          if (state.targetTabId && state.overlayVisible) {
            sendToOverlay(state.targetTabId, {
              type: MSG.OVERLAY_STATUS,
              captureStatus: state.captureStatus,
              statusDetail: state.statusDetail,
            });
          }
          broadcastState();
        }
      });
      return false;
    }

    case MSG.OFFSCREEN_MODEL_PROGRESS: {
      const p = message.progress;
      if (p) {
        state.activeModelTask = p.phase === 'ready' || p.phase === 'error' ? null : p;
        broadcastToRuntime({
          type: MSG.MODEL_PROGRESS,
          progress: p,
        });
        if (state.targetTabId && state.overlayVisible) {
          if (p.phase === 'downloading' || p.phase === 'loading') {
            const pctStr = typeof p.percent === 'number' ? ` ${p.percent}%` : '';
            sendToOverlay(state.targetTabId, {
              type: MSG.OVERLAY_STATUS,
              captureStatus: 'starting',
              statusDetail: `${p.detail || p.label}${pctStr}`,
            });
          } else if (p.phase === 'ready') {
            sendToOverlay(state.targetTabId, {
              type: MSG.OVERLAY_STATUS,
              captureStatus: state.captureStatus,
              statusDetail: state.statusDetail,
            });
          }
        }
      }
      return false;
    }

    case MSG.OFFSCREEN_AUDIO_LEVEL: {
      broadcastToRuntime({
        type: MSG.AUDIO_LEVEL,
        level: message.level,
      });
      return false;
    }

    case MSG.OFFSCREEN_TRANSCRIPT: {
      ready.then(() => handleOffscreenTranscript(message));
      return false;
    }

    case MSG.OFFSCREEN_TRANSLATION: {
      ready.then(() => handleOffscreenTranslation(message));
      return false;
    }

    case MSG.OFFSCREEN_ERROR: {
      state.lastError = message.error || '语音识别发生未知错误';
      if (message.fatal) {
        stopCapture(false).then(() => {
          state.captureStatus = 'error';
          state.statusDetail = '发生错误已停止';
          state.lastError = message.error;
          broadcastState();
        });
      } else {
        broadcastState();
      }
      return false;
    }

    case MSG.OVERLAY_USER_STOP: {
      stopCapture(true, sender?.tab?.id || null, true).then(sendResponse);
      return true;
    }

    case MSG.OVERLAY_USER_HIDE: {
      (async () => {
        state.overlayVisible = false;
        await saveSettings({ showOverlay: false });
        const activeTab = await getActiveTab();
        await hideOverlayOnTabs([sender?.tab?.id, state.targetTabId, activeTab?.id]);
        broadcastState();
        sendResponse({ ok: true });
      })();
      return true;
    }

    case MSG.OVERLAY_USER_OPEN_PANEL: {
      if (sender?.tab?.windowId !== undefined) {
        chrome.sidePanel.open({ windowId: sender.tab.windowId }).catch(() => {});
      }
      sendResponse({ ok: true });
      return false;
    }

    case MSG.OVERLAY_USER_TOGGLE_DISPLAY_MODE: {
      (async () => {
        const settings = await loadSettings();
        const order = [
          DISPLAY_MODES.BILINGUAL,
          DISPLAY_MODES.ORIGINAL_ONLY,
          DISPLAY_MODES.TRANSLATED_ONLY,
        ];
        const nextMode =
          message.displayMode && order.includes(message.displayMode)
            ? message.displayMode
            : order[(order.indexOf(settings.displayMode) + 1) % order.length];
        const updated = forSite(await saveSettings({ displayMode: nextMode }), origin(state.targetTabUrl));
        if (state.isCapturing) broadcastToRuntime({type: MSG.OFFSCREEN_UPDATE_SETTINGS, settings: updated});
        const targetTab = sender?.tab?.id || state.targetTabId;
        if (targetTab) {
          await sendToOverlay(targetTab, {
            type: MSG.OVERLAY_STYLE,
            style: updated.overlayStyle,
            displayMode: updated.displayMode,
          });
        }
        broadcastState();
        sendResponse({ ok: true, displayMode: nextMode });
      })();
      return true;
    }

    default:
      return false;
  }
});
