// Run the real page below its project prefix, or exercise a deployed build.
// No speech model is intercepted. The local CPU smoke test interrupts one
// speaker transfer. Public checks always use the real network.
import assert from 'node:assert/strict';
import {mkdir,readFile,writeFile} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {chromium,webkit} from 'playwright';
import {serve} from '../scripts/serve.mjs';
import {wordErrors,normalizeWords} from '../web/wer.js';
import {examples} from '../web/examples.js';
import {localWeights,waitForResult} from './browser-helpers.mjs';

const remote=process.argv.includes('--public');
const smoke=process.argv.includes('--smoke');
const offline=process.argv.includes('--standalone');
const benchmark=process.argv.includes('--benchmark');
if(benchmark && (offline || smoke))throw Error('Run --benchmark separately from --smoke and --standalone.');
const evidence=process.env.EVIDENCE;
const channel=process.env.CHROME_CHANNEL??'chrome';
const base='https://pfrankov.github.io/instant-stt/';
const site=remote?{url:base}:offline?{url:pathToFileURL(resolve('target/instant-stt.html')).href}:
  await serve(0,{prefix:'/instant-stt/'});
const browser=channel==='webkit'?await webkit.launch():await chromium.launch({channel,args:['--mute-audio']});
const issues=[],requests=[];
const gpuModel=/\/models\/gigaam-v4-[a-f0-9]+\.bin/;
const page=await browser.newPage({locale:'ru-RU',colorScheme:'dark',viewport:{width:1360,height:850}});
page.setDefaultTimeout(35000);
const el=id=>page.locator('#'+id);

async function capture(name){
  if(!evidence)return;
  await mkdir(evidence,{recursive:true});
  await page.evaluate(()=>document.fonts.ready);
  await page.screenshot({path:join(evidence,name+'.png'),animations:'disabled'});
}
async function verifyScore(lang,label,timing){
  await page.locator('#wer:not([hidden]):not([aria-busy])').waitFor();
  const [download]=await Promise.all([page.waitForEvent('download'),el('save').click()]);
  const text=await readFile(await download.path(),'utf8');
  assert.ok(text.split('\n').filter(Boolean).every(row=>/^\[\d+:\d{2}\] /.test(row)));
  // A book paragraph may contain a dialogue dash. Only strip actual
  // speaker labels, otherwise the beginning of that sentence disappears.
  const raw=text.replace(/^\[\d+:\d{2}\] (?:(?:Участник|Speaker) \d+ — )?/gm,'');
  const {vocabulary,words}=JSON.parse(await readFile('web/'+examples[lang].reference,'utf8'));
  const errors=wordErrors(words.map(j=>vocabulary[j]),normalizeWords(raw));
  const displayed=Number((await el('werValue').textContent()).replace(',','.').replace(/[^\d.]/g,''));
  assert.equal(displayed,+(100*errors/words.length).toFixed(2));
  assert.ok(displayed>0 && displayed<5);
  const metrics={lang,label,...timing,errors,words:words.length,displayed,elapsed:await el('modelTime').innerText(),
    speed:await el('factor').innerText(),engine:await el('engine').innerText(),
    pending:await el('reviewCount').textContent(),voices:await el('manageSpeakers').isVisible()};
  assert.equal(metrics.engine,'WebGPU');
  console.log('Demo',JSON.stringify(metrics));
  if(evidence){
    await writeFile(join(evidence,lang+'-'+label+'.txt'),text);
    await writeFile(join(evidence,lang+'-'+label+'.json'),JSON.stringify(metrics,null,2));
  }
  return text;
}

