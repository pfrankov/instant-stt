// Verify the download offer at the real project prefix. CI supplies only
// adapter capabilities. The app fetches, verifies and stores real files.
import assert from 'node:assert/strict';
import {chromium,devices} from 'playwright';
import {serve} from '../scripts/serve.mjs';
import {waitForResult} from './browser-helpers.mjs';

async function seedOldModel(page){
  return page.evaluate(async()=>{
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
}

const site=await serve(0,{prefix:'/instant-stt/'});
let browser;
try {
  browser=await chromium.launch(process.env.CHROME_EXECUTABLE?{executablePath:process.env.CHROME_EXECUTABLE}:{channel:process.env.CHROME_CHANNEL??'chrome'});
  for(const mode of ['phone','weak','desktop']){
    const large=mode==='desktop';
    const page=await browser.newPage({...(mode==='phone'?devices['Pixel 7']:{}),locale:'en-US'});
    if(mode==='phone'){
      await page.clock.install();
      // Simulate a busy connection that queues the first response. The
      // original request must survive without a second transfer.
      await page.route('**/models/embedding-*.onnx',async route=>{
        await page.clock.fastForward(8500);
        await route.continue();
      },{times:1});
    }
    const requests=[],errors=[];
    page.on('pageerror',e=>errors.push(e.message));
    page.on('request',r=>{
      const path=new URL(r.url()).pathname;
      if(path.includes('/models/') || /\/(giga\/|worker\.js|runtime_bg\.wasm)/.test(path))requests.push(path);
    });
    await page.addInitScript(mode=>{
      Object.defineProperty(navigator,'deviceMemory',{value:8});
      const adapter={info:{vendor:'apple',isFallbackAdapter:false},
        limits:{maxBufferSize:268435456,maxStorageBufferBindingSize:134217728,
          maxComputeWorkgroupStorageSize:16384,maxComputeWorkgroupSizeX:512,maxComputeInvocationsPerWorkgroup:512},
        features:new Set(mode==='weak'?[]:['shader-f16']),
        requestDevice:async()=>({destroy(){}})};
      Object.defineProperty(navigator,'gpu',{value:{requestAdapter:async()=>{
        window.probe={lang:document.documentElement.lang,offer:!document.getElementById('prepare').hidden};
        return adapter;
      }}});
    },mode);
    await page.goto(site.url);
    const el=id=>page.locator('#'+id);
    const status=el('modelStatus');
    await status.filter({hasText:'MB'}).waitFor();
    assert.deepEqual(await page.evaluate(()=>window.probe),mode==='phone'?undefined:{lang:'en',offer:true});
    assert.equal(await status.innerText(),large?'GigaAM v4 · 80 MB':'TinyASR · 65.5 MB');
    assert.ok(await el('prepare').isVisible());
    await el('language').selectOption('ru');
    await status.filter({hasText:large?'80.6':'64.2'}).waitFor();
    const migration=large ? await seedOldModel(page) : undefined;
    assert.deepEqual(requests,[]);
    await el('prepare').click();
    await page.waitForFunction(()=>document.getElementById('prepare').hidden ||
      !document.getElementById('problem').hidden,null,{timeout:60000});
    assert.ok(await el('problem').isHidden(),await el('problem').innerText());
    assert.match(await status.innerText(),/Models saved in this browser/);
    const weights=requests.filter(path=>/\/(gigaam-v4|en-ru-uk|en)-/.test(path));
    assert.equal(weights.length,1);
    assert.ok(weights[0].startsWith('/instant-stt/models/'+(large?'gigaam-v4':'en-ru-uk')+'-'));
    assert.equal(requests.filter(path=>path.endsWith('.onnx')).length,2);
    const prefix='/instant-stt/'+(large?'giga/':'');
    for(const file of ['runtime_bg.wasm','worker.js']){
      assert.deepEqual(requests.filter(path=>path.endsWith('/'+file)),[prefix+file]);
    }
    assert.equal(requests.some(path=>path.includes('/giga/')),large);
    if(migration){
      const slots=await page.evaluate(async ({key,old,neighbour})=>{
        const {cacheState}=await import('./models.js');
        return Promise.all([key,old,neighbour].map(cacheState));
      },migration);
      assert.deepEqual(slots,['saved','missing','saved']);
      const count=requests.length;
      await el('backend').selectOption('cpu');
      await status.filter({hasText:'TinyASR'}).waitFor();
      assert.ok(await el('prepare').isVisible());
      await el('backend').selectOption('auto');
      await status.filter({hasText:'GigaAM v4 · Models saved'}).waitFor();
      assert.equal(requests.length,count);
    }
    await page.reload();
    // The UI follows the browser locale again when the page is reopened.
    await el('language').selectOption('ru');
    await status.filter({hasText:'Models saved in this browser'}).waitFor();
    assert.ok(await el('prepare').isHidden());
    await el('language').selectOption('en');
    await status.filter({hasText:'MB'}).waitFor();
    await el('prepare').click();
    await status.filter({hasText:'Models saved in this browser'}).waitFor();
    const afterEnglish=requests.filter(path=>/\/(gigaam-v4|en-ru-uk|en)-/.test(path));
    if(large)assert.deepEqual(afterEnglish,weights);
    else{assert.equal(afterEnglish.length,2);assert.equal(afterEnglish[0],weights[0]);assert.match(afterEnglish[1],/\/models\/en-[a-f0-9]+\.bin/);}
    assert.equal(requests.filter(path=>path.endsWith('/en.bin')).length,1);
    if(large){
      await el('backend').selectOption('cpu');
      await status.filter({hasText:'TinyASR · 35.4 MB'}).waitFor();
      await el('prepare').click();
      await status.filter({hasText:'Models saved in this browser'}).waitFor();
      if(!await el('forget').isVisible())await el('about').click();
      await el('forget').click();
      await status.filter({hasText:'MB'}).waitFor();
      await el('backend').selectOption('auto');
      await status.filter({hasText:'GigaAM v4 ·'}).waitFor();
      assert.match(await status.innerText(),/Models saved in this browser/,'Deleting Lite removed a shared word list');
      assert.equal(requests.filter(path=>path.endsWith('/en.bin')).length,1);
      // Cache both separate TinyASR packs before deleting GigaAM. Their two
      // independent ranking tables must survive that deletion.
      await el('backend').selectOption('cpu');
      await el('prepare').click();
      await status.filter({hasText:'Models saved'}).waitFor();
      await el('language').selectOption('ru');
      await status.filter({hasText:'MB'}).waitFor();
      await el('prepare').click();
      await status.filter({hasText:'Models saved'}).waitFor();
      await el('backend').selectOption('auto');
      await status.filter({hasText:'GigaAM v4 · Models saved'}).waitFor();
      if(!await el('forget').isVisible())await el('about').click();
      await el('forget').click();
      await status.filter({hasText:'MB'}).waitFor();
      await el('backend').selectOption('cpu');
      await status.filter({hasText:'TinyASR · Models saved'}).waitFor();
      await el('language').selectOption('en');
      await status.filter({hasText:'Models saved'}).waitFor();
      assert.equal(requests.filter(path=>path.endsWith('/ru.bin')).length,1);
      assert.equal(requests.filter(path=>path.endsWith('/en.bin')).length,1);
    }
    assert.deepEqual(errors,[]);
    console.log(mode,weights[0],'cached and reused');
    await page.close();
  }
  // Users can supply a file before the adapter promise settles. Neither
  // the picker nor a drop may discard it or start the wrong download.
  for(const action of ['pick','drop']){
    const page=await browser.newPage({locale:'ru-RU'});
    const weights=[];
    page.on('request',r=>{
      if(/\/models\/(gigaam-v4|en-ru-uk|en)-/.test(r.url()))weights.push(r.url());
    });
    await page.addInitScript(()=>{
      Object.defineProperty(navigator,'deviceMemory',{value:8});
      Object.defineProperty(navigator,'gpu',{value:{requestAdapter:()=>new Promise(resolve=>{
        window.finishProbe=()=>resolve(null);
      })}});
    });
    await page.goto(site.url,{waitUntil:'domcontentloaded'});
    await page.waitForFunction(()=>window.finishProbe!==undefined);
    if(action==='pick'){
      const [picker]=await Promise.all([page.waitForEvent('filechooser'),page.locator('#browse').click()]);
      await picker.setFiles('tests/fixtures/ru.wav');
    } else await page.locator('#title').drop({files:'tests/fixtures/ru.wav'});
    assert.deepEqual(weights,[]);
    await page.evaluate(()=>finishProbe());
    await waitForResult(page,{timeout:60000});
    assert.match(await page.locator('#text').innerText(),/полчаса/i);
    assert.equal(weights.length,1);
    assert.match(weights[0],/\/models\/en-ru-uk-/);
    await page.close();
  }
}finally{await browser?.close();site.server.close();}
