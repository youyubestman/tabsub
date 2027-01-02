/**
 * Chrome Built-in SpeechRecognition ASR Engine
 * Uses Chrome 135+ `recognition.start(audioTrack)` and Chrome 139+ `processLocally = true` (SODA on-device).
 */
export class ChromeBuiltinAsrEngine {
  constructor({ settings, mediaStream, sessionStartTime, onTranscript, onStatus, onError, onProgress }) {
    this.settings = settings;
    this.mediaStream = mediaStream;
    this.sessionStartTime = sessionStartTime;
    this.onTranscript = onTranscript;
    this.onStatus = onStatus;
    this.onError = onError;
    this.onProgress = onProgress;

    this.running = false;
    this.recognition = null;
    this.activeTrack = null;
    this.restartTimer = null;
    this.sessionSeq = 0;
    this.consecutiveErrors = 0;
    this.segmentStartOffsets = new Map();
    this.useLocal = false;
    this.initialLoadReported = false;
    this.loadStartedAt = 0;
  }

  getResolvedLang() {
    const lang = this.settings.sourceLang;
    if (!lang || lang === 'auto') {
      return 'en-US';
    }
    return lang;
  }

  async start() {
    this.cancelled = false;
    const SpeechRec = globalThis.SpeechRecognition || globalThis.webkitSpeechRecognition;
    if (!SpeechRec) {
      throw new Error('当前浏览器不支持 Web Speech API（SpeechRecognition），请切换至 千问AI 或 OpenAI Realtime 引擎。');
    }

    const lang = this.getResolvedLang();
    this.useLocal = false;
    this.initialLoadReported = false;
    this.loadStartedAt = Date.now();

    this.onProgress?.({
      kind: 'asr',
      key: lang,
      phase: 'loading',
      percent: null,
      label: `本地语音识别模型 (${lang})`,
      detail: `正在检查并加载 Chrome 本地语音模型 (${lang})...`,
    });

    if (this.settings.chromeAsrProcessLocally && typeof SpeechRec.available === 'function') {
      try {
        const avail = await SpeechRec.available({ langs: [lang], processLocally: true });
        if (avail === 'available') {
          this.useLocal = true;
        } else if (avail === 'downloadable' || avail === 'downloading') {
          this.onProgress?.({
            kind: 'asr',
            key: lang,
            phase: 'error',
            percent: null,
            label: `本地语音识别模型 (${lang})`,
            detail: '本地语音包尚未就绪',
          });
          throw new Error(
            `Chrome 端侧语音包（${lang}）尚未就绪（状态: ${avail}）。请先在「本地模型」中点击下载，或取消勾选「强制端侧本地处理」。`
          );
        } else {
          this.onProgress?.({
            kind: 'asr',
            key: lang,
            phase: 'error',
            percent: null,
            label: `本地语音识别模型 (${lang})`,
            detail: '当前设备暂不支持端侧识别',
          });
          throw new Error(
            `当前设备或 Chrome 版本暂不支持 ${lang} 端侧本地语音识别（需要桌面版 Chrome 139+）。请取消勾选「强制端侧本地处理」，或在设置中切换至 千问AI / OpenAI Realtime 引擎。`
          );
        }
      } catch (err) {
        if (err?.message?.includes('语音包') || err?.message?.includes('Chrome 139')) {
          throw err;
        }
        throw new Error('无法确认端侧识别可用，已停止启动：' + err.message);
      }
    }

    this.onProgress?.({
      kind: 'asr',
      key: lang,
      phase: 'loading',
      percent: null,
      label: `本地语音识别模型 (${lang})`,
      detail: this.useLocal
        ? `正在将端侧语音模型 (${lang}) 加载到内存并绑定标签页音频...`
        : `正在启动 Chrome 语音识别 (${lang})...`,
    });

    if (this.settings.chromeAsrProcessLocally && !this.useLocal) {
      throw new Error('当前环境不支持强制端侧识别');
    }
    if (this.cancelled) return;
    this.running = true;
    this.consecutiveErrors = 0;
    this._startSession(SpeechRec, lang);
  }