async function benchmarkSample(lang){
  const runs=[];
  await el('language').selectOption(lang);
  for(let i=0;i<=3;i++){
    // Observe the real page. Use the click clock instead of Playwright's
    // polling interval and finish before exporting or comparing the text.
    await page.evaluate(()=>{
      document.querySelector('#example').addEventListener('click',event=>{
        const timing=window.sampleTiming={};
        const observer=new MutationObserver(()=>{
          const ms=performance.now()-event.timeStamp;
          if(document.querySelector('#result:not([hidden]) #text .stamp'))timing.firstTextMs??=ms;
          const progress=document.querySelector('#progress').value;
          if(progress>0 && progress<1 && document.querySelector('#factor').textContent.includes('×'))
            timing.firstRateMs??=ms;
          if(document.querySelector('#result:not([hidden],.processing) #wer:not([hidden],[aria-busy]) #werValue')?.textContent.includes('%')){
            timing.scoreMs=ms;
            observer.disconnect();
          }
        });
        observer.observe(document.querySelector('#result'),{subtree:true,childList:true,attributes:true});
      },{once:true,capture:true});
    });
    await el('example').click();
    await waitForResult(page,{timeout:200000});
    await page.waitForFunction(()=>window.sampleTiming?.scoreMs>0);
    const timing=await page.evaluate(()=>window.sampleTiming);
    assert.ok(timing.firstTextMs>0 && timing.firstTextMs<=timing.scoreMs);
    assert.ok(timing.firstRateMs>0 && timing.firstRateMs<timing.scoreMs,'No intermediate model rate');
    assert.equal(await el('manageSpeakers').isVisible(),lang==='en');
    await verifyScore(lang,i?'run-'+i:'warmup',timing);
    const shown=(await el('modelTime').innerText()).replace(/\s/g,'').replace(',','.');
    const modelSeconds=parseFloat(shown)/(/(мс|ms)$/.test(shown)?1000:1);
    assert.ok(modelSeconds>0);
    if(i)runs.push({...timing,modelSeconds});
    await el('again').click();
    await el('example').waitFor();
  }
  const median=key=>runs.map(r=>r[key]).sort((a,b)=>a-b)[1];
  console.log('Median',JSON.stringify({lang,modelSeconds:median('modelSeconds'),
    firstTextMs:median('firstTextMs'),scoreMs:median('scoreMs')}));
}

