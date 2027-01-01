import { normalizeTranslatorLang } from '../../shared/constants.js';

/**
 * Chrome Built-in On-Device Translator API (Chrome 138+)
 * Also uses Chrome LanguageDetector API when source language is 'auto'.
 */
export class ChromeBuiltinTranslator {
  constructor(onWarning, onProgress) {
    this.onWarning = onWarning;
    this.onProgress = onProgress;
    this.translators = new Map(); // `${src}->${tgt}` => Translator
    this.creatingPromises = new Map(); // `${src}->${tgt}` => Promise<Translator|null>
    this.detectorPromise = null;
    this.warnedKeys = new Set();
  }

  _warnOnce(key, message) {
    if (this.warnedKeys.has(key)) return;
    this.warnedKeys.add(key);
    this.onWarning?.(message);
  }

  async _detectLanguage(text) {
    if (typeof globalThis.LanguageDetector === 'undefined') {
      return 'en';
    }
    try {
      if (!this.detectorPromise) {
        const avail = await globalThis.LanguageDetector.availability();
        if (avail === 'unavailable') return 'en';
        this.detectorPromise = globalThis.LanguageDetector.create();
      }
      const detector = await this.detectorPromise;
      const results = await detector.detect(text);
      const top = results?.[0];
      if (top && top.detectedLanguage && top.detectedLanguage !== 'und') {
        return normalizeTranslatorLang(top.detectedLanguage);
      }
    } catch {
      // Fallback
    }
    return 'en';
  }

  async _getTranslator(sourceLanguage, targetLanguage) {
    if (typeof globalThis.Translator === 'undefined') {
      this._warnOnce(
        'no-api',
        '当前 Chrome 版本未启用内置 Translator API（需要桌面版 Chrome 138+），可在设置中切换为 OpenAI 兼容翻译。'
      );
      return null;
    }

    const key = `${sourceLanguage}->${targetLanguage}`;
    if (this.translators.has(key)) {
      return this.translators.get(key);
    }
    if (this.creatingPromises.has(key)) {
      return this.creatingPromises.get(key);
    }

    const createTask = (async () => {
      const startedAt = Date.now();
      const label = `本地翻译模型 (${sourceLanguage} → ${targetLanguage})`;
      try {
        const avail = await globalThis.Translator.availability({
          sourceLanguage,
          targetLanguage,
        });

        if (avail === 'unavailable') {
          this._warnOnce(
            `unavail-${key}`,
            `Chrome 内置翻译暂不支持 ${sourceLanguage} → ${targetLanguage} 语言对，可切换至 OpenAI 兼容翻译。`
          );
          return null;
        }

        const isDownloading = avail === 'downloadable' || avail === 'downloading';
        if (isDownloading) {
          this._warnOnce(
            `dl-${key}`,
            `Chrome 内置翻译模型（${sourceLanguage} → ${targetLanguage}）正在下载或等待下载，可在「本地模型」查看进度。`
          );
        }

        this.onProgress?.({
          kind: 'translator',
          key,
          phase: isDownloading ? 'downloading' : 'loading',
          percent: isDownloading ? 0 : null,
          label,
          detail: isDownloading
            ? `正在下载本地翻译模型 (${sourceLanguage} → ${targetLanguage})...`
            : `正在加载本地翻译模型 (${sourceLanguage} → ${targetLanguage}) 到内存...`,
        });

        const translator = await globalThis.Translator.create({
          sourceLanguage,
          targetLanguage,
          monitor: (m) => {
            m.addEventListener('downloadprogress', (e) => {
              const ratio = e.total && e.total > 0 ? e.loaded / e.total : e.loaded || 0;
              const pct = Math.max(0, Math.min(100, Math.round(ratio * 100)));
              this.onProgress?.({
                kind: 'translator',
                key,
                phase: pct >= 100 ? 'loading' : 'downloading',
                percent: pct,
                label,
                detail:
                  pct >= 100
                    ? `下载完成，正在加载翻译模型 (${sourceLanguage} → ${targetLanguage})...`
                    : `正在下载翻译模型 (${sourceLanguage} → ${targetLanguage}) ${pct}%`,
              });
            });
          },
        });

        this.translators.set(key, translator);
        const costMs = Date.now() - startedAt;
        this.onProgress?.({
          kind: 'translator',
          key,
          phase: 'ready',
          percent: 100,
          label,
          detail: `翻译模型已就绪 (${costMs}ms)`,
        });
        return translator;
      } catch (err) {
        this.onProgress?.({
          kind: 'translator',
          key,
          phase: 'error',
          percent: null,
          label,
          detail: `加载失败: ${err?.message || err}`,
        });
        this._warnOnce(
          `err-${key}`,
          `Chrome 内置翻译初始化失败（${err?.message || err}）。请前往「本地模型」下载该语言对或切换翻译引擎。`
        );
        return null;
      } finally {
        this.creatingPromises.delete(key);
      }
    })();

    this.creatingPromises.set(key, createTask);
    return createTask;
  }

  async warmup({ sourceLang, targetLang }) {
    const src = normalizeTranslatorLang(sourceLang);
    const tgt = normalizeTranslatorLang(targetLang);
    if (!tgt || src === 'auto' || src === tgt) return;
    await this._getTranslator(src, tgt);
  }

  async translate(text, { sourceLang, targetLang, signal }) {
    const clean = (text || '').trim();
    if (!clean) return '';

    let src = normalizeTranslatorLang(sourceLang);
    const tgt = normalizeTranslatorLang(targetLang);

    if (src === 'auto') {
      src = await this._detectLanguage(clean);
    }

    if (!tgt || src === tgt) {
      return '';
    }

    const translator = await this._getTranslator(src, tgt);
    if (!translator) return '';

    try {
      const result = await translator.translate(clean, {signal});
      return (result || '').trim();
    } catch {
      return '';
    }
  }

  destroy() {
    for (const t of this.translators.values()) {
      try {
        t.destroy?.();
      } catch {}
    }
    this.translators.clear();
    this.creatingPromises.clear();
    this.detectorPromise = null;
    this.warnedKeys.clear();
  }
}
