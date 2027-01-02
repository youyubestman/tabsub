import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';
import {mergeSettings,saveSettings,loadSettings,forSite,endpoint} from '../src/shared/storage.js';
import {createSaver} from '../src/sidepanel/settings.js';
import {TranslationScheduler} from '../src/offscreen/translator/scheduler.js';
import {shifted} from '../src/sidepanel/export-controller.js';
import {ankiText} from '../src/sidepanel/study.js';
import {DEFAULT_SETTINGS} from '../src/shared/constants.js';

const data = {};
globalThis.chrome = {storage:{local:{
  get:async k=>({[k]:structuredClone(data[k])}),
  set:async patch=>Object.assign(data,structuredClone(patch)),
}}};

test('provider keys are isolated by service, origin, path and port', async()=>{
  for(const service of ['openaiRealtime','qwenTranslate','qwenAnalyze','qwen4','translate','analyze']){
    const key=service+'ApiKey', base=service+'BaseUrl';
    const current=await saveSettings({[key]:'dummy'});
    for(const host of ['https://api.deepseek.com/v1','https://api.openai.com/other','https://api.openai.com:8090/v1']){
      assert.equal((await saveSettings({[base]:host}))[key],'');
    }
    assert.equal((await saveSettings({[base]:current[base]}))[key],'dummy');
    await saveSettings({[key]:''});
  }
  assert.throws(()=>endpoint('http://localhost.example.com'));
  assert.throws(()=>endpoint('https://user@foo.test'));
});

test('pending fields and nested styles survive an immediate save',async()=>{
  const {save}=createSaver(saveSettings,assert.fail);
  save({translateApiKey:'abc'},false);
  save({overlayStyle:{fontSize:33}},false);
  save({overlayStyle:{widthPercent:88}},false);
  await save({translateInterim:false});
  await Promise.all([saveSettings({rememberSite:true}),saveSettings({overlayStyle:{fontSize:27}},'a')]);
  const cfg=await loadSettings();
  assert.equal(cfg.translateApiKey,'abc');
  assert.equal(cfg.translateInterim,false);
  assert.equal(cfg.overlayStyle.widthPercent,88);
  assert.equal(forSite(cfg,'a').overlayStyle.fontSize,27);
  assert.equal(forSite(cfg,'b').overlayStyle.fontSize,33);
});

test('queue limits concurrency, caches results, cancels stale tasks',async()=>{
  let count=0,peak=0,calls=0;
  const jobs=new TranslationScheduler({async translate(s){
    calls++;peak=Math.max(++count,peak);
    await new Promise(resolve=>setTimeout(resolve,12));
    count--;return s;
  }});
  const results=await Promise.all(['a','b','c'].map(s=>jobs.translate(s,{})));
  assert.deepEqual(results,['a','b','c']);
  assert.equal(peak,2);
  assert.equal(await jobs.translate('a',{}),'a');
  assert.equal(calls,3);
  const pending=jobs.translate('late',{});
  jobs.destroy();
  assert.equal(await pending,'');
});

test('Qwen drains an in-flight request and a short trailing segment',async()=>{
  const rows=[];
  const w=new QwenAsrEngine({settings:{...DEFAULT_SETTINGS,qwen4ApiKey:'dummy'},
    sessionStartTime:Date.now(),onTranscript:r=>rows.push(r)});
  await w.start();
  w._transcribeBlob=async()=>{await new Promise(r=>setTimeout(r,5));return 'speech'};
  w.onPcmChunk(new ArrayBuffer(3200),0.3);
  w._flushCurrentSpeech(100);
  w.onPcmChunk(new ArrayBuffer(3200),0.4);
  await w.finish();
  assert.equal(rows.length,2);
  w.stop();
});

test('worklet meters only or emits 100 ms filtered PCM chunks',()=>{
  for (const sampleRate of [44100,48000]) {
    let Processor;
    const frames=[];
    vm.runInNewContext(readFileSync('src/audio/pcm-worklet.js','utf8'),{
      sampleRate,registerProcessor:(_,P)=>Processor=P,
      AudioWorkletProcessor:class {port={postMessage:m=>frames.push(m)}}
    });
    for(const rate of [0,16000,24000]){
      frames.length=0;
      const p=new Processor({processorOptions:{meterOnly:!rate,targetSampleRate:rate}});
      const input=Float32Array.from({length:sampleRate},(_,i)=>Math.sin(i*2*Math.PI*14000/sampleRate));
      for(let i=0;i<input.length;i+=128)p.process([[input.subarray(i,i+128)]]);
      assert.equal(frames.length,10);
      assert.ok(frames[0].rms>0.69);
      if(rate){
        assert.equal(frames[0].pcm16.byteLength,rate/5);
        assert.ok(new Int16Array(frames[1].pcm16).every(v=>Math.abs(v)<700));
      } else assert.equal(frames[0].pcm16,undefined);
    }
  }
});

test('offset and Anki fields',()=>{
  assert.equal(shifted([{startOffsetMs:250,endOffsetMs:1500}],-500)[0].startOffsetMs,0);
  assert.match(ankiText([{word:'hi',meaning:'你\n好',example:'say\thi'}]),/hi\t你 好 · say hi/);
});

