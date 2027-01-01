import { isLocalUrl } from '../../shared/storage.js';
import { getSourceLangInfo } from '../../shared/constants.js';

const CLIENT_VAD_RMS_THRESHOLD = 0.012;
const CLIENT_VAD_MIN_SPEECH_MS = 600;
const CLIENT_VAD_MAX_SPEECH_MS = 9000;

function arrayBufferToBase64(buffer) {
  const bytes = new Uint8Array(buffer);
  const chunkSize = 0x8000;
  let binary = '';
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const sub = bytes.subarray(i, Math.min(i + chunkSize, bytes.length));
    binary += String.fromCharCode.apply(null, sub);
  }
  return btoa(binary);
}

/**
 * OpenAI Realtime Transcription WebSocket ASR Engine
 * Streams 24kHz mono PCM16 over wss://<host>/v1/realtime?intent=transcription.
 * Supports `gpt-4o-mini-transcribe`, `gpt-4o-transcribe`, `whisper-1`, and `gpt-live-transcribe`.
 */
export class OpenAIRealtimeAsrEngine {
  constructor({ settings, sessionStartTime, onTranscript, onStatus, onError }) {
    this.settings = settings;
    this.sessionStartTime = sessionStartTime;
    this.onTranscript = onTranscript;
    this.onStatus = onStatus;
    this.onError = onError;

    this.ws = null;
    this.running = false;
    this.reconnectTimer = null;
    this.reconnectAttempts = 0;
    this.connectedAt = 0;

    this.deltaBuffers = new Map(); // item_id -> accumulated delta string
    this.itemStartOffsets = new Map(); // item_id -> ms offset from session start
    this.sentSessionUpdate = false;
    this.usedBetaFallback = false;

    // Client-side VAD state (used only when model doesn't support server_vad, e.g. gpt-live-transcribe)
    this.clientInSpeech = false;
    this.clientSpeechMs = 0;
    this.clientSilenceMs = 0;
  }

  _getModel() {
    return (this.settings.openaiRealtimeModel || 'gpt-4o-mini-transcribe').trim();
  }

  _usesClientVad() {
    return this._getModel() === 'gpt-live-transcribe';
  }

  _getHttpBase() {
    return (this.settings.openaiRealtimeBaseUrl || 'https://api.openai.com/v1')
      .trim()
      .replace(/\/+$/, '');
  }

  _getWsUrl() {
    const httpBase = this._getHttpBase();
    let wsBase = httpBase;
    if (httpBase.startsWith('https://')) {
      wsBase = 'wss://' + httpBase.slice('https://'.length);
    } else if (httpBase.startsWith('http://')) {
      wsBase = 'ws://' + httpBase.slice('http://'.length);
    }
    if (wsBase.includes('/realtime')) {
      return wsBase.includes('?') ? wsBase : `${wsBase}?intent=transcription`;
    }
    return `${wsBase}/realtime?intent=transcription`;
  }

  _getIsoLang() {
    const code = this.settings.sourceLang;
    if (!code || code === 'auto') return null;
    const info = getSourceLangInfo(code);
    const iso = (info?.iso || code).split('-')[0].toLowerCase();
    return iso && iso !== 'auto' ? iso : null;
  }

  _buildGaSessionPayload() {
    const model = this._getModel();
    const transcription = { model };
    const isoLang = this._getIsoLang();
    if (isoLang) transcription.language = isoLang;

    const prompt = [this.settings.openaiRealtimePrompt, this.settings.glossary].filter(Boolean).join(' ').trim();
    if (prompt) transcription.prompt = prompt;

    const silenceMs = Math.max(200, Math.min(2000, Number(this.settings.openaiRealtimeSilenceMs) || 500));
    const turnDetection = this._usesClientVad()
      ? null
      : {
          type: 'server_vad',
          threshold: 0.5,
          prefix_padding_ms: 300,
          silence_duration_ms: silenceMs,
        };

    return {
      type: 'transcription',
      audio: {
        input: {
          format: {
            type: 'audio/pcm',
            rate: 24000,
          },
          transcription,
          turn_detection: turnDetection,
        },
      },
    };
  }

