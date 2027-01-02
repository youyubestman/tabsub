import { SegmentedAsrEngine } from './segmented-asr.js';
import { getSourceLangInfo } from '../../shared/constants.js';
import { qwen4Endpoints } from '../../shared/qwen.js';

function encodeAudio(bytes) {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 8192) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
  }
  return 'data:audio/wav;base64,' + btoa(binary);
}

export function languageHints(sourceLang) {
  if (!sourceLang || sourceLang === 'auto') return {};
  return {language_hints:[getSourceLangInfo(sourceLang).iso.split('-')[0]]};
}

export class QwenAsrEngine extends SegmentedAsrEngine {
  provider = 'qwen';
  label = '千问AI';

  async start() {
    this.url = qwen4Endpoints(this.settings.qwen4BaseUrl).http;
    if (!this.settings.qwen4ApiKey?.trim()) throw Error('请先授权地址并填写千问AI API Key');
    this.running = true;
    this.consecutiveErrors = 0;
    this.onStatus?.('listening', '千问AI 精准模式 · 分段识别中');
  }

  async _transcribeBlob(wav) {
    const {qwen4ApiKey:key, sourceLang} = this.settings;
    this.abortController = new AbortController();
    const signal = AbortSignal.any([this.abortController.signal, AbortSignal.timeout(20000)]);
    const bytes = new Uint8Array(await wav.arrayBuffer());
    signal.throwIfAborted();
    const audio = {type:'input_audio', input_audio:{data:encodeAudio(bytes)}};
    const messages = [{role:'user', content:[audio]}];
    const body = {
      model:'qwen-audio-4-asr', input:{messages},
      parameters:{format:'wav', sample_rate:16000, ...languageHints(sourceLang)},
    };
    const response = await fetch(this.url, {
      method:'POST', redirect:'error', signal,
      headers:{Authorization:'Bearer ' + key.trim(), 'Content-Type':'application/json'},
      body:JSON.stringify(body),
    }).catch(err => {
      if (signal.aborted) throw signal.reason;
      throw Error('请检查网络和千问AI地址，并点击「授权并应用地址」', {cause:err});
    });
    if (!response.ok) {
      const hint = {401:'请检查密钥和地域', 403:'请检查模型访问权限', 429:'请求过多或额度不足'};
      throw Error('HTTP ' + response.status + ' ' + (hint[response.status] || '请检查千问AI地址和模型名称'));
    }
    const data = await response.json();
    const text = data?.text ?? data?.sentence?.text ?? data?.output?.text ?? data?.output?.sentence?.text;
    if (typeof text !== 'string') throw Error('千问AI未返回有效的转写文本');
    return text;
  }
}
