import catalog from './catalog.js';
import { check, download, downloadSpeech, selectModel, unpack } from './weights.js';
import {rankModelFor} from './rank-models.js';
import {voiceModels} from './voice-models.js';
import {speechProfile} from './acceleration.js';

export {languages} from './catalog.js';
export let profile = await speechProfile(navigator,Boolean(catalog.giga));
// Adapter creation can succeed and the real worker can still lose the
// device. Finish that take with its existing weights. Offer the light pack
// for subsequent recordings until the next page load.
export function noteBackend(model,backend) {
  if (model.engine==='gigaam' && backend==='CPU') profile='cpu';
}
export const modelFor = (language,backend='auto') =>
  selectModel(catalog,language,profile==='desktop' && backend!=='cpu');
const speechPacks=catalog.giga ? [...catalog.models,catalog.giga] : catalog.models;
export const cacheLimit = 4;
let database;
const sessions = new Map(); // Only when the browser refuses persistent storage.
const transfers = new Map();
const keyFor = file => file.archiveSha256 ?? file.sha256;
const groupFor = file => file.archiveSha256 ? 'recent' : file.name;

// Distinguish optional file failures from cancellation and from errors in a
// caller's progress callback. No unverified data is ever returned.
export class ModelFileError extends Error {}

function open() {
  return database ??= new Promise((resolve, reject) => {
    const request = indexedDB.open('instant-stt-models', 1);
    const timer = setTimeout(() => reject(Error('Model storage unavailable')), 5000);
    request.onupgradeneeded = () => {
      request.result.createObjectStore('weights');
      request.result.createObjectStore('usage');
    };
    request.onerror = () => {
      clearTimeout(timer);
      reject(request.error);
    };
    request.onsuccess = () => {
      clearTimeout(timer);
      const db = request.result;
      db.onversionchange = () => { db.close(); database = null; };
      resolve(db);
    };
  });
}

async function read(key, onlyKey) {
  const db = await open();
  return new Promise((resolve, reject) => {
    const tx = db.transaction('weights');
    const store = tx.objectStore('weights');
    const query = onlyKey ? store.getKey(key) : store.get(key);
    tx.oncomplete = () => resolve(query.result);
    tx.onabort = () => reject(tx.error);
  });
}

// Keep verified, ready-to-use bytes under the download's immutable digest.
// Only the four speech slots need recency updates. Other groups own one key.
async function update(key, operation, bytes, group) {
  const db = await open();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(['weights', 'usage'], 'readwrite');
    const weights = tx.objectStore('weights');
    const usage = tx.objectStore('usage');
    const order = usage.get(group);
    order.onsuccess = () => {
      if (operation === 'touch' && order.result?.[0] === key) return;
      // The previous bilingual archive has different weights. Retire its
      // slot in the same transaction that saves or removes the new one.
      const replaced = group==='recent' && operation!=='touch'
        ? speechPacks.find(m=>m.archiveSha256===key)?.replaces : undefined;
      if (replaced) weights.delete(replaced);
      const recent = (order.result ?? []).filter(id => id !== key && id !== replaced);
      if (operation === 'remove') weights.delete(key);
      else {
        if (operation === 'save') weights.put(bytes, key);
        else if (!order.result?.includes(key)) return; // deleted in another tab
        recent.unshift(key);
      }
      for (const id of recent.splice(group === 'recent' ? cacheLimit : 1)) weights.delete(id);
      usage.put(recent, group);
    };
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error);
  });
}

export async function modelState(language,backend) {
  const files=[modelFor(language,backend),rankModelFor(language)].filter(Boolean);
  const states=await Promise.all(files.map(f=>cacheState(keyFor(f))));
  return states.includes('missing')?'missing':states.includes('session')?'session':'saved';
}

export async function cacheState(key) {
  if (sessions.has(key)) return 'session';
  return await read(key, true).catch(() => null) ? 'saved' : 'missing';
}

export async function groupState(files) {
  const states = await Promise.all(files.map(f => cacheState(keyFor(f))));
  if (states.every(state => state === 'missing')) return 'missing';
  if (states.includes('missing')) return 'partial';
  return states.includes('session') ? 'session' : 'saved';
}