  _buildBetaSessionPayload() {
    const model = this._getModel();
    const transcription = { model };
    const isoLang = this._getIsoLang();
    if (isoLang) transcription.language = isoLang;
    const prompt = [this.settings.openaiRealtimePrompt, this.settings.glossary].filter(Boolean).join(' ').trim();
    if (prompt) transcription.prompt = prompt;

    const silenceMs = Math.max(200, Math.min(2000, Number(this.settings.openaiRealtimeSilenceMs) || 500));

    return {
      input_audio_format: 'pcm16',
      input_audio_transcription: transcription,
      turn_detection: this._usesClientVad()
        ? null
        : {
            type: 'server_vad',
            threshold: 0.5,
            prefix_padding_ms: 300,
            silence_duration_ms: silenceMs,
          },
    };
  }

  async _mintEphemeralToken(apiKey) {
    const httpBase = this._getHttpBase();
    const endpoint = `${httpBase}/realtime/client_secrets`;

    try {
      const res = await fetch(endpoint, { redirect: 'error',
        method: 'POST',
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          session: this._buildGaSessionPayload(),
        }),
      });

      if (res.ok) {
        const data = await res.json();
        const token = data?.value || data?.client_secret?.value;
        if (token) {
          return { token, preconfigured: true };
        }
      }

      if (res.status === 401 || res.status === 403) {
        let detail = '';
        try {
          const j = await res.json();
          detail = j?.error?.message || '';
        } catch {}
        throw new Error(`OpenAI Realtime 鉴权失败 (HTTP ${res.status})${detail ? `: ${detail}` : ''}`);
      }

