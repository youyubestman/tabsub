import { qwenChatConfig } from '../../shared/qwen.js';
import { isLocalUrl } from '../../shared/storage.js';
import { getTargetLangInfo } from '../../shared/constants.js';

/**
 * OpenAI-compatible Chat Completions Translator
 * Supports OpenAI, DeepSeek, Qwen, OpenRouter, SiliconFlow, local Ollama, etc.
 */
export class OpenAICompatTranslator {
  constructor(settings, onWarning, onUsage, requestTimer) {
    this.requestTimer = requestTimer;
    this.onUsage = onUsage;
    this.settings = settings;
    this.onWarning = onWarning;
    this.contextHistory = []; // Last 2 finalized { original, translated }
    this.warnedError = false;
  }

  updateSettings(settings) {
    this.settings = settings;
    this.warnedError = false;
  }

  _getEndpoint() {
    const base = (this.settings.translateBaseUrl || 'https://api.openai.com/v1')
      .trim()
      .replace(/\/+$/, '');
    if (base.endsWith('/chat/completions')) {
      return base;
    }
    return `${base}/chat/completions`;
  }

  async translate(text, { targetLang, isFinal = true, signal }) {
    const clean = (text || '').trim();
    if (!clean) return '';

    const qwen = this.settings.translatorEngine === 'qwen' && qwenChatConfig(this.settings,'qwenTranslate');
    const endpoint = qwen ? qwen.endpoint : this._getEndpoint();
    const apiKey = qwen ? qwen.apiKey : (this.settings.translateApiKey || '').trim();
    const isLocal = isLocalUrl(endpoint);

    if (!isLocal && !apiKey) {
      if (!this.warnedError) {
        this.warnedError = true;
        this.onWarning?.(qwen ? '请先授权千问AI翻译地址并填写 API Key' : '未填写翻译 API Key，已暂时跳过翻译（本地 Ollama 等服务可留空）。');
      }
      return '';
    }

    const tgtLabel = getTargetLangInfo(targetLang)?.label || targetLang;
    const contextBlock =
      this.contextHistory.length > 0
        ? `\n前文语境参考（无需重复翻译）：\n${this.contextHistory
            .map((c) => `- 原文: ${c.original}\n  译文: ${c.translated}`)
            .join('\n')}`
        : '';

    const messages = [
      {
        role: 'system',
        content: `你是一位专业实时视频字幕译者。请将用户提供的口语字幕自然、简洁、准确地翻译成${tgtLabel}。只输出译文本身，不要加引号、解释或多余前后缀。${contextBlock}`,
      },
      {
        role: 'user',
        content: clean,
      },
    ];

    const headers = {
      'Content-Type': 'application/json',
    };
    if (apiKey) {
      headers.Authorization = `Bearer ${apiKey}`;
    }

    const finish = this.requestTimer?.begin();
    try {
      const res = await fetch(endpoint, { redirect: 'error',
        method: 'POST',
        headers,
        signal,
        body: JSON.stringify({
          ...(qwen && {enable_thinking:false}),
          model: qwen ? qwen.model : this.settings.translateModel || 'gpt-4o-mini',
          temperature: 0.2,
          max_tokens: 240,
          messages,
        }),
      });

      if (!res.ok) {
        if (qwen) throw Error('千问AI翻译 HTTP ' + res.status + '，请检查地域、密钥、模型和额度');
        const body = await res.text().catch(() => '');
        throw new Error(`HTTP ${res.status} ${body.slice(0, 100)}`);
      }

      const data = await res.json();
      finish?.(!signal?.aborted);
      this.onUsage?.(data.usage);
      if (signal?.aborted) return '';
      const translated = (data?.choices?.[0]?.message?.content || '').trim();

      if (isFinal && translated) {
        this.contextHistory.push({ original: clean, translated });
        if (this.contextHistory.length > 2) {
          this.contextHistory.shift();
        }
      }

      return translated;
    } catch (err) {
      finish?.(false);
      if (err?.name === 'AbortError') return '';
      if (!this.warnedError) {
        this.warnedError = true;
        this.onWarning?.(`自定义翻译请求失败: ${err?.message || err}`);
      }
      return '';
    }
  }

  destroy() {
    this.contextHistory = [];
  }
}
