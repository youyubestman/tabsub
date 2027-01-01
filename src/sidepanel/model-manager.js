import {
  SOURCE_LANGUAGES,
  DEFAULT_TRANSLATION_PAIRS,
  TRANSLATOR_LANG_LABELS,
  normalizeTranslatorLang,
} from '../shared/constants.js';
import { loadCustomModels, saveCustomModels } from '../shared/storage.js';

const SAMPLE_TEXT_BY_LANG = {
  en: 'Hello, real-time bilingual captions are ready.',
  'zh-Hans': '你好，实时双语字幕已经准备就绪。',
  'zh-Hant': '你好，即時雙語字幕已經準備就緒。',
  ja: 'こんにちは、リアルタイム字幕の準備ができました。',
  ko: '안녕하세요, 실시간 자막이 준비되었습니다.',
  fr: 'Bonjour, les sous-titres en temps réel sont prêts.',
  de: 'Hallo, die Echtzeit-Untertitel sind bereit.',
  es: 'Hola, los subtítulos en tiempo real están listos.',
  ru: 'Привет, субтитры в реальном времени готовы.',
  pt: 'Olá, as legendas em tempo real estão prontas.',
  it: 'Ciao, i sottotitoli in tempo reale sono pronti.',
};

export function formatLangLabel(code) {
  return TRANSLATOR_LANG_LABELS[code] || code;
}

export function formatPairLabel(src, tgt) {
  return `${formatLangLabel(src)} → ${formatLangLabel(tgt)}`;
}

export function formatElapsedSec(startedAt) {
  const sec = Math.max(0, Math.floor((Date.now() - startedAt) / 1000));
  const mm = String(Math.floor(sec / 60)).padStart(2, '0');
  const ss = String(sec % 60).padStart(2, '0');
  return `${mm}:${ss}`;
}

export class LocalModelManager {
  constructor({ onChange, onTick, onToast, onError }) {
    this.onChange = onChange;
    this.onTick = onTick;
    this.onToast = onToast;
    this.onError = onError;

    this.env = {
      asrSupported: false,
      asrLocalSupported: false,
      translatorSupported: false,
      detectorSupported: false,
      detectorStatus: 'unsupported',
    };

    this.customModels = { asrLangs: [], transPairs: [] };
    this.asrModels = []; // [{ code, label, isCustom, status }]
    this.transModels = []; // [{ key, src, tgt, label, isCustom, status }]
    this.tasks = new Map(); // taskId -> { taskId, kind, key, label, phase, percent, detail, startedAt, note }
    this.testResults = new Map(); // key -> { ok, text, ts }

    this.scanning = false;
    this.tickTimer = null;
    this.bgPollerTimer = null;
  }

  emitChange() {
    this.onChange?.();
  }

  _ensureTicker() {
    const hasActive = Array.from(this.tasks.values()).some(
      (t) => t.phase === 'downloading' || t.phase === 'loading'
    );
    if (hasActive && !this.tickTimer) {
      this.tickTimer = setInterval(() => {
        if (this.onTick) {
          this.onTick();
        } else {
          this.emitChange();
        }
      }, 500);
    } else if (!hasActive && this.tickTimer) {
      clearInterval(this.tickTimer);
      this.tickTimer = null;
    }
  }

  setTask(taskId, data) {
    const prev = this.tasks.get(taskId);
    const next = {
      taskId,
      startedAt: prev?.startedAt || Date.now(),
      percent: null,
      note: '',
      ...prev,
      ...data,
    };
    this.tasks.set(taskId, next);
    this._ensureTicker();
    this.emitChange();

    if (next.phase === 'ready' || next.phase === 'error') {
      const clearDelay = next.phase === 'ready' ? 2200 : 4000;
      setTimeout(() => {
        const cur = this.tasks.get(taskId);
        if (cur === next) {
          this.tasks.delete(taskId);
          this._ensureTicker();
          this.emitChange();
        }
      }, clearDelay);
    }
  }

  ingestRemoteProgress(progress) {
    if (!progress || !progress.kind) return;
    const taskId = `${progress.kind}:${progress.key || 'default'}`;
    this.setTask(taskId, {
      kind: progress.kind,
      key: progress.key,
      label: progress.label || '本地模型',
      phase: progress.phase,
      percent: typeof progress.percent === 'number' ? progress.percent : null,
      detail: progress.detail || '',
      note: progress.kind === 'asr' ? '正在将端侧语音模型加载至当前会话' : '',
    });
  }

