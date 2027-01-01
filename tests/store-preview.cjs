// Capture the shipped panel and overlay against a local, entirely synthetic lesson.
const {chromium}=require('playwright');
const fs=require('node:fs');
const output='release/'+JSON.parse(fs.readFileSync('manifest.json')).version+'/store/';
fs.mkdirSync(output,{recursive:true});
(async()=>{
 const browser=await chromium.launch({channel:'chrome',headless:true});
 try {
 const page=await browser.newPage({viewport:{width:1280,height:800},deviceScaleFactor:1});
 page.setDefaultTimeout(6000);
 page.on('pageerror',e=>console.error(e));
 await page.route('**/*',r=>{
   const u=new URL(r.request().url());
   if(u.hostname!=='tabsub.test')return r.abort();
   if(u.pathname==='/'||u.pathname==='/lesson')return r.fulfill({contentType:'text/html',body:'<!doctype html><html lang="zh-CN"><meta charset="utf-8"><body></body></html>'});
   if(/^\/(src|assets)\//.test(u.pathname))return r.fulfill({path:'.'+u.pathname});
   return r.abort();
 });
 await page.addInitScript(()=>{
   let listener;
   window.push=message=>listener(message,{},()=>{});
   const local={tabsub_settings_v1:{sourceLang:'ja-JP',analyzerEngine:'chrome-builtin'}};
   Object.assign(chrome,{
     storage:{local:{get:async key=>({[key]:local[key]})}},
     tabs:{query:async()=>[{url:'https://tabsub.test/'}]},
     runtime:{id:'demo',onMessage:{addListener:fn=>listener=fn},sendMessage:async()=>({ok:false})}
   });
 });
 await page.goto('https://tabsub.test/');
 await page.evaluate(async()=>{
   document.body.style='margin:0;display:flex;color:#f8f7ef;font-family:system-ui;background:#17253b';
   document.body.innerHTML=`
    <main style="flex:1;position:relative;background:linear-gradient(145deg,#122338,#235461);overflow:hidden">
      <div style="margin:46px 54px;font-size:17px;letter-spacing:3px">日本語リスニング <span style="float:right;opacity:.7;font-size:14px">示例课程　/　03</span></div>
      <div style="position:absolute;top:167px;right:90px;background:#ffa571;width:190px;height:190px;border-radius:100%"></div>
      <div style="position:absolute;top:260px;left:72px;font-size:76px;font-weight:700;letter-spacing:6px">海辺の朝</div>
      <div style="position:absolute;top:375px;left:78px;font-size:20px;letter-spacing:7px;color:#bedfd8">うみべ の あさ</div>
      <svg style="position:absolute;bottom:0;left:0;width:100%" viewBox="0 0 900 460"><path d="M0 180 Q220 150 360 180 T900 48 V460 H0" fill="#368689"/><path d="M0 210 Q170 60 510 162 T900 130 V460 H0" fill="#266777"/><path d="M0 310 Q250 110 500 226 T900 207 V460 H0" fill="#1a4056"/><path d="M0 275 Q180 240 440 315 T900 250 V460 H0" fill="#102738"/></svg>
      <iframe src="/lesson" id="lesson" style="position:absolute;inset:0;width:100%;height:100%;border:0"></iframe>
    </main>
    <iframe src="/src/sidepanel/sidepanel.html" id="panel" style="width:428px;height:800px;border:0"></iframe>`;
 });
 const lesson=page.frames().find(f=>f.parentFrame() && f.url()==='https://tabsub.test/lesson');
 const panel=page.frameLocator('#panel');
 await panel.locator('#capture-mode').waitFor();
 await page.waitForTimeout(550);
 const rows=[
   ['海まで歩いて行きましょう。','我们走去海边吧。'],
   ['駅から十分ほどです。','从车站出发，大约十分钟。'],
   ['潮の香りがしますね。','闻到海水的味道了。'],
   ['朝の海はとても静かです。','清晨的海面非常平静。']
 ].map(([original,translated],i)=>({id:'sample'+i,original,translated,seq:i+1,isFinal:true,sourceLang:'ja-JP',startOffsetMs:i*4100+1000,endOffsetMs:i*4100+4600}));
 const side=page.frames().find(f=>f.url().endsWith('sidepanel.html'));
 const overlay=lesson||page.frames().find(f=>f.parentFrame()&&f!==side);
 await overlay.evaluate(async rows=>{
   await import('/src/content/playback.js');
   await import('/src/content/overlay.js');
   push({type:'OVERLAY_SHOW',style:{maxLines:1,fontSize:26,translatedFontSize:24,widthPercent:77},displayMode:'bilingual'});
   push({type:'OVERLAY_STATUS',captureStatus:'listening',statusDetail:'识别中'});
   push({type:'OVERLAY_SUBTITLE',finals:rows.slice(-1)});
 },rows);
 await side.evaluate(rows=>{
   window.demoState={transcripts:rows,total:rows.length,isCapturing:true,sessionStartTime:123,captureStatus:'listening',statusDetail:'识别中',targetTabTitle:'海辺の朝 · 示例课程',targetTabUrl:'https://tabsub.test/',overlayVisible:true};
   push({type:'STATE_SYNC',state:demoState});
   push({type:'AUDIO_LEVEL',level:.55});
 },rows);
 await panel.locator('.entry-card').last().waitFor();
 await page.waitForTimeout(250);
 await page.screenshot({path:output+'01-live.png'});
 await side.evaluate(()=>{
   Object.defineProperty(globalThis,'LanguageModel',{configurable:true,value:{
     availability:async()=> 'available',
     create:async()=>({destroy(){},prompt:async()=>JSON.stringify({
       summary:'用「静かです」描述清晨海面平静的状态。',
       vocabulary:[{word:'朝',phonetic:'あさ',jlpt:'N5',pos:'名词',meaning:'早晨，清晨'},{word:'静か',phonetic:'しずか',jlpt:'N5',pos:'な形容词',meaning:'安静，平静'}],
       grammar:[{point:'名词修饰名词',excerpt:'朝の海',reading:'あさのうみ',explanation:'「の」连接两个名词，说明是清晨的海。'}]
     })})
   }});
 });
 await panel.locator('.entry-card').last().hover();
 await panel.locator('.is-analyze').last().click();
 await panel.locator('.jlpt-level').first().waitFor();
 await panel.locator('#transcript-list').evaluate(el=>el.scrollTop=el.scrollHeight);
 await page.mouse.move(10,10);
 await page.waitForTimeout(300);
 await page.screenshot({path:output+'02-study.png'});
 await page.setViewportSize({width:440,height:280});
 await page.goto('https://tabsub.test/');
 await page.evaluate(()=>{
   document.body.style='margin:0;background:linear-gradient(135deg,#101d37,#12385a);height:100vh;color:white;font-family:system-ui;display:grid;place-content:center;justify-items:center';
   document.body.innerHTML='<img width="78" src="/assets/icon128.png"><b style="font-size:44px;letter-spacing:-1px;margin:8px 0">TabSub</b><span style="font-size:19px;letter-spacing:3px;color:#c4e5ff">标签页实时双语字幕</span>';
 });
 await page.locator('img').evaluate(img=>img.decode());
 await page.screenshot({path:output+'promo-440x280.png'});
 } finally {await browser.close()}
})().catch(e=>{console.error(e);process.exitCode=1});
