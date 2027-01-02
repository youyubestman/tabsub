// Optional browser smoke test. Run with Playwright installed, using an isolated profile.
const {chromium} = require('playwright');
const fs = require('node:fs');
const assert = require('node:assert/strict');
(async () => {
 const browser = await chromium.launch({channel:'chrome', headless:true});
 try {
 const page = await browser.newPage({viewport:{width:380,height:760}});
 page.setDefaultTimeout(5000);
 const errors = [];
 page.on('pageerror', e => {errors.push(e);console.log(e)});
 await page.route('**/*', route => {
   const u = new URL(route.request().url());
   if(u.hostname !== 'tabsub.test' || !u.pathname.startsWith('/src/')) return route.abort();
   return route.fulfill({path:'.'+u.pathname});
 });
 await page.addInitScript(() => {
   const store = {};
   let callback;
   window.push = data => callback(data);
   window.chrome = window.chrome || {};
   Object.assign(chrome, {
    tabs:{query:async()=>[{url:'https://example.org'}]},
    permissions:{request:async()=>true},
    storage:{local:{get:async key=>({[key]:store[key]}),set:async obj=>Object.assign(store,obj)}},
    runtime:{
      onMessage:{addListener:fn=>callback=fn},
      sendMessage:async msg=>{
        if (msg.type === 'UPDATE_SETTINGS') {
          const {saveSettings}=await import('/src/shared/storage.js');
          return {ok:true, settings:await saveSettings(msg.settings)};
        }
        return {ok:false};
      }
    }
   });
 });
 await page.goto('https://tabsub.test/src/sidepanel/sidepanel.html');
 await page.waitForTimeout(300);
 assert.equal(await page.locator('#capture-mode').inputValue(),'smart');
 await page.locator('#capture-mode').selectOption('manual');
 await page.locator('#capture-mode:not([disabled])').waitFor();
 assert.match(await page.locator('#capture-btn-label').innerText(),/开始捕获/);
 await page.locator('#capture-mode').selectOption('smart');
 await page.locator('#capture-mode:not([disabled])').waitFor();
 const buttonStates = await page.evaluate(() => {
   const btn=document.getElementById('btn-toggle-capture');
   return ['idle','listening','paused','listening','waiting','ended','idle'].map(captureStatus=>{
     push({type:'STATE_SYNC',state:{captureStatus,isCapturing:captureStatus!=='idle',transcripts:[]}});
     return {color:getComputedStyle(btn).backgroundImage,label:btn.innerText};
   });
 });
 const [idle,active,paused,resumed,waiting,ended,stopped]=buttonStates;
 assert.equal(new Set([active.color,paused.color,idle.color]).size,2);
 assert.deepEqual(paused,idle);
 assert.match(paused.label,/开始跟随/);
 assert.equal(paused.color,waiting.color);
 assert.equal(paused.color,ended.color);
 assert.deepEqual(resumed,active);
 assert.deepEqual(stopped,idle);
 console.log('Capture button colors and labels passed');
 await page.route('https://api.openai.com/v1/chat/completions', route => {
   const content = JSON.stringify({
     summary:'上下滚动分析卡片',
     vocabulary:Array.from({length:12},(_,i)=>({word:'動く'+i,jlpt:'N4',meaning:'移动，搬动',note:'常用于表示位置或状态的变化'})),
     grammar:[{point:'条件句',explanation:'表示假设条件或结果'}]
   });
   return route.fulfill({json:{choices:[{message:{content}}]}});
 });
 await page.evaluate(async()=>{
   const {saveSettings}=await import('/src/shared/storage.js');
   await saveSettings({analyzeApiKey:'dummy'});
   const transcripts=Array.from({length:13},(_,i)=>({
     id:'test-'+i,seq:i+1,original:'日本語の例文 '+i,sourceLang:'ja-JP',isFinal:true,startOffsetMs:i*1000
   }));
   push({type:'STATE_SYNC',state:{transcripts,total:13,sessionStartTime:111}});
 });
 await page.evaluate(()=>push({type:'STATS',metrics:{firstText:{ms:317},translation:{ms:123}}}));
 assert.match(await page.locator('#stats').innerText(),/317 ms.*123 ms/);
 const scroller=page.locator('#transcript-list');
 const last=page.locator('[data-id="test-12"]');
 await last.hover();
 const before=await scroller.evaluate(el=>el.scrollTop);
 await last.locator('.is-analyze').click();
 await last.locator('.grammar-item').waitFor({state:'attached'});
 assert.equal(await last.locator('.jlpt-level').first().textContent(),'N4');
 assert.match(await last.locator('.analysis-provider').innerText(),/\d+ ms/);
 const positions=await scroller.evaluate(async el=>{
   const settle=()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
   await settle();
   const expanded=el.scrollTop;
   el.scrollTop=el.scrollHeight;
   await settle();
   const end=el.scrollTop;
   el.scrollTop-=12;
   await settle();
   const nudged=el.scrollTop;
   el.scrollTop-=180;
   await settle();
   const reading=el.scrollTop;
   push({type:'TRANSCRIPT_UPDATE',entry:{id:'next',seq:14,original:'new',isFinal:true}});
   await settle();
   return {expanded,end,nudged,reading,updated:el.scrollTop};
 });
 console.log({before,...positions});
 assert.ok(Math.abs(positions.expanded-before)<2,'opening analysis moved the reading position');
 assert.equal(positions.end-positions.nudged,12,'small upward scroll jumped to bottom');
 assert.equal(positions.updated,positions.reading,'new subtitle interrupted reading');
 await page.evaluate(()=>push({type:'STATE_SYNC',state:{transcripts:[],total:0,isCapturing:true,sessionStartTime:222}}));

 await page.evaluate(async () => {
   const db = await import('/src/shared/history.js');
   const state = {sessionStartTime:123,targetTabTitle:'demo',targetTabUrl:'https://example.org',transcripts:[],total:0};
   await db.saveLine(state,{seq:1,id:'a',original:'saved',isFinal:true});
   await db.saveLine(state,{seq:1,id:'a',original:'saved',translated:'译文',isFinal:true});
   if ((await db.lastLines(123,5))[0].translated !== '译文') throw Error('restore');
   state.sessionStartTime = 456;
   push({type:'STATE_SYNC',state});
   for(let i=1;i<=2010;i++) push({type:'TRANSCRIPT_UPDATE',entry:{id:String(i),seq:i,original:'line '+i,isFinal:true,startOffsetMs:i*1000}});
 });
 await page.waitForTimeout(350);
 const cards = page.locator('.entry-card');
 assert((await cards.count()) < 55);
 assert.match(await cards.last().innerText(),/line 2010/);
 await page.locator('#search-input').fill('line 1389');
 await page.waitForTimeout(120);
 assert.equal(await cards.count(),1);
 await page.locator('#search-input').fill('');
 await page.locator('#history').selectOption('123',{timeout:2500});
 await page.waitForTimeout(150);
 assert.match(await cards.first().innerText(),/译文/);
 await page.locator('#tab-btn-settings').click();
 await page.locator('#set-asr-engine').selectOption('qwen-asr');
 await page.locator('#asr-cfg-qwen').waitFor({state:'visible'});
 assert.equal(await page.locator('#glossary,#price').count(),0);
 assert.deepEqual(await page.locator('#set-qwen-mode option').allTextContents(),['极速模式','精准模式','实时同传模式']);
 for (const mode of ['fast','precise']) {
   await page.locator('#set-qwen-mode').selectOption(mode);
   await page.locator('#qwen-native').waitFor({state:'visible'});
   await page.locator('#qwen-duration').waitFor({state:mode==='fast'?'hidden':'visible'});
   if(mode==='fast') {
     assert.equal(await page.locator('#set-qwen4-url').inputValue(),'https://cn-beijing.maas.qianwenaiapi.com/api/v1');
     assert.match(await page.locator('#qwen-mode-note').innerText(),/qwen-audio-4-asr-streaming/);
     await page.locator('#qwen-native button').click();
   }
 }
 await page.evaluate(()=>{
   Object.defineProperty(window,'LanguageModel',{configurable:true,value:{
     availability:async()=> 'downloadable',
     create:async()=>({prompt:async()=> '早上好',destroy(){}}),
   }});
 });
 const translation = page.locator('#set-translator-engine');
 await translation.selectOption('gemini-nano');
 await page.locator('#nano-test:enabled').waitFor();
 assert.equal(await page.locator('#nano-test').innerText(),'下载并试译');
 await page.locator('#nano-test').click();
 await page.locator('#nano-status').filter({hasText:'早上好'}).waitFor();
 await page.locator('#set-qwen-mode').selectOption('live');
 await page.locator('#live-note').waitFor();
 assert.equal(await translation.isDisabled(),true);
 assert.equal(await translation.inputValue(),'live');
 assert.equal(await page.locator('#quick-source-lang').inputValue(),'auto');
 assert.equal(await page.locator('#quick-source-lang').isDisabled(),true);
 assert.equal(await page.locator('#set-translate-interim').isVisible(),false);
 assert.equal(await page.locator('#set-qwen-silence').isVisible(),false);
 assert.equal(await page.locator('#trans-cfg-nano').isVisible(),false);
 await page.locator('#set-qwen-mode').selectOption('fast');
 await page.locator('#trans-cfg-nano').waitFor();
 assert.equal(await translation.inputValue(),'gemini-nano');
 assert.equal(await translation.isEnabled(),true);
 for (const [id,engine,model] of [['trans','translator','qwen-flash'],['analyze','analyzer','qwen-plus']]) {
   await page.locator('#set-'+engine+'-engine').selectOption('qwen');
   await page.locator('#'+id+'-cfg-qwen').waitFor({state:'visible'});
   assert.equal(await page.locator('#set-qwen-'+id+'-model').inputValue(),model);
   const key=page.locator('#set-qwen-'+id+'-key');
   await key.fill('dummy');
   await page.locator('#set-qwen-'+id+'-url').selectOption({label:'新加坡'});
   await page.locator('#'+id+'-cfg-qwen button').click();
   await page.locator('#set-qwen-'+id+'-key:enabled').waitFor();
   assert.equal(await key.inputValue(),'');
 }
 await page.locator('#set-translator-engine').selectOption('openai-compat');
 await page.locator('#set-trans-key').fill('dummy');
 await page.locator('[data-trans-preset=deepseek]').click();
 await page.waitForTimeout(200);
 assert.equal(await page.locator('#set-trans-key').inputValue(),'');
 assert.equal(await page.locator('option[value="whisper-api"],option[value="whisper-1"]').count(),0);
 assert.equal(await page.locator('option').filter({hasText:/^千问AI$/}).count(),3);
 await page.evaluate(async()=>{
   let listener;
   Object.assign(chrome.runtime,{id:'test',onMessage:{addListener:f=>listener=f},sendMessage:async()=>({})});
   await import('/src/content/overlay.js');
   const send=(type,fields={})=>listener({type,...fields},{},()=>{});
   send('OVERLAY_SHOW');
   const root=document.querySelector('#tabsub-floating-subtitle-host').shadowRoot.querySelector('.ts-root');
   const visible=()=>getComputedStyle(root).display!=='none';
   send('OVERLAY_STATUS',{captureStatus:'paused'});
   if(visible()) throw Error('empty pause placeholder');
   send('OVERLAY_STATUS',{captureStatus:'listening'});
   send('OVERLAY_SUBTITLE',{finals:[{original:'テスト'}]});
   send('OVERLAY_STATUS',{captureStatus:'paused'});
   if(!visible() || !root.textContent.includes('テスト')) throw Error('pause lost original');
   send('OVERLAY_SUBTITLE',{finals:[{original:'テスト',translated:'测试'}]});
   if(!visible() || !root.textContent.includes('测试') || !root.textContent.includes('テスト')) throw Error('pause lost captions');
   send('OVERLAY_STATUS',{captureStatus:'seeking'});
   if(visible()) throw Error('seek retained captions');
   send('OVERLAY_HIDE');
   send('OVERLAY_STATUS',{captureStatus:'paused'});
   if(visible()) throw Error('pause revived hidden captions');
 });
 await page.goto('https://tabsub.test/src/offscreen/offscreen.html');
 await page.evaluate(async()=>{
   const phases = window.phases = [];
   Object.assign(chrome.runtime,{id:'test',sendMessage:async m=>phases.push(m)});
   await import('/src/content/playback.js');
   const wav = new ArrayBuffer(44+8000*2*15);
   const v = new DataView(wav);
   for(const [at,tag] of [[0,'RIFF'],[8,'WAVEfmt '],[36,'data']]){
     for(let i=0;i<tag.length;i++)v.setUint8(at+i,tag.charCodeAt(i));
   }
   for(const [at,n] of [[4,wav.byteLength-8],[16,16],[24,8000],[28,16000],[40,wav.byteLength-44]])v.setUint32(at,n,true);
   for(const [at,n] of [[20,1],[22,1],[32,2],[34,16]])v.setUint16(at,n,true);
   const el = window.media = document.createElement('audio');
   el.controls=true;
   el.muted=true;
   document.body.append(el);
   const blob = new Blob([wav],{type:'audio/wav'});
   window.nextTrack=()=>el.src=URL.createObjectURL(blob);
   nextTrack();
   tabSubPlayer.watch('test');
 });
 const phase = name=>page.waitForFunction(name=>phases.at(-1)?.phase===name,name);
 await phase('paused');
 await page.evaluate(()=>media.play());
 await phase('playing');
 await page.evaluate(()=>tabSubPlayer.control('pause'));
 await phase('paused');
 await page.evaluate(()=>tabSubPlayer.control('resume'));
 await phase('playing');
 await page.evaluate(()=>media.pause());
 await phase('paused');
 assert.equal(await page.evaluate(()=>tabSubPlayer.control('play')),1);
 await phase('playing');
 await page.evaluate(()=>{media.currentTime=6;});
 await page.waitForFunction(()=>phases.some(e=>e.seek && e.time>=5.9));
 await phase('playing');
 await page.evaluate(()=>{media.currentTime=14.9;});
 await phase('ended');
 await page.evaluate(()=>{window.oldKey=phases.at(-1).key;nextTrack();return media.play();});
 await phase('playing');
 await page.waitForFunction(()=>phases.at(-1).key!==oldKey);
 await page.evaluate(()=>{tabSubPlayer.stop();media.pause()});
 console.log('HTML5 play, analysis pause/resume, seek, end and track change passed');
 const worker = page;
 // Keep the native media element for the background stop-control test.
 const result = await worker.evaluate(async () => {
   let handler;
   const event = {addListener(){}};
   const noop=async()=>{};
   const session = {};
   const tab = {id:1,url:'https://example.org',title:'test'};
   const updates = [], commands = [], pauses = [];
   let token;
   const play = (phase,key='first',seek=false) => new Promise(resolve=>handler(
     {type:'PLAYER_EVENT',token,phase,key,seek,time:1},
     {frameId:0,tab,url:tab.url},resolve));
   const send = message => new Promise(resolve => handler(message, {}, resolve));
   const emit = message => handler(message, {}, ()=>{});
   const line = id => emit({type:'OFFSCREEN_TRANSCRIPT',id,original:id,isFinal:true});
   Object.assign(chrome,{
     action:{onClicked:event,setBadgeText:noop,setBadgeBackgroundColor:noop},
     commands:{onCommand:event},
     tabCapture:{getMediaStreamId:(_,cb)=>cb('mock')},
     tabs:{query:async()=>[tab],get:async()=>tab,onRemoved:event,onUpdated:event,sendMessage:async(id,m)=>{
       if(m.type==='PLAYER_CONTROL' && m.action==='pause') {
         pauses.push([id,token]);
         return {ok:true,count:tabSubPlayer.control(m.action)};
       }
       if(m.type==='WATCH_PLAYER') {
         token=m.token;
         tabSubPlayer.watch(token);
       }
       if(m.type==='PLAYER_CONTROL' && m.action==='play') {
         return {ok:true,count:await tabSubPlayer.control('play')};
       }
       return {ok:true};
     }},
     offscreen:{createDocument:noop,closeDocument:noop},
     storage:{...chrome.storage,session:{
       get:async()=>session,set:async obj=>Object.assign(session,obj),remove:async key=>delete session[key]
     }},
     runtime:{id:'test',getURL:x=>'chrome-extension://test/'+x,getContexts:async()=>[],
      onMessage:{addListener:fn=>handler=fn}, sendMessage:async m=>{
       if(m.type==='OFFSCREEN_START' && !m.waitForPlayer) throw Error('started eagerly');
       if(m.type==='FOLLOW_PLAYBACK') commands.push(m);
       if(m.type==='OFFSCREEN_STOP') line('tail');
       if(m.type==='OFFSCREEN_UPDATE_SETTINGS') updates.push(m.settings.displayMode);
       return {ok:true};
     }}
   });
   chrome.storage.local.setAccessLevel=noop;
   await import('/src/background/service-worker.js?first');
   if(!(await send({type:'START_CAPTURE'})).ok) throw Error('start');
   if(!token || media.paused) throw Error('start did not play media');
   const before=media.currentTime;
   if(!await tabSubPlayer.control('play') || media.currentTime<before) throw Error('playing media restarted');
   await play('paused');
   await play('playing');
   line('old');
   await play('seeking','first',true);
   await play('playing');
   await play('ended');
   await play('playing','second');
   if(!commands.at(-1).startTime || !commands.at(-1).playing || !commands[2].reset) throw Error('player events');
   if((await send({type:'GET_STATE'})).state.total) throw Error('episode mixed');
   const priorToken=token;
   await send({type:'UPDATE_SETTINGS',settings:{captureMode:'manual'}});
   if(token || !commands.at(-1).playing) throw Error('manual mode failed');
   await send({type:'UPDATE_SETTINGS',settings:{captureMode:'smart'}});
   if(!token || token===priorToken || commands.at(-1).playing) throw Error('arming after manual failed');
   await play('playing','second');
   updates.length=0;
   await send({type:'OVERLAY_USER_TOGGLE_DISPLAY_MODE',displayMode:'translated'});
   line('hello');
   emit({type:'OFFSCREEN_TRANSLATION',id:'hello',translated:'你好',isFinal:true});
   await media.play();
   const activeToken=token;
   await send({type:'STOP_CAPTURE'});
   if(!media.paused || token || pauses.length!==1 || pauses[0][0]!==tab.id || pauses[0][1]!==activeToken) throw Error('stop did not pause tracked media');
   await import('/src/background/service-worker.js?second');
   const restored = (await send({type:'GET_STATE'})).state;
   await send({type:'CLEAR_TRANSCRIPTS'});
   const db=await import('/src/shared/history.js');
   const remaining=(await db.getLines(restored.sessionStartTime)).length;
   await send({type:'START_CAPTURE'});
   if(media.paused) throw Error('second start did not resume playback');
   await play('playing');
   await new Promise(resolve=>handler({type:'OVERLAY_USER_STOP'},{tab,frameId:0,url:tab.url},resolve));
   if(!media.paused || token || pauses.length!==2) throw Error('overlay stop did not pause');
   await send({type:'START_CAPTURE'});
   media.pause();
   await play('paused');
   await send({type:'STOP_CAPTURE',cancelAuto:true});
   if(token || pauses.length!==2) throw Error('cancel auto affected playback');
   console.log('Stop controls passed');
   return [restored.transcripts.map(t=>t.translated||t.original),updates,remaining];
 });
 assert.deepEqual(result,[['你好','tail'],['translated'],0]);
 assert.deepEqual(errors,[]);
 console.log('Panel smoke test passed');
 } finally {await browser.close()}
})().catch(e=>{ console.error(e); process.exitCode=1; });
