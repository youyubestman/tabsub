// A single authorized Qianwen AI region serves both native 千问AI protocols.
export const isStreaming = mode => mode === 'fast';

export function qwen4Endpoints(base) {
  const url = new URL(base);
  const regions = ['cn-beijing.maas.qianwenaiapi.com', 'ap-southeast-1.maas.qianwenaiapi.com'];
  if (!regions.includes(url.hostname) || base !== 'https://' + url.hostname + '/api/v1') {
    throw Error('请选择千问AI北京或新加坡地域');
  }
  return {
    http: url.origin + '/api/v1/services/aigc/multimodal-generation/generation',
    ws: 'wss://' + url.host + '/api-ws/v1/inference',
  };
}

export function qwenChatConfig(settings, service) {
  const base = settings[service + 'BaseUrl'];
  if (!/^https:\/\/(cn-beijing|ap-southeast-1)\.maas\.qianwenaiapi\.com\/compatible-mode\/v1$/.test(base)) {
    throw Error('请选择千问AI北京或新加坡地域');
  }
  const model = settings[service + 'Model'].trim() || (service === 'qwenTranslate' ? 'qwen-flash' : 'qwen-plus');
  return {endpoint:base+'/chat/completions', apiKey:settings[service+'ApiKey']?.trim(),
    model, label:model, qwen:true};
}
