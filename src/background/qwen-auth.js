import { loadSettings } from '../shared/storage.js';
import { isStreaming, qwen4Endpoints } from '../shared/qwen.js';

// Offscreen documents have chrome.runtime only. Never expose the key in a
// WebSocket URL. A short-lived session rule applies only to our own handshake.
const ruleId = 41035;
let writes = Promise.resolve();
let owner;
function serialize(fn) {
  const task = writes.then(fn);
  writes = task.catch(() => {});
  return task;
}

export function bindQwenAuth(port) {
  if (port.name !== 'qwen-handshake' ||
      port.sender?.url !== chrome.runtime.getURL('src/offscreen/offscreen.html') ||
      port.sender.id !== chrome.runtime.id) return;
  let closed = false;
  const release = () => {
    closed = true;
    serialize(async () => {
      if (owner !== port) return;
      await chrome.declarativeNetRequest.updateSessionRules({removeRuleIds:[ruleId]});
      owner = null;
    });
  };
  const timeout = setTimeout(release, 15000);
  port.onDisconnect.addListener(() => { clearTimeout(timeout); release(); });
  serialize(async () => {
    const cfg = await loadSettings();
    const key = cfg.qwen4ApiKey?.trim();
    const ws = qwen4Endpoints(cfg.qwen4BaseUrl).ws;
    if (closed) return;
    if (!key || cfg.asrEngine !== 'qwen-asr' || !isStreaming(cfg.qwenMode) ||
        !await chrome.permissions.contains({origins:[new URL(ws).origin + '/*']})) {
      throw Error('missing permission');
    }
    await chrome.declarativeNetRequest.updateSessionRules({
      removeRuleIds:[ruleId],
      addRules:[{
        id:ruleId,
        condition:{initiatorDomains:[chrome.runtime.id], resourceTypes:['websocket'],
          urlFilter:'|' + ws + '|', isUrlFilterCaseSensitive:true},
        action:{type:'modifyHeaders',requestHeaders:[
          {header:'Authorization', operation:'set', value:'Bearer ' + key},
        ]},
      }],
    });
    owner = port;
    if (!closed) port.postMessage({ws});
  }).catch(() => {
    if (!closed) port.postMessage({error:'请在 千问AI 设置中重新授权流式地址并检查密钥'});
  });
}
