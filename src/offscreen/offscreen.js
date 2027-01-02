import { NanoTranslator } from './translator/nano.js';
import { QwenLiveEngine } from './asr/qwen-live.js';
import { isLiveTranslation, isStreaming } from '../shared/qwen.js';
import { QwenStreamingEngine } from './asr/qwen-streaming.js';
import { RequestTimer, FirstTextTimer } from './latency.js';
import { TranslationScheduler } from './translator/scheduler.js';
import {
  MSG,
  ASR_ENGINES,
  TRANSLATOR_ENGINES,
  DISPLAY_MODES,
} from '../shared/constants.js';
import { ChromeBuiltinAsrEngine } from './asr/builtin-asr.js';
import { OpenAIRealtimeAsrEngine } from './asr/openai-realtime-asr.js';
import { QwenAsrEngine } from './asr/qwen-asr.js';
import { ChromeBuiltinTranslator } from './translator/builtin-translator.js';
import { OpenAICompatTranslator } from './translator/openai-translator.js';

let scheduler, engineId, metrics;
const pendingFinals = new Set();
function report() { sendMsg({type:'METRICS', metrics}); }
function publishLatency(key) {
  return value => {
    if (!isRunning || !metrics) return;
    metrics[key] = value;
    report();
  };
}
const streaming = new FirstTextTimer(publishLatency('firstText'));
const asrRequest = new RequestTimer(publishLatency('asrRequest'));
const translation = new RequestTimer(publishLatency('translation'));

function usage(data) {
  metrics.requests++;
  metrics.tokens += Number(data?.total_tokens) || 0;
  if (!data?.total_tokens) metrics.missingUsage = true;
  report();
}
function resetTranslator(settings) {
  translation.reset();
  delete metrics.translateMs;
  clearTimeout(interimTimer);
  interimAbortController?.abort();
  lastInterimTranslatedText = '';
  scheduler?.destroy();
  translatorEngine = createTranslator(settings);
  scheduler = translatorEngine && new TranslationScheduler(translatorEngine);
}

let mediaStream = null;
let audioContext = null;
let workletNode = null;
let currentWorkletSampleRate = 16000;
let sourceNode = null;
let silentGain = null;

let asrEngine = null;
let translatorEngine = null;
let currentSettings = null;
let sessionStartTime = Date.now();
let isRunning = false;
let suspended = false;
let lastPartial = null;
let playbackTasks = Promise.resolve();

function finalizePartial(endOffsetMs) {
  if (lastPartial?.original) {
    handleTranscriptFromAsr({...lastPartial, isFinal:true, endOffsetMs});
  }
}

let lastLevelSentAt = 0;
let lastInterimTranslateAt = 0;
let lastInterimTranslatedText = '';
let interimAbortController = null;
let interimTimer = null;

function sendMsg(message) {
  chrome.runtime.sendMessage(message).catch(() => {});
}

function sendStatus(captureStatus, statusDetail) {
  sendMsg({
    type: MSG.OFFSCREEN_STATUS,
    captureStatus,
    statusDetail,
  });
}

function sendError(error, fatal = false) {
  sendMsg({
    type: MSG.OFFSCREEN_ERROR,
    error,
    fatal,
  });
}

function sendModelProgress(progress) {
  sendMsg({
    type: MSG.OFFSCREEN_MODEL_PROGRESS,
    progress: {
      ...progress,
      timestamp: Date.now(),
    },
  });
}

function createTranslator(settings) {
  if (isLiveTranslation(settings)) return null;
  const onWarning = (warnText) => sendError(warnText, false);
  const onProgress = (info) => sendModelProgress(info);
  if (
    settings.translatorEngine === TRANSLATOR_ENGINES.DISABLED ||
    settings.displayMode === DISPLAY_MODES.ORIGINAL_ONLY
  ) {
    return null;
  }
  if ([TRANSLATOR_ENGINES.OPENAI_COMPAT, TRANSLATOR_ENGINES.QWEN].includes(settings.translatorEngine)) {
    return new OpenAICompatTranslator(settings, onWarning, usage, translation);
  }
  if (settings.translatorEngine === TRANSLATOR_ENGINES.NANO) return new NanoTranslator(onWarning);
  return new ChromeBuiltinTranslator(onWarning, onProgress);
}

function getRequiredSampleRate(settings) {
  if (settings.asrEngine === ASR_ENGINES.CHROME_BUILTIN) return 0;
  return settings?.asrEngine === ASR_ENGINES.OPENAI_REALTIME ? 24000 : 16000;
}

