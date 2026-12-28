// A small explicit event vocabulary for the public demo. No SDK, DOM scraping,
// typed input, person profiles or cross-tab visitor identifier.
import { handheld } from './acceleration.js';
import { rate } from './export.js';

const site = 'https://pfrankov.github.io/instant-stt/';
const endpoint = 'https://eu.i.posthog.com/i/v0/e/';
const optOut = 'instant-stt.metrics-disabled';
const visitKey = 'instant-stt.metrics-visit';
const launch = {utm_source:'x', utm_medium:'social', utm_campaign:'instant_stt_launch'};
const posts = ['zero_bytes', 'read_this_mono'];
const progressKey = post => 'instant-stt.metrics-launch.' + post;

// Reconstruct trusted labels. Never forward a URL, extra fields or ambiguous tags.
function launchPost(params) {
  const content = params.getAll('utm_content');
  if (content.length !== 1 || !posts.includes(content[0])) return;
  for (const [name, value] of Object.entries(launch)) {
    const values = params.getAll(name);
    if (values.length !== 1 || values[0] !== value) return;
  }
  return content[0];
}

// Each browser remembers three yes/no milestones per post. No visitor ID is
// stored across tabs. Only acknowledge a milestone after successful delivery.
function progress(win, post) {
  const key = progressKey(post);
  let claimed = 0;
  function read() {
    try { return Number(win.localStorage.getItem(key)) & 7; } catch { return 0; }
  }
  return (event, pass) => {
    if (pass === 'improve') return;
    const bit = event === '$pageview' ? 1 : event === 'transcription_started' ? 2 :
      event === 'transcription_completed' ? 4 : 0;
    if (!bit || ((claimed | read()) & bit)) return;
    claimed |= bit;
    return ok => {
      if (!ok) { claimed &= ~bit; return; }
      try { win.localStorage.setItem(key, String(read() | bit)); } catch { /* This page only. */ }
    };
  };
}
const buttons = new Set([
  'browse', 'record', 'example', 'prepare', 'forget', 'openDictionary', 'saveDictionary',
  'pauseRecording', 'deviceAudio', 'finishRecording', 'cancelRecording', 'saveRecording',
  'improve', 'wer', 'reviewWords', 'play', 'back', 'forward', 'follow', 'position',
  'manageSpeakers', 'skipVoices', 'stop', 'again', 'home', 'copy', 'save', 'searchAction',
  'saveSearch', 'forgetSearch', 'forgetSpeakers'
]);
const referrals = {
  x:['x.com','twitter.com','t.co'], github:['github.com','github.io'], producthunt:['producthunt.com'],
  hackernews:['news.ycombinator.com'], reddit:['reddit.com','redd.it'], linkedin:['linkedin.com','lnkd.in'],
  telegram:['t.me','telegram.org'], google:['google.com','google.co.uk','google.de','google.ru'],
  bing:['bing.com'], duckduckgo:['duckduckgo.com'], yandex:['yandex.ru','yandex.com'],
  youtube:['youtube.com','youtu.be'], chatgpt:['chatgpt.com'], facebook:['facebook.com'],
  bluesky:['bsky.app'], threads:['threads.net','threads.com'], vk:['vk.com','vk.ru']
};

// Only explicitly known utm_source labels can override the referring site.
export function trafficSource(url, referrer) {
  const tag = url.searchParams.get('utm_source')?.toLowerCase();
  if (tag === 'twitter') return 'x';
  if (tag && Object.hasOwn(referrals, tag)) return tag;
  if (!referrer) return 'direct';
  try {
    const {hostname, origin, pathname} = new URL(referrer);
    if (origin === url.origin && pathname.startsWith('/instant-stt/')) return 'internal';
    for (const [label, domains] of Object.entries(referrals))
      if (domains.some(d => hostname === d || hostname.endsWith('.' + d))) return label;
  } catch { /* The referrer may be opaque. */ }
  return 'other';
}

function visit(win) {
  try {
    const id = win.sessionStorage.getItem(visitKey);
    if (/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(id)) return id;
  } catch { /* Private windows may deny storage. */ }
  const id = win.crypto.randomUUID();
  try { win.sessionStorage.setItem(visitKey, id); } catch { /* In memory for this page only. */ }
  return id;
}

function lengthGroup(seconds) {
  if (!(seconds > 0 && Number.isFinite(seconds))) return 'unknown';
  if (seconds < 60) return '<1 min';
  if (seconds < 300) return '1-5 min';
  if (seconds < 1800) return '5-30 min';
  if (seconds < 3600) return '30-60 min';
  return '60+ min';
}