test('restarting the same ASR produces unique IDs and ignores stale callbacks',async()=>{
  const messages=[];
  let handler;
  chrome.runtime={sendMessage:async m=>messages.push(m), getURL:x=>x,
    onMessage:{addListener:cb=>handler=cb}};
  const track={stop(){},clone(){return this},readyState:'live'};
  Object.defineProperty(navigator,'mediaDevices',{value:{getUserMedia:async()=>({
    getAudioTracks:()=>[track],getTracks:()=>[track]})}});
  const node={connect(){},disconnect(){},gain:{}};
  globalThis.AudioContext=class {
    audioWorklet={addModule:async()=>{}};
    createGain(){return node}
    createMediaStreamSource(){return node}
    async close(){}
  };
  globalThis.AudioWorkletNode=class {port={};connect(){}disconnect(){}};
  const recs=[];
  globalThis.SpeechRecognition=class {start(){recs.push(this)}abort(){}};
  await import('../src/offscreen/offscreen.js');
  const send=(type,settings)=>new Promise(resolve=>handler({type,settings},{},resolve));
  const cfg={...DEFAULT_SETTINGS,chromeAsrProcessLocally:false,displayMode:'original'};
  assert.deepEqual(await send('OFFSCREEN_START',cfg),{ok:true});
  const event={resultIndex:0,results:[Object.assign([{transcript:'hello'}],{isFinal:true})]};
  const old=recs[0].onresult;
  old(event);
  await send('OFFSCREEN_UPDATE_SETTINGS',{...cfg,sourceLang:'en-GB'});
  old(event);
  recs[1].onresult(event);
  await send('OFFSCREEN_STOP');
  const lines=messages.filter(m=>m.type==='OFFSCREEN_TRANSCRIPT');
  assert.equal(lines.length,2);
  assert.notEqual(lines[0].id,lines[1].id);
});

test('reject stale key edits from another panel', async()=>{
  const original = await loadSettings();
  await saveSettings({translateBaseUrl:'https://api.deepseek.com/v1'});
  await assert.rejects(saveSettings({translateApiKey:'wrong-provider',
    keyTargets:{translate:original.translateBaseUrl}}), /地址已/);
  assert.equal((await loadSettings()).translateApiKey,'');
});

test('forced on-device ASR cannot silently start online', async()=>{
  const {ChromeBuiltinAsrEngine}=await import('../src/offscreen/asr/builtin-asr.js');
  const engine = new ChromeBuiltinAsrEngine({settings:DEFAULT_SETTINGS});
  await assert.rejects(engine.start(), /端侧识别/);
});

test('smart default and per-site manual override', async()=>{
  const cfg=await saveSettings({captureMode:'manual'},'https://meeting.test');
  assert.equal(cfg.captureMode,'manual');
  const global=await loadSettings();
  assert.equal(forSite(global,'https://video.test').captureMode,'smart');
  assert.equal(forSite(global,'https://meeting.test').captureMode,'manual');
});

test('only replay measured intervals for same media and language pair', async()=>{
  const {transition,replayAt}=await import('../src/background/follow.js');
  const row={playerKey:'a',languages:'en-zh',mediaTime:3,mediaEnd:8};
  assert.equal(replayAt([row],5,'a','en-zh'),row);
  assert.equal(replayAt([row],8,'a','en-zh'),null);
  assert.equal(replayAt([row],5,'b','en-zh'),null);
  assert.equal(replayAt([row],5,'a','en-ja'),null);
  assert.equal(transition({key:'a'},{key:'b',phase:'playing'}).changed,true);
  assert.equal(transition({key:'a'},{key:'a',phase:'seeking'}).reset,true);
});

test('armed capture waits for play, stops built-in ASR on pause and ignores old callbacks',async()=>{
  const messages=[], recs=[];
  let handler;
  chrome.runtime={sendMessage:async m=>messages.push(m),getURL:x=>x,
    onMessage:{addListener:cb=>handler=cb}};
  globalThis.SpeechRecognition=class {
    start(){recs.push(this)}
    abort(){this.aborted=true}
  };
  await import('../src/offscreen/offscreen.js?smart');
  const send=(type,patch={})=>new Promise(resolve=>handler({type,...patch},{},resolve));
  const settings={...DEFAULT_SETTINGS,chromeAsrProcessLocally:false,displayMode:'original'};
  await send('OFFSCREEN_START',{settings,waitForPlayer:true});
  assert.equal(recs.length,0);
  const play=()=>send('FOLLOW_PLAYBACK',{playing:true});
  await play();
  await play();
  assert.equal(recs.length,1);
  const old=recs[0].onresult;
  const event={resultIndex:0,results:[Object.assign([{transcript:'tail'}],{isFinal:false})]};
  old(event);
  await send('FOLLOW_PLAYBACK',{playing:false,phase:'paused'});
  assert.ok(recs[0].aborted);
  assert.equal(messages.filter(m=>m.type==='OFFSCREEN_TRANSCRIPT'&&m.isFinal).length,1);
  await play();
  assert.equal(recs.length,2);
  old(event);
  await send('FOLLOW_PLAYBACK',{playing:true,reset:true,startTime:Date.now()});
  assert.equal(recs.length,3);
  assert.ok(recs[1].aborted);
  await send('OFFSCREEN_STOP');
  assert.equal(messages.filter(m=>m.type==='OFFSCREEN_TRANSCRIPT').length,2);
});

