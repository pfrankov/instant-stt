// Browser-level contract with a real CPU model and a local emulation of Pages.
// No request is forwarded to PostHog. Deliberately block the first event too.
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {chromium} from 'playwright';
import {serve} from '../scripts/serve.mjs';
import {configurePages} from '../scripts/pages-analytics.mjs';
import {waitForResult} from './browser-helpers.mjs';

const site = await serve(0,{prefix:'/instant-stt/'});
const app = 'https://pfrankov.github.io/instant-stt/';
const ingest = 'https://eu.i.posthog.com/i/v0/e/';
const token = 'phc_'+'demo'.repeat(10);
const browser = await chromium.launch({channel:process.env.CHROME_CHANNEL??'chrome',args:['--mute-audio']});
try {
  const page = await browser.newPage({locale:'en-US', viewport:{width:390,height:844}});
  const events=[], issues=[];
  page.on('pageerror', e => issues.push(e.message));
  const el=id=>page.locator('#'+id);
  const audio=await readFile('tests/fixtures/ru.wav');
  const opts={name:'PRIVATE.wav',mimeType:'audio/wav',buffer:audio};
  const configured=configurePages(await readFile('dist/index.html','utf8'),token);
  await page.route('**/*', async route=>{
    const request=route.request(),url=request.url();
    if (url===ingest && request.method()==='POST') {
      const json=request.postDataJSON();
      if (request.headers().referer || request.headers().cookie) issues.push('unwanted headers');
      if (json.api_key!==token || !json.distinct_id || json.properties.$process_person_profile!==false ||
          json.properties.$geoip_disable!==true || json.properties.$current_url!==app) issues.push('invalid envelope');
      events.push(json);
      if (events.length===1) return route.abort('blockedbyclient');
      return route.fulfill({status:200,headers:{'Access-Control-Allow-Origin':'*'},body:'{"status":1}'});
    }
    if (request.method()!=='GET'||request.postData()) {
      issues.push(request.method());
      return route.abort();
    }
    if (url.startsWith(app)) {
      if(request.isNavigationRequest()) return route.fulfill({contentType:'text/html',body:configured});
      const local = await route.fetch({url:site.url+url.slice(app.length),timeout:30000});
      return route.fulfill({response:local});
    }
    if (url.startsWith('http')) {
      issues.push(new URL(url).hostname);
      return route.abort();
    }
    return route.continue();
  });
  const total=name=>events.filter(r=>r.event===name);
  const arrived=async(name,count)=>{
    const until=Date.now()+6000;
    while (total(name).length<count && Date.now()<until)
      await new Promise(r=>setTimeout(r,30));
    assert.equal(total(name).length,count,name);
    return total(name).at(-1).properties;
  };
  const link=app+'?utm_source=x&utm_medium=social&utm_campaign=instant_stt_launch&utm_content=';
  await page.goto(link+'zero_bytes&utm_term=PRIVATE&user=PRIVATE#PRIVATE',{referer:'https://t.co/PRIVATE'});
  await el('modelStatus').filter({hasText:/MB|saved/}).waitFor({timeout:30000});
  await el('usageMetrics').waitFor({state:'attached'});
  const view=await arrived('$pageview',1);
  assert.equal(view.traffic_source,'x');
  assert.equal(view.first_for_post,true);
  assert.equal(view.utm_content,'zero_bytes');
  // Native keyboard selection emits trusted change events. A script calling
  // selectOption() must not be mistaken for a visitor choosing a language.
  await el('backend').press('c');
  assert.equal(await el('backend').inputValue(),'cpu');
  await el('language').press('r');
  const nextLanguage=await el('language').inputValue();
  await el('language').press('u');
  assert.equal(await el('language').inputValue(),'ru');
  await el('openDictionary').press('Enter');
  await el('dictionaryTerms').fill('PRIVATE');
  await page.keyboard.press('Escape');
  await el('audio').setInputFiles(opts);
  await waitForResult(page,{timeout:90000});
  assert.match(await el('text').innerText(),/полчаса/i);
  const result=await arrived('transcription_completed',1);
  assert.equal(result.input,'picker');
  assert.equal(result.recording_language,'ru');
  assert.equal(result.backend,'CPU');
  assert.equal(result.first_for_post,true);
  assert.ok(result.speed_x>0);
  await el('improve').click();
  await page.locator('#improve[data-mode="undo"]').waitFor({timeout:60000});
  assert.equal((await arrived('transcription_completed',2)).pass,'improve');
  await el('improve').click();
  await el('save').click();
  await el('again').click();
  // Drop a file anonymously and ensure the drop path is distinguishable.
  await page.evaluate(bytes=>{
    const files=new DataTransfer();
    files.items.add(new File([Uint8Array.from(bytes)],'PRIVATE.wav',{type:'audio/wav'}));
    window.dispatchEvent(new DragEvent('drop',{dataTransfer:files,bubbles:true,cancelable:true}));
  },[...audio]);
  await waitForResult(page,{timeout:90000});
  assert.equal((await arrived('transcription_completed',3)).input,'drop');
  await el('again').click();
  await el('audio').setInputFiles({...opts,buffer:Buffer.from('PRIVATE')});
  await arrived('transcription_failed',1);
  await el('again').click();
  await el('example').click();
  await el('stop').click();
  assert.equal((await arrived('transcription_cancelled',1)).input,'demo');
  await el('again').click();
  assert.deepEqual(events.filter(e=>e.properties.first_for_post).map(e=>e.event),
    ['$pageview','transcription_started','transcription_completed']);
  assert.ok(events.every(e=>e.properties.utm_content==='zero_bytes'));
  // A new campaign landing must be independent even within the same tab.
  await page.goto(link+'read_this_mono');
  const second=await arrived('$pageview',2);
  assert.equal(second.utm_content,'read_this_mono');
  assert.equal(second.first_for_post,true);
  await el('modelStatus').filter({hasText:/MB|saved/}).waitFor();
  await el('example').click();
  await el('stop').click();
  assert.equal((await arrived('transcription_cancelled',2)).utm_content,'read_this_mono');
  assert.equal(total('transcription_started').at(-1).properties.first_for_post,true);
  await el('again').click();
  await page.reload();
  assert.equal((await arrived('$pageview',3)).first_for_post,undefined);
  // The first pageview of zero_bytes was deliberately blocked. A new visit must
  // still be able to record it, without crediting the same transcription twice.
  await page.goto(link+'zero_bytes');
  assert.equal((await arrived('$pageview',4)).first_for_post,true);
  await el('modelStatus').filter({hasText:/MB|saved/}).waitFor();
  await el('example').click();
  await el('stop').click();
  assert.equal((await arrived('transcription_cancelled',3)).utm_content,'zero_bytes');
  assert.equal(total('transcription_started').at(-1).properties.first_for_post,undefined);
  await el('again').click();
  await page.locator('footer summary').click();
  await el('usageMetrics').uncheck();
  assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1));
  const count=events.length;
  await page.reload();
  await el('modelStatus').filter({hasText:/MB|saved/}).waitFor();
  await el('openDictionary').click();
  assert.equal(events.length,count);
  assert.equal(new Set(events.map(e=>e.distinct_id)).size,1);
  assert.deepEqual(total('setting_changed').sort((a,b)=>a.timestamp.localeCompare(b.timestamp))
    .map(e=>e.properties.recording_language),['en',nextLanguage,'ru']);
  assert.equal(total('transcription_started').length,7);
  assert.equal(total('button_clicked').filter(x=>x.properties.button==='openDictionary').length,1);
  assert.ok(total('button_clicked').some(x=>x.properties.button==='undo_improve'));
  assert.ok(total('button_clicked').some(x=>x.properties.button==='save'));
  const allowed=new Set(['$process_person_profile','$geoip_disable','$current_url','$host','$pathname',
    'utm_source','utm_medium','utm_campaign','utm_content','first_for_post',
    'traffic_source','is_test','ui_language','device_type','recording_language','processing_mode',
    '$session_id','button','setting','input','pass','audio_length','speed_x','backend']);
  for (const e of events) {
    assert.deepEqual(Object.keys(e).sort(),['api_key','distinct_id','event','properties','timestamp']);
    assert.ok(Object.keys(e.properties).every(k=>allowed.has(k)));
    assert.equal(e.properties.utm_campaign,'instant_stt_launch');
    assert.equal(e.properties.utm_source,'x');
    assert.equal(e.properties.utm_medium,'social');
    assert.equal(e.properties.is_test,true);
  }
  assert.doesNotMatch(JSON.stringify(events),/PRIVATE|полчаса|деревне|error message/i);
  assert.deepEqual(issues,[]);
  console.log('PASS Pages privacy, CPU, Improve, drag, cancellation, blocked analytics and opt-out',count,'events');
} finally {
  await browser.close();
  site.server.close();
}