export async function forgetModel(language,backend) {
  const key=keyFor(modelFor(language,backend));
  // Keep the word lists still needed by any cached speech pack, including
  // both TinyASR packs and the bilingual GigaAM accelerator.
  const codes=speechPacks.find(model=>keyFor(model)===key).languages;
  const others=speechPacks.filter(model=>keyFor(model)!==key && model.languages.some(code=>codes.includes(code)));
  const available=await Promise.all(others.map(async model=>await cacheState(keyFor(model))!=='missing' ? model.languages : []));
  const keep=available.flat();
  const remove=codes.filter(code=>!keep.includes(code)).map(rankModelFor).filter(Boolean);
  await Promise.all([
    forgetWeights(key,'recent'),
    ...remove.map(f=>forgetWeights(f.sha256,f.name))
  ]);
}

export async function forgetWeights(key, group) {
  if (!sessions.delete(key)) await update(key, 'remove', undefined, group);
}

export function loadModel(model, options = {}) {
  return loadWeights(model, options);
}

// A failed picker request may already be gone from transfers by the time
// the user selects a file. Do not pay for a second timeout on that gesture.
const retryRankAt = new Map();
const resumeRanking = () => retryRankAt.clear();

export async function preloadRanking(file, options) {
  if (retryRankAt.get(file) > performance.now()) return;
  try {
    await prepareWeight(file, options);
  } catch (error) {
    if (error instanceof ModelFileError) {
      retryRankAt.set(file, performance.now() + 30000);
      addEventListener('online', resumeRanking, {once:true});
    }
    throw error;
  }
}

export async function loadRanking(language, options) {
  const file=rankModelFor(language);
  if (!file) return;
  // A manual save or another tab may already have repaired the cache.
  if (retryRankAt.get(file) > performance.now() && !transfers.has(keyFor(file))) {
    options = {...options, cachedOnly:true};
  }
  const raw=await loadWeights(file,options);
  if (raw) retryRankAt.delete(file);
  return raw?.subarray(512); // A cache-only read may find no table.
}

// A file gesture only needs to fill missing slots. Do not read every
// saved model into memory when the recognizer already owns its buffers.
export function prepareWeight(file, {signal, onProgress, verifyCache, missing, headStart}) {
  signal.throwIfAborted();
  const options = {signal, onProgress, saveOnly:true, verifyCache, headStart};
  // A miss from the displayed size calculation lets fetch run in the
  // click handler, before the native dialog can suspend the page.
  if (missing && !sessions.has(keyFor(file))) return acquire(file, options);
  return loadWeights(file, options);
}

async function verified(spec, bytes) {
  try {
    await check(bytes, spec.size, spec.sha256);
  } catch (error) {
    throw new ModelFileError(error.message, {cause:error});
  }
  return bytes;
}

// Both speaker analysis and semantic search load a pair of raw files.
// Each file owns a cache slot, regardless of download completion order.
export function loadFiles(files, signal, onProgress, { cachedOnly = false, saveOnly = false, speech } = {}) {
  // The recording may have been selected while its speech pack was still
  // on the wire. Only the associated speaker downloads yield to that pack.
  const headStart = speech && transfers.get(keyFor(speech))?.headStart;
  const received = files.map(() => 0);
  const total = files.reduce((n, file) => n + file.size, 0);
  const pending = files.map(async (file,i)=>{
    const bytes=await loadWeights(file, {
      signal, cachedOnly, saveOnly, headStart, verifyCache:true,
      onProgress(data) {
        signal.throwIfAborted();
        if (data.type !== 'download') return;
        received[i] = data.loaded;
        onProgress?.({ type:'download', loaded:received.reduce((n, size) => n + size, 0), total });
      }
    });
    // Count cache hits only once they have passed verification. A corrupt
    // slot starts downloading from zero and must not rewind the total.
    received[i]=file.size;
    return bytes;
  });
  if (!files.some(file=>voiceModels.includes(file))) return Promise.all(pending);
  // A failed checkpoint must not cancel a healthy sibling mid-write.
  return Promise.allSettled(pending).then(results=>{
    signal.throwIfAborted();
    const failed=results.find(result=>result.status==='rejected');
    if(failed)throw failed.reason;
    return results.map(result=>result.value);
  });
}