  getActiveTasks() {
    return Array.from(this.tasks.values());
  }

  getTask(kind, key) {
    return this.tasks.get(`${kind}:${key}`) || null;
  }

  getAsrStatus(code) {
    const found = this.asrModels.find((m) => m.code === code);
    return found?.status || (this.env.asrLocalSupported ? 'unknown' : this.env.asrSupported ? 'legacy' : 'unsupported');
  }

  getTranslatorStatus(src, tgt) {
    if (src === tgt) return 'same';
    const key = `${src}->${tgt}`;
    const found = this.transModels.find((m) => m.key === key);
    return found?.status || (this.env.translatorSupported ? 'unknown' : 'unsupported');
  }

  getSummaryCounts() {
    const asrInstalled = this.asrModels.filter((m) => m.status === 'available').length;
    const transInstalled = this.transModels.filter((m) => m.status === 'available').length;
    return {
      asrInstalled,
      asrTotal: this.asrModels.length,
      transInstalled,
      transTotal: this.transModels.length,
    };
  }

  async scanAll(activeSettings) {
    this.scanning = true;
    this.emitChange();

    try {
      this.customModels = await loadCustomModels();

      const SpeechRec = globalThis.SpeechRecognition || globalThis.webkitSpeechRecognition;
      this.env.asrSupported = Boolean(SpeechRec);
      this.env.asrLocalSupported = Boolean(SpeechRec && typeof SpeechRec.available === 'function');
      this.env.translatorSupported = typeof globalThis.Translator !== 'undefined';
      this.env.detectorSupported = typeof globalThis.LanguageDetector !== 'undefined';

      if (this.env.detectorSupported) {
        try {
          this.env.detectorStatus = await globalThis.LanguageDetector.availability();
        } catch {
          this.env.detectorStatus = 'unavailable';
        }
      } else {
        this.env.detectorStatus = 'unsupported';
      }

      await Promise.all([
        this._scanAsrModels(SpeechRec),
        this._scanTranslatorModels(activeSettings),
      ]);

      this._scheduleBackgroundPollIfDownloading(activeSettings);
    } finally {
      this.scanning = false;
      this.emitChange();
    }
  }

  async _scanAsrModels(SpeechRec) {
    const items = [];
    const seen = new Set();

    for (const lang of SOURCE_LANGUAGES) {
      if (lang.code === 'auto') continue;
      seen.add(lang.code);
      items.push({ code: lang.code, label: lang.label, isCustom: false });
    }
    for (const custom of this.customModels.asrLangs) {
      if (!custom?.code || seen.has(custom.code)) continue;
      seen.add(custom.code);
      items.push({
        code: custom.code,
        label: custom.label || `自定义 (${custom.code})`,
        isCustom: true,
      });
    }

    const results = await Promise.all(
      items.map(async (item) => {
        if (!SpeechRec) {
          return { ...item, status: 'unsupported' };
        }
        if (typeof SpeechRec.available !== 'function') {
          return { ...item, status: 'legacy' };
        }
        try {
          const status = await SpeechRec.available({
            langs: [item.code],
            processLocally: true,
          });
          return { ...item, status: status || 'unavailable' };
        } catch {
          return { ...item, status: 'unavailable' };
        }
      })
    );

    this.asrModels = results;
  }

  async _scanTranslatorModels(activeSettings) {
    const pairs = [];
    const seen = new Set();

    const pushPair = (src, tgt, isCustom = false) => {
      if (!src || !tgt || src === 'auto' || src === tgt) return;
      const key = `${src}->${tgt}`;
      if (seen.has(key)) return;
      seen.add(key);
      pairs.push({
        key,
        src,
        tgt,
        label: formatPairLabel(src, tgt),
        isCustom,
      });
    };

    // Pin active pair first
    if (activeSettings) {
      const rawSrc = activeSettings.sourceLang === 'auto' ? 'en' : activeSettings.sourceLang;
      const curSrc = normalizeTranslatorLang(rawSrc || 'en');
      const curTgt = normalizeTranslatorLang(activeSettings.targetLang || 'zh-Hans');
      pushPair(curSrc, curTgt, false);
    }

    for (const p of DEFAULT_TRANSLATION_PAIRS) {
      pushPair(p.src, p.tgt, false);
    }
    for (const p of this.customModels.transPairs) {
      pushPair(p.src, p.tgt, true);
    }

    const results = await Promise.all(
      pairs.map(async (pair) => {
        if (typeof globalThis.Translator === 'undefined') {
          return { ...pair, status: 'unsupported' };
        }
        try {
          const status = await globalThis.Translator.availability({
            sourceLanguage: pair.src,
            targetLanguage: pair.tgt,
          });
          return { ...pair, status: status || 'unavailable' };
        } catch {
          return { ...pair, status: 'unavailable' };
        }
      })
    );

    this.transModels = results;
  }