  _startSession(SpeechRec, lang) {
    if (!this.running) return;

    this._cleanupRecognitionOnly();

    const baseTracks = this.mediaStream?.getAudioTracks?.() || [];
    if (baseTracks.length === 0 || baseTracks[0].readyState !== 'live') {
      this.onError?.('标签页音频轨道已结束，无法继续识别。', true);
      return;
    }

    const clonedTrack = baseTracks[0].clone();
    this.activeTrack = clonedTrack;
    this.sessionSeq += 1;
    const currentSeq = this.sessionSeq;
    this.segmentStartOffsets.clear();
    let lastFinalIdx = -1;

    const recognition = new SpeechRec();
    recognition.lang = lang;
    recognition.continuous = true;
    recognition.interimResults = true;
    recognition.maxAlternatives = 1;

    if (this.useLocal && !('processLocally' in recognition)) {
      this._cleanupRecognitionOnly();
      throw new Error('当前环境无法设置端侧识别');
    }
    if (this.useLocal) {
      recognition.processLocally = true;
    }

    recognition.onstart = () => {
      if (!this.running || currentSeq !== this.sessionSeq) return;
      this.consecutiveErrors = 0;
      if (!this.initialLoadReported) {
        this.initialLoadReported = true;
        const costMs = Date.now() - this.loadStartedAt;
        this.onProgress?.({
          kind: 'asr',
          key: lang,
          phase: 'ready',
          percent: 100,
          label: `本地语音识别模型 (${lang})`,
          detail: `端侧语音模型已就绪 (${costMs}ms)`,
        });
      }
      const modeTag = this.useLocal ? 'Chrome 端侧本地识别' : 'Chrome 内置语音识别';
      const autoHint =
        this.settings.sourceLang === 'auto' ? '（内置引擎不支持自动语种，默认 en-US）' : '';
      this.onStatus?.('listening', `${modeTag}运行中 · ${lang}${autoHint}`);
    };

    recognition.onresult = (event) => {
      if (!this.running || currentSeq !== this.sessionSeq) return;
      this.consecutiveErrors = 0;

      const now = Date.now();
      const nowOffset = Math.max(0, now - this.sessionStartTime);

      for (let i = event.resultIndex; i < event.results.length; i++) {
        const result = event.results[i];
        const transcript = (result[0]?.transcript || '').trim();
        if (!transcript) continue;

        if (!this.segmentStartOffsets.has(i)) {
          this.segmentStartOffsets.set(i, nowOffset);
        }

        if (result.isFinal) {
          lastFinalIdx = Math.max(lastFinalIdx, i);
          const id = `builtin_${currentSeq}_${i}`;
          const startOffsetMs = this.segmentStartOffsets.get(i) ?? nowOffset;
          this.onTranscript?.({
            id,
            original: transcript,
            isFinal: true,
            startOffsetMs,
            endOffsetMs: nowOffset,
          });
        }
      }

      // Collect all non-final results after the latest final index so no interim words drop
      let interimText = '';
      let interimIdx = -1;
      for (let i = lastFinalIdx + 1; i < event.results.length; i++) {
        const result = event.results[i];
        if (result.isFinal) continue;
        const transcript = (result[0]?.transcript || '').trim();
        if (!transcript) continue;
        if (interimIdx === -1) interimIdx = i;
        if (!this.segmentStartOffsets.has(i)) {
          this.segmentStartOffsets.set(i, nowOffset);
        }
        interimText += (interimText ? ' ' : '') + transcript;
      }

      if (interimText && interimIdx !== -1) {
        const id = `builtin_${currentSeq}_${interimIdx}`;
        const startOffsetMs = this.segmentStartOffsets.get(interimIdx) ?? nowOffset;
        this.onTranscript?.({
          id,
          original: interimText,
          isFinal: false,
          startOffsetMs,
          endOffsetMs: null,
        });
      }
    };

    recognition.onerror = (event) => {
      if (!this.running || currentSeq !== this.sessionSeq) return;
      const errCode = event?.error || 'unknown';

      // Harmless pauses / restarts
      if (errCode === 'no-speech' || errCode === 'aborted') {
        return;
      }

      if (errCode === 'language-not-supported') {
        this.running = false;
        this.onError?.(
          `Chrome 内置识别暂不支持语种 ${lang} 或缺少本地语言包。请在侧边栏安装语言包，或切换至 千问AI / OpenAI Realtime 引擎。`,
          true
        );
        return;
      }

      if (errCode === 'not-allowed' || errCode === 'service-not-allowed') {
        this.running = false;
        this.onError?.(
          'Chrome 语音识别权限被拒绝（not-allowed）。请检查 Chrome 权限设置或切换至 千问AI / OpenAI Realtime 引擎。',
          true
        );
        return;
      }

      if (errCode === 'network') {
        this.consecutiveErrors += 1;
        this.onStatus?.(
          'reconnecting',
          'Chrome 云端语音服务网络异常（提示：勾选「强制端侧本地处理」可离线识别）'
        );
        if (this.consecutiveErrors >= 4) {
          this.running = false;
          this.onError?.(
            '无法连接 Chrome 语音识别服务（network）。建议在设置中开启「Chrome 端侧本地处理」并下载语言包，或切换其他 ASR 引擎。',
            true
          );
        }
        return;
      }

      this.consecutiveErrors += 1;
      if (this.consecutiveErrors >= 5) {
        this.running = false;
        this.onError?.(`Chrome 语音识别多次出错（${errCode}），已停止。`, true);
      } else {
        this.onStatus?.('reconnecting', `语音识别波动 (${errCode})，正在重连...`);
      }
    };

    recognition.onend = () => {
      if (!this.running || currentSeq !== this.sessionSeq) return;
      // SpeechRecognition naturally stops after silence/timeout; seamlessly restart.
      const delay = Math.min(2000, 220 + this.consecutiveErrors * 300);
      clearTimeout(this.restartTimer);
      this.restartTimer = setTimeout(() => {
        if (this.running) {
          this._startSession(SpeechRec, lang);
        }
      }, delay);
    };

    this.recognition = recognition;

    try {
      // Chrome 135+ accepts MediaStreamTrack directly in start(audioTrack)
      recognition.start(clonedTrack);
    } catch (err) {
      this._cleanupRecognitionOnly();
      this.running = false;
      const msg = err?.message || String(err);
      if (err instanceof TypeError || msg.includes('parameter') || msg.includes('argument')) {
        throw new Error(
          '当前 Chrome 版本暂不支持 SpeechRecognition.start(audioTrack)（需要 Chrome 135+，端侧离线模式需要 139+）。请升级 Chrome，或在设置中切换至 千问AI / OpenAI Realtime API。'
        );
      }
      throw new Error(`启动 Chrome 内置语音识别失败: ${msg}`);
    }
  }

  _cleanupRecognitionOnly() {
    clearTimeout(this.restartTimer);
    this.restartTimer = null;
    if (this.recognition) {
      try {
        this.recognition.onstart = null;
        this.recognition.onresult = null;
        this.recognition.onerror = null;
        this.recognition.onend = null;
        this.recognition.abort();
      } catch {
        // Ignore cleanup errors
      }
      this.recognition = null;
    }
    if (this.activeTrack) {
      try {
        this.activeTrack.stop();
      } catch {
        // Ignore
      }
      this.activeTrack = null;
    }
  }

  stop() {
    this.cancelled = true;
    this.running = false;
    this._cleanupRecognitionOnly();
  }
}