try{
  page.on('request',request=>{
    const url=request.url();
    if(request.method()!=='GET'||request.postData())issues.push('Unexpected request '+request.method());
    if(url.startsWith('http'))requests.push(url);
  });
  page.on('pageerror',e=>issues.push(e.message));
  page.on('console',m=>{if(m.type()==='error')console.log('Console',m.text().slice(0,200));});
  if(!remote)await localWeights(page);
  await page.goto(site.url);
  await el('modelStatus').filter({hasText:/МБ|MB/}).waitFor();
  assert.equal(await page.locator('html').getAttribute('lang'),'ru');
  assert.equal((await el('home').innerText()).replace(/\s+/g,' ').trim(),'Instant Voice to Text');
  assert.equal(await page.title(),'Instant Voice to Text');
  assert.equal(await el('language').inputValue(),'ru');
  assert.equal(await el('language').locator('option').count(),94);
  assert.match(await el('package').textContent(),/GigaAM v4 INT4/);
  assert.doesNotMatch(await page.locator('body').innerText(),/TinyASR|instant-stt/i);
  assert.ok(!requests.some(url=>gpuModel.test(url)||/\.(?:gz|onnx|bin|safetensors)$/.test(url)));
  await capture('start');
  await page.setViewportSize({width:390,height:844});
  assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1));
  await capture('start-mobile');
  await page.setViewportSize({width:1360,height:850});
  for(const code of ['uk','de','en','ru']){
    await el('language').selectOption(code);
    assert.equal(await el('example').isVisible(),code==='en'||code==='ru');
    assert.equal((await el('package').textContent()).includes('GigaAM'),['en','ru'].includes(code));
  }
  if(benchmark){
    for(const lang of ['en','ru'])await benchmarkSample(lang);
  }else if(offline&&smoke){
    // The portable HTML includes its worker and runtime. Exercise the actual
    // controls after a disconnected reload, without importing a sibling SDK.
    await el('prepare').click();
    await page.waitForFunction(()=>document.querySelector('#prepare').hidden||
      !document.querySelector('#problem').hidden,null,{timeout:180000});
    assert.ok(await el('problem').isHidden(),await el('problem').textContent());
    const count=requests.length;
    await page.context().setOffline(true);
    await page.reload();
    await el('modelStatus').filter({hasText:'Модели в кеше браузера'}).waitFor();
    await el('backend').selectOption('cpu');
    await el('audio').setInputFiles('tests/fixtures/ru.wav');
    await waitForResult(page,{timeout:60000});
    assert.equal(await el('engine').innerText(),'CPU · WASM');
    assert.match(await el('text').innerText(),/полчаса/i);
    await el('improve').click();
    await page.locator('#improve[data-mode="undo"]').waitFor({timeout:60000});
    assert.match(await el('text').innerText(),/полчаса/i);
    assert.equal(requests.length,count);
    console.log('Offline CPU transcription and review passed');
  }else if(smoke){
    const result=await page.evaluate(async()=>{
      const {modelFor,languages}=await import('./transcriber.js');
      const files=languages.map(lang=>[lang,modelFor(lang).name]);
      return {files,count:files.length,english:modelFor('en'),russian:modelFor('ru'),uk:modelFor('uk')};
    });
    assert.equal(result.count,94);
    assert.equal(result.english.url,result.russian.url);
    assert.notEqual(result.uk.url,result.russian.url);
    assert.equal(result.files.filter(([,name])=>name==='GigaAM v4 INT4').length,2);
    const migration=await page.evaluate(async()=>{
      const {modelFor,cacheState}=await import('./models.js');
      const current=modelFor('ru'),neighbour=modelFor('fr').archiveSha256;
      const key=current.archiveSha256,old=current.replaces;
      if(!old||key===old)throw Error('Invalid archive transition');
      await cacheState(key);
      const db=await new Promise((resolve,reject)=>{
        const open=indexedDB.open('instant-stt-models',1);
        open.onsuccess=()=>resolve(open.result);
        open.onerror=()=>reject(open.error);
      });
      try{
        await new Promise((resolve,reject)=>{
          const tx=db.transaction(['usage','weights'],'readwrite');
          const store=tx.objectStore('weights');
          store.put(new Uint8Array(4),old);
          store.put(new Uint8Array(1),neighbour);
          tx.objectStore('usage').put([old,neighbour],'recent');
          tx.oncomplete=resolve;
          tx.onabort=()=>reject(tx.error);
        });
        return {key,old,neighbour};
      }finally{db.close();}
    });
    const picker=await page.evaluateHandle(()=>document.body.appendChild(document.createElement('input')));
    await picker.evaluate(n=>{n.type='file';n.hidden=true;});
    await picker.asElement().setInputFiles('tests/fixtures/ru.wav');
    if (!remote) {
      await page.route('**/models/segmentation-*.onnx',route=>route.abort('connectionreset'),{times:1});
    }
    const measured=await page.evaluate(async input=>{
      const {Transcriber}=await import('./transcriber.js');
      const asr=new Transcriber({language:'ru',backend:'cpu'});
      try{
        const first=await asr.transcribe(input.files[0],{wordScores:true,diarization:true});
        if(first.speakerError)throw first.speakerError;
        if(!first.diarization?.speakerCount)throw Error('First pass lost the speaker');
        const next=await asr.transcribe(input.files[0],{beam:5,previousSegments:first.segments});
        return [first,next].map(r=>[r.backend,r.text]);
      }finally{asr.close();}
    },picker);
    for(const [device,text] of measured){
      assert.equal(device,'CPU');
      assert.match(text,/полчаса/i);
    }
    assert.equal(requests.filter(url=>url.includes('/models/segmentation-')).length,remote?1:2);
    assert.equal(requests.filter(url=>url.includes('/models/embedding-')).length,1);
    const slots=await page.evaluate(async ({key,old,neighbour})=>{
      const {cacheState}=await import('./models.js');
      return Promise.all([key,old,neighbour].map(cacheState));
    },migration);
    assert.deepEqual(slots,['saved','missing','saved']);
    console.log('WASM',JSON.stringify(measured));
  }else{
    for(const lang of ['ru','en']){
      await el('language').selectOption(lang);
      await el('example').click();
      await waitForResult(page,{timeout:200000});
      assert.ok(await el('notice').isHidden(),await el('notice').textContent());
      assert.equal(await el('manageSpeakers').isVisible(),lang==='en');
      assert.equal((await page.locator('#text .speaker-name').count())>0,lang==='en');
      await capture(lang+'-result');
      const text=await verifyScore(lang,'initial');
      if(lang==='en')assert.match(text,/wonderful night/i);
      else assert.match(text,/Александр/);
      await el('wer').click();
      assert.equal(await page.locator('#modelScores tr').count(),4);
      assert.match(await el('modelScores').textContent(),/GigaAM v4 INT4/);
      assert.doesNotMatch(await el('modelScores').textContent(),/tinyasr/i);
      await capture(lang+'-benchmark');
      await el('wer').click();
      assert.ok(await el('modelComparison').isHidden());
      if(lang==='en'){
        await el('manageSpeakers').click();
        assert.match(await el('speakerCount').locator('option:checked').textContent(),/\(2\)/);
        assert.equal(await el('speakerList').locator('input').count(),2);
        await el('closeSpeakers').click();
      }
      await page.locator('#text .stamp').nth(12).click();
      await page.waitForFunction(()=>document.querySelector('#player').currentTime>60);
      await el('play').click();
      await page.waitForFunction(()=>!document.querySelector('#player').paused);
      await el('play').click();
      assert.ok(await el('player').evaluate(node=>node.paused));
      await el('improve').click();
      await page.locator('#improve[data-mode="undo"]').waitFor({timeout:200000});
      await waitForResult(page);
      await verifyScore(lang,'improve');
      assert.equal(await el('manageSpeakers').isVisible(),lang==='en');
      await capture(lang+'-improved');
      await el('improve').click();
      await page.locator('#improve[data-mode="improve"]').waitFor();
      assert.equal(await verifyScore(lang,'restored'),text);
      if(lang==='ru'){
        assert.ok(!requests.some(url=>url.includes('safetensors')));
        await el('query').fill('Александр');
        await page.locator('#text mark.current').first().waitFor();
        await el('clearQuery').click();
      }
      await el('home').click();
      await el('browse').waitFor();
    }
    await el('language').selectOption('ru');
    await el('title').drop({files:'tests/fixtures/ru.wav'});
    await waitForResult(page);
    assert.match(await el('text').textContent(),/полчаса/i);
    assert.ok(await el('wer').isHidden());
    await page.locator('#text i').filter({hasText:/полчаса/i}).first().click({modifiers:['Alt']});
    await page.locator('#wordDialog[open]').waitFor();
    await page.locator('#wordChoices[aria-busy=false]').waitFor();
    await el('wordValue').fill('полчасика');
    await el('saveWord').click();
    await page.locator('#text').filter({hasText:/полчасика/i}).waitFor();
    await el('improve').click();
    await page.locator('#improve[data-mode="undo"]').waitFor();
    assert.match(await el('text').textContent(),/полчасика/i);
    await el('text').drop({files:'tests/fixtures/ru.wav'});
    await page.waitForFunction(()=>document.getElementById('improve').dataset.mode==='improve');
    await waitForResult(page);
    assert.ok(await el('wer').isHidden());
    await el('home').click();
    await el('browse').waitFor();
    assert.ok(!requests.some(url=>url.includes('en-ru-uk.tzf')));
  }
  assert.equal(requests.filter(url=>gpuModel.test(url)).length,1);
  assert.deepEqual(issues,[]);
  console.log('PASS',site.url,browser.version(),smoke?'smoke':'both books');
}catch(error){
  // A lost tab should not mask the first browser or assertion failure.
  if(!page.isClosed()){
    try{
      await capture('failure');
      console.error(await page.evaluate(()=>Object.fromEntries(
        ['problem','notice','phase','modelStatus','werValue','reviewHint','engine']
          .map(id=>[id,document.getElementById(id)?.textContent]))));
    }catch(details){console.error('Page diagnostics unavailable',details.message);}
  }
  throw error;
}finally{
  await browser.close();
  site.server?.close();
}
