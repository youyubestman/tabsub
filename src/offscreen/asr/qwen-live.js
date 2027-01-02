import { QwenStreamingEngine } from './qwen-streaming.js';

// Source and translation events have distinct IDs and can overlap across speakers.
export class QwenLiveEngine extends QwenStreamingEngine {
  configure(task) {
    task.lines = new Map();
    task.sources = new Map();
    this.sendEvent(task,'session.update',{session:{
      input_modalities:['audio'], output_modalities:['text'],
      translation:{language:this.settings.targetLang.split('-')[0]},
    }});
  }

  sendEvent(task,type,fields = {}) {
    try { task.socket.send(JSON.stringify({event_id:crypto.randomUUID(),type,...fields})); }
    catch { this.failed(task,'千问AI同传请求发送失败'); }
  }

  audioPayload(buffer) {
    const bytes = new Uint8Array(buffer);
    let binary = '';
    for (let i=0; i<bytes.length; i+=8192) {
      binary += String.fromCharCode(...bytes.subarray(i,i+8192));
    }
    return JSON.stringify({event_id:crypto.randomUUID(),type:'input_audio_buffer.append',audio:btoa(binary)});
  }

  endTask(task) {
    this.sendEvent(task,'session.finish');
  }

  receive(task,raw) {
    if (task !== this.task) return;
    let event;
    try { event = JSON.parse(raw); }
    catch { return this.failed(task,'千问AI同传数据格式异常'); }
    const type = event?.type;
    if (typeof type !== 'string') return;
    if (type === 'error') return this.failed(task,'千问AI同传失败，请检查地域、模型权限和额度',true);
    if (type === 'session.updated') return this.ready(task,'千问AI 实时同传中');
    if (type === 'session.finished') return this.failed(task,'千问AI同传已结束');
    if (!task.ready) return;

    if (type === 'conversation.item.created') {
      if (event.item?.role === 'assistant' && event.item.id && event.previous_item_id) {
        task.sources.set(event.item.id,event.previous_item_id);
        if (task.sources.size > 128) task.sources.delete(task.sources.keys().next().value);
      }
      return;
    }
    const translation = type === 'response.text.delta' || type === 'response.text.done';
    const source = translation ? task.sources.get(event.item_id) : event.item_id;
    if (!source) return;
    const now = task.samples / 16;
    let line = task.lines.get(source);
    if (!line) {
      if (!translation && type !== 'input_audio_buffer.speech_started' &&
          !type.startsWith('conversation.item.input_audio_transcription.')) return;
      line = {id:task.id+'_'+source, original:'', translated:'', start:event.audio_start_ms ?? now};
      task.lines.set(source,line);
      if (task.lines.size > 128) task.lines.delete(task.lines.keys().next().value);
    }
    if (type === 'input_audio_buffer.speech_started') {
      line.start = event.audio_start_ms ?? now;
      return;
    }
    if (type === 'input_audio_buffer.speech_stopped') {
      line.end = event.audio_end_ms ?? now;
      return;
    }
    if (translation) {
      if (line.done) return;
      line.done = type === 'response.text.done';
      line.translated = line.done ? event.text || line.translated : line.translated + (event.delta || '');
      if (line.final) {
        if (line.translated) this.onTranslation(line.id,line.translated);
        return;
      }
    } else {
      if (line.final) return;
      if (type === 'conversation.item.input_audio_transcription.delta') {
        line.original += event.delta || '';
      } else if (type === 'conversation.item.input_audio_transcription.completed') {
        line.original = event.transcript || line.original;
        line.final = true;
      } else return;
    }
    if (!line.original.trim()) return;
    this.attempt = 0;
    const item = {id:line.id,original:line.original,translated:line.translated,isFinal:!!line.final,
      startOffsetMs:task.offset+line.start,endOffsetMs:task.offset+(line.end ?? now)};
    if (!line.final) task.partial = {item};
    else if (task.partial?.item.id === line.id) task.partial = null;
    this.onTranscript(item);
  }
}
