import { languageHints } from './qwen-asr.js';
import { qwenSocket } from '../../shared/qwen.js';

const RATE = 16000;
const SAMPLES_MS = RATE / 1000;

export class QwenStreamingEngine {
  constructor({settings, sessionStartTime, onTranscript, onTranslation, onError, onStatus}) {
    Object.assign(this,{settings,sessionStartTime,onTranscript,onTranslation,onError,onStatus});
    this.attempt = 0;
  }

  async start() {
    this.url = qwenSocket(this.settings);
    if (!this.settings.qwen4ApiKey?.trim()) throw Error('请先授权地址并填写千问AI API Key');
    if (!this.stopped && !this.ending) this.connect();
  }

  connect() {
    const task = this.task = {
      id:crypto.randomUUID(), samples:0, queued:[], lastFinal:0,
    };
    this.onStatus('starting','正在连接 千问AI 流式识别…');
    task.timeout = setTimeout(() => this.failed(task,'千问AI流式连接超时'),12000);
    try {
      const port = task.port = chrome.runtime.connect({name:'qwen-handshake'});
      port.onDisconnect.addListener(() => {
        if (task.port) this.failed(task,'千问AI握手授权失败，请重新授权地址',true);
      });
      port.onMessage.addListener(reply => {
        if (task !== this.task || task.socket) return;
        if (reply.ws !== this.url) return this.failed(task, reply.error || '千问AI地址已改变，请重新启动',true);
        try {
          const socket = task.socket = new WebSocket(this.url);
          socket.onopen = () => {
            if (task !== this.task) return;
            this.release(task);
            this.configure(task);
          };
          socket.onmessage = event => this.receive(task,event.data);
          socket.onerror = socket.onclose = () => this.failed(task,'千问AI连接失败，请检查地域、密钥及网络');
        } catch { this.failed(task,'无法打开千问AI流式连接',true); }
      });
    } catch { this.failed(task,'无法申请千问AI握手授权',true); }
  }

  configure(task) {
    this.command(task,'run-task',{
      task_group:'audio', task:'asr', function:'recognition',
      model:'qwen-audio-4-asr-streaming',
      parameters:{format:'pcm', sample_rate:RATE, intermediate_result_enabled:true,
        max_sentence_silence:this.settings.qwenSilenceMs || 500,
        ...languageHints(this.settings.sourceLang)}, input:{},
    });
  }

  ready(task,label) {
    if (task.ready) return;
    clearTimeout(task.timeout);
    task.ready = true;
    this.onStatus('listening', label);
    for (const chunk of task.queued.splice(0)) this.sendAudio(task,chunk);
    if (this.ending && task === this.task) this.endTask(task);
  }

  command(task,action,payload) {
    try {
      task.socket.send(JSON.stringify({header:{action,task_id:task.id,streaming:'duplex'},payload}));
    } catch { this.failed(task,'千问AI任务发送失败'); }
  }

  receive(task,raw) {
    if (this.task !== task) return;
    let msg;
    try { msg = JSON.parse(raw); } catch { return this.failed(task,'千问AI返回的数据格式异常'); }
    const header = msg?.header;
    if (header?.task_id !== task.id) return;
    switch (header.event) {
      case 'task-started':
        this.ready(task,'千问AI 极速识别中');
        break;
      case 'result-generated':
        if (task.ready) this.result(task,msg.payload?.output?.sentence);
        break;
      case 'task-failed':
        this.failed(task,'千问AI任务失败，请检查模型权限、地域和额度',true);
        break;
      case 'task-finished':
        this.failed(task,'千问AI流式会话已结束');
        break;
    }
  }

  onPcmChunk(buffer) {
    const task = this.task;
    if (!task || this.ending || this.stopped) return false;
    const chunk = {buffer, offset:Math.max(0,Date.now()-this.sessionStartTime-buffer.byteLength/32)};
    if (task.ready) return this.sendAudio(task,chunk);
    task.queued.push(chunk);
    if (task.queued.length > 30) task.queued.shift();
    return false;
  }

  audioPayload(buffer) { return buffer; }

  sendAudio(task,{buffer,offset}) {
    if (task !== this.task) return false;
    if (task.socket.bufferedAmount > RATE * 6) return this.failed(task,'千问AI音频发送积压');
    try { task.socket.send(this.audioPayload(buffer)); }
    catch { return this.failed(task,'千问AI音频发送失败'); }
    task.offset ??= offset;
    task.samples += buffer.byteLength / 2;
    return true;
  }

  result(task,s) {
    if (!s || typeof s.text !== 'string' || s.heartbeat || !Number.isInteger(s.sentence_id) || s.sentence_id <= task.lastFinal) return;
    const final = s.sentence_end === true;
    const original = s.text?.trim() || (final && task.partial?.number === s.sentence_id ? task.partial.text : '');
    if (!original) return;
    this.attempt = 0;
    const begin = s.begin_time ?? 0;
    const end = s.end_time ?? task.samples / SAMPLES_MS;
    const item = {id:task.id+'_'+s.sentence_id, original, isFinal:final,
      startOffsetMs:task.offset+begin, endOffsetMs:task.offset+end};
    task.partial = final ? null : {number:s.sentence_id,text:original,item};
    if (final) task.lastFinal = s.sentence_id;
    this.onTranscript(item);
  }

  release(task) {
    const port = task.port;
    task.port = null;
    port?.disconnect();
  }

  close(task) {
    this.task = null;
    clearTimeout(task.timeout);
    this.release(task);
    task.socket?.close();
    task.done?.();
  }

  failed(task,message,fatal = false) {
    if (task !== this.task) return;
    if (task.partial && !this.stopped) {
      this.onTranscript({...task.partial.item,isFinal:true});
    }
    this.close(task);
    if (this.ending || this.stopped) return;
    if (fatal || ++this.attempt > 3) return this.onError(message,true);
    this.onStatus('reconnecting',message + '，正在重连…');
    this.retry = setTimeout(() => { if (!this.ending && !this.stopped) this.connect(); },500 * 2 ** (this.attempt-1));
  }

  endTask(task) {
    this.command(task,'finish-task',{input:{}});
  }

  async finish() {
    this.ending = true;
    clearTimeout(this.retry);
    const task = this.task;
    if (task) {
      const done = new Promise(resolve => { task.done = resolve; });
      clearTimeout(task.timeout);
      task.timeout = setTimeout(() => this.failed(task,'等待千问AI收尾超时'),4000);
      if (task.ready) this.endTask(task);
      else if (!task.queued.length) this.close(task);
      await done;
    }
  }

  stop() {
    this.stopped = true;
    clearTimeout(this.retry);
    if (this.task) this.close(this.task);
  }
}