{
  const provider = 'openai-realtime';
  test(provider + ' closes immediately on pause and reconnects only on play',async t=>{
    let handler, port;
    const messages=[], sockets=[];
    chrome.runtime={sendMessage:async m=>messages.push(m),getURL:x=>x,
      onMessage:{addListener:cb=>handler=cb}};
    class Socket {
      static OPEN=1;
      sent=[];
      constructor(){
        sockets.push(this);
        queueMicrotask(()=>{this.readyState=1;this.onopen?.()});
      }
      send(value){ this.sent.push(value); }
      close(){this.readyState=3;this.onclose?.({code:1000});}
    }
    const original=globalThis.WebSocket, worklet=globalThis.AudioWorkletNode;
    t.after(()=>{globalThis.WebSocket=original;globalThis.AudioWorkletNode=worklet});
    globalThis.WebSocket=Socket;
    globalThis.AudioWorkletNode=class {
      constructor(){this.port=port={}}
      connect(){}
      disconnect(){}
    };
    await import('../src/offscreen/offscreen.js?pause-'+provider);
    t.mock.timers.enable({apis:['setTimeout','setInterval','Date'],now:1000000});
    const send=(type,patch={})=>new Promise(resolve=>handler({type,...patch},{},resolve));
    const settings={...DEFAULT_SETTINGS,asrEngine:provider,displayMode:'original',
      openaiRealtimeBaseUrl:'http://localhost:8080/v1'};
    const play=()=>send('FOLLOW_PLAYBACK',{playing:true});
    const pause=()=>send('FOLLOW_PLAYBACK',{playing:false,phase:'paused'});
    assert.deepEqual(await send('OFFSCREEN_START',{settings}),{ok:true});
    assert.equal(sockets.length,1);
    const pcm={data:{pcm16:new ArrayBuffer(3200),rms:0.2}};
    const first=port.onmessage;
    await pause();
    assert.equal(port.onmessage,null);
    const count=sockets[0].sent.length;
    first(pcm);
    assert.equal(sockets[0].sent.length,count);
    assert.equal(sockets[0].readyState,3);
    await pause();
    t.mock.timers.tick(65000);
    assert.equal(sockets.length,1);
    assert.equal(sockets[0].sent.length,count);
    await play();
    assert.equal(sockets.length,2);
    const prior=sockets[1].sent.length;
    port.onmessage(pcm);
    assert.ok(sockets[1].sent.length>prior);
    await pause();
    assert.equal(sockets[1].readyState,3);
    await play();
    assert.equal(sockets.length,3);
    sockets[2].close();
    await pause();
    t.mock.timers.tick(65000);
    assert.equal(sockets.length,3);
    await send('OFFSCREEN_STOP');
    assert.equal(sockets[2].readyState,3);
    const afterStop=messages.length;
    t.mock.timers.tick(61000);
    assert.equal(messages.length,afterStop);
  });
}

test('JLPT estimates are restricted to Japanese and valid single levels', async()=>{
  const {parseAnalysisOutput,formatAnalysisAsMarkdown}=await import('../src/sidepanel/sentence-analyzer.js');
  const raw=JSON.stringify({vocabulary:['N5','jlpt n4','Ｎ３','N2','N1','N0','N1/N2',null].map(jlpt=>({word:'語彙',jlpt}))});
  const jp=parseAnalysisOutput(raw,{sourceLang:'ja-JP'});
  assert.deepEqual(jp.vocabulary.map(v=>v.jlpt),['N5','N4','N3','N2','N1','','','']);
  assert.ok(parseAnalysisOutput(raw,{sourceLang:'zh-CN'}).vocabulary.every(v=>!v.jlpt));
  assert.equal(parseAnalysisOutput(raw,{sourceLang:'auto',sentence:'語彙を学ぶ'}).vocabulary[0].jlpt,'N5');
  assert.match(formatAnalysisAsMarkdown('a','',jp),/JLPT 估计 N3/);
  assert.match(ankiText(jp.vocabulary),/JLPT 估计 N4/);
});

test('latency distinguishes concurrent requests, stale responses and first text', async()=>{
  const {RequestTimer,FirstTextTimer}=await import('../src/offscreen/latency.js');
  let last;
  const requests=new RequestTimer(v=>last=v);
  const a=requests.begin(), b=requests.begin();
  a(true);
  assert.ok(last.since && last.ms>=0);
  const prior=last.ms;
  b(false);
  assert.deepEqual(last,{ms:prior,since:null});
  const stale=requests.begin();
  requests.reset();
  stale(true);
  assert.equal(last.ms,null);
  const stream=new FirstTextTimer(v=>last=v);
  stream.sent(0);
  assert.equal(last.since,null);
  stream.sent(0.2);
  assert.ok(last.since);
  stream.result({original:'a',isFinal:false});
  assert.ok(last.ms>=0 && last.since===null);
  stream.sent(0.2);
  assert.equal(last.since,null);
  stream.result({original:'ab',isFinal:true});
  stream.sent(0.2);
  assert.ok(last.since);
  stream.reset();
  assert.equal(last.since,null);
});

