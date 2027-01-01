// Loaded in the extension's isolated world before overlay.js.
(() => {
  if (globalThis.tabSubPlayer) return;
  let token, timer, previous = '', selected, pausedByUs, lastKey = '', seek = false;
  const events = ['play', 'playing', 'pause', 'ended', 'seeking', 'seeked', 'loadedmetadata',
    'emptied', 'waiting', 'ratechange', 'volumechange', 'loadstart'];
  function primary() {
    let best = null, score = -Infinity;
    for (const el of document.querySelectorAll('video,audio')) {
      if (el.closest('.ytp-ad-player-overlay, [data-ad-slot], .video-ads, .bpx-player-ad-wrap')) continue;
      const rect = el.getBoundingClientRect();
      const video = el.tagName === 'VIDEO';
      const area = rect.width * rect.height;
      if (video && !area && !el.videoWidth && !el.controls) continue;
      const rank = (video ? Math.min(9, area / 40000) : 1) +
        (el.closest('#movie_player, .bpx-player-container, #bilibili-player') ? 15 : 0) +
        (el === selected ? 2 : 0) + (!el.paused && !el.ended ? 3 : 0) +
        (el.controls ? 1 : 0) - (el.muted || el.volume === 0 ? 5 : 0);
      if (rank > score) { score = rank; best = el; }
    }
    return best;
  }
  const inlineSources = new WeakMap();
  function inlineId(el,src) {
    const old = inlineSources.get(el);
    if (old && old.src === src) return old.id;
    const id = String(++inlineId.counter);
    inlineSources.set(el,{src,id});
    return id;
  }
  inlineId.counter = 0;
  function identity(el) {
    const url = new URL(location.href);
    if (/(^|\.)youtube\.com$/.test(url.hostname)) {
      return url.searchParams.get('v') || url.pathname;
    }
    if (/(^|\.)bilibili\.com$/.test(url.hostname)) {
      return url.pathname + ':' + (url.searchParams.get('p') || '1');
    }
    const src = el.currentSrc || el.src;
    // Avoid retaining signed stream query strings or inline media in history.
    if (!src || src.startsWith('data:')) return url.pathname + '|' + inlineId(el,src);
    try {
      const resource = new URL(src, location.href);
      return url.pathname + '|' + resource.origin + resource.pathname;
    } catch { return url.pathname; }
  }
  function sample() {
    if (!token) return;
    if (!chrome.runtime?.id) return stop();
    const el = primary();
    selected = el;
    const ad = el?.closest('.ad-showing, .ad-interrupting, .bpx-state-ad');
    const phase = !el ? 'waiting' : ad ? 'ad' : el.ended ? 'ended' :
      el.seeking ? 'seeking' : el.paused ? 'paused' : el.readyState < 2 ? 'waiting' : 'playing';
    if (el && !ad && (el.currentSrc || el.src || el.srcObject || el.readyState)) lastKey = identity(el);
    const key = JSON.stringify([phase, lastKey, el?.playbackRate]);
    if (key === previous && !seek) return;
    previous = key;
    const data = {type:'PLAYER_EVENT', token, phase, key:lastKey, seek,
      time:el?.currentTime || 0, rate:el?.playbackRate || 1, title:document.title};
    seek = false;
    chrome.runtime.sendMessage(data).catch(() => { previous = ''; });
  }
  function changed(e) {
    if (e.type === 'seeking' || e.type === 'seeked') {
      if (e.target !== selected && e.target !== primary()) return;
      seek = true;
    }
    if (e.type === 'playing' && e.target === pausedByUs) pausedByUs = null;
    sample();
  }
  function stop() {
    clearInterval(timer);
    for (const name of events) document.removeEventListener(name, changed, true);
    token = selected = pausedByUs = null;
    previous = lastKey = '';
    seek = false;
  }
  function watch(id) {
    stop();
    if (!id) return;
    token = id;
    for (const name of events) document.addEventListener(name, changed, true);
    timer = setInterval(sample, 750); // SPA player replacement and ad class changes.
    sample();
  }
  function control(action) {
    if (action === 'play') {
      const el = primary();
      if (!el || !token) return 0;
      if (!el.paused && !el.ended) return 1;
      // A page can defer play() indefinitely while loading or in a background tab.
      return new Promise(resolve => {
        const timeout = setTimeout(() => resolve(0), 3000);
        const finish = count => { clearTimeout(timeout); resolve(count); };
        el.play().then(() => finish(1), () => finish(0));
      });
    }
    if (action === 'pause') {
      const el = primary();
      if (!el || el.paused || el.ended) return 0;
      pausedByUs = el;
      el.pause();
      return 1;
    }
    const el = pausedByUs;
    pausedByUs = null;
    if (!el?.isConnected || !el.paused || el.ended) return 0;
    el.play().catch(() => {});
    return 1;
  }
  globalThis.tabSubPlayer = {watch, primary, control, stop};
})();