  _scheduleBackgroundPollIfDownloading(activeSettings) {
    clearTimeout(this.bgPollerTimer);
    const hasBgDownloading =
      this.asrModels.some((m) => m.status === 'downloading') ||
      this.transModels.some((m) => m.status === 'downloading');

    if (hasBgDownloading) {
      this.bgPollerTimer = setTimeout(() => {
        this.scanAll(activeSettings).catch(() => {});
      }, 2500);
    }
  }

  /**
   * Install Chrome on-device speech pack.
   * Must be invoked directly inside a user click gesture!
   */
  async installAsrPack(lang, activeSettings) {
    const SpeechRec = globalThis.SpeechRecognition || globalThis.webkitSpeechRecognition;
    if (!SpeechRec || typeof SpeechRec.install !== 'function') {
      this.onError?.('当前 Chrome 版本不支持自动安装端侧语音包（需要桌面版 Chrome 139+）。');
      return false;
    }

    const taskId = `asr:${lang}`;
    if (this.tasks.get(taskId)?.phase === 'downloading') {
      return false;
    }

    // Call install() immediately to preserve transient user gesture!
    let installPromise;
    try {
      installPromise = SpeechRec.install({ langs: [lang], processLocally: true });
    } catch (err) {
      this.onError?.(`触发语音包下载失败: ${err?.message || err}`);
      return false;
    }

    const label = `本地语音包 (${lang})`;
    this.setTask(taskId, {
      kind: 'asr',
      key: lang,
      label,
      phase: 'downloading',
      percent: null,
      detail: `正在请求 Chrome 下载本地语音包 (${lang})...`,
      note: 'Chrome 端侧语音包不提供精确字节百分比，请耐心等待下载完成',
      startedAt: Date.now(),
    });

    // Update model row immediately to show downloading state
    const row = this.asrModels.find((m) => m.code === lang);
    if (row) row.status = 'downloading';
    this.emitChange();

    // Poll SpeechRecognition.available() while installing so stage updates visibly
    let pollActive = true;
    const pollTimer = setInterval(async () => {
      if (!pollActive || typeof SpeechRec.available !== 'function') return;
      try {
        const st = await SpeechRec.available({ langs: [lang], processLocally: true });
        if (!pollActive) return;
        if (st === 'downloading') {
          this.setTask(taskId, {
            detail: `Chrome 正在后台下载语音包 (${lang})，体积通常约 50~150MB...`,
          });
        } else if (st === 'available') {
          this.setTask(taskId, {
            phase: 'loading',
            detail: `语音包下载完成，正在校验并注册本地引擎 (${lang})...`,
          });
        }
      } catch {
        // Ignore transient poll errors
      }
    }, 1200);

    try {
      const ok = await installPromise;
      pollActive = false;
      clearInterval(pollTimer);

      if (ok) {
        this.setTask(taskId, {
          phase: 'ready',
          percent: 100,
          detail: `本地语音包 (${lang}) 安装成功！`,
          note: '',
        });
        this.onToast?.(`语音包 ${lang} 安装完成`);
      } else {
        this.setTask(taskId, {
          phase: 'error',
          percent: null,
          detail: `语音包 (${lang}) 未能完成安装，请检查网络或 Chrome 语言设置`,
          note: '',
        });
        this.onError?.(`语音包 ${lang} 未能完成安装，可前往 chrome://settings/captions 检查或切换云端识别引擎。`);
      }

      await this.scanAll(activeSettings);
      return Boolean(ok);
    } catch (err) {
      pollActive = false;
      clearInterval(pollTimer);
      const msg = err?.message || String(err);
      this.setTask(taskId, {
        phase: 'error',
        percent: null,
        detail: `下载失败: ${msg}`,
        note: '',
      });
      this.onError?.(`下载语音包 (${lang}) 失败: ${msg}`);
      await this.scanAll(activeSettings);
      return false;
    }
  }