test('Qwen pause aborts without uploading another segment', async t=>{
  let handler,port;
  const requests=[];
  chrome.runtime={sendMessage:async()=>{},getURL:x=>x,onMessage:{addListener:cb=>handler=cb}};
  const worklet=globalThis.AudioWorkletNode;
  t.after(()=>{globalThis.AudioWorkletNode=worklet});
  globalThis.AudioWorkletNode=class {
    constructor(){this.port=port={}}
    connect(){}
    disconnect(){}
  };
  t.mock.method(globalThis,'fetch',(_, {signal})=>new Promise((resolve,reject)=>{
    requests.push(signal);
    signal.addEventListener('abort',()=>reject(signal.reason),{once:true});
  }));
  await import('../src/offscreen/offscreen.js?pause-qwen');
  const send=(type,patch={})=>new Promise(resolve=>handler({type,...patch},{},resolve));
  const settings={...DEFAULT_SETTINGS,asrEngine:'qwen-asr',displayMode:'original',qwen4ApiKey:'dummy',qwenChunkMaxSec:3,
  };
  await send('OFFSCREEN_START',{settings});
  const feed=()=>{for(let i=0;i<32;i++)port.onmessage({data:{pcm16:new ArrayBuffer(3200),rms:0.2}})};
  feed();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(requests.length,1);
  await send('FOLLOW_PLAYBACK',{playing:false,phase:'paused'});
  assert.ok(requests[0].aborted);
  assert.equal(requests.length,1);
  await send('FOLLOW_PLAYBACK',{playing:true});
  feed();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(requests.length,2);
  await send('FOLLOW_PLAYBACK',{playing:false,phase:'paused'});
  await send('OFFSCREEN_STOP');
});

import {QwenAsrEngine} from '../src/offscreen/asr/qwen-asr.js';

test('Qwen sends inline mono WAV, maps languages and accepts final text',async t=>{
  const requests=[], rows=[];
  t.mock.method(globalThis,'fetch',async(url,init)=>{
    requests.push({url,init});
    return Response.json({text:'  你好  '});
  });
  for (const [sourceLang,language] of [['auto',undefined],['zh-TW','zh'],['ja-JP','ja']]) {
    const engine=new QwenAsrEngine({
      settings:{...DEFAULT_SETTINGS,sourceLang,qwen4ApiKey:'dummy'},
      sessionStartTime:Date.now(), onTranscript:r=>rows.push(r),onError:assert.fail,
    });
    await engine.start();
    for(let i=0;i<5;i++)engine.onPcmChunk(new ArrayBuffer(3200),0);
    assert.equal(engine.queue.length,0);
    for(let i=0;i<5;i++)engine.onPcmChunk(new ArrayBuffer(3200),0.2);
    for(let i=0;i<5;i++)engine.onPcmChunk(new ArrayBuffer(3200),0);
    assert.ok(engine.pending);
    await engine.finish();
    engine.stop();
    const {url,init}=requests.at(-1);
    assert.equal(url,'https://cn-beijing.maas.qianwenaiapi.com/api/v1/services/aigc/multimodal-generation/generation');
    assert.equal(init.headers.Authorization,'Bearer dummy');
    assert.equal(init.redirect,'error');
    const body=JSON.parse(init.body);
    assert.equal(body.model,'qwen-audio-4-asr');
    assert.equal(body.parameters.language_hints?.[0],language);
    const uri=body.input.messages[0].content[0].input_audio.data;
    assert.match(uri,/^data:audio\/wav;base64,/);
    const wav=Buffer.from(uri.split(',')[1],'base64');
    assert.equal(wav.toString('ascii',0,4),'RIFF');
    assert.equal(wav.readUInt32LE(24),16000);
    assert.equal(wav.readUInt16LE(22),1);
    assert.equal(rows.at(-1).original,'你好');
    assert.equal(rows.at(-1).isFinal,true);
  }
  assert.equal(requests.length,3);
});

test('Qwen requires its own key and handles bad responses without exposing provider secrets',async t=>{
  const settings={...DEFAULT_SETTINGS,translateApiKey:'other'};
  const engine=new QwenAsrEngine({settings});
  await assert.rejects(engine.start(),/千问AI API Key/);
  settings.qwen4ApiKey='dummy';
  await engine.start();
  const responses=[new Response('dummy',{status:401}),Response.json({})];
  t.mock.method(globalThis,'fetch',async()=>responses.shift());
  await assert.rejects(engine._transcribeBlob(new Blob()),/^Error: HTTP 401 请检查密钥和地域$/);
  await assert.rejects(engine._transcribeBlob(new Blob()),/转写文本/);
  engine.stop();
});

