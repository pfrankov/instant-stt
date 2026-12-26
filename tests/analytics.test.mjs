import {test} from 'node:test';
import assert from 'node:assert/strict';
import {configurePages} from '../scripts/pages-analytics.mjs';
import {initAnalytics,trafficSource} from '../web/analytics.js';

const root = 'https://pfrankov.github.io/instant-stt/';
const token = 'phc_' + 'test'.repeat(10);
function harness({href = root, key = token, nav = {}, send, store = new Map()} = {}) {
  const events = [], handlers = {};
  const storage = {
    getItem:key => store.get(key),
    setItem:(key,value) => store.set(key,value),
    removeItem:key => store.delete(key)
  };
  const toggle = {closest:() => ({})};
  const elements = {usageMetrics:toggle, language:{value:'ru'}, backend:{value:'auto'}};
  const win = {
    crypto, navigator:nav, localStorage:storage, sessionStorage:storage,
    location:{href}, addEventListener:(name,fn) => { handlers[name] = fn; },
    document:{
      referrer:'https://t.co/PRIVATE?message=PRIVATE',
      querySelector:() => key ? {content:key} : null,
      getElementById:id => elements[id],
      addEventListener:(name,fn) => { handlers[name] = fn; }
    },
    fetch:send ?? (async (url, options) => {
      events.push({url, options, ...JSON.parse(options.body)});
    })
  };
  const reporter = initAnalytics(win,['en','ru','sr_latn'],'en');
  return {reporter, toggle, events, handlers, elements};
}

test('only the hosted Pages document accepts a public project token', () => {
  const html = '<head></head>';
  const ready = configurePages(html, token);
  assert.ok(ready.includes(token));
  assert.throws(() => configurePages(ready,token));
  for (const invalid of ['',undefined,'phx_'+'x'.repeat(40),token+'">']) {
    assert.throws(() => configurePages(html, invalid));
    if (invalid !== undefined) assert.equal(harness({key:invalid}).events.length,0);
  }
  for (const href of ['file:///private/name.html','http://localhost:9090/instant-stt/',
    'https://pfrankov.github.io/tinyasr-gpu/',root+'unrelated/',root.replace('https','http')]) {
    assert.equal(harness({href}).events.length,0);
  }
  assert.equal(harness({href:root+'index.html'}).events.length,1);
});

test('attribution is a label, never an arbitrary URL or query', () => {
  const label=(referrer,query='')=>trafficSource(new URL(root+query),referrer);
  assert.equal(label('https://t.co/x'),'x');
  assert.equal(label('https://www.reddit.com/path?q=1'),'reddit');
  assert.equal(label('https://github.com/pfrankov/instant-stt'),'github');
  assert.equal(label('https://sub.x.com.attacker.test'),'other');
  assert.equal(label('https://my-intranet.example/projects?q=token'),'other');
  assert.equal(label('','?utm_source=twitter'),'x');
  assert.equal(label('','?utm_source=private'),'direct');
  assert.equal(label('invalid'),'other');
});

test('known controls and one terminal event per job, including improvement', () => {
  const {events,reporter,handlers,elements}=harness({href:root+'?email=PRIVATE#PRIVATE'});
  const click = (id,isTrusted=true) => handlers.click({isTrusted,
    target:{closest:() => ({id,dataset:{},innerText:'PRIVATE'})}});
  click('copy');click('PRIVATE');click('play',false);
  elements.language.value='sr_latn';
  handlers.change({isTrusted:true,target:elements.language});
  const end = reporter.start('drop');
  elements.language.value='en';
  end('completed',{duration:3600,computeMs:2630,elapsedMs:8888,backend:'WebGPU',text:'PRIVATE',
    segments:[{words:['PRIVATE']}],name:'PRIVATE',error:new Error('PRIVATE')});
  end('cancelled');
  reporter.start('drop',true)('failed',new Error('PRIVATE'));
  reporter.start('microphone')('cancelled');
  assert.equal(reporter.start('PRIVATE'),undefined);
  assert.deepEqual(events.map(x=>x.event), ['$pageview','button_clicked','setting_changed',
    'transcription_started','transcription_completed','transcription_started','transcription_failed',
    'transcription_started','transcription_cancelled']);
  assert.equal(new Set(events.map(e=>e.distinct_id)).size,1);
  assert.equal(events[4].properties.recording_language,'sr_latn');
  assert.equal(events[4].properties.speed_x,1369);
  assert.equal(events[4].properties.audio_length,'60+ min');
  assert.equal(events[5].properties.pass,'improve');
  assert.doesNotMatch(JSON.stringify(events),/PRIVATE|8888/);
  for (const {url,options,properties} of events) {
    assert.equal(url,'https://eu.i.posthog.com/i/v0/e/');
    assert.equal(options.credentials,'omit');
    assert.equal(options.referrerPolicy,'no-referrer');
    assert.equal(properties.$geoip_disable,true);
    assert.equal(properties.$process_person_profile,false);
  }
});

test('opt-out, offline use, global privacy signals and network failures', () => {
  for (const nav of [{globalPrivacyControl:true},{doNotTrack:'1'},{onLine:false}]) {
    const {events,reporter}=harness({nav});
    reporter.start('demo')?.('completed',{duration:60,computeMs:500});
    assert.equal(events.length,0);
  }
  const store = new Map();
  const {events,reporter,toggle} = harness({store});
  const end=reporter.start('picker');
  toggle.checked=false;
  toggle.onchange();
  end('completed',{duration:3600,computeMs:200});
  assert.equal(events.length,2);
  assert.equal(harness({store}).events.length,0);
  toggle.checked=true;
  toggle.onchange();
  assert.notEqual(events.at(-1).distinct_id,events[0].distinct_id);
  for (const send of [()=>{throw Error('blocked')},async()=>{throw Error('blocked')}]) {
    assert.doesNotThrow(()=>harness({send}).reporter.start('demo')('failed'));
  }
});