function detachWorklet() {
  if (workletNode) {
    try {
      workletNode.port.onmessage = null;
      workletNode.port.postMessage?.({stop:true});
      sourceNode?.disconnect(workletNode);
      workletNode.disconnect();
    } catch {}
    workletNode = null;
  }

}

function attachWorklet(targetSampleRate) {
  detachWorklet();
  currentWorkletSampleRate = targetSampleRate;
  const chunkSamples = Math.round(targetSampleRate * 0.1); // 100ms chunks

  workletNode = new AudioWorkletNode(audioContext, 'pcm-capture-processor', {
    processorOptions: {
      meterOnly: !targetSampleRate,
      targetSampleRate,
      chunkSamples,
    },
  });

  workletNode.port.onmessage = (event) => {
    if (!isRunning || suspended) return;
    const { pcm16, rms } = event.data || {};
    const now = Date.now();
    if (now - lastLevelSentAt >= 85) {
      lastLevelSentAt = now;
      const normalized = Math.min(1, Math.pow(rms * 6.5, 0.72));
      sendMsg({
        type: MSG.OFFSCREEN_AUDIO_LEVEL,
        level: normalized,
      });
    }
    if (asrEngine && typeof asrEngine.onPcmChunk === 'function' && pcm16) {
      if (asrEngine.onPcmChunk(pcm16, rms) === true) streaming.sent(rms);
    }
  };

  sourceNode.connect(workletNode);
  workletNode.connect(silentGain);
}

function createAsrEngine(settings) {
  delete metrics.segmentMs;
  streaming.reset();
  asrRequest.reset();
  const id = engineId = crypto.randomUUID();
  const current = fn => (...args) => { if (id === engineId && isRunning) fn(...args); };
  const common = {
    settings,
    mediaStream,
    sessionStartTime,
    requestTimer: asrRequest,
    onTranslation: current((itemId, translated) => sendMsg({
      type:MSG.OFFSCREEN_TRANSLATION, id:id + ':' + itemId, translated, isFinal:true,
    })),
    onTranscript: current(item => {
      if (!suspended && ((settings.asrEngine === ASR_ENGINES.QWEN && isStreaming(settings.qwenMode)) ||
          settings.asrEngine === ASR_ENGINES.OPENAI_REALTIME)) {
        streaming.result(item);
      }
      handleTranscriptFromAsr({...item, id:id + ":" + item.id});
    }),
    onStatus: current((status, detail) => {
      if (status === 'reconnecting') streaming.reset();
      sendStatus(status, detail);
    }),
    onError: current(sendError),
    onProgress: current(sendModelProgress),
  };

  if (settings.asrEngine === ASR_ENGINES.OPENAI_REALTIME) {
    return new OpenAIRealtimeAsrEngine(common);
  }
  if (settings.asrEngine === ASR_ENGINES.QWEN) {
    if (isLiveTranslation(settings)) return new QwenLiveEngine(common);
    return isStreaming(settings.qwenMode) ? new QwenStreamingEngine(common) : new QwenAsrEngine(common);
  }
  return new ChromeBuiltinAsrEngine(common);
}

function shouldTranslate() {
  if (!currentSettings || !translatorEngine) return false;
  if (currentSettings.translatorEngine === TRANSLATOR_ENGINES.DISABLED) return false;
  if (currentSettings.displayMode === DISPLAY_MODES.ORIGINAL_ONLY) return false;
  return true;
}

function handleTranscriptFromAsr(item) {
  if (!isRunning) return;
  if (!item.isFinal) lastPartial = item;
  else if (lastPartial?.id === item.id) lastPartial = null;

  sendMsg({
    type: MSG.OFFSCREEN_TRANSCRIPT,
    id: item.id,
    sourceLang: isLiveTranslation(currentSettings) ? 'auto' : currentSettings.sourceLang,
    original: item.original,
    translated: item.translated || '',
    isFinal: item.isFinal,
    startOffsetMs: item.startOffsetMs,
    endOffsetMs: item.endOffsetMs,
    timestamp: Date.now(),
  });

  if (item.isFinal && currentSettings.asrEngine === ASR_ENGINES.CHROME_BUILTIN) {
    metrics.segmentMs = Math.max(0, Date.now() - sessionStartTime - item.startOffsetMs);
    report();
  }
  if (!shouldTranslate()) return;

  if (item.isFinal) {
    clearTimeout(interimTimer);
    if (interimAbortController) {
      try {
        interimAbortController.abort();
      } catch {}
      interimAbortController = null;
    }
    lastInterimTranslatedText = '';
    const task = translateAndDispatch(item.id, item.original, true);
    pendingFinals.add(task);
    task.finally(() => pendingFinals.delete(task));
  } else if (currentSettings.translateInterim) {
    scheduleInterimTranslate(item.id, item.original);
  }
}

