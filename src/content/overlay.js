(() => {
  const HOST_ID = 'tabsub-floating-subtitle-host';
  const HOST_ATTR = 'data-tabsub-host';


  // Always purge any orphaned/duplicate hosts left from prior extension reloads
  function removeAllOtherHosts(keepEl = null) {
    document.querySelectorAll(`#${HOST_ID}, [${HOST_ATTR}="1"]`).forEach((el) => {
      if (el !== keepEl) {
        try {
          el.remove();
        } catch {}
      }
    });
  }

  if (window.__TABSUB_OVERLAY_INSTANCE__) {
    removeAllOtherHosts(window.__TABSUB_OVERLAY_INSTANCE__.getHostEl());
    return;
  }

  const DEFAULT_STYLE = {
    fontSize: 20,
    translatedFontSize: 22,
    bgOpacity: 0.78,
    maxLines: 2,
    originalColor: '#e2e8f0',
    translatedColor: '#fde047',
    widthPercent: 72,
    locked: false,
  };

  let style = { ...DEFAULT_STYLE };
  let displayMode = 'bilingual'; // bilingual | original | translated
  let visible = false;
  let captureStatus = 'idle';
  let statusDetail = '等待语音输入...';
  let finals = [];
  let interim = null;
  let idleFadeTimer = null;
  let destroyed = false;

  // Normalized position: centerX ratio [0..1], bottomOffset px from bottom
  let pos = { centerXRatio: 0.5, bottomPx: 44 };

  let hostEl = null;
  let shadowRoot = null;
  let containerEl = null;
  let toolbarEl = null;
  let unlockBadgeEl = null;
  let statusDotEl = null;
  let statusLabelEl = null;
  let modeBtnEl = null;
  let lockBtnEl = null;
  let linesEl = null;

  function isContextAlive() {
    try {
      return Boolean(chrome?.runtime?.id);
    } catch {
      return false;
    }
  }

  function destroySelf() {
    if (destroyed) return;
    destroyed = true;
    globalThis.tabSubPlayer?.stop();
    visible = false;
    clearTimeout(idleFadeTimer);
    document.removeEventListener('fullscreenchange', handleFullscreenChange);
    document.removeEventListener('webkitfullscreenchange', handleFullscreenChange);
    window.removeEventListener('resize', handleResize);
    if (hostEl) {
      try {
        hostEl.remove();
      } catch {}
      hostEl = null;
    }
    delete window.__TABSUB_OVERLAY_INSTANCE__;
  }

  function safeSendMessage(payload) {
    if (!isContextAlive()) {
      destroySelf();
      return false;
    }
    try {
      const p = chrome.runtime.sendMessage(payload);
      if (p && typeof p.catch === 'function') {
        p.catch(() => {
          if (!isContextAlive()) destroySelf();
        });
      }
      return true;
    } catch {
      destroySelf();
      return false;
    }
  }

  async function loadSavedPosition() {
    if (!isContextAlive()) return;
    try {
      const res = await chrome.runtime.sendMessage({ type: "GET_POSITION" });
      if (res?.position) {
        pos = { ...pos, ...res?.position };
      }
    } catch {
      // Ignore storage error
    }
  }

  function savePosition() {
    if (!isContextAlive()) return;
    try {
      chrome.runtime.sendMessage({ type: "SAVE_POSITION", position: pos }).catch(() => {});
    } catch {
      // Ignore
    }
  }

  function getMountTarget() {
    return (
      document.fullscreenElement ||
      document.webkitFullscreenElement ||
      document.documentElement ||
      document.body
    );
  }

  function ensureMounted() {
    if (!isContextAlive()) {
      destroySelf();
      return false;
    }
    if (!hostEl) {
      createOverlayDom();
    }
    removeAllOtherHosts(hostEl);
    const target = getMountTarget();
    if (target && hostEl.parentNode !== target) {
      target.appendChild(hostEl);
    }
    return true;
  }

  function bindToolbarButton(btn, handler) {
    // Stop host page players (e.g. Bilibili / YouTube) from intercepting mouse/pointer events
    const swallow = (e) => {
      e.stopPropagation();
    };
    btn.addEventListener('pointerdown', swallow);
    btn.addEventListener('mousedown', swallow);
    btn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (!isContextAlive()) {
        destroySelf();
        return;
      }
      handler(e);
    });
  }

  function createOverlayDom() {
    // Clean up any stale hosts from previous extension reloads first
    removeAllOtherHosts(null);

    hostEl = document.createElement('div');
    hostEl.id = HOST_ID;
    hostEl.setAttribute(HOST_ATTR, '1');
    // Zero-size fixed anchor so host never intercepts clicks anywhere on the page
    hostEl.style.cssText =
      'position: fixed !important; top: 0 !important; left: 0 !important; width: 0 !important; height: 0 !important; overflow: visible !important; z-index: 2147483647 !important; pointer-events: none !important; margin: 0 !important; padding: 0 !important; border: 0 !important;';

    shadowRoot = hostEl.attachShadow({ mode: 'open' });

    const sheet = document.createElement('style');
    sheet.textContent = `
      * {
        box-sizing: border-box;
        font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif;
      }
      .ts-root {
        position: fixed;
        left: 50%;
        bottom: 44px;
        transform: translateX(-50%);
        width: min(72vw, 960px);
        max-width: 94vw;
        pointer-events: auto;
        user-select: none;
        display: none;
        flex-direction: column;
        align-items: center;
        transition: opacity 0.28s ease;
      }
      .ts-root.is-visible.is-inactive, .ts-root.is-paused.is-empty { display:none; }
      .ts-root.is-visible {
        display: flex;
      }
      .ts-root.is-dimmed .ts-card {
        opacity: 0.72;
      }
      .ts-root.is-locked {
        pointer-events: none;
      }
      .ts-root.is-dragging {
        cursor: grabbing !important;
        transition: none;
      }

      .ts-toolbar {
        display: flex;
        align-items: center;
        gap: 6px;
        padding: 4px 10px;
        margin-bottom: 6px;
        border-radius: 999px;
        background: rgba(15, 23, 42, 0.92);
        border: 1px solid rgba(148, 163, 184, 0.28);
        backdrop-filter: blur(10px);
        -webkit-backdrop-filter: blur(10px);
        color: #e2e8f0;
        font-size: 12px;
        line-height: 1;
        box-shadow: 0 6px 20px rgba(0, 0, 0, 0.4);
        opacity: 0;
        transform: translateY(4px);
        transition: opacity 0.18s ease, transform 0.18s ease;
        cursor: grab;
        pointer-events: auto;
      }
      .ts-root:hover .ts-toolbar,
      .ts-root.is-dragging .ts-toolbar,
      .ts-root.is-empty .ts-toolbar {
        opacity: 1;
        transform: translateY(0);
      }
      .ts-root.is-locked .ts-toolbar {
        display: none;
      }

      .ts-unlock-badge {
        display: none;
        pointer-events: auto;
        align-self: flex-end;
        margin-bottom: 4px;
        padding: 3px 9px;
        border-radius: 999px;
        border: 1px solid rgba(255, 255, 255, 0.22);
        background: rgba(15, 23, 42, 0.65);
        color: #cbd5e1;
        font-size: 11px;
        cursor: pointer;
        opacity: 0.45;
        transition: opacity 0.18s ease, background 0.18s ease;
      }
      .ts-unlock-badge:hover {
        opacity: 1;
        background: rgba(15, 23, 42, 0.95);
        color: #fff;
      }
      .ts-root.is-locked .ts-unlock-badge {
        display: inline-flex;
        align-items: center;
        gap: 4px;
      }

      .ts-dot {
        width: 8px;
        height: 8px;
        border-radius: 50%;
        background: #22c55e;
        flex-shrink: 0;
        box-shadow: 0 0 8px rgba(34, 197, 94, 0.7);
      }
      .ts-dot.is-starting,
      .ts-dot.is-reconnecting {
        background: #f59e0b;
        box-shadow: 0 0 8px rgba(245, 158, 11, 0.7);
      }
      .ts-dot.is-error {
        background: #ef4444;
        box-shadow: 0 0 8px rgba(239, 68, 68, 0.7);
      }
      .ts-dot.is-listening {
        animation: ts-pulse 1.8s infinite;
      }
      @keyframes ts-pulse {
        0%, 100% { transform: scale(1); opacity: 1; }
        50% { transform: scale(1.28); opacity: 0.65; }
      }

      .ts-status {
        max-width: 240px;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
        color: #cbd5e1;
        margin-right: 4px;
      }

      .ts-sep {
        width: 1px;
        height: 12px;
        background: rgba(148, 163, 184, 0.25);
        margin: 0 2px;
      }

      .ts-btn {
        border: none;
        background: transparent;
        color: #e2e8f0;
        font-size: 11.5px;
        padding: 4px 7px;
        border-radius: 6px;
        cursor: pointer;
        pointer-events: auto;
        display: inline-flex;
        align-items: center;
        gap: 3px;
        transition: background 0.15s ease, color 0.15s ease;
        white-space: nowrap;
      }
      .ts-btn:hover {
        background: rgba(255, 255, 255, 0.16);
        color: #ffffff;
      }
      .ts-btn.is-danger:hover {
        background: rgba(239, 68, 68, 0.32);
        color: #fecaca;
      }

      .ts-card {
        width: 100%;
        padding: 12px 20px;
        border-radius: 14px;
        background: rgba(10, 14, 23, 0.78);
        border: 1px solid rgba(255, 255, 255, 0.12);
        backdrop-filter: blur(8px);
        -webkit-backdrop-filter: blur(8px);
        box-shadow: 0 10px 34px rgba(0, 0, 0, 0.45);
        text-align: center;
        cursor: grab;
        transition: opacity 0.25s ease, background 0.2s ease;
      }
      .ts-root.is-locked .ts-card {
        cursor: default;
        border-color: rgba(255, 255, 255, 0.06);
      }

      .ts-lines {
        display: flex;
        flex-direction: column;
        gap: 8px;
      }

      .ts-block {
        display: flex;
        flex-direction: column;
        gap: 3px;
      }
      .ts-block.is-interim {
        opacity: 0.88;
      }

      .ts-orig {
        font-size: 20px;
        line-height: 1.42;
        font-weight: 500;
        color: #e2e8f0;
        text-shadow: 0 1px 3px rgba(0, 0, 0, 0.9), 0 0 10px rgba(0, 0, 0, 0.55);
        word-break: break-word;
      }
      .ts-block.is-interim .ts-orig {
        font-style: italic;
      }

      .ts-trans {
        font-size: 22px;
        line-height: 1.42;
        font-weight: 600;
        color: #fde047;
        text-shadow: 0 1px 4px rgba(0, 0, 0, 0.95), 0 0 12px rgba(0, 0, 0, 0.6);
        word-break: break-word;
      }
      .ts-block.is-interim .ts-trans {
        opacity: 0.9;
      }

      .ts-placeholder {
        font-size: 14px;
        color: #94a3b8;
        padding: 2px 0;
        letter-spacing: 0.2px;
      }
    `;

    containerEl = document.createElement('div');
    containerEl.className = 'ts-root is-empty';

    unlockBadgeEl = document.createElement('button');
    unlockBadgeEl.type = 'button';
    unlockBadgeEl.className = 'ts-unlock-badge';
    unlockBadgeEl.title = '点击解锁字幕条拖拽与工具栏';
    unlockBadgeEl.textContent = '🔒 点击解锁字幕';
    bindToolbarButton(unlockBadgeEl, () => {
      style.locked = false;
      applyStyle();
      safeSendMessage({
        type: 'UPDATE_SETTINGS',
        settings: { overlayStyle: { locked: false } },
      });
    });

    toolbarEl = document.createElement('div');
    toolbarEl.className = 'ts-toolbar';
    toolbarEl.title = '拖动可移动字幕条，双击重置位置';

    statusDotEl = document.createElement('span');
    containerEl.classList.toggle('is-inactive', ['waiting','ended','ad','seeking'].includes(captureStatus));
    statusDotEl.className = 'ts-dot';

    statusLabelEl = document.createElement('span');
    statusLabelEl.className = 'ts-status';
    statusLabelEl.textContent = 'TabSub 实时字幕';

    const sep1 = document.createElement('span');
    sep1.className = 'ts-sep';

    modeBtnEl = document.createElement('button');
    modeBtnEl.type = 'button';
    modeBtnEl.className = 'ts-btn';
    modeBtnEl.title = '切换双语 / 仅原文 / 仅译文';
    bindToolbarButton(modeBtnEl, () => {
      const order = ['bilingual', 'original', 'translated'];
      const next = order[(order.indexOf(displayMode) + 1) % order.length];
      displayMode = next;
      applyStyle();
      safeSendMessage({
        type: 'OVERLAY_USER_TOGGLE_DISPLAY_MODE',
        displayMode: next,
      });
    });

    lockBtnEl = document.createElement('button');
    lockBtnEl.type = 'button';
    lockBtnEl.className = 'ts-btn';
    lockBtnEl.title = '锁定鼠标穿透（不遮挡视频点击）';
    lockBtnEl.textContent = '🔓 穿透';
    bindToolbarButton(lockBtnEl, () => {
      style.locked = true;
      applyStyle();
      safeSendMessage({
        type: 'UPDATE_SETTINGS',
        settings: { overlayStyle: { locked: true } },
      });
    });

    const resetBtn = document.createElement('button');
    resetBtn.type = 'button';
    resetBtn.className = 'ts-btn';
    resetBtn.title = '恢复字幕条到底部居中位置';
    resetBtn.textContent = '↺ 居中';
    bindToolbarButton(resetBtn, () => {
      resetPosition();
    });

    const hideBtn = document.createElement('button');
    hideBtn.type = 'button';
    hideBtn.className = 'ts-btn';
    hideBtn.title = '隐藏悬浮字幕（侧边栏继续记录）';
    hideBtn.textContent = '隐藏';
    bindToolbarButton(hideBtn, () => {
      // Hide immediately locally so UI responds with zero delay
      hideOverlay();
      safeSendMessage({ type: 'OVERLAY_USER_HIDE' });
    });

    const stopBtn = document.createElement('button');
    stopBtn.type = 'button';
    stopBtn.className = 'ts-btn is-danger';
    stopBtn.title = '停止字幕捕获，智能跟随模式下同时暂停播放';
    stopBtn.textContent = '■ 停止';
    bindToolbarButton(stopBtn, () => {
      hideOverlay();
      safeSendMessage({ type: 'OVERLAY_USER_STOP' });
    });

    toolbarEl.append(statusDotEl, statusLabelEl, sep1, modeBtnEl, lockBtnEl, resetBtn, hideBtn, stopBtn);

    const cardEl = document.createElement('div');
    cardEl.className = 'ts-card';
    cardEl.title = '按住拖动字幕位置，双击回到底部居中';

    linesEl = document.createElement('div');
    linesEl.className = 'ts-lines';
    cardEl.appendChild(linesEl);

    containerEl.append(unlockBadgeEl, toolbarEl, cardEl);
    shadowRoot.append(sheet, containerEl);

    setupDragging(toolbarEl);
    setupDragging(cardEl);

    const resetOnDblClick = (e) => {
      if (e.target.closest('button')) return;
      e.stopPropagation();
      resetPosition();
    };
    toolbarEl.addEventListener('dblclick', resetOnDblClick);
    cardEl.addEventListener('dblclick', resetOnDblClick);

    applyStyle();
    applyPosition();
    renderSubtitles();
  }

  function setupDragging(handleEl) {
    let dragging = false;
    let startX = 0;
    let startY = 0;
    let startLeftPx = 0;
    let startBottomPx = 0;

    handleEl.addEventListener('pointerdown', (e) => {
      if (!isContextAlive()) {
        destroySelf();
        return;
      }
      if (style.locked) return;
      if (e.button !== 0) return;
      if (e.target.closest('button')) return;

      dragging = true;
      containerEl.classList.add('is-dragging');
      try {
        handleEl.setPointerCapture(e.pointerId);
      } catch {}

      const rect = containerEl.getBoundingClientRect();
      startX = e.clientX;
      startY = e.clientY;
      startLeftPx = rect.left + rect.width / 2;
      startBottomPx = window.innerHeight - rect.bottom;
      e.preventDefault();
      e.stopPropagation();
    });

    handleEl.addEventListener('pointermove', (e) => {
      if (!dragging) return;
      const dx = e.clientX - startX;
      const dy = e.clientY - startY;

      const rect = containerEl.getBoundingClientRect();
      const halfW = rect.width / 2;
      const minCenterX = Math.min(window.innerWidth / 2, halfW + 12);
      const maxCenterX = Math.max(window.innerWidth / 2, window.innerWidth - halfW - 12);

      const nextCenterX = Math.max(minCenterX, Math.min(maxCenterX, startLeftPx + dx));
      const nextBottom = Math.max(
        12,
        Math.min(window.innerHeight - rect.height - 12, startBottomPx - dy)
      );

      pos.centerXRatio = nextCenterX / Math.max(1, window.innerWidth);
      pos.bottomPx = Math.round(nextBottom);
      applyPosition();
    });

    const endDrag = (e) => {
      if (!dragging) return;
      dragging = false;
      containerEl.classList.remove('is-dragging');
      try {
        handleEl.releasePointerCapture(e.pointerId);
      } catch {}
      savePosition();
    };

    handleEl.addEventListener('pointerup', endDrag);
    handleEl.addEventListener('pointercancel', endDrag);
  }

  function applyPosition() {
    if (!containerEl) return;
    const clampedRatio = Math.max(0.12, Math.min(0.88, pos.centerXRatio ?? 0.5));
    const maxBottom = Math.max(24, window.innerHeight - 100);
    const clampedBottom = Math.max(12, Math.min(maxBottom, pos.bottomPx ?? 44));
    containerEl.style.left = `${(clampedRatio * 100).toFixed(2)}%`;
    containerEl.style.bottom = `${clampedBottom}px`;
  }

  function resetPosition() {
    pos = { centerXRatio: 0.5, bottomPx: 44 };
    applyPosition();
    savePosition();
  }

  function getDisplayModeLabel(mode) {
    if (mode === 'original') return '仅原文';
    if (mode === 'translated') return '仅译文';
    return '双语';
  }

  function applyStyle() {
    if (!containerEl) return;
    const card = shadowRoot.querySelector('.ts-card');
    const widthPct = Math.max(35, Math.min(94, Number(style.widthPercent) || 72));
    const opacity = Math.max(0.15, Math.min(1, Number(style.bgOpacity) ?? 0.78));

    containerEl.style.width = `min(${widthPct}vw, 1080px)`;
    containerEl.classList.toggle('is-locked', Boolean(style.locked));

    if (card) {
      card.style.background = `rgba(10, 14, 23, ${opacity.toFixed(2)})`;
    }

    if (modeBtnEl) {
      modeBtnEl.textContent = `字幕: ${getDisplayModeLabel(displayMode)}`;
    }

    renderSubtitles();
  }

  function renderStatus() {
    if (!statusDotEl || !statusLabelEl) return;
    containerEl.classList.toggle('is-inactive', ['waiting','ended','ad','seeking'].includes(captureStatus));
    containerEl.classList.toggle('is-paused', captureStatus === 'paused');
    bumpActivityTimer();
    statusDotEl.className = `ts-dot is-${captureStatus || 'idle'}`;
    statusLabelEl.textContent = statusDetail || 'TabSub 实时字幕';
  }

  function bumpActivityTimer() {
    if (!containerEl) return;
    containerEl.classList.remove('is-dimmed');
    clearTimeout(idleFadeTimer);
    if (captureStatus === 'paused') return;
    idleFadeTimer = setTimeout(() => {
      if (containerEl) containerEl.classList.add('is-dimmed');
    }, 15000);
  }

  function renderSubtitles() {
    if (!linesEl || !containerEl) return;
    linesEl.textContent = '';

    const maxLines = Math.max(1, Math.min(4, Number(style.maxLines) || 2));
    const blocks = [];

    if (interim && (interim.original || interim.translated)) {
      const keepFinals = Math.max(0, maxLines - 1);
      if (keepFinals > 0 && finals.length > 0) {
        blocks.push(...finals.slice(-keepFinals).map((f) => ({ ...f, isInterim: false })));
      }
      blocks.push({ ...interim, isInterim: true });
    } else if (finals.length > 0) {
      blocks.push(...finals.slice(-maxLines).map((f) => ({ ...f, isInterim: false })));
    }

    containerEl.classList.toggle('is-empty', blocks.length === 0);

    if (blocks.length === 0) {
      const ph = document.createElement('div');
      ph.className = 'ts-placeholder';
      ph.textContent =
        ['error','paused','waiting','ended','seeking','ad','replay'].includes(captureStatus)
          ? statusDetail || '识别出现错误，请在侧边栏查看'
          : '正在监听当前标签页音频，检测到语音后将自动显示字幕...';
      linesEl.appendChild(ph);
      return;
    }

    const origSize = Math.max(12, Math.min(40, Number(style.fontSize) || 20));
    const transSize = Math.max(12, Math.min(44, Number(style.translatedFontSize) || 22));
    const origColor = style.originalColor || '#e2e8f0';
    const transColor = style.translatedColor || '#fde047';

    for (const item of blocks) {
      const blockEl = document.createElement('div');
      blockEl.className = item.isInterim ? 'ts-block is-interim' : 'ts-block';

      const showOrig =
        displayMode === 'bilingual' ||
        displayMode === 'original' ||
        (displayMode === 'translated' && !item.translated);
      const showTrans =
        (displayMode === 'bilingual' || displayMode === 'translated') && Boolean(item.translated);

      if (showOrig && item.original) {
        const origEl = document.createElement('div');
        origEl.className = 'ts-orig';
        origEl.style.fontSize = `${origSize}px`;
        origEl.style.color =
          displayMode === 'translated' && !item.translated ? '#94a3b8' : origColor;
        origEl.textContent = item.original;
        blockEl.appendChild(origEl);
      }

      if (showTrans && item.translated) {
        const transEl = document.createElement('div');
        transEl.className = 'ts-trans';
        transEl.style.fontSize = `${transSize}px`;
        transEl.style.color = transColor;
        transEl.textContent = item.translated;
        blockEl.appendChild(transEl);
      }

      linesEl.appendChild(blockEl);
    }
  }

  function showOverlay() {
    if (!ensureMounted()) return;
    visible = true;
    containerEl.classList.add('is-visible');
    applyStyle();
    applyPosition();
    renderStatus();
    renderSubtitles();
  }

  function hideOverlay() {
    visible = false;
    removeAllOtherHosts(hostEl);
    if (containerEl) {
      containerEl.classList.remove('is-visible');
    }
  }

  function handleFullscreenChange() {
    if (!isContextAlive()) {
      destroySelf();
      return;
    }
    if (visible && hostEl) {
      ensureMounted();
      applyPosition();
    }
  }

  function handleResize() {
    if (visible) applyPosition();
  }

  // Immediately clear any leftover zombie hosts from earlier extension reloads
  removeAllOtherHosts(null);

  document.addEventListener('fullscreenchange', handleFullscreenChange);
  document.addEventListener('webkitfullscreenchange', handleFullscreenChange);
  window.addEventListener('resize', handleResize);

  loadSavedPosition().then(() => {
    if (visible) applyPosition();
  });

  window.__TABSUB_OVERLAY_INSTANCE__ = {
    getHostEl: () => hostEl,
    destroy: destroySelf,
  };

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (!message || !message.type) return false;
    if (!isContextAlive()) {
      destroySelf();
      return false;
    }

    switch (message.type) {
      case 'WATCH_PLAYER':
        globalThis.tabSubPlayer.watch(message.token);
        sendResponse({ok:true});
        return false;
      case 'PLAYER_CONTROL':
        Promise.resolve(globalThis.tabSubPlayer.control(message.action))
          .then(count => sendResponse({ok:true,count}));
        return true;
      case 'MEDIA_TIME':
      case 'MEDIA_SEEK': {
        const player = globalThis.tabSubPlayer.primary();
        const media = Number.isFinite(player?.duration) && player.duration > 0 ? player : null;
        if (!media) { sendResponse({ok:false}); return false; }
        if (message.type === 'MEDIA_SEEK' && Number.isFinite(message.time)) {
          media.currentTime = Math.min(media.duration, Math.max(0, message.time));
        }
        sendResponse({ok:true,time:media.currentTime,rate:media.playbackRate});
        return false;
      }
      case 'OVERLAY_PING':
        removeAllOtherHosts(hostEl);
        sendResponse({ ok: true });
        return false;

      case 'OVERLAY_SHOW':
        if (message.style) style = { ...style, ...message.style };
        if (message.displayMode) displayMode = message.displayMode;
        showOverlay();
        sendResponse({ ok: true });
        return false;

      case 'OVERLAY_HIDE':
        hideOverlay();
        sendResponse({ ok: true });
        return false;

      case 'OVERLAY_STYLE':
        if (message.style) style = { ...style, ...message.style };
        if (message.displayMode) displayMode = message.displayMode;
        if (hostEl) applyStyle();
        sendResponse({ ok: true });
        return false;

      case 'OVERLAY_STATUS':
        captureStatus = message.captureStatus || captureStatus;
        statusDetail = message.statusDetail || statusDetail;
        if (hostEl) {
          renderStatus();
          if (finals.length === 0 && !interim) renderSubtitles();
        }
        sendResponse({ ok: true });
        return false;

      case 'OVERLAY_SUBTITLE':
        finals = Array.isArray(message.finals) ? message.finals : [];
        interim = message.interim || null;
        if (hostEl) {
          bumpActivityTimer();
          renderSubtitles();
        }
        sendResponse({ ok: true });
        return false;

      case 'OVERLAY_RESET_POS':
        resetPosition();
        sendResponse({ ok: true });
        return false;

      default:
        return false;
    }
  });
})();
