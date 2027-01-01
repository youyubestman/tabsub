import {isPlaybackSuspended, MSG, ASR_ENGINES, TRANSLATOR_ENGINES, DISPLAY_MODES} from '../shared/constants.js';
const $ = id => document.getElementById(id);

export async function toggleCapture({
  getState, getSettings, hideAlert, showAlert, flush, modelManager,
  getEffectiveBuiltinAsrLang, getEffectiveTranslatorPair
}) {
  const btn = $('btn-toggle-capture');
  if (getState().isCapturing) {
    btn.disabled = true;
    try {
      if (isPlaybackSuspended(getState().captureStatus)) {
        const result = await chrome.runtime.sendMessage({type: 'PLAY_AND_FOLLOW'});
        if (!result?.count) showAlert('请在原网页播放音视频，字幕会自动跟随。');
      } else {
        await chrome.runtime.sendMessage({type: MSG.STOP_CAPTURE});
      }
    } finally {
      btn.disabled = false;
    }
    return;
  }

  hideAlert();
  btn.disabled = true;

  try {
    const [activeTab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    if (!activeTab?.id) throw Error("未找到可播放的标签页");
    await flush();
    const settings = getSettings();
    const asrLang = getEffectiveBuiltinAsrLang();
    const asrAvail = modelManager.getAsrStatus(asrLang);
    const { src, tgt } = getEffectiveTranslatorPair();
    const transAvail = modelManager.getTranslatorStatus(src, tgt);

    const needsAsrDl =
      settings.asrEngine === ASR_ENGINES.CHROME_BUILTIN &&
      settings.chromeAsrProcessLocally &&
      asrAvail === 'downloadable';
    const needsTransDl =
      settings.translatorEngine === TRANSLATOR_ENGINES.CHROME_BUILTIN &&
      settings.displayMode !== DISPLAY_MODES.ORIGINAL_ONLY &&
      transAvail === 'downloadable';

    // Start both downloads immediately inside this user click gesture if needed
    if (needsAsrDl || needsTransDl) {
      $('capture-btn-label').textContent = '正在下载本地模型（见上方进度）...';
      const asrPromise = needsAsrDl
        ? modelManager.installAsrPack(asrLang, settings)
        : Promise.resolve(true);
      const transPromise = needsTransDl
        ? modelManager.installTranslatorModel(src, tgt, settings)
        : Promise.resolve(true);

      const [asrOk, transOk] = await Promise.all([asrPromise, transPromise]);
      if (!asrOk || !transOk) {
        return;
      }
    }

    $('capture-btn-label').textContent = '正在加载模型并启动...';
    const resp = await chrome.runtime.sendMessage({
      type: MSG.START_CAPTURE,
      tabId: activeTab?.id || null,
    });

    if (resp && resp.ok === false) {
      showAlert(resp.error || '启动失败');
    }
  } catch (err) {
    showAlert(err?.message || String(err));
  } finally {
    btn.disabled = false;
    renderCapture(getState());
  }
}

export function renderCapture(bgState) {
  const btn = $('btn-toggle-capture');
  const icon = $('capture-btn-icon');
  const label = $('capture-btn-label');
  const badge = $('status-badge');
  const detail = $('status-detail');

  const smart = $('capture-mode').value === 'smart';
  const paused = bgState.isCapturing && isPlaybackSuspended(bgState.captureStatus);
  $('btn-cancel-auto').hidden = !paused;
  btn.title = paused || (smart && !bgState.isCapturing) ? '播放当前音视频并开始跟随'
    : smart && bgState.isCapturing ? '暂停当前音视频并停止跟随' : '';
  if (bgState.isCapturing && !paused) {
    btn.classList.add('is-stop');
    icon.textContent = '■';
    label.textContent = smart ? '停止跟随' : '停止字幕捕获';
  } else {
    btn.classList.remove('is-stop');
    icon.textContent = '▶';
    label.textContent = smart ? '开始跟随' : '开始捕获当前标签页';
    updateAudioMeter(0);
  }

  const statusTextMap = {
    replay:'回放中',
    stopping: '收尾中',
    idle: '未开始',
    starting: '启动中',
    listening: '识别中',
    reconnecting: '重连中',
    error: '异常',
  };
  const status = paused ? 'idle' : bgState.captureStatus || 'idle';
  badge.className = 'status-badge is-' + status;
  badge.textContent = statusTextMap[status] || '未开始';

  if (paused) {
    detail.textContent = '播放时自动跟随';
  } else if (bgState.isCapturing && bgState.targetTabTitle) {
    detail.textContent = `${bgState.statusDetail || ''} · ${bgState.targetTabTitle}`;
  } else {
    detail.textContent =
      bgState.statusDetail && bgState.statusDetail !== '未开始'
        ? bgState.statusDetail
        : smart ? '启动一次后随播放启停识别，暂停时仍保留标签页音频连接' : '持续监听标签页，按 Alt+Shift+S 启停';
  }

  $('toggle-overlay').checked = Boolean(bgState.overlayVisible);
}

export function renderDisplayModeButtons(mode) {
  const buttons = $('display-mode-group').querySelectorAll('.seg-btn');
  for (const b of buttons) {
    b.classList.toggle('is-active', b.dataset.mode === mode);
  }
}

export function updateAudioMeter(level) {
  const bars = document.querySelectorAll('.meter-bar');
  const multipliers = [0.6, 0.9, 1.0, 0.85, 0.55];
  bars.forEach((bar, idx) => {
    const val = Math.min(1, level * multipliers[idx] * (0.85 + Math.random() * 0.3));
    const h = Math.max(4, Math.round(val * 22));
    bar.style.height = `${h}px`;
    bar.style.background = level > 0.72 ? '#f59e0b' : level > 0.08 ? '#38bdf8' : '#334155';
  });
}