function scheduleInterimTranslate(id, text) {
  const trimmed = (text || '').trim();
  if (!trimmed || trimmed === lastInterimTranslatedText) return;

  const isLocal = [TRANSLATOR_ENGINES.CHROME_BUILTIN, TRANSLATOR_ENGINES.NANO].includes(currentSettings.translatorEngine);
  const minInterval = isLocal ? 380 : 950;
  const elapsed = Date.now() - lastInterimTranslateAt;

  clearTimeout(interimTimer);

  const run = () => {
    if (!isRunning || !shouldTranslate()) return;
    lastInterimTranslateAt = Date.now();
    lastInterimTranslatedText = trimmed;

    if (interimAbortController) {
      try {
        interimAbortController.abort();
      } catch {}
    }
    interimAbortController = new AbortController();
    translateAndDispatch(id, trimmed, false, interimAbortController.signal);
  };

  if (elapsed >= minInterval) {
    run();
  } else {
    interimTimer = setTimeout(run, minInterval - elapsed);
  }
}

async function translateAndDispatch(id, text, isFinal, signal) {
  if (!translatorEngine || !currentSettings) return;
  try {
    const started = performance.now();
    const active = scheduler;
    const translated = await active.translate(text, {
      sourceLang: currentSettings.sourceLang,
      targetLang: currentSettings.targetLang,
      isFinal,
      signal,
    });
    if (!isRunning || !translated || active !== scheduler || signal?.aborted) return;
    if (isFinal && [TRANSLATOR_ENGINES.CHROME_BUILTIN, TRANSLATOR_ENGINES.NANO].includes(currentSettings.translatorEngine)) {
      metrics.translateMs = Math.round(performance.now() - started);
      report();
    }
    sendMsg({
      type: MSG.OFFSCREEN_TRANSLATION,
      id,
      translated,
      isFinal,
    });
  } catch {
    // Non-fatal translation error handled inside engine
  }
}

async function startCapturePipeline(streamId, settings, startTime, waitForPlayer = false) {
  await stopCapturePipeline();

  currentSettings = settings;
  sessionStartTime = startTime || Date.now();

  // 1. Redeem tabCapture streamId via getUserMedia
  try {
    mediaStream = await navigator.mediaDevices.getUserMedia({
      audio: {
        mandatory: {
          chromeMediaSource: 'tab',
          chromeMediaSourceId: streamId,
        },
      },
      video: false,
    });
  } catch (err) {
    throw new Error(`获取标签页音频流失败: ${err?.message || err}`);
  }

  // 2. Route captured audio back to speakers so tab is NEVER muted,
  //    and tap into AudioWorklet for 16kHz PCM + real-time RMS meter
  audioContext = new AudioContext();
  if (audioContext.state === 'suspended') {
    await audioContext.resume().catch(() => {});
  }

  sourceNode = audioContext.createMediaStreamSource(mediaStream);
  // Direct pass-through to user's speakers
  sourceNode.connect(audioContext.destination);

  // AudioWorklet for PCM16 capture (16kHz or 24kHz) + volume metering
  const workletUrl = chrome.runtime.getURL('src/audio/pcm-worklet.js');
  await audioContext.audioWorklet.addModule(workletUrl);

  // Connect worklet through silent gain so Chromium keeps processing it without echoing
  silentGain = audioContext.createGain();
  silentGain.gain.value = 0;
  silentGain.connect(audioContext.destination);

  if (!waitForPlayer) attachWorklet(getRequiredSampleRate(settings));

  // Watch for tab stream ending externally
  const [audioTrack] = mediaStream.getAudioTracks();
  if (audioTrack) {
    audioTrack.onended = () => {
      if (isRunning) {
        sendError('标签页音频流已中断。', true);
      }
    };
  }

  // 3. Init Translator & ASR
  isRunning = true;
  metrics = {requests:0, tokens:0};
  resetTranslator(settings);
  suspended = waitForPlayer;
  lastPartial = null;
  if (suspended) {
    sendStatus('waiting','等待音视频播放 · 无播放器时可切换手动模式');
    return;
  }
  asrEngine = createAsrEngine(settings);

  try {
    await asrEngine.start();
    // Pre-warm built-in translator immediately so loading progress shows right away instead of lagging on first utterance
    if (translatorEngine && typeof translatorEngine.warmup === 'function') {
      translatorEngine.warmup({
        sourceLang: settings.sourceLang,
        targetLang: settings.targetLang,
      });
    }
  } catch (err) {
    await stopCapturePipeline();
    throw err;
  }
}