  /**
   * Download / initialize Chrome Built-in Translator model with live downloadprogress percentage.
   * Must be invoked directly inside a user click gesture!
   */
  async installTranslatorModel(src, tgt, activeSettings) {
    if (typeof globalThis.Translator === 'undefined') {
      this.onError?.('当前 Chrome 未启用内置 Translator API（需要桌面版 Chrome 138+）。');
      return false;
    }
    if (!src || !tgt || src === tgt) return true;

    const key = `${src}->${tgt}`;
    const taskId = `translator:${key}`;
    if (this.tasks.get(taskId)?.phase === 'downloading') {
      return false;
    }

    const label = `本地翻译模型 (${formatPairLabel(src, tgt)})`;
    const startedAt = Date.now();
    let sawProgressEvent = false;

    // Trigger Translator.create synchronously inside the click gesture
    let createPromise;
    try {
      createPromise = globalThis.Translator.create({
        sourceLanguage: src,
        targetLanguage: tgt,
        monitor: (m) => {
          m.addEventListener('downloadprogress', (e) => {
            sawProgressEvent = true;
            const ratio = e.total && e.total > 0 ? e.loaded / e.total : e.loaded || 0;
            const pct = Math.max(0, Math.min(100, Math.round(ratio * 100)));
            const isLoaded = pct >= 100;
            this.setTask(taskId, {
              kind: 'translator',
              key,
              label,
              phase: isLoaded ? 'loading' : 'downloading',
              percent: pct,
              detail: isLoaded
                ? `下载 100%，正在校验并初始化翻译模型 (${src} → ${tgt})...`
                : `正在下载本地翻译模型 (${src} → ${tgt}) · ${pct}%`,
              note: '',
            });
          });
        },
      });
    } catch (err) {
      this.onError?.(`触发翻译模型下载失败: ${err?.message || err}`);
      return false;
    }

    this.setTask(taskId, {
      kind: 'translator',
      key,
      label,
      phase: 'downloading',
      percent: null,
      detail: `正在连接 Chrome 模型服务准备下载 (${src} → ${tgt})...`,
      note: '首次下载需等待 Chrome 分配并拉取语言包',
      startedAt,
    });

    const row = this.transModels.find((m) => m.key === key);
    if (row) row.status = 'downloading';
    this.emitChange();

    try {
      const translator = await createPromise;
      translator.destroy?.();

      const costMs = Date.now() - startedAt;
      this.setTask(taskId, {
        phase: 'ready',
        percent: 100,
        detail: sawProgressEvent
          ? `本地翻译模型 (${src} → ${tgt}) 下载并就绪！`
          : `本地翻译模型 (${src} → ${tgt}) 已就绪 (${costMs}ms)`,
        note: '',
      });
      this.onToast?.(`翻译模型 (${src} → ${tgt}) 已就绪`);
      await this.scanAll(activeSettings);
      return true;
    } catch (err) {
      const msg = err?.message || String(err);
      this.setTask(taskId, {
        phase: 'error',
        percent: null,
        detail: `下载/加载失败: ${msg}`,
        note: '',
      });
      this.onError?.(`下载翻译模型 (${src} → ${tgt}) 失败: ${msg}`);
      await this.scanAll(activeSettings);
      return false;
    }
  }