import {QwenStreamingEngine} from '../src/offscreen/asr/qwen-streaming.js';
import {qwen4Endpoints} from '../src/shared/qwen.js';
import {bindQwenAuth} from '../src/background/qwen-auth.js';

const nextTurn = () => new Promise(resolve=>setImmediate(resolve));
const q4 = {...DEFAULT_SETTINGS,asrEngine:'qwen-asr',qwenMode:'fast',sourceLang:'ja-JP',
  qwen4BaseUrl:'https://cn-beijing.maas.qianwenaiapi.com/api/v1',qwen4ApiKey:'dummy'};

test('native Qwen 4 uses only the authorized workspace and reads native text',async t=>{
  for(const url of ['http://localhost:1234','https://dashscope.aliyuncs.com.bad.test',
    'https://cn-beijing.maas.qianwenaiapi.com/compatible-mode/v1','https://other.aliyuncs.com']) {
    assert.throws(()=>qwen4Endpoints(url));
  }
  const engine=new QwenAsrEngine({settings:{...q4,qwenMode:'precise'}});
  await engine.start();
  t.mock.method(globalThis,'fetch',async(url,init)=>{
    assert.equal(url,'https://cn-beijing.maas.qianwenaiapi.com/api/v1/services/aigc/multimodal-generation/generation');
    const body=JSON.parse(init.body);
    assert.equal(body.model,'qwen-audio-4-asr');
    assert.deepEqual(body.parameters.language_hints,['ja']);
    assert.equal(body.input.messages[0].content[0].type,'input_audio');
    assert.equal(init.redirect,'error');
    return Response.json({text:'確定'});
  });
  assert.equal(await engine._transcribeBlob(new Blob()),'確定');
  engine.stop();
});

function eventSlot() {
  const callbacks=[];
  return {addListener:fn=>callbacks.push(fn),emit:value=>callbacks.forEach(fn=>fn(value))};
}

test('handshake rule is scoped to this offscreen document and removed after use',async t=>{
  const original=globalThis.chrome;
  const writes=[];
  const runtime={id:'test',getURL:path=>'chrome-extension://test/'+path};
  globalThis.chrome={runtime,storage:{local:{get:async k=>({[k]:q4})}},
    permissions:{contains:async()=>true},
    declarativeNetRequest:{updateSessionRules:async patch=>writes.push(patch)}};
  t.after(()=>{globalThis.chrome=original});
  const port={name:'qwen-handshake',sender:{id:'test',url:'https://example.org'},
    onDisconnect:eventSlot(),postMessage:r=>{port.reply=r}};
  bindQwenAuth(port);
  await nextTurn();
  assert.equal(writes.length,0);
  port.sender.url=runtime.getURL('src/offscreen/offscreen.html');
  bindQwenAuth(port);
  await nextTurn();
  const rule=writes[0].addRules[0];
  assert.deepEqual(rule.condition.initiatorDomains,['test']);
  assert.deepEqual(rule.condition.resourceTypes,['websocket']);
  assert.equal(rule.condition.urlFilter,'|'+qwen4Endpoints(q4.qwen4BaseUrl).ws+'|');
  assert.deepEqual(port.reply,{ws:qwen4Endpoints(q4.qwen4BaseUrl).ws});
  port.onDisconnect.emit();
  await nextTurn();
  assert.deepEqual(writes[1],{removeRuleIds:[rule.id]});
  const live={...q4,qwenMode:'live'};
  chrome.storage.local.get=async key=>({[key]:live});
  const livePort={...port,onDisconnect:eventSlot()};
  bindQwenAuth(livePort);
  await nextTurn();
  assert.equal(writes[2].addRules[0].condition.urlFilter,'|'+qwenSocket(live)+'|');
  livePort.onDisconnect.emit();
  await nextTurn();
  assert.deepEqual(writes[3],{removeRuleIds:[rule.id]});
});

async function openStream(t,qwenMode) {
  const rows=[],errors=[],sent=[];
  const port={onMessage:eventSlot(),onDisconnect:eventSlot(),disconnect(){this.closed=true}};
  const original=globalThis.WebSocket, runtime=chrome.runtime;
  t.after(()=>{globalThis.WebSocket=original; chrome.runtime=runtime});
  chrome.runtime={connect:()=>port};
  let socket;
  globalThis.WebSocket=class {
    constructor(url){socket=this;this.url=url}
    send(data){sent.push(typeof data==='string'?JSON.parse(data):data)}
    close(){this.closed=true}
  };
  const engine=new QwenStreamingEngine({settings:{...q4,qwenMode},sessionStartTime:Date.now(),
    onTranscript:r=>rows.push(r),onStatus:()=>{},onError:(...e)=>errors.push(e)});
  t.after(()=>engine.stop());
  await engine.start();
  port.onMessage.emit({ws:qwen4Endpoints(q4.qwen4BaseUrl).ws});
  socket.onopen();
  assert.ok(port.closed);
  assert.equal(sent[0].payload.model,'qwen-audio-4-asr-streaming');
  assert.deepEqual(sent[0].payload.parameters.language_hints,['ja']);
  const event=(event,sentence)=>socket.onmessage({data:JSON.stringify({
    header:{event,task_id:sent[0].header.task_id},payload:{output:{sentence}},
  })});
  const result=(id,text,end=true)=>event('result-generated',{sentence_id:id,text,
    sentence_end:end,begin_time:(id-1)*100,end_time:end?id*100:null});
  engine.onPcmChunk(new Int16Array(1600).fill(7).buffer);
  assert.equal(sent.length,1);
  event('task-started');
  assert.equal(sent[1].byteLength,3200);
  return {engine,event,result,rows,errors,sent,socket};
}