async function loadWeights(spec, options) {
  const {signal, onProgress, cachedOnly, saveOnly} = options;
  const key = keyFor(spec), group = groupFor(spec);
  signal?.throwIfAborted();
  if (!cachedOnly && transfers.has(key)) return acquire(spec, options);
  const local = sessions.has(key);
  const onlyKey = saveOnly && !options.verifyCache;
  const cached = local ? sessions.get(key) : await read(key, onlyKey).catch(() => null);
  signal?.throwIfAborted();
  if (cached) {
    onProgress?.({ type: 'verifying', cached: true });
    if (onlyKey) return;
    try {
      // Upgrade a saved archive in place on its first use, even offline.
      // All subsequent opens check the pinned SHA-256 of the unpacked bytes.
      const archive = spec.archiveSize && cached.byteLength === spec.archiveSize;
      const raw = archive ? await unpack(spec, cached, signal) : await verified(spec, cached);
      signal?.throwIfAborted();
      if (local && saveOnly && options.verifyCache) {
        // Storage may have become available since a session-only download.
        // Keep the verified copy if this explicit save still exceeds quota.
        await update(key, 'save', raw, group).then(() => sessions.delete(key), () => {});
      } else if (!local && group === 'recent') {
        await update(key, archive ? 'save' : 'touch', raw, group).catch(() => {});
      }
      // A consumer can transfer its buffer into a worker. Keep session
      // storage independent even when the browser denies IndexedDB.
      if (saveOnly) return;
      return local ? raw.slice() : raw;
    } catch (error) {
      signal?.throwIfAborted();
      await forgetWeights(key, group).catch(() => {});
      // Repair a corrupt speaker slot during this pass. Speculative warmup
      // remains cache-only and never starts a transfer.
      if (cachedOnly || spec.archiveSha256 || !(error instanceof ModelFileError) ||
          (!saveOnly && !voiceModels.includes(spec))) throw error;
      signal?.throwIfAborted();
    }
  }
  if (cachedOnly) return null;
  return acquire(spec, options);
}

// A picker, a replacement drop and a worker may all need the same file.
// Share the fetch, verification and cache write. Each consumer can leave
// independently, and a late subscriber sees the current byte count.
function acquire(spec, {signal, onProgress, saveOnly, verifyCache, headStart}) {
  const key = keyFor(spec);
  let job = transfers.get(key);
  const first = !job;
  if (first) {
    job = { controller:new AbortController(), clients:new Set(), readers:0, headStart };
    transfers.set(key, job);
  }
  // Download now may join a request started by a file gesture.
  if (saveOnly && verifyCache) job.explicitSave=true;
  return new Promise((resolve, reject) => {
    function leave() {
      if (!job.clients.delete(client)) return;
      signal?.removeEventListener('abort', cancel);
      if (!saveOnly) job.readers--;
      if (!job.clients.size && transfers.get(key) === job) {
        transfers.delete(key);
        job.controller.abort();
      }
    }
    function cancel() {
      leave();
      reject(signal.reason);
    }
    const client = {
      saveOnly,
      progress(data) {
        try { onProgress?.(data); }
        catch (error) { leave(); reject(error); }
      },
      finish(raw, error) {
        leave();
        if (error) reject(error);
        // Workers transfer ownership. Only simultaneous readers need copies.
        else resolve(saveOnly ? undefined : job.readers ? raw.slice() : raw);
      }
    };
    job.clients.add(client);
    if (!saveOnly) job.readers++;
    signal?.addEventListener('abort', cancel, {once:true});
    if (!first) return client.progress(job.latest);
    function finish(raw, error) {
      if (transfers.get(key) === job) transfers.delete(key);
      for (const item of job.clients) item.finish(raw, error);
    }
    function deliverVerified(raw) {
      // During a file gesture one client owns the cache write. A waiting
      // worker can already use its own transferable, verified buffer.
      // Avoid an extra checkpoint on devices with limited or unknown RAM.
      if (!(navigator.deviceMemory >= 8) || job.readers !== 1 || job.clients.size < 2) return;
      for (const item of job.clients) {
        if (!item.saveOnly) item.finish(raw.slice());
      }
    }
    const priority = spec.name.startsWith('rank-') ? 'high' : saveOnly && spec.name.startsWith('search-') ? 'low' : 'auto';
    fetchAndSave(spec, job, data => {
      job.latest = data;
      for (const item of job.clients) item.progress(data);
    }, priority, deliverVerified).then(raw => finish(raw), error => finish(null, error));
  });
}

