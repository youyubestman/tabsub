import { ASR_ENGINES, TRANSLATOR_ENGINES, ANALYZER_ENGINES } from '../shared/constants.js';
import { renderDisplayModeButtons } from './capture-controls.js';
const $ = id => document.getElementById(id);
import { endpoint } from '../shared/storage.js';

export function createSaver(send, onError) {
  let pending = {}, timer, chain = Promise.resolve();
  function flush() {
    clearTimeout(timer);
    if (!Object.keys(pending).length) return chain;
    const patch = pending;
    pending = {};
    chain = chain.then(() => send(patch)).catch(onError);
    return chain;
  }
  function save(patch, immediate = true) {
    // Flush credentials under the previous URL before a preset changes it.
    if (Object.keys(patch).some(k => k.endsWith('BaseUrl'))) flush();
    if (patch.overlayStyle) patch.overlayStyle = {...pending.overlayStyle, ...patch.overlayStyle};
    if (patch.keyTargets) patch.keyTargets = {...pending.keyTargets, ...patch.keyTargets};
    Object.assign(pending, patch);
    clearTimeout(timer);
    if (immediate) return flush();
    timer = setTimeout(flush, 220);
  }
  return {save, flush};
}

export function bindEndpoints(save, getSettings, notify) {
  for (const [id, service] of Object.entries({
    'oai-rt':'openaiRealtime', whisper:'whisper', trans:'translate', analyze:'analyze',
  })) {
    const base = service + 'BaseUrl', secret = service + 'ApiKey';
    const url = document.getElementById('set-' + id + '-url');
    const key = document.getElementById('set-' + id + '-key');
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'mini-btn';
    button.textContent = '授权并应用地址';
    url.after(button);
    url.oninput = () => { key.disabled = true; key.value = ''; };
    button.onclick = async () => {
      try {
        const value = endpoint(url.value.trim());
        const target = new URL(value);
        const origins = [target.protocol + '//' + target.hostname + '/*'];
        if (!await chrome.permissions.request({origins})) throw Error('未授权，继续使用原地址');
        await save({[base]:value});
        if (getSettings()[base] !== value) return;
        url.value = value;
        key.value = getSettings()[secret];
        key.disabled = false;
        notify('已应用接口地址');
      } catch (err) { notify(err.message); }
    };
    key.oninput = () => save({[secret]:key.value.trim(), keyTargets:{[service]:url.value}}, false);
  }
}

export function fillForm(settings) {
  if (!settings) return;

  $('quick-source-lang').value = settings.sourceLang;
  $('quick-target-lang').value = settings.targetLang;
  $('toggle-overlay').checked = settings.showOverlay !== false;
  renderDisplayModeButtons(settings.displayMode);

  $('capture-mode').value = settings.captureMode;
  $('keep-history').checked = settings.keepHistory;
  $('remember-site').checked = settings.rememberSite;
  $('offset').value = settings.offsetMs;
  $('glossary').value = settings.glossary;
  $('price').value = settings.pricePerMillion;
  for (const id of ['oai-rt','whisper','trans','analyze']) $('set-' + id + '-key').disabled = false;
  // ASR
  $('set-asr-engine').value = settings.asrEngine;
  $('set-chrome-local').checked = settings.chromeAsrProcessLocally !== false;
  $('set-oai-rt-url').value = settings.openaiRealtimeBaseUrl || 'https://api.openai.com/v1';
  $('set-oai-rt-key').value = settings.openaiRealtimeApiKey || '';
  $('set-oai-rt-model').value = settings.openaiRealtimeModel || 'gpt-4o-mini-transcribe';
  $('set-oai-rt-silence').value = settings.openaiRealtimeSilenceMs || 500;
  $('set-oai-rt-prompt').value = settings.openaiRealtimePrompt || '';
  $('set-dg-key').value = settings.deepgramApiKey || '';
  $('set-dg-model').value = settings.deepgramModel || 'nova-3';
  $('set-whisper-url').value = settings.whisperBaseUrl || 'https://api.openai.com/v1';
  $('set-whisper-key').value = settings.whisperApiKey || '';
  $('set-whisper-model').value = settings.whisperModel || 'whisper-1';
  $('set-whisper-max-sec').value = settings.whisperChunkMaxSec || 8;
  $('set-whisper-silence').value = settings.whisperSilenceMs || 700;

  // Translator
  $('set-translator-engine').value = settings.translatorEngine;
  $('set-translate-interim').checked = settings.translateInterim !== false;
  $('set-trans-url').value = settings.translateBaseUrl || 'https://api.openai.com/v1';
  $('set-trans-key').value = settings.translateApiKey || '';
  $('set-trans-model').value = settings.translateModel || 'gpt-4o-mini';

  // Analyzer
  $('set-analyzer-engine').value = settings.analyzerEngine || ANALYZER_ENGINES.AUTO;
  $('set-pause-on-analyze').checked = settings.pauseMediaOnAnalyze !== false;
  $('set-analyze-url').value = settings.analyzeBaseUrl || 'https://api.openai.com/v1';
  $('set-analyze-key').value = settings.analyzeApiKey || '';
  $('set-analyze-model').value = settings.analyzeModel || 'gpt-4o-mini';

  // Overlay style
  const st = settings.overlayStyle;
  $('set-orig-size').value = st.fontSize;
  $('val-orig-size').textContent = `${st.fontSize}px`;
  $('set-trans-size').value = st.translatedFontSize;
  $('val-trans-size').textContent = `${st.translatedFontSize}px`;
  $('set-bg-opacity').value = st.bgOpacity;
  $('val-bg-opacity').textContent = `${Math.round(st.bgOpacity * 100)}%`;
  $('set-width').value = st.widthPercent;
  $('val-width').textContent = `${st.widthPercent}%`;
  $('set-max-lines').value = String(st.maxLines);
  $('set-orig-color').value = st.originalColor;
  $('set-trans-color').value = st.translatedColor;
  $('set-overlay-locked').checked = Boolean(st.locked);
}

export function showEnginePanels(settings) {
  if (!settings) return;
  $('asr-cfg-chrome').classList.toggle('is-hidden', settings.asrEngine !== ASR_ENGINES.CHROME_BUILTIN);
  $('asr-cfg-openai-realtime').classList.toggle(
    'is-hidden',
    settings.asrEngine !== ASR_ENGINES.OPENAI_REALTIME
  );
  $('asr-cfg-deepgram').classList.toggle('is-hidden', settings.asrEngine !== ASR_ENGINES.DEEPGRAM);
  $('asr-cfg-whisper').classList.toggle('is-hidden', settings.asrEngine !== ASR_ENGINES.WHISPER_API);

  $('trans-cfg-chrome').classList.toggle(
    'is-hidden',
    settings.translatorEngine !== TRANSLATOR_ENGINES.CHROME_BUILTIN
  );
  $('trans-cfg-openai').classList.toggle(
    'is-hidden',
    settings.translatorEngine !== TRANSLATOR_ENGINES.OPENAI_COMPAT
  );

  $('analyze-cfg-openai').classList.toggle(
    'is-hidden',
    settings.analyzerEngine !== ANALYZER_ENGINES.OPENAI_COMPAT
  );
}