      // Some third-party relays or beta endpoints don't implement /realtime/client_secrets -> fallback to direct WS key
      return { token: apiKey, preconfigured: false };
    } catch (err) {
      if (err?.message?.includes('鉴权失败')) {
        throw err;
      }
      return { token: apiKey, preconfigured: false };
    }
  }

  async start() {
    const apiKey = (this.settings.openaiRealtimeApiKey || '').trim();
    const base = this._getHttpBase();
    const isLocal = isLocalUrl(base);

    if (!isLocal && !apiKey) {
      throw new Error('请先在「设置」中填写 OpenAI Realtime API Key。');
    }

    this.running = true;
    this.reconnectAttempts = 0;
    await this._connect(apiKey);
  }

  async _connect(apiKey) {
    if (!this.running) return;

    this.onStatus?.('starting', `正在连接 OpenAI Realtime (${this._getModel()})...`);
    const { token, preconfigured } = apiKey
      ? await this._mintEphemeralToken(apiKey)
      : { token: '', preconfigured: false };

    if (!this.running) return;

    return new Promise((resolve, reject) => {
      const wsUrl = this._getWsUrl();
      const protocols = token
        ? ['realtime', `openai-insecure-api-key.${token}`]
        : ['realtime'];

      let settled = false;
      this.sentSessionUpdate = false;
      this.usedBetaFallback = false;

      const ws = new WebSocket(wsUrl, protocols);
      this.ws = ws;

      const connectTimeout = setTimeout(() => {
        if (!settled) {
          settled = true;
          try {
            ws.close();
          } catch {}
          reject(new Error('连接 OpenAI Realtime 超时，请检查网络、代理或 Base URL。'));
        }
      }, 12000);

      ws.onopen = () => {
        clearTimeout(connectTimeout);
        if (!this.running || ws !== this.ws) { ws.close(); resolve(); return; }
        this.connectedAt = Date.now();
        this.reconnectAttempts = 0;

        if (!preconfigured) {
          this._sendGaSessionUpdate();
        }

        this.onStatus?.('listening', `OpenAI Realtime (${this._getModel()}) 流式识别中`);
        if (!settled) {
          settled = true;
          resolve();
        }
      };

      ws.onmessage = (event) => {
        if (!this.running) return;
        try {
          const data = JSON.parse(event.data);
          this._handleServerEvent(data);
        } catch {
          // Ignore non-JSON frame
        }
      };

      ws.onerror = () => {
        clearTimeout(connectTimeout);
        if (!settled) {
          settled = true;
          reject(
            new Error(
              'OpenAI Realtime WebSocket 连接失败，请确认 API Key 有效且当前网络支持 WSS 连接。'
            )
          );
        }
      };

      ws.onclose = (event) => {
        clearTimeout(connectTimeout);
        if (!settled) {
          settled = true;
          reject(
            new Error(
              `OpenAI Realtime 连接被关闭（code ${event.code}${
                event.reason ? `: ${event.reason}` : ''
              }），请检查 API Key 或模型权限。`
            )
          );
          return;
        }
        if (!this.running || ws !== this.ws) return;

        // If connection stayed up > 30s, reset retry counter (e.g. normal 30-60min session rollover)
        if (Date.now() - this.connectedAt > 30000) {
          this.reconnectAttempts = 0;
        }

        if (event.code === 1008 || event.code === 4001 || event.code === 4003) {
          this.running = false;
          this.onError?.(
            `OpenAI Realtime 鉴权或权限失败（code ${event.code}），请检查 API Key。`,
            true
          );
          return;
        }

        this.reconnectAttempts += 1;
        if (this.reconnectAttempts > 5) {
          this.running = false;
          this.onError?.('OpenAI Realtime 连接多次中断，已停止。', true);
          return;
        }

        const delay = Math.min(5000, 600 * this.reconnectAttempts);
        this.onStatus?.(
          'reconnecting',
          `OpenAI Realtime 断线重连中 (${this.reconnectAttempts}/5)...`
        );
        this.reconnectTimer = setTimeout(() => {
          if (this.running) {
            this._connect(apiKey).catch((err) => {
              if (this.running && this.reconnectAttempts >= 5) {
                this.running = false;
                this.onError?.(err?.message || 'OpenAI Realtime 重连失败', true);
              }
            });
          }
        }, delay);
      };
    });
  }

  _sendJson(obj) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    try {
      this.ws.send(JSON.stringify(obj));
      return true;
    } catch {
      // Handled by onclose
    }
  }

  _sendGaSessionUpdate() {
    this.sentSessionUpdate = true;
    this._sendJson({
      type: 'session.update',
      session: this._buildGaSessionPayload(),
    });
  }

  _handleServerEvent(data) {
    const type = data?.type;
    if (!type) return;

    const nowOffset = Math.max(0, Date.now() - this.sessionStartTime);

    if (type === 'session.created' || type === 'transcription_session.created') {
      if (!this.sentSessionUpdate) {
        this._sendGaSessionUpdate();
      }
      return;
    }

    if (type === 'input_audio_buffer.speech_started') {
      if (data.item_id) {
        this.itemStartOffsets.set(data.item_id, nowOffset);
      }
      return;
    }

    if (type === 'conversation.item.input_audio_transcription.delta') {
      const itemId = data.item_id || 'current';
      const delta = data.delta || '';
      if (!delta) return;

      if (!this.itemStartOffsets.has(itemId)) {
        this.itemStartOffsets.set(itemId, nowOffset);
      }
      const nextText = (this.deltaBuffers.get(itemId) || '') + delta;
      this.deltaBuffers.set(itemId, nextText);

      const trimmed = nextText.trim();
      if (trimmed) {
        this.onTranscript?.({
          id: `oai_${itemId}`,
          original: trimmed,
          isFinal: false,
          startOffsetMs: this.itemStartOffsets.get(itemId) ?? nowOffset,
          endOffsetMs: null,
        });
      }
      return;
    }

    if (type === 'conversation.item.input_audio_transcription.completed') {
      const itemId = data.item_id || `done_${Date.now()}`;
      const transcript = (data.transcript || this.deltaBuffers.get(itemId) || '').trim();
      const startOffsetMs = this.itemStartOffsets.get(itemId) ?? nowOffset;

      this.deltaBuffers.delete(itemId);
      this.itemStartOffsets.delete(itemId);

      if (transcript) {
        this.onTranscript?.({
          id: `oai_${itemId}`,
          original: transcript,
          isFinal: true,
          startOffsetMs,
          endOffsetMs: nowOffset,
        });
      }
      return;
    }

    if (type === 'conversation.item.input_audio_transcription.failed') {
      const errMsg = data?.error?.message || '片段转写失败';
      this.onError?.(`OpenAI Realtime 转写提示: ${errMsg}`, false);
      return;
    }

    if (type === 'error') {
      const errObj = data?.error || {};
      const code = errObj.code || '';
      const msg = errObj.message || 'OpenAI Realtime 返回错误';

      // Auto-fallback to legacy beta transcription_session.update if relay uses beta schema
      if (
        !this.usedBetaFallback &&
        (msg.includes('session.type') || msg.includes('Unknown parameter') || msg.includes('audio.input'))
      ) {
        this.usedBetaFallback = true;
        this._sendJson({
          type: 'transcription_session.update',
          session: this._buildBetaSessionPayload(),
        });
        return;
      }

      const fatal =
        code === 'invalid_api_key' ||
        code === 'insufficient_quota' ||
        code === 'model_not_found' ||
        msg.toLowerCase().includes('api key');

      if (fatal) {
        this.running = false;
      }
      this.onError?.(`OpenAI Realtime 错误: ${msg}`, fatal);
    }
  }

  onPcmChunk(pcm16Buffer, rms) {
    if (!this.running || !this.ws || this.ws.readyState !== WebSocket.OPEN) return;

    // Backpressure guard if socket send queue backs up
    if (this.ws.bufferedAmount > 256 * 1024) {
      return;
    }

    const base64Audio = arrayBufferToBase64(pcm16Buffer);
    const sent = this._sendJson({
      type: 'input_audio_buffer.append',
      audio: base64Audio,
    });

    // If model uses client-controlled turn detection (e.g. gpt-live-transcribe), commit at natural pauses
    if (this._usesClientVad()) {
      const samples = pcm16Buffer.byteLength / 2;
      const chunkMs = (samples / 24000) * 1000;
      const targetSilenceMs = Math.max(
        300,
        Number(this.settings.openaiRealtimeSilenceMs) || 500
      );

      if (rms >= CLIENT_VAD_RMS_THRESHOLD) {
        this.clientInSpeech = true;
        this.clientSpeechMs += chunkMs;
        this.clientSilenceMs = 0;
      } else if (this.clientInSpeech) {
        this.clientSpeechMs += chunkMs;
        this.clientSilenceMs += chunkMs;
      }

      if (
        this.clientInSpeech &&
        ((this.clientSilenceMs >= targetSilenceMs &&
          this.clientSpeechMs >= CLIENT_VAD_MIN_SPEECH_MS) ||
          this.clientSpeechMs >= CLIENT_VAD_MAX_SPEECH_MS)
      ) {
        this._sendJson({ type: 'input_audio_buffer.commit' });
        this.clientInSpeech = false;
        this.clientSpeechMs = 0;
        this.clientSilenceMs = 0;
      }
    }
    return sent;
  }

  stop() {
    this.running = false;
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    this.deltaBuffers.clear();
    this.itemStartOffsets.clear();
    this.clientInSpeech = false;
    this.clientSpeechMs = 0;
    this.clientSilenceMs = 0;

    if (this.ws) {
      try {
        this.ws.onopen = null;
        this.ws.onmessage = null;
        this.ws.onerror = null;
        this.ws.onclose = null;
        this.ws.close();
      } catch {}
      this.ws = null;
    }
  }
}