// A stalled optional host must not hold speech behind the main download
// timeout. A progressing transfer can still use the full network budget.
async function downloadAuxiliary(spec, job, progress, priority, headStart) {
  const {signal}=job.controller;
  const speaker=voiceModels.includes(spec);
  const idle = spec.name.startsWith('rank-') ? 3000 : speaker ? 7500 : 15000;
  const stalled = new AbortController();
  const lead = headStart?.start();
  // A speaker reader may deliberately yield to speech for up to 12 s.
  // Start its idle clock only when it is free to read at full speed.
  let last, timer, done=false, started=false;
  function watch() {
    if (done) return;
    last=performance.now();
    timer=setTimeout(checkProgress,idle);
  }
  if (lead) lead.then(watch);
  else watch();
  function checkProgress() {
    // The browser can queue these files behind a large speech transfer.
    // Keep active speech responsive, but allow a user-requested save up
    // to 30 seconds of inactivity. The overall request limit still applies.
    const budget=job.explicitSave ? 30000 : speaker && !started ? 15000 : idle;
    const remaining = last + budget - performance.now();
    if (remaining > 0) timer = setTimeout(checkProgress, remaining);
    else stalled.abort(new DOMException('Model transfer stalled', 'TimeoutError'));
  }
  try {
    return await download(spec, AbortSignal.any([signal, stalled.signal]), (n, total) => {
      started=true;
      last = performance.now();
      progress(n, total);
    }, priority, lead);
  } catch (error) {
    signal.throwIfAborted();
    throw new ModelFileError(error.message, {cause:error});
  } finally {
    done=true;
    clearTimeout(timer);
  }
}

async function fetchAndSave(spec, job, onProgress, priority, deliverVerified) {
  const {signal}=job.controller;
  const key = keyFor(spec), group = groupFor(spec);
  // Report the start of an actual request even if its first byte is slow.
  let percent = 0;
  onProgress({ type: 'download', loaded: 0, total: spec.archiveSize ?? spec.size });
  function progress(loaded, total) {
    // A slow link may need seconds for one percent. The scheduler needs
    // the actual chunk cadence even when the UI percentage is unchanged.
    if (spec.archiveSha256) job.headStart?.progress(loaded, total);
    const now = Math.floor(100 * loaded / total);
    if (now > percent) {
      onProgress({ type: 'download', loaded, total });
      percent = now;
    }
  }
  async function readVerified(lead) {
    const bytes = spec.archiveSha256
      ? await downloadSpeech(spec, signal, progress)
      : await downloadAuxiliary(spec, job, progress, priority, lead);
    signal.throwIfAborted();
    onProgress({ type:'verifying', cached:false });
    return spec.archiveSha256 ? bytes : verified(spec, bytes);
  }
  let raw;
  try {
    raw=await readVerified(job.headStart);
  } catch (error) {
    signal.throwIfAborted();
    // One retry per shared speaker job, including truncated or corrupt
    // responses. Never retry permanent HTTP errors or use unverified data.
    const {status,retryAfterMs}=error.cause ?? {};
    // Honour a short server backoff. A long outage must not delay the
    // completed transcript or cause an early retry against the server.
    const delay=Math.max(250,retryAfterMs || (status===429 ? 1000 : 0));
    if (!(error instanceof ModelFileError) || !voiceModels.includes(spec) ||
        delay>3000 || (status && status<500 && status!==408 && status!==429)) throw error;
    await new Promise(resolve=>{
      function done(){
        clearTimeout(timer);
        signal.removeEventListener('abort',done);
        resolve();
      }
      const timer=setTimeout(done,delay);
      signal.addEventListener('abort',done,{once:true});
    });
    signal.throwIfAborted();
    raw=await readVerified();
  }
  signal.throwIfAborted();
  if (group === 'recent') {
    for (const item of speechPacks) sessions.delete(item.archiveSha256);
  }
  deliverVerified(raw);
  try {
    await update(key, 'save', raw, group);
  } catch {
    // IndexedDB may be unavailable e.g. in private or file:// contexts.
    sessions.set(key, raw.slice());
  }
  return raw;
}
