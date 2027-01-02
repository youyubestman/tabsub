import { DEFAULT_SETTINGS } from './constants.js';

const STORAGE_KEY = 'tabsub_settings_v1';
const CUSTOM_MODELS_KEY = 'tabsub_custom_models_v1';

export async function loadCustomModels() {
  const result = await chrome.storage.local.get(CUSTOM_MODELS_KEY);
  const raw = result[CUSTOM_MODELS_KEY] || {};
  return {
    asrLangs: Array.isArray(raw.asrLangs) ? raw.asrLangs : [],
    transPairs: Array.isArray(raw.transPairs) ? raw.transPairs : [],
  };
}

export async function saveCustomModels(next) {
  const safe = {
    asrLangs: Array.isArray(next?.asrLangs) ? next.asrLangs : [],
    transPairs: Array.isArray(next?.transPairs) ? next.transPairs : [],
  };
  await chrome.storage.local.set({ [CUSTOM_MODELS_KEY]: safe });
  return safe;
}

export function mergeSettings(saved) {
  if (!saved || typeof saved !== 'object') {
    return structuredClone(DEFAULT_SETTINGS);
  }
  const merged = {
    ...DEFAULT_SETTINGS,
    ...saved,
    overlayStyle: {
      ...DEFAULT_SETTINGS.overlayStyle,
      ...(saved.overlayStyle || {}),
    },
  };
  // Old builds saved the previous provider's defaults even for unused engines.
  // Keep any old secret scoped to its original vault entry, never auto-forward it.
  delete merged.glossary;
  delete merged.pricePerMillion;
  const mode = saved.qwenMode === 'dual' ? 'fast' : saved.qwenMode;
  const validMode = ['fast','precise','live'].includes(mode);
  merged.qwenMode = validMode ? mode : DEFAULT_SETTINGS.qwenMode;
  if (['deepgram','whisper-api'].includes(saved.asrEngine) ||
      (saved.asrEngine === 'qwen-asr' && !validMode)) {
    merged.asrEngine = DEFAULT_SETTINGS.asrEngine;
    merged.chromeAsrProcessLocally = true;
    if (merged.sourceLang === 'auto') merged.sourceLang = DEFAULT_SETTINGS.sourceLang;
  }
  if (merged.openaiRealtimeModel === 'whisper-1') {
    merged.openaiRealtimeModel = DEFAULT_SETTINGS.openaiRealtimeModel;
    if (saved.asrEngine === 'openai-realtime') {
      merged.asrEngine = DEFAULT_SETTINGS.asrEngine;
      merged.chromeAsrProcessLocally = true;
      if (merged.sourceLang === 'auto') merged.sourceLang = DEFAULT_SETTINGS.sourceLang;
    }
  }
  for (const key of Object.keys(merged)) if (key.startsWith('whisper')) delete merged[key];
  for (const field of ['deepgramApiKey','deepgramModel','qwenBaseUrl','qwenApiKey','qwenModel']) delete merged[field];
  for (const service of ['qwen4','qwenTranslate','qwenAnalyze']) {
    const base = service + 'BaseUrl';
    const previous = saved[base];
    if (!previous || /^https:\/\/([a-z0-9-]+\.)+aliyuncs\.com(\/|$)/i.test(previous)) {
      const singapore = /dashscope-intl\.|ap-southeast-1\./.test(previous || '');
      merged[base] = DEFAULT_SETTINGS[base].replace('cn-beijing', singapore ? 'ap-southeast-1' : 'cn-beijing');
      merged[service + 'ApiKey'] = '';
    }
  }
  return merged;
}

export async function loadSettings() {
  const result = await chrome.storage.local.get(STORAGE_KEY);
  const settings = mergeSettings(result[STORAGE_KEY]);
  for (const service of services) {
    const base = service + 'BaseUrl';
    try { settings[base] = endpoint(settings[base] || DEFAULT_SETTINGS[base]); }
    catch { settings[service + 'ApiKey'] = ''; }
  }
  return settings;
}

const services = ['openaiRealtime', 'qwenTranslate', 'qwenAnalyze', 'qwen4', 'translate', 'analyze'];

export function isLocalUrl(value) {
  try {
    const url = new URL(value);
    return ['localhost','127.0.0.1','[::1]','0.0.0.0'].includes(url.hostname);
  } catch { return false; }
}

export function endpoint(value) {
  const url = new URL(value);
  if (url.username || url.password || url.search || url.hash ||
      !(url.protocol === 'https:' || (url.protocol === 'http:' &&
        ['localhost', '127.0.0.1', '[::1]', '0.0.0.0'].includes(url.hostname)))) {
    throw Error('请使用 HTTPS 或本机 HTTP 地址，不含凭据、查询参数和片段');
  }
  return url.href.replace(/\/+$/, '');
}

let writes = Promise.resolve();
export function saveSettings(patch, site = '') {
  const task = writes.then(() => commit(patch, site));
  writes = task.catch(() => {});
  return task;
}

export function forSite(settings, site) {
  const mode = settings.siteModes[site] || settings.captureMode;
  settings = {...settings, captureMode:mode};
  const local = settings.rememberSite && settings.siteStyles[site];
  return local ? { ...settings, overlayStyle: { ...settings.overlayStyle, ...local } } : settings;
}

async function commit(partialOrFull, site) {
  const current = await loadSettings();
  const next = mergeSettings({
    ...current,
    ...partialOrFull,
    overlayStyle: {
      ...current.overlayStyle,
      ...(partialOrFull.overlayStyle || {}),
    },
  });
  if (site && partialOrFull.captureMode) {
    next.siteModes = {...current.siteModes, [site]:partialOrFull.captureMode};
    next.captureMode = current.captureMode;
  }
  delete next.keyTargets;
  const vault = (await chrome.storage.local.get('providerKeys')).providerKeys || {};
  delete vault.qwen;
  delete vault.whisper;
  for (const service of services) {
    const base = service + 'BaseUrl', key = service + 'ApiKey';
    if (!(base in partialOrFull || key in partialOrFull)) continue;
    const url = endpoint(next[base] || DEFAULT_SETTINGS[base]);
    let previous;
    try { previous = endpoint(current[base] || DEFAULT_SETTINGS[base]); } catch {}
    const keys = vault[service] ||= {};
    if (previous && current[key]) keys[previous] = current[key];
    next[base] = url;
    if (key in partialOrFull) {
      const target = partialOrFull.keyTargets?.[service];
      if (target && endpoint(target) !== url) throw Error('接口地址已在其他窗口改变，请重新打开设置后再填写密钥');
      if (next[key]) keys[url] = next[key];
      else delete keys[url];
    } else next[key] = keys[url] || '';
  }
  if (next.rememberSite && site && partialOrFull.overlayStyle) {
    next.siteStyles = { ...current.siteStyles, [site]: {
      ...forSite(current, site).overlayStyle, ...partialOrFull.overlayStyle,
    }};
    next.overlayStyle = current.overlayStyle;
  }
  await chrome.storage.local.set({ [STORAGE_KEY]: next, providerKeys: vault });
  return forSite(next, site);
}

export function onSettingsChanged(callback) {
  const listener = (changes, areaName) => {
    if (areaName === 'local' && changes[STORAGE_KEY]) {
      callback(mergeSettings(changes[STORAGE_KEY].newValue));
    }
  };
  chrome.storage.onChanged.addListener(listener);
  return () => chrome.storage.onChanged.removeListener(listener);
}
