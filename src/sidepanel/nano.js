import { nanoAvailability, createNano, promptNano } from '../offscreen/translator/nano.js';
import { normalizeTranslatorLang } from '../shared/constants.js';

const examples = {
  en:'Good morning!', ja:'おはようございます。', ko:'좋은 아침입니다.',
  'zh-Hans':'早上好！', 'zh-Hant':'早安！', fr:'Bonjour !', de:'Guten Morgen!',
  es:'¡Buenos días!', ru:'Доброе утро!', pt:'Bom dia!', it:'Buongiorno!',
};

let generation = 0;
export async function refreshNano(settings,visible) {
  const current = ++generation;
  if (!visible) return;
  const status = document.getElementById('nano-status');
  const button = document.getElementById('nano-test');
  const source = normalizeTranslatorLang(settings.sourceLang);
  const sample = examples[source] || examples.en;
  const pair = source + ' → ' + settings.targetLang;
  status.textContent = pair + ' · 正在检测…';
  button.disabled = true;
  const state = await nanoAvailability(settings);
  if (current !== generation) return;
  const available = state === 'available';
  const supported = available || ['downloadable','downloading'].includes(state);
  status.textContent = pair + ' · ' + (available ? '模型已就绪' :
    supported ? '需要下载本地模型' : '当前设备或语言组合不受支持，可尝试 Chrome 内置端侧翻译。');
  button.disabled = !supported;
  button.textContent = available ? '本地试译' : '下载并试译';
  button.onclick = async () => {
    button.disabled = true;
    let session;
    const update = text => { if (current === generation) status.textContent = text; };
    try {
      update('正在加载 Gemini Nano…');
      session = await createNano(settings,{monitor:monitor=>{
        monitor.addEventListener('downloadprogress',e=>update('下载中 ' + Math.round(e.loaded*100)+'%'));
      }});
      const result = await promptNano(session,sample,settings);
      if (!result) throw Error();
      update(sample + ' → ' + result);
      if (current === generation) button.textContent = '本地试译';
    } catch { update('下载或试译失败，请检查设备空间和语言支持。'); }
    finally {
      session?.destroy();
      if (current === generation) button.disabled = false;
    }
  };
}