export function initAnalytics(win, languages, ui) {
  const {document, navigator} = win;
  const url = new URL(win.location.href);
  const token = document.querySelector('meta[name="posthog-project-token"]')?.content;
  if (![site,site+'index.html'].includes(url.origin + url.pathname) ||
      !/^phc_[A-Za-z0-9_-]{20,100}$/.test(token) || !win.crypto?.randomUUID) return;
  const toggle = document.getElementById('usageMetrics');
  const language = document.getElementById('language');
  const mode = document.getElementById('backend');
  const post = launchPost(url.searchParams);
  const common = {
    $process_person_profile:false, $geoip_disable:true, $current_url:site,
    $host:url.hostname, $pathname:'/instant-stt/', traffic_source:trafficSource(url, document.referrer),
    ...(post && {...launch, utm_content:post}),
    is_test:navigator.webdriver === true, ui_language:ui === 'ru' ? 'ru' : 'en',
    device_type:handheld(navigator) ? 'mobile' : 'desktop'
  };
  const blocked = navigator.doNotTrack === '1' || navigator.globalPrivacyControl === true;
  let enabled = !blocked;
  try { enabled &&= win.localStorage.getItem(optOut) !== '1'; } catch { /* Optional storage. */ }
  let id, milestone, pending = 0;
  function send(event, props) {
    if (!enabled || navigator.onLine === false || pending >= 12) return;
    let acknowledge;
    try {
      id ??= visit(win);
      acknowledge = milestone?.(event, props.pass);
      const owner = id;
      const body = JSON.stringify({api_key:token, event, distinct_id:id, timestamp:new Date().toISOString(),
        properties:{...common, ...props, $session_id:id, ...(acknowledge && {first_for_post:true})}});
      const request = win.fetch(endpoint, {
        method:'POST', credentials:'omit', referrerPolicy:'no-referrer', redirect:'error',
        headers:{'Content-Type':'application/json'}, body, keepalive:true, priority:'low',
        signal:AbortSignal.timeout(5000)
      });
      pending++;
      request.then(response => {
        pending--;
        if (owner === id) acknowledge?.(response.ok);
      }, () => { pending--; acknowledge?.(false); });
    } catch { acknowledge?.(false); }
  }
  function selection() {
    return {
      recording_language:languages.includes(language.value) ? language.value : 'unknown',
      processing_mode:mode.value === 'cpu' ? 'cpu' : 'auto'
    };
  }
  function setEnabled(value) {
    toggle.checked = enabled = value && !blocked;
    if (enabled) {
      if (post) milestone = progress(win, post);
      send('$pageview', selection());
    } else {
      id = milestone = undefined;
      try { win.sessionStorage.removeItem(visitKey); } catch { /* Optional storage. */ }
      try { for (const key of posts) win.localStorage.removeItem(progressKey(key)); } catch { /* Optional storage. */ }
    }
  }
  toggle.disabled = blocked;
  toggle.closest('p').hidden = false;
  toggle.onchange = () => {
    setEnabled(toggle.checked);
    try {
      if (enabled) win.localStorage.removeItem(optOut);
      else win.localStorage.setItem(optOut, '1');
    } catch { /* Still effective on this page. */ }
  };
  win.addEventListener('storage', e => {
    if (e.key === optOut && e.newValue === '1') setEnabled(false);
  });
  setEnabled(enabled);
  document.addEventListener('click', e => {
    if (!enabled || !e.isTrusted) return;
    const button = e.target.closest('button');
    if (!button || button.disabled || !buttons.has(button.id)) return;
    const undo = button.id === 'improve' && button.dataset.mode === 'undo';
    send('button_clicked', {...selection(), button:undo ? 'undo_improve' : button.id});
  }, true);
  document.addEventListener('change', e => {
    if (!e.isTrusted || (e.target !== language && e.target !== mode)) return;
    send('setting_changed', {...selection(), setting:e.target === language ? 'language' : 'backend'});
  }, true);
  return {
    start(input, improve = false) {
      if (!enabled || !['demo','picker','drop','microphone'].includes(input)) return;
      const context = {...selection(), input, pass:improve ? 'improve' : 'initial'};
      send('transcription_started', context);
      const owner = id;
      let ended = false;
      // Exactly one terminal event per accepted run. A text-ready callback
      // followed by a user skipping the speaker step is still a success.
      return (outcome, result) => {
        if (ended || !owner || id !== owner) return;
        ended = true;
        if (outcome === 'cancelled') return send('transcription_cancelled', context);
        if (outcome !== 'completed') return send('transcription_failed', context);
        const {duration, computeMs, backend} = result;
        const ratio = rate(duration, computeMs);
        send('transcription_completed', {...context, audio_length:lengthGroup(duration),
          backend:['WebGPU','CPU'].includes(backend) ? backend : 'unknown',
          ...(ratio > 0 ? {speed_x:+ratio.toPrecision(4)} : {})});
      };
    }
  };
}