test('fast previews, ignores heartbeat and duplicates, drains final on finish',async t=>{
  const {engine,event,result,rows,sent,socket}=await openStream(t,'fast');
  event('result-generated',{heartbeat:true,sentence_id:0,text:'ignore'});
  result(1,'テ',false);
  const done=engine.finish();
  assert.equal(sent.at(-1).header.action,'finish-task');
  result(1,'テスト');
  result(1,'duplicate');
  event('task-finished');
  await done;
  assert.deepEqual(rows.map(r=>r.isFinal),[false,true]);
  assert.equal(rows[0].id,rows[1].id);
  assert.ok(socket.closed);
});

test('old settings keep fast captions but drop removed fields',()=>{
  const cfg=mergeSettings({...q4,qwenMode:'dual',glossary:'old',pricePerMillion:10});
  assert.equal(cfg.qwenMode,'fast');
  assert.equal(cfg.asrEngine,'qwen-asr');
  assert.equal(cfg.qwen4ApiKey,q4.qwen4ApiKey);
  assert.ok(!('glossary' in cfg) && !('pricePerMillion' in cfg));
});

test('saving after an upgrade removes obsolete settings and preserves the selected mode',async t=>{
  const key = 'tabsub_settings_v1';
  const previous = data[key];
  t.after(()=>{ data[key] = previous; });
  data[key] = {...q4,qwenMode:'dual',glossary:'old',pricePerMillion:10};
  assert.equal((await loadSettings()).qwenMode,'fast');
  await saveSettings({displayMode:'translated'});
  assert.equal(data[key].qwenMode,'fast');
  assert.ok(!('glossary' in data[key]) && !('pricePerMillion' in data[key]));
  await saveSettings({qwenMode:'precise'});
  assert.equal((await loadSettings()).qwenMode,'precise');
});

test('fast mode stops immediately, ignores late events and never re-uploads audio',async t=>{
  const fetch=t.mock.method(globalThis,'fetch',async()=>{throw Error('unexpected HTTP request')});
  const {engine,result,rows,socket}=await openStream(t,'fast');
  result(1,'一');
  engine.stop();
  result(2,'late');
  await nextTurn();
  assert.equal(fetch.mock.callCount(),0);
  assert.ok(socket.closed);
  assert.deepEqual(rows.map(r=>r.original),['一']);
});

test('Qianwen regions use native routes and never inherit previous provider credentials',()=>{
  assert.equal(DEFAULT_SETTINGS.qwen4BaseUrl,q4.qwen4BaseUrl);
  assert.equal(qwen4Endpoints(q4.qwen4BaseUrl).ws,'wss://cn-beijing.maas.qianwenaiapi.com/api-ws/v1/inference');
  const migrated=mergeSettings({qwen4BaseUrl:'https://dashscope-intl.aliyuncs.com/api/v1',
    qwen4ApiKey:'old',qwenBaseUrl:'https://dashscope.aliyuncs.com/compatible-mode/v1',qwenApiKey:'old'});
  assert.equal(migrated.qwen4ApiKey,'');
  assert.equal(migrated.qwenApiKey,undefined);
  assert.equal(migrated.qwenBaseUrl,DEFAULT_SETTINGS.qwenBaseUrl);
  assert.equal(qwen4Endpoints(migrated.qwen4BaseUrl).ws,'wss://ap-southeast-1.maas.qianwenaiapi.com/api-ws/v1/inference');
  assert.throws(()=>qwen4Endpoints('https://dashscope.aliyuncs.com/api/v1'));
  assert.throws(()=>qwen4Endpoints('https://cn-beijing.maas.qianwenaiapi.com.bad.test/api/v1'));
  assert.equal(mergeSettings(q4).qwen4ApiKey,'dummy');
});

test('retired speech engines migrate to local recognition without forwarding keys',()=>{
  for (const asrEngine of ['deepgram','qwen-asr','whisper-api']) {
    const settings=mergeSettings({asrEngine,qwenMode:'legacy',deepgramApiKey:'old',qwenApiKey:'old',
      sourceLang:'auto',chromeAsrProcessLocally:false});
    assert.equal(settings.asrEngine,'chrome-builtin');
    assert.equal(settings.chromeAsrProcessLocally,true);
    assert.equal(settings.qwenMode,'precise');
    assert.equal(settings.qwen4ApiKey,'');
    assert.equal(settings.deepgramApiKey,undefined);
    assert.equal(settings.qwenApiKey,undefined);
  }
  assert.equal(mergeSettings(q4).qwenMode,'fast');
});

