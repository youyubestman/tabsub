export const MSG = {
  // Sidepanel / Commands -> Background
  START_CAPTURE: 'START_CAPTURE',
  STOP_CAPTURE: 'STOP_CAPTURE',
  GET_STATE: 'GET_STATE',
  CLEAR_TRANSCRIPTS: 'CLEAR_TRANSCRIPTS',
  UPDATE_SETTINGS: 'UPDATE_SETTINGS',
  TOGGLE_OVERLAY: 'TOGGLE_OVERLAY',
  RESET_OVERLAY_POS: 'RESET_OVERLAY_POS',
  PAUSE_TAB_MEDIA: 'PAUSE_TAB_MEDIA',
  RESUME_TAB_MEDIA: 'RESUME_TAB_MEDIA',

  // Background -> Offscreen
  OFFSCREEN_START: 'OFFSCREEN_START',
  OFFSCREEN_STOP: 'OFFSCREEN_STOP',
  OFFSCREEN_UPDATE_SETTINGS: 'OFFSCREEN_UPDATE_SETTINGS',

  // Offscreen -> Background
  OFFSCREEN_READY: 'OFFSCREEN_READY',
  OFFSCREEN_STATUS: 'OFFSCREEN_STATUS',
  OFFSCREEN_MODEL_PROGRESS: 'OFFSCREEN_MODEL_PROGRESS',
  OFFSCREEN_AUDIO_LEVEL: 'OFFSCREEN_AUDIO_LEVEL',
  OFFSCREEN_TRANSCRIPT: 'OFFSCREEN_TRANSCRIPT',
  OFFSCREEN_TRANSLATION: 'OFFSCREEN_TRANSLATION',
  OFFSCREEN_ERROR: 'OFFSCREEN_ERROR',

  // Background -> Sidepanel
  STATE_SYNC: 'STATE_SYNC',
  MODEL_PROGRESS: 'MODEL_PROGRESS',
  AUDIO_LEVEL: 'AUDIO_LEVEL',
  TRANSCRIPT_UPDATE: 'TRANSCRIPT_UPDATE',
  NOTIFICATION: 'NOTIFICATION',

  // Background -> Content Script
  OVERLAY_PING: 'OVERLAY_PING',
  OVERLAY_SHOW: 'OVERLAY_SHOW',
  OVERLAY_HIDE: 'OVERLAY_HIDE',
  OVERLAY_SUBTITLE: 'OVERLAY_SUBTITLE',
  OVERLAY_STATUS: 'OVERLAY_STATUS',
  OVERLAY_STYLE: 'OVERLAY_STYLE',
  OVERLAY_RESET_POS: 'OVERLAY_RESET_POS',

  // Content Script -> Background
  OVERLAY_USER_STOP: 'OVERLAY_USER_STOP',
  OVERLAY_USER_HIDE: 'OVERLAY_USER_HIDE',
  OVERLAY_USER_OPEN_PANEL: 'OVERLAY_USER_OPEN_PANEL',
  OVERLAY_USER_TOGGLE_DISPLAY_MODE: 'OVERLAY_USER_TOGGLE_DISPLAY_MODE',
};

export const ASR_ENGINES = {
  CHROME_BUILTIN: 'chrome-builtin',
  OPENAI_REALTIME: 'openai-realtime',
  QWEN: 'qwen-asr',
};

export const TRANSLATOR_ENGINES = {
  NANO: 'gemini-nano',
  CHROME_BUILTIN: 'chrome-builtin',
  QWEN: 'qwen',
  OPENAI_COMPAT: 'openai-compat',
  DISABLED: 'disabled',
};

export const ANALYZER_ENGINES = {
  AUTO: 'auto',
  QWEN: 'qwen',
  OPENAI_COMPAT: 'openai-compat',
  CHROME_BUILTIN: 'chrome-builtin',
};

export const DISPLAY_MODES = {
  BILINGUAL: 'bilingual',
  ORIGINAL_ONLY: 'original',
  TRANSLATED_ONLY: 'translated',
};

/**
 * Supported source languages for ASR.
 * `bcp47` is used by Chrome Web Speech API; `iso` is used by Translator.
 */
export const SOURCE_LANGUAGES = [
  { code: 'en-US', iso: 'en', label: '英语 (English - US)' },
  { code: 'en-GB', iso: 'en', label: '英语 (English - UK)' },
  { code: 'zh-CN', iso: 'zh', label: '中文 (普通话)' },
  { code: 'zh-TW', iso: 'zh-Hant', label: '中文 (繁體)' },
  { code: 'ja-JP', iso: 'ja', label: '日语 (日本語)' },
  { code: 'ko-KR', iso: 'ko', label: '韩语 (한국어)' },
  { code: 'fr-FR', iso: 'fr', label: '法语 (Français)' },
  { code: 'de-DE', iso: 'de', label: '德语 (Deutsch)' },
  { code: 'es-ES', iso: 'es', label: '西班牙语 (Español)' },
  { code: 'ru-RU', iso: 'ru', label: '俄语 (Русский)' },
  { code: 'pt-BR', iso: 'pt', label: '葡萄牙语 (Português)' },
  { code: 'it-IT', iso: 'it', label: '意大利语 (Italiano)' },
  { code: 'auto', iso: 'auto', label: '自动检测 (仅云端支持)' },
];

