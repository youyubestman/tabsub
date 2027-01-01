import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';
import {saveSettings,loadSettings,forSite,endpoint} from '../src/shared/storage.js';
import {createSaver} from '../src/sidepanel/settings.js';
import {TranslationScheduler} from '../src/offscreen/translator/scheduler.js';
import {WhisperApiAsrEngine} from '../src/offscreen/asr/whisper-asr.js';
import {shifted} from '../src/sidepanel/export-controller.js';
import {ankiText} from '../src/sidepanel/study.js';
import {DEFAULT_SETTINGS} from '../src/shared/constants.js';

const data = {};
globalThis.chrome = {storage:{local:{
  get:async k=>({[k]:structuredClone(data[k])}),
  set:async patch=>Object.assign(data,structuredClone(patch)),
}}};

test('provider keys are isolated by service, origin, path and port', async()=>{
  for(const service of ['openaiRealtime','translate','whisper','analyze']){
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

test('Whisper drains an in-flight request and a short trailing segment',async()=>{
  const rows=[];
  const w=new WhisperApiAsrEngine({settings:{whisperBaseUrl:'http://127.0.0.1:8000/v1'},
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

for (const provider of ['deepgram','openai-realtime']) {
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
      deepgramApiKey:'dummy',openaiRealtimeBaseUrl:'http://localhost:8080/v1'};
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

test('Whisper pause aborts the live request without uploading another segment', async t=>{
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
  await import('../src/offscreen/offscreen.js?pause-whisper');
  const send=(type,patch={})=>new Promise(resolve=>handler({type,...patch},{},resolve));
  const settings={...DEFAULT_SETTINGS,asrEngine:'whisper-api',displayMode:'original',
    whisperBaseUrl:'http://localhost:8000/v1',whisperChunkMaxSec:3};
  await send('OFFSCREEN_START',{settings});
  const feed=()=>{for(let i=0;i<32;i++)port.onmessage({data:{pcm16:new ArrayBuffer(3200),rms:0.2}})};
  feed();
  assert.equal(requests.length,1);
  await send('FOLLOW_PLAYBACK',{playing:false,phase:'paused'});
  assert.ok(requests[0].aborted);
  assert.equal(requests.length,1);
  await send('FOLLOW_PLAYBACK',{playing:true});
  feed();
  assert.equal(requests.length,2);
  await send('FOLLOW_PLAYBACK',{playing:false,phase:'paused'});
  await send('OFFSCREEN_STOP');
});