async function applySettingsHotUpdate(newSettings) {
  if (!isRunning || !currentSettings) {
    currentSettings = newSettings;
    return;
  }

  const prev = currentSettings;
  // Restart ASR engine seamlessly on the existing MediaStream if ASR settings changed
  const asrChanged =
    prev.asrEngine !== newSettings.asrEngine ||
    prev.sourceLang !== newSettings.sourceLang ||
    prev.chromeAsrProcessLocally !== newSettings.chromeAsrProcessLocally ||
    prev.openaiRealtimeBaseUrl !== newSettings.openaiRealtimeBaseUrl ||
    prev.openaiRealtimeApiKey !== newSettings.openaiRealtimeApiKey ||
    prev.openaiRealtimeModel !== newSettings.openaiRealtimeModel ||
    prev.openaiRealtimePrompt !== newSettings.openaiRealtimePrompt ||
    prev.openaiRealtimeSilenceMs !== newSettings.openaiRealtimeSilenceMs ||
    (newSettings.asrEngine === ASR_ENGINES.QWEN && (
      (isLiveTranslation(newSettings) && prev.targetLang !== newSettings.targetLang) ||
      prev.qwenMode !== newSettings.qwenMode ||
      prev.qwen4BaseUrl !== newSettings.qwen4BaseUrl ||
      prev.qwen4ApiKey !== newSettings.qwen4ApiKey ||
      prev.qwenSilenceMs !== newSettings.qwenSilenceMs
    ));
  currentSettings = newSettings;

  // Rebuild translator if translation engine or display mode changed
  const translatorChanged =
    isLiveTranslation(prev) !== isLiveTranslation(newSettings) ||
    prev.sourceLang !== newSettings.sourceLang ||
    prev.targetLang !== newSettings.targetLang ||
    prev.translatorEngine !== newSettings.translatorEngine ||
    prev.displayMode !== newSettings.displayMode ||
    prev.qwenTranslateBaseUrl !== newSettings.qwenTranslateBaseUrl ||
    prev.qwenTranslateApiKey !== newSettings.qwenTranslateApiKey ||
    prev.qwenTranslateModel !== newSettings.qwenTranslateModel ||
    prev.translateBaseUrl !== newSettings.translateBaseUrl ||
    prev.translateApiKey !== newSettings.translateApiKey ||
    prev.translateModel !== newSettings.translateModel;

  if (translatorChanged) {
    resetTranslator(newSettings);
  } else if (translatorEngine?.updateSettings) {
    translatorEngine.updateSettings(newSettings);
  }

  if (!newSettings.translateInterim) {
    clearTimeout(interimTimer);
    interimAbortController?.abort();
  }
  if (!asrChanged && asrEngine) asrEngine.settings = newSettings;

  if (asrChanged && mediaStream && !suspended) {
    try {
      engineId = null;
      lastPartial = null;
      asrEngine?.stop?.();
      const neededRate = getRequiredSampleRate(newSettings);
      if (audioContext && sourceNode && silentGain && neededRate !== currentWorkletSampleRate) {
        attachWorklet(neededRate);
      }
      sendStatus('starting', '正在切换语音识别引擎/语言...');
      asrEngine = createAsrEngine(newSettings);
      await asrEngine.start();
    } catch (err) {
      sendError(err?.message || String(err), true);
    }
  }
}