export const TARGET_LANGUAGES = [
  { code: 'zh-Hans', label: '简体中文' },
  { code: 'zh-Hant', label: '繁体中文' },
  { code: 'en', label: 'English' },
  { code: 'ja', label: '日本語' },
  { code: 'ko', label: '한국어' },
  { code: 'fr', label: 'Français' },
  { code: 'de', label: 'Deutsch' },
  { code: 'es', label: 'Español' },
  { code: 'ru', label: 'Русский' },
];

export const DEFAULT_TRANSLATION_PAIRS = [
  { src: 'en', tgt: 'zh-Hans' },
  { src: 'ja', tgt: 'zh-Hans' },
  { src: 'ko', tgt: 'zh-Hans' },
  { src: 'zh-Hans', tgt: 'en' },
  { src: 'fr', tgt: 'zh-Hans' },
  { src: 'de', tgt: 'zh-Hans' },
  { src: 'es', tgt: 'zh-Hans' },
  { src: 'en', tgt: 'zh-Hant' },
  { src: 'ja', tgt: 'en' },
  { src: 'zh-Hans', tgt: 'ja' },
];

export const TRANSLATOR_LANG_LABELS = {
  'zh-Hans': '简体中文',
  'zh-Hant': '繁体中文',
  en: 'English',
  ja: '日语',
  ko: '韩语',
  fr: '法语',
  de: '德语',
  es: '西班牙语',
  ru: '俄语',
  pt: '葡萄牙语',
  it: '意大利语',
};

export const WINDOW_SIZE = 2000;
export const DEFAULT_SETTINGS = {
  captureMode: 'smart',
  siteModes: {},
  offsetMs: 0,
  siteStyles: {},
  rememberSite: false,
  keepHistory: true,
  // Language & Mode
  sourceLang: 'en-US',
  targetLang: 'zh-Hans',
  displayMode: DISPLAY_MODES.BILINGUAL,
  showOverlay: true,

  // ASR Engine
  asrEngine: ASR_ENGINES.CHROME_BUILTIN,
  chromeAsrProcessLocally: true,

  // OpenAI Realtime Transcription (WebSocket) settings
  openaiRealtimeBaseUrl: 'https://api.openai.com/v1',
  openaiRealtimeApiKey: '',
  openaiRealtimeModel: 'gpt-4o-mini-transcribe',
  openaiRealtimePrompt: '',
  openaiRealtimeSilenceMs: 500,

  qwenMode: 'precise',
  qwen4BaseUrl: 'https://cn-beijing.maas.qianwenaiapi.com/api/v1',
  qwen4ApiKey: '',
  qwenTranslateBaseUrl: 'https://cn-beijing.maas.qianwenaiapi.com/compatible-mode/v1',
  qwenTranslateApiKey: '',
  qwenTranslateModel: 'qwen-flash',
  qwenAnalyzeBaseUrl: 'https://cn-beijing.maas.qianwenaiapi.com/compatible-mode/v1',
  qwenAnalyzeApiKey: '',
  qwenAnalyzeModel: 'qwen-plus',
  qwenChunkMaxSec: 5,
  qwenSilenceMs: 500,

  // Translation Engine
  translatorEngine: TRANSLATOR_ENGINES.CHROME_BUILTIN,
  translateInterim: true,

  // OpenAI-compatible Chat Translation settings (supports OpenAI / DeepSeek / Ollama / etc.)
  translateBaseUrl: 'https://api.openai.com/v1',
  translateApiKey: '',
  translateModel: 'gpt-4o-mini',

  // AI Vocabulary & Grammar Analyzer settings
  analyzerEngine: ANALYZER_ENGINES.AUTO,
  analyzeBaseUrl: 'https://api.openai.com/v1',
  analyzeApiKey: '',
  analyzeModel: 'gpt-4o-mini',
  pauseMediaOnAnalyze: true,

  // Overlay Style
  overlayStyle: {
    fontSize: 20,
    translatedFontSize: 22,
    bgOpacity: 0.78,
    maxLines: 2,
    originalColor: '#e2e8f0',
    translatedColor: '#fde047',
    widthPercent: 72,
    locked: false,
  },
};

export function getSourceLangInfo(code) {
  return SOURCE_LANGUAGES.find((l) => l.code === code) || SOURCE_LANGUAGES[0];
}

export function getTargetLangInfo(code) {
  return TARGET_LANGUAGES.find((l) => l.code === code) || TARGET_LANGUAGES[0];
}

/**
 * Normalize a BCP-47 tag to a language code accepted by Chrome Translator API / LanguageDetector.
 */
export function normalizeTranslatorLang(code) {
  if (!code || code === 'auto') return 'auto';
  const lower = code.toLowerCase();
  if (lower === 'zh-cn' || lower === 'zh-sg' || lower === 'zh-hans' || lower === 'zh') {
    return 'zh-Hans';
  }
  if (lower === 'zh-tw' || lower === 'zh-hk' || lower === 'zh-hant') {
    return 'zh-Hant';
  }
  return lower.split('-')[0];
}

// The capture session remains armed while playback is suspended.
export function isPlaybackSuspended(status) {
  return ['paused', 'waiting', 'ended', 'ad', 'seeking'].includes(status);
}
