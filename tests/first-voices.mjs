// A fresh profile, the real ASR and speaker workers, and one interrupted
// checkpoint. The user must never have to resubmit the recording.
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {chromium} from 'playwright';
import {serve} from '../scripts/serve.mjs';
import {twoReaders,waitForResult} from './browser-helpers.mjs';

const dir=await mkdtemp(join(tmpdir(),'instant-stt-voices-'));
const file=join(dir,'conversation.wav');
let browser, site;
try {
  twoReaders(file);
  site=await serve(0,{prefix:'/instant-stt/'});
  browser=await chromium.launch({channel:process.env.CHROME_CHANNEL??'chrome',args:['--mute-audio']});
  const page=await browser.newPage({locale:'en-US'});
  const el=id=>page.locator('#'+id);
  const errors=[];
  page.on('pageerror',error=>errors.push(error.message));
  await page.goto(site.url);
  const models=await page.evaluate(async()=> (await import('./voice-models.js')).voiceModels);
  const calls={segmentation:0,embedding:0};
  let fault='unavailable';
  let limitedAt,retryMs;
  for (const model of models) {
    assert.equal(model.url,site.url+'models/'+model.asset);
    await page.route(model.url, async route=>{
      const count=++calls[model.name];
      if (model.name==='segmentation' && (fault==='down' || (fault==='unavailable' && count===1))) {
        return route.fulfill({status:503,body:''});
      }
      if (model.name==='segmentation' && fault==='limited') {
        if (count===1) {
          limitedAt=performance.now();
          return route.fulfill({status:429,headers:{'retry-after':'1'},body:''});
        }
        retryMs=performance.now()-limitedAt;
      }
      if (model.name==='embedding' && fault==='corrupt' && count===1) {
        const response=await route.fetch();
        const body=await response.body();
        body[65]^=1;
        return route.fulfill({response,body});
      }
      return route.continue();
    });
  }
  async function transcribe(segmentation,embedding){
    await el('audio').setInputFiles(file);
    await waitForResult(page,{timeout:100000});
    assert.match(await el('text').innerText(),/wonderful night/i);
    assert.deepEqual(calls,{segmentation,embedding});
    if(fault==='down') {
      assert.ok(await el('manageSpeakers').isHidden());
      assert.match(await el('notice').innerText(),/could not identify speakers/i);
    } else {
      assert.ok(await el('manageSpeakers').isVisible(),'First pass lost the speakers');
      assert.match(await el('manageSpeakers').innerText(),/2 speakers/);
      assert.ok(await el('notice').isHidden());
    }
  }
  await transcribe(2,1);
  await page.reload();
  await transcribe(2,1);
  for(const mode of ['corrupt','limited','down']) {
    await page.evaluate(async()=> (await import('./diarization.js')).forgetSpeakerModels());
    await page.reload();
    fault=mode;
    calls.segmentation=calls.embedding=0;
    if(mode==='corrupt')await transcribe(1,2);
    else await transcribe(2,1);
    if(mode==='limited')assert.ok(retryMs>=975,'Retry-After was ignored');
  }
  // The valid embedding survived a persistent segmentation outage.
  await page.reload();
  fault='none';
  await transcribe(3,1);
  assert.deepEqual(errors,[]);
  console.log('Two speakers despite a 503, rate limit or damaged weights. Reload used the cache.');
} finally {
  await browser?.close();
  site?.server.close();
  await rm(dir,{recursive:true,force:true});
}