test('Qianwen interim and final translation and JSON study use separate credentials',async t=>{
  const {OpenAICompatTranslator}=await import('../src/offscreen/translator/openai-translator.js');
  const {analyzeSubtitleSentence}=await import('../src/sidepanel/sentence-analyzer.js');
  const settings={...DEFAULT_SETTINGS,sourceLang:'ja-JP',translatorEngine:'qwen',analyzerEngine:'qwen',
    qwenTranslateApiKey:'trans',qwenAnalyzeApiKey:'study',translateApiKey:'other',analyzeApiKey:'other',
    qwenAnalyzeBaseUrl:'https://ap-southeast-1.maas.qianwenaiapi.com/compatible-mode/v1'};
  const calls=[];
  t.mock.method(globalThis,'fetch',async(url,init)=>{
    const body=JSON.parse(init.body);
    calls.push({url,body,auth:init.headers.Authorization});
    const content=body.response_format ? JSON.stringify({vocabulary:[{word:'猫',jlpt:'N5'}],grammar:[{point:'です'}]}) : '是猫';
    return Response.json({choices:[{message:{content}}]});
  });
  const translator=new OpenAICompatTranslator(settings);
  for(const isFinal of [false,true]) {
    assert.equal(await translator.translate('猫です',{targetLang:'zh-Hans',isFinal}),'是猫');
  }
  const study=await analyzeSubtitleSentence({sentence:'猫です',settings});
  assert.equal(study.data.vocabulary[0].jlpt,'N5');
  assert.equal(study.data.grammar[0].point,'です');
  assert.deepEqual(calls.map(c=>c.auth),['Bearer trans','Bearer trans','Bearer study']);
  assert.deepEqual(calls.map(c=>c.body.model),['qwen-flash','qwen-flash','qwen-plus']);
  assert.deepEqual(calls[2].body.response_format,{type:'json_object'});
  for(const [i,c] of calls.entries()){
    assert.equal(c.url,(i===2?settings.qwenAnalyzeBaseUrl:settings.qwenTranslateBaseUrl)+'/chat/completions');
    assert.equal(c.body.enable_thinking,false);
  }
  settings.qwenAnalyzeApiKey='';
  settings.qwenTranslateApiKey='';
  await assert.rejects(analyzeSubtitleSentence({sentence:'猫です',settings}),/千问AI分析/);
  assert.equal(await translator.translate('猫です',{targetLang:'zh-Hans'}),'');
  assert.equal(calls.length,3);
});

test('removed Whisper models migrate to on-device capture',()=>{
  for(const asrEngine of ['whisper-api','openai-realtime']){
    const cfg=mergeSettings({asrEngine,openaiRealtimeModel:'whisper-1',whisperApiKey:'old',sourceLang:'auto'});
    assert.equal(cfg.asrEngine,'chrome-builtin');
    assert.equal(cfg.chromeAsrProcessLocally,true);
    assert.equal(cfg.whisperApiKey,undefined);
    assert.equal(cfg.openaiRealtimeModel,DEFAULT_SETTINGS.openaiRealtimeModel);
  }
});

import {NanoTranslator,nanoOptions} from '../src/offscreen/translator/nano.js';
import {qwenSocket} from '../src/shared/qwen.js';

test('Nano uses the selected languages, isolates previews and never falls back to HTTP',async t=>{
  const previous=globalThis.LanguageModel;
  t.after(()=>{globalThis.LanguageModel=previous});
  const network=t.mock.method(globalThis,'fetch',async()=>assert.fail('network'));
  const options={sourceLang:'ja-JP',targetLang:'zh-Hans',signal:new AbortController().signal,isFinal:true};
  const prompts=[],warnings=[];
  let ready=false,closed=0;
  globalThis.LanguageModel={
    availability:async cfg=>{
      assert.deepEqual(cfg.expectedInputs[0].languages,['en','ja']);
      assert.deepEqual(cfg.expectedOutputs[0].languages,['zh-Hans']);
      return ready?'available':'unavailable';
    },
    create:async cfg=>{
      assert.deepEqual(cfg,nanoOptions(options));
      return {destroy(){closed++},clone:async()=>({
        prompt:async prompt=>{prompts.push(prompt);return ' 测试 '},destroy(){closed++},
      })};
    },
  };
  const translator=new NanoTranslator(msg=>warnings.push(msg));
  assert.equal(await translator.translate('abc',options),'');
  assert.equal(warnings.length,1);
  ready=true;
  assert.equal(await translator.translate('first',options),'测试');
  await translator.translate('preview',{...options,isFinal:false});
  await translator.translate('last',options);
  assert.match(prompts[2],/"previous":"first"/);
  assert.doesNotMatch(prompts[2],/preview/);
  translator.destroy();
  await nextTurn();
  assert.equal(closed,4);
  assert.equal(network.mock.callCount(),0);
});