  async testTranslatorModel(src, tgt) {
    if (typeof globalThis.Translator === 'undefined') {
      this.onError?.('当前 Chrome 未启用内置 Translator API。');
      return;
    }
    const key = `${src}->${tgt}`;
    const taskId = `translator:${key}`;
    const label = `加载并试译 (${formatPairLabel(src, tgt)})`;
    const startedAt = Date.now();

    this.setTask(taskId, {
      kind: 'translator',
      key,
      label,
      phase: 'loading',
      percent: null,
      detail: `正在加载本地模型 (${src} → ${tgt}) 并执行试译...`,
      startedAt,
    });

    try {
      const translator = await globalThis.Translator.create({
        sourceLanguage: src,
        targetLanguage: tgt,
      });
      const sample = SAMPLE_TEXT_BY_LANG[src] || SAMPLE_TEXT_BY_LANG.en;
      const out = await translator.translate(sample);
      translator.destroy?.();

      const costMs = Date.now() - startedAt;
      this.testResults.set(`translator:${key}`, {
        ok: true,
        text: `试译成功 (${costMs}ms)：${out}`,
        ts: Date.now(),
      });
      this.setTask(taskId, {
        phase: 'ready',
        percent: 100,
        detail: `试译成功 (${costMs}ms)`,
      });
      this.onToast?.(`试译成功 (${costMs}ms)`);
    } catch (err) {
      const msg = err?.message || String(err);
      this.testResults.set(`translator:${key}`, {
        ok: false,
        text: `试译失败：${msg}`,
        ts: Date.now(),
      });
      this.setTask(taskId, {
        phase: 'error',
        detail: `试译失败: ${msg}`,
      });
    }
  }

  async testAsrModel(code) {
    const SpeechRec = globalThis.SpeechRecognition || globalThis.webkitSpeechRecognition;
    if (!SpeechRec || typeof SpeechRec.available !== 'function') {
      this.testResults.set(`asr:${code}`, {
        ok: false,
        text: '当前 Chrome 不支持端侧可用性检测接口',
        ts: Date.now(),
      });
      this.emitChange();
      return;
    }

    const startedAt = Date.now();
    try {
      const status = await SpeechRec.available({ langs: [code], processLocally: true });
      const costMs = Date.now() - startedAt;
      this.testResults.set(`asr:${code}`, {
        ok: status === 'available',
        text:
          status === 'available'
            ? `端侧检测通过 (${costMs}ms) · 已安装就绪，可直接离线识别`
            : `当前状态：${status}（尚未就绪）`,
        ts: Date.now(),
      });
    } catch (err) {
      this.testResults.set(`asr:${code}`, {
        ok: false,
        text: `检测失败：${err?.message || err}`,
        ts: Date.now(),
      });
    }
    this.emitChange();
  }

  async addCustomAsrLang(rawCode, activeSettings) {
    const code = (rawCode || '').trim();
    if (!/^[a-zA-Z]{2,3}(-[a-zA-Z0-9]{2,8})*$/.test(code)) {
      this.onError?.('请输入有效的 BCP-47 语言代码，例如 en-AU、yue-Hant-HK、vi-VN。');
      return false;
    }
    if (!this.asrModels.some((m) => m.code.toLowerCase() === code.toLowerCase())) {
      this.customModels.asrLangs.push({ code, label: `自定义 (${code})` });
      await saveCustomModels(this.customModels);
    }
    await this.scanAll(activeSettings);
    this.onToast?.(`已添加语音模型检测项：${code}`);
    return true;
  }

  async removeCustomAsrLang(code, activeSettings) {
    this.customModels.asrLangs = this.customModels.asrLangs.filter((c) => c.code !== code);
    await saveCustomModels(this.customModels);
    await this.scanAll(activeSettings);
  }

  async addCustomTransPair(src, tgt, activeSettings) {
    const normSrc = normalizeTranslatorLang(src);
    const normTgt = normalizeTranslatorLang(tgt);
    if (!normSrc || !normTgt || normSrc === 'auto' || normSrc === normTgt) {
      this.onError?.('请选择两个不同的源语言和目标语言。');
      return false;
    }
    const key = `${normSrc}->${normTgt}`;
    if (!this.transModels.some((m) => m.key === key)) {
      this.customModels.transPairs.push({ src: normSrc, tgt: normTgt });
      await saveCustomModels(this.customModels);
    }
    await this.scanAll(activeSettings);
    this.onToast?.(`已添加翻译语言对：${formatPairLabel(normSrc, normTgt)}`);
    return true;
  }

  async removeCustomTransPair(key, activeSettings) {
    this.customModels.transPairs = this.customModels.transPairs.filter(
      (p) => `${p.src}->${p.tgt}` !== key
    );
    await saveCustomModels(this.customModels);
    await this.scanAll(activeSettings);
  }

  openChromeInternalPage(url) {
    chrome.tabs.create({ url }).catch(() => {
      navigator.clipboard.writeText(url).then(() => {
        this.onToast?.(`已复制地址 ${url}，请粘贴到 Chrome 地址栏打开`);
      });
    });
  }
}
