/**
 * Deepgram Real-time Streaming WebSocket ASR Engine
 * Streams 16kHz mono PCM16 directly from AudioWorklet to Deepgram Live API.
 */
export class DeepgramAsrEngine {
  constructor({ settings, sessionStartTime, onTranscript, onStatus, onError }) {
    this.settings = settings;
    this.sessionStartTime = sessionStartTime;
    this.onTranscript = onTranscript;
    this.onStatus = onStatus;
    this.onError = onError;

    this.ws = null;
    this.running = false;
    this.keepAliveTimer = null;
    this.reconnectTimer = null;
    this.reconnectAttempts = 0;

    this.utteranceSeq = 0;
    this.currentUtteranceId = null;
    this.currentUtteranceStartMs = null;
    this.accumulatedFinalParts = [];
  }

  _buildUrl() {
    const params = new URLSearchParams({
      model: this.settings.deepgramModel || 'nova-3',
      encoding: 'linear16',
      sample_rate: '16000',
      channels: '1',
      interim_results: 'true',
      punctuate: 'true',
      smart_format: 'true',
      endpointing: '300',
      utterance_end_ms: '1200',
    });

    const lang = this.settings.sourceLang;
    if (!lang || lang === 'auto') {
      params.set('detect_language', 'true');
    } else {
      params.set('language', lang);
    }

    return `wss://api.deepgram.com/v1/listen?${params.toString()}`;
  }

  async start() {
    const apiKey = (this.settings.deepgramApiKey || '').trim();
    if (!apiKey) {
      throw new Error('请先在设置中填写 Deepgram API Key。');
    }
    this.running = true;
    this.reconnectAttempts = 0;
    await this._connect(apiKey);
  }

  _connect(apiKey) {
    return new Promise((resolve, reject) => {
      if (!this.running) {
        resolve();
        return;
      }

      const url = this._buildUrl();
      let settled = false;
      const ws = new WebSocket(url, ['token', apiKey]);
      ws.binaryType = 'arraybuffer';
      this.ws = ws;

      const connectTimeout = setTimeout(() => {
        if (!settled) {
          settled = true;
          try {
            ws.close();
          } catch {}
          reject(new Error('连接 Deepgram 超时，请检查网络或 API Key。'));
        }
      }, 10000);

      ws.onopen = () => {
        clearTimeout(connectTimeout);
        if (!this.running || ws !== this.ws) { ws.close(); resolve(); return; }
        this.reconnectAttempts = 0;
        this.onStatus?.(
          'listening',
          `Deepgram (${this.settings.deepgramModel || 'nova-3'}) 流式识别中`
        );
        this._startKeepAlive();
        if (!settled) {
          settled = true;
          resolve();
        }
      };

      ws.onmessage = (event) => {
        if (!this.running) return;
        try {
          const data = JSON.parse(event.data);
          this._handleMessage(data);
        } catch {
          // Ignore malformed frame
        }
      };

      ws.onerror = () => {
        clearTimeout(connectTimeout);
        if (!settled) {
          settled = true;
          reject(new Error('Deepgram WebSocket 连接失败，请确认 API Key 与网络连通性。'));
        }
      };

      ws.onclose = (event) => {
        clearTimeout(connectTimeout);
        this._stopKeepAlive();
        if (!settled) {
          settled = true;
          reject(new Error(`Deepgram 连接关闭（code ${event.code}），请检查 API Key 或模型配置。`));
          return;
        }
        if (!this.running || ws !== this.ws) return;

        // 1008 / 4001 / 4003 usually means invalid credentials or unsupported model
        if (event.code === 1008 || event.code === 4001 || event.code === 4003) {
          this.running = false;
          this.onError?.(`Deepgram 鉴权或参数失败（code ${event.code}），请检查 API Key 与语种设置。`, true);
          return;
        }

        this.reconnectAttempts += 1;
        if (this.reconnectAttempts > 5) {
          this.running = false;
          this.onError?.('Deepgram 连接断开且重连失败，已停止。', true);
          return;
        }

        const delay = Math.min(5000, 500 * this.reconnectAttempts);
        this.onStatus?.('reconnecting', `Deepgram 断线重连中 (${this.reconnectAttempts}/5)...`);
        this.reconnectTimer = setTimeout(() => {
          if (this.running) {
            this._connect(apiKey).catch(() => {});
          }
        }, delay);
      };
    });
  }

  _handleMessage(data) {
    const nowOffset = Math.max(0, Date.now() - this.sessionStartTime);

    if (data.type === 'UtteranceEnd') {
      if (this.accumulatedFinalParts.length > 0 && this.currentUtteranceId) {
        const text = this.accumulatedFinalParts.join(' ').trim();
        const id = this.currentUtteranceId;
        const startOffsetMs = this.currentUtteranceStartMs ?? nowOffset;
        this._resetUtterance();
        if (text) {
          this.onTranscript?.({
            id,
            original: text,
            isFinal: true,
            startOffsetMs,
            endOffsetMs: nowOffset,
          });
        }
      }
      return;
    }

    if (data.type !== 'Results') return;

    const alt = data.channel?.alternatives?.[0];
    const transcript = (alt?.transcript || '').trim();
    const isFinal = Boolean(data.is_final);
    const speechFinal = Boolean(data.speech_final);

    if (!transcript && !speechFinal) return;

    if (!this.currentUtteranceId) {
      this.utteranceSeq += 1;
      this.currentUtteranceId = `dg_${this.utteranceSeq}`;
      this.currentUtteranceStartMs = nowOffset;
    }

    if (isFinal && transcript) {
      this.accumulatedFinalParts.push(transcript);
    }

    const combined = isFinal
      ? this.accumulatedFinalParts.join(' ').trim()
      : [...this.accumulatedFinalParts, transcript].filter(Boolean).join(' ').trim();

    if (speechFinal || (isFinal && combined.length >= 120)) {
      const id = this.currentUtteranceId;
      const startOffsetMs = this.currentUtteranceStartMs ?? nowOffset;
      this._resetUtterance();
      if (combined) {
        this.onTranscript?.({
          id,
          original: combined,
          isFinal: true,
          startOffsetMs,
          endOffsetMs: nowOffset,
        });
      }
    } else if (combined) {
      this.onTranscript?.({
        id: this.currentUtteranceId,
        original: combined,
        isFinal: false,
        startOffsetMs: this.currentUtteranceStartMs ?? nowOffset,
        endOffsetMs: null,
      });
    }
  }

  _resetUtterance() {
    this.currentUtteranceId = null;
    this.currentUtteranceStartMs = null;
    this.accumulatedFinalParts = [];
  }

  onPcmChunk(pcm16Buffer) {
    if (!this.running || !this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    try {
      this.ws.send(pcm16Buffer);
      return true;
    } catch {
      // Handled by onclose
    }
  }

  _startKeepAlive() {
    this._stopKeepAlive();
    this.keepAliveTimer = setInterval(() => {
      if (this.ws && this.ws.readyState === WebSocket.OPEN) {
        try {
          this.ws.send(JSON.stringify({ type: 'KeepAlive' }));
        } catch {}
      }
    }, 8000);
  }

  _stopKeepAlive() {
    clearInterval(this.keepAliveTimer);
    this.keepAliveTimer = null;
  }

  stop() {
    this.running = false;
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    this._stopKeepAlive();
    if (this.ws) {
      try {
        if (this.ws.readyState === WebSocket.OPEN) {
          this.ws.send(JSON.stringify({ type: 'CloseStream' }));
        }
        this.ws.close();
      } catch {}
      this.ws = null;
    }
    this._resetUtterance();
  }
}