test('live translation pairs overlapping IDs, bypasses text translation and drains the last line',async t=>{
  let listener,worklet,port,socket;
  const before={WebSocket:globalThis.WebSocket,AudioWorkletNode:globalThis.AudioWorkletNode};
  const runtime=chrome.runtime;
  t.after(()=>{Object.assign(globalThis,before);chrome.runtime=runtime});
  const messages=[];
  chrome.runtime={getURL:x=>x,sendMessage:async m=>messages.push(m),onMessage:{addListener:f=>listener=f},
    connect:()=>port={onMessage:eventSlot(),onDisconnect:eventSlot(),disconnect(){}}};
  const network=t.mock.method(globalThis,'fetch',async()=>assert.fail('duplicate translation'));
  globalThis.AudioWorkletNode=class {
    constructor(){this.port=worklet={}}
    connect(){} disconnect(){}
  };
  globalThis.WebSocket=class {
    constructor(url){socket=this;this.url=url;this.sent=[]}
    send(s){this.sent.push(JSON.parse(s))}
    close(){this.closed=true}
    emit(type,fields={}){this.onmessage({data:JSON.stringify({type,...fields})})}
  };
  await import('../src/offscreen/offscreen.js?live');
  const send=(type,patch={})=>new Promise(resolve=>listener({type,...patch},{},resolve));
  const settings=mergeSettings({...q4,qwenMode:'live',translatorEngine:'qwen',qwenTranslateApiKey:'dummy'});
  assert.equal(settings.qwenMode,'live');
  const url=qwenSocket(settings);
  assert.equal(url,'wss://cn-beijing.maas.qianwenaiapi.com/api-ws/v1/realtime?model=qwen3.8-livetranslate-flash-realtime');
  const open=lang=>{
    port.onMessage.emit({ws:url});
    assert.equal(socket.url,url);
    socket.onopen();
    assert.deepEqual(socket.sent[0].session.output_modalities,['text']);
    assert.equal(socket.sent[0].session.translation.language,lang);
    worklet.onmessage({data:{pcm16:new Uint8Array([0,1]).buffer,rms:0.2}});
    assert.equal(socket.sent.length,1);
    socket.emit('session.updated');
    assert.equal(socket.sent[1].audio,'AAE=');
    assert.equal(socket.sent[1].type,'input_audio_buffer.append');
  };
  assert.ok((await send('OFFSCREEN_START',{settings})).ok);
  open('zh');
  const source='conversation.item.input_audio_transcription.';
  for(const id of ['a','b']){
    socket.emit('input_audio_buffer.speech_started',{item_id:id,audio_start_ms:0});
    socket.emit(source+'delta',{item_id:id,delta:id});
    socket.emit('conversation.item.created',{previous_item_id:id,item:{id:'t'+id,role:'assistant'}});
  }
  socket.emit('response.text.delta',{item_id:'tb',delta:'乙'});
  socket.emit(source+'completed',{item_id:'a',transcript:'A'});
  socket.emit(source+'completed',{item_id:'b',transcript:'B'});
  socket.emit('response.text.done',{item_id:'ta',text:'甲'});
  const finals=()=>messages.filter(m=>m.type==='OFFSCREEN_TRANSCRIPT'&&m.isFinal);
  assert.deepEqual(finals().map(m=>[m.original,m.translated]),[['A',''],['B','乙']]);
  assert.equal(messages.at(-1).id,finals()[0].id);
  assert.equal(messages.at(-1).translated,'甲');
  const old=socket;
  await send('OFFSCREEN_UPDATE_SETTINGS',{settings:{...settings,targetLang:'en'}});
  assert.ok(old.closed);
  open('en');
  await send('FOLLOW_PLAYBACK',{phase:'paused',playing:false});
  assert.ok(socket.closed);
  socket.emit(source+'completed',{item_id:'late',transcript:'ignored'});
  await send('FOLLOW_PLAYBACK',{playing:true});
  open('en');
  const stop=send('OFFSCREEN_STOP');
  await nextTurn();
  assert.equal(socket.sent.at(-1).type,'session.finish');
  socket.emit(source+'completed',{item_id:'tail',transcript:'末尾'});
  socket.emit('conversation.item.created',{previous_item_id:'tail',item:{id:'end',role:'assistant'}});
  socket.emit('response.text.done',{item_id:'end',text:'tail'});
  socket.emit('session.finished');
  await stop;
  assert.equal(finals().length,3);
  assert.equal(messages.find(m=>m.translated==='tail').id,finals()[2].id);
  assert.equal(network.mock.callCount(),0);
});

test('Nano cache follows the preceding final sentence even for repeated subtitles',async()=>{
  const contexts=[];
  const nano=new NanoTranslator(assert.fail);
  nano.translate=async(text,{previous})=>{ contexts.push(previous);return text };
  const queue=new TranslationScheduler(nano);
  const options={sourceLang:'en',targetLang:'ja',isFinal:true};
  await Promise.all(['first','same','second','same'].map(text=>queue.translate(text,options)));
  assert.deepEqual(contexts,['','first','same','second']);
  queue.destroy();
});
