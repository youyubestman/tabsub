import { isLocalUrl } from '../../shared/storage.js';
import { getSourceLangInfo } from '../../shared/constants.js';

const SAMPLE_RATE = 16000;
const SPEECH_RMS_THRESHOLD = 0.011;
const MIN_SPEECH_MS = 900;
const PRE_ROLL_CHUNKS = 3; // ~300ms pre-roll

// Common Whisper hallucinations on low-energy noise/music
const HALLUCINATION_PATTERNS = [
  /^thank you\.?$/i,
  /^thanks for watching\.?!*$/i,
  /^please subscribe\.?!*$/i,
  /^you$/i,
  /^\.+$/,
  /^字幕由.+提供$/,
  /^请不吝点赞.+$/,
  /^MBC 뉴스/i,
  /^ご視聴ありがとうございました。?$/,
];

function encodeWavFromInt16Chunks(chunks, sampleRate = SAMPLE_RATE) {
  let totalSamples = 0;
  for (const c of chunks) totalSamples += c.length;

  const dataByteLength = totalSamples * 2;
  const buffer = new ArrayBuffer(44 + dataByteLength);
  const view = new DataView(buffer);

  const writeStr = (offset, str) => {
    for (let i = 0; i < str.length; i++) {
      view.setUint8(offset + i, str.charCodeAt(i));
    }
  };

  writeStr(0, 'RIFF');
  view.setUint32(4, 36 + dataByteLength, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  view.setUint32(16, 16, true); // PCM chunk size
  view.setUint16(20, 1, true); // PCM format
  view.setUint16(22, 1, true); // Mono
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true); // Byte rate
  view.setUint16(32, 2, true); // Block align
  view.setUint16(34, 16, true); // Bits per sample
  writeStr(36, 'data');
  view.setUint32(40, dataByteLength, true);

  let offset = 44;
  for (const chunk of chunks) {
    for (let i = 0; i < chunk.length; i++) {
      view.setInt16(offset, chunk[i], true);
      offset += 2;
    }
  }

  return new Blob([buffer], { type: 'audio/wav' });
}

/**
 * OpenAI-compatible Whisper API ASR Engine
 * Supports OpenAI Whisper, Groq Whisper, local faster-whisper / Speaches / whisper.cpp servers.
 */
export class WhisperApiAsrEngine {
  constructor({ settings, sessionStartTime, onTranscript, onStatus, onError, requestTimer }) {
    this.settings = settings;
    this.sessionStartTime = sessionStartTime;
    this.onTranscript = onTranscript;
    this.requestTimer = requestTimer;
    this.onStatus = onStatus;
    this.onError = onError;

    this.running = false;
    this.preRoll = [];
    this.speechChunks = [];
    this.speechStartOffsetMs = null;
    this.inSpeech = false;
    this.silenceMs = 0;
    this.speechDurationMs = 0;
    this.peakRms = 0;

    this.chunkSeq = 0;
    this.queue = [];
    this.processingQueue = false;
    this.abortController = null;
    this.consecutiveErrors = 0;
  }

  _getEndpoint() {
    const base = (this.settings.whisperBaseUrl || 'https://api.openai.com/v1')
      .trim()
      .replace(/\/+$/, '');
    if (base.endsWith('/audio/transcriptions')) {
      return base;
    }
    return `${base}/audio/transcriptions`;
  }

  async start() {
    const endpoint = this._getEndpoint();
    if (!endpoint.startsWith('http://') && !endpoint.startsWith('https://')) {
      throw new Error('Whisper API Base URL 格式不正确，请以 http:// 或 https:// 开头。');
    }

    const isLocal = isLocalUrl(endpoint);

    if (!isLocal && !(this.settings.whisperApiKey || '').trim()) {
      throw new Error('请先在设置中填写 Whisper API Key（本地服务 localhost 可留空）。');
    }

    this.running = true;
    this.consecutiveErrors = 0;
    this.onStatus?.(
      'listening',
      `Whisper API (${this.settings.whisperModel || 'whisper-1'}) 语音监听中`
    );
  }

  onPcmChunk(pcm16Buffer, rms) {
    if (!this.running) return;

    const samples = new Int16Array(pcm16Buffer);
    const chunkMs = (samples.length / SAMPLE_RATE) * 1000;
    const nowOffset = Math.max(0, Date.now() - this.sessionStartTime);
    const maxChunkMs = Math.max(3000, (this.settings.whisperChunkMaxSec || 8) * 1000);
    const targetSilenceMs = Math.max(300, this.settings.whisperSilenceMs || 700);

    const isLoud = rms >= SPEECH_RMS_THRESHOLD;

    if (!this.inSpeech) {
      this.preRoll.push(samples);
      if (this.preRoll.length > PRE_ROLL_CHUNKS) {
        this.preRoll.shift();
      }
      if (isLoud) {
        this.inSpeech = true;
        this.speechChunks = [...this.preRoll];
        this.preRoll = [];
        this.speechStartOffsetMs = Math.max(0, nowOffset - this.speechChunks.length * chunkMs);
        this.speechDurationMs = this.speechChunks.length * chunkMs;
        this.silenceMs = 0;
        this.peakRms = rms;
      }
      return;
    }

    // Currently collecting speech
    this.speechChunks.push(samples);
    this.speechDurationMs += chunkMs;
    if (rms > this.peakRms) this.peakRms = rms;

    if (isLoud) {
      this.silenceMs = 0;
    } else {
      this.silenceMs += chunkMs;
    }

    const reachedSilenceBoundary =
      this.silenceMs >= targetSilenceMs && this.speechDurationMs >= MIN_SPEECH_MS;
    const reachedMaxDuration = this.speechDurationMs >= maxChunkMs;

    if (reachedSilenceBoundary || reachedMaxDuration) {
      this._flushCurrentSpeech(nowOffset);
    }
  }