// Keep the tab stream and speaker path alive; stop recognition immediately on pause.
// This also gates built-in SpeechRecognition, which bypasses the PCM worklet.
async function setPlayback({playing, reset, startTime, phase, detail}) {
  if (!isRunning) return;
  if (!playing || reset || startTime) {
    suspended = true;
    streaming.reset();
    detachWorklet();
    clearTimeout(interimTimer);
    interimAbortController?.abort();
    sendMsg({type:MSG.OFFSCREEN_AUDIO_LEVEL, level:0});
    if (phase === 'paused') {
      // Do not flush a new audio request or wait for a cloud response on pause.
      engineId = null;
      asrEngine?.stop();
      asrEngine = null;
      if (!reset) finalizePartial(Date.now() - sessionStartTime);
    } else if (!reset && asrEngine) {
      const finish = asrEngine.finish?.();
      if (finish) {
        let timeout;
        await Promise.race([finish, new Promise(resolve => {
          timeout = setTimeout(resolve, phase === 'ended' ? 12000 : 2500);
        })]);
        clearTimeout(timeout);
      }
      finalizePartial(Date.now()-sessionStartTime);
    }
    if (phase === 'ended' && pendingFinals.size) {
      let timer;
      await Promise.race([Promise.allSettled([...pendingFinals]),
        new Promise(resolve => { timer = setTimeout(resolve, 2500); })]);
      clearTimeout(timer);
    }
    engineId = null;
    asrEngine?.stop();
    asrEngine = null;
    asrRequest.reset();
    lastPartial = null;
    if (reset || startTime) resetTranslator(currentSettings);
    if (startTime) {
      sessionStartTime = startTime;
      metrics = {requests:0,tokens:0};
    }
  }
  if (!playing) {
    sendStatus(phase,detail);
    return;
  }
  if (!suspended) return;
  suspended = false;
  // Drop any partly filled audio chunk left over from before a seek/pause.
  attachWorklet(getRequiredSampleRate(currentSettings));
  asrEngine = createAsrEngine(currentSettings);
  sendStatus('starting','正在恢复识别…');
  const engine = asrEngine;
  engine.start().catch(err => {
    if (isRunning && asrEngine === engine) sendError(err.message, true);
  });
}

async function stopCapturePipeline(drain = false) {
  if (workletNode) workletNode.port.onmessage = null;
  if (drain && isRunning) {
    mediaStream?.getTracks().forEach(track => { track.onended = null; track.stop(); });
    clearTimeout(interimTimer);
    interimAbortController?.abort();
    let timer;
    const drainQueue = async () => {
      await asrEngine?.finish?.();
      await Promise.allSettled([...pendingFinals]);
    };
    await Promise.race([drainQueue(), new Promise(resolve => {
      timer = setTimeout(() => {
        sendMsg({type:MSG.NOTIFICATION,text:'等待超过 12 秒，末尾字幕可能不完整'});
        resolve();
      }, 12000);
    })]);
    clearTimeout(timer);
  }
  engineId = null;
  streaming.reset();
  asrRequest.reset();
  translation.reset();
  isRunning = false;
  clearTimeout(interimTimer);
  interimTimer = null;
  lastInterimTranslatedText = '';

  if (interimAbortController) {
    try {
      interimAbortController.abort();
    } catch {}
    interimAbortController = null;
  }

  if (asrEngine) {
    try {
      asrEngine.stop();
    } catch {}
    asrEngine = null;
  }

  if (translatorEngine) {
    try {
      scheduler?.destroy();
      scheduler = null;
    } catch {}
    translatorEngine = null;
  }

  detachWorklet();

  if (silentGain) {
    try {
      silentGain.disconnect();
    } catch {}
    silentGain = null;
  }

  if (sourceNode) {
    try {
      sourceNode.disconnect();
    } catch {}
    sourceNode = null;
  }

  if (audioContext) {
    try {
      await audioContext.close();
    } catch {}
    audioContext = null;
  }

  if (mediaStream) {
    for (const track of mediaStream.getTracks()) {
      try {
        track.stop();
      } catch {}
    }
    mediaStream = null;
  }

  sendMsg({ type: MSG.OFFSCREEN_AUDIO_LEVEL, level: 0 });
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (!message || !message.type) return false;

  if (message.type === MSG.OFFSCREEN_START) {
    startCapturePipeline(message.streamId, message.settings, message.sessionStartTime, message.waitForPlayer)
      .then(() => sendResponse({ ok: true }))
      .catch((err) => sendResponse({ ok: false, error: err?.message || String(err) }));
    return true;
  }

  if (message.type === 'FOLLOW_PLAYBACK') {
    playbackTasks = playbackTasks.then(() => setPlayback(message))
      .then(() => sendResponse({ok:true}), err => sendResponse({ok:false,error:err.message}));
    return true;
  }

  if (message.type === MSG.OFFSCREEN_STOP) {
    playbackTasks.then(() => stopCapturePipeline(true))
      .then(() => sendResponse({ ok: true }))
      .catch(() => sendResponse({ ok: true }));
    return true;
  }

  if (message.type === MSG.OFFSCREEN_UPDATE_SETTINGS) {
    applySettingsHotUpdate(message.settings)
      .then(() => sendResponse({ ok: true }))
      .catch(() => sendResponse({ ok: false }));
    return true;
  }

  return false;
});
