// Verify the download offer at the real project prefix. CI supplies only
// adapter capabilities. The app fetches, verifies and stores real files.
import assert from 'node:assert/strict';
import {chromium,devices} from 'playwright';
import {serve} from '../scripts/serve.mjs';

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
  browser=await chromium.launch({channel:process.env.CHROME_CHANNEL??'chrome'});
  for(const mode of ['phone','weak','desktop']){
    const large=mode==='desktop';
    const page=await browser.newPage({...(mode==='phone'?devices['Pixel 7']:{}),locale:'en-US'});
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
    assert.equal(await status.innerText(),large?'GigaAM v4 · 80 MB':'TinyASR · 63.6 MB');
    assert.ok(await el('prepare').isVisible());
    await el('language').selectOption('ru');
    await status.filter({hasText:large?'80.6':'64.2'}).waitFor();
    const migration=large ? await seedOldModel(page) : undefined;
    assert.deepEqual(requests,[]);
    await el('prepare').click();
    await status.filter({hasText:'Models saved in this browser'}).waitFor({timeout:60000});
    const weights=requests.filter(path=>/\/(gigaam-v4|en-ru-uk)-/.test(path));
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
    assert.deepEqual(requests.filter(path=>/\/(gigaam-v4|en-ru-uk)-/.test(path)),weights);
    assert.equal(requests.filter(path=>path.endsWith('/en.bin')).length,1);
    if(large){
      await el('backend').selectOption('cpu');
      await status.filter({hasText:'TinyASR · 33.4 MB'}).waitFor();
      await el('prepare').click();
      await status.filter({hasText:'Models saved in this browser'}).waitFor();
      await el('about').click();
      await el('forget').click();
      await status.filter({hasText:'MB'}).waitFor();
      await el('backend').selectOption('auto');
      await status.filter({hasText:'GigaAM v4 ·'}).waitFor();
      assert.match(await status.innerText(),/Models saved in this browser/,'Deleting Lite removed a shared word list');
      assert.equal(requests.filter(path=>path.endsWith('/en.bin')).length,1);
    }
    assert.deepEqual(errors,[]);
    console.log(mode,weights[0],'cached and reused');
    await page.close();
  }
}finally{await browser?.close();site.server.close();}