  _flushCurrentSpeech(endOffsetMs) {
    const chunks = this.speechChunks;
    const startOffsetMs = this.speechStartOffsetMs ?? endOffsetMs;
    const peakRms = this.peakRms;

    this.inSpeech = false;
    this.speechChunks = [];
    this.speechStartOffsetMs = null;
    this.speechDurationMs = 0;
    this.silenceMs = 0;
    this.peakRms = 0;

    if (chunks.length === 0) return;

    this.chunkSeq += 1;
    const id = `whisper_${this.chunkSeq}`;
    const wavBlob = encodeWavFromInt16Chunks(chunks, SAMPLE_RATE);

    this.queue.push({ id, wavBlob, startOffsetMs, endOffsetMs, peakRms });
    // Prevent unbounded backlog if API is very slow
    if (this.queue.length > 6) {
      this.queue.shift();
    }
    if (!this.processingQueue) this.pending = this._drainQueue();
  }

  async _drainQueue() {
    if (this.processingQueue || !this.running) return;
    this.processingQueue = true;

    while (this.running && this.queue.length > 0) {
      const item = this.queue.shift();
      const finish = this.requestTimer?.begin();
      try {
        const text = await this._transcribeBlob(item.wavBlob);
        finish?.(true);
        this.consecutiveErrors = 0;
        if (!this.running) break;

        const cleaned = (text || '').trim();
        if (cleaned && !this._isHallucination(cleaned, item.peakRms)) {
          this.onTranscript?.({
            id: item.id,
            original: cleaned,
            isFinal: true,
            startOffsetMs: item.startOffsetMs,
            endOffsetMs: item.endOffsetMs,
          });
        }
      } catch (err) {
        finish?.(false);
        if (!this.running || err?.name === 'AbortError') break;
        this.consecutiveErrors += 1;
        const msg = err?.message || String(err);
        if (this.consecutiveErrors >= 3) {
          this.running = false;
          this.onError?.(`Whisper API 连续请求失败: ${msg}`, true);
          break;
        } else {
          this.onError?.(`Whisper 识别片段失败: ${msg}`, false);
        }
      }
    }

    this.processingQueue = false;
  }

  _isHallucination(text, peakRms) {
    if (peakRms < 0.025) {
      return HALLUCINATION_PATTERNS.some((re) => re.test(text));
    }
    return false;
  }

  async _transcribeBlob(wavBlob) {
    const endpoint = this._getEndpoint();
    const formData = new FormData();
    formData.append('file', wavBlob, 'audio.wav');
    formData.append('model', this.settings.whisperModel || 'whisper-1');
    if (this.settings.glossary) formData.append('prompt', this.settings.glossary);
    formData.append('response_format', 'json');

    const langInfo = getSourceLangInfo(this.settings.sourceLang);
    if (this.settings.sourceLang && this.settings.sourceLang !== 'auto' && langInfo?.iso) {
      const iso = langInfo.iso.split('-')[0];
      formData.append('language', iso);
    }

    const headers = {};
    const apiKey = (this.settings.whisperApiKey || '').trim();
    if (apiKey) {
      headers.Authorization = `Bearer ${apiKey}`;
    }

    this.abortController = new AbortController();
    const res = await fetch(endpoint, { redirect: 'error',
      method: 'POST',
      headers,
      body: formData,
      signal: this.abortController.signal,
    });

    if (!res.ok) {
      let detail = '';
      try {
        const errJson = await res.json();
        detail = errJson?.error?.message || JSON.stringify(errJson);
      } catch {
        detail = await res.text().catch(() => '');
      }
      throw new Error(`HTTP ${res.status}${detail ? `: ${detail.slice(0, 140)}` : ''}`);
    }

    const data = await res.json();
    return data?.text || '';
  }

  async finish() {
    if (this.running && this.inSpeech) this._flushCurrentSpeech(Date.now() - this.sessionStartTime);
    await this.pending;
  }

  stop() {
    this.running = false;
    this.queue = [];
    this.preRoll = [];
    this.speechChunks = [];
    this.inSpeech = false;
    if (this.abortController) {
      try {
        this.abortController.abort();
      } catch {}
      this.abortController = null;
    }
  }
}
