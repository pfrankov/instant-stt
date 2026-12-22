import { bytes } from './resource.js';
import { forgetWeights, groupState, loadFiles } from './models.js';

let workerSource;

const searchSource = signal => workerSource ?? bytes('search-worker.js', signal, 15000);
const localOnly = () => navigator.onLine === false || navigator.connection?.saveData;

export function forgetSearchFiles(model) {
  return Promise.all(model.files.map(f => forgetWeights(f.sha256, f.name)));
}

// Only the explicit offline action should fill the cache without a query.
export async function saveSearchFiles(model, signal) {
  const controller = new AbortController();
  try {
    const active = AbortSignal.any([signal, controller.signal]);
    const [source] = await Promise.all([
      searchSource(active),
      loadFiles(model.files, active, undefined, {saveOnly:true})
    ]);
    workerSource = source;
  } finally {
    controller.abort();
  }
}

// Own one index per open recording. Only the fixed model files and the
// worker script are fetched. Paragraphs and queries stay in this tab.
export function createSearch(update) {
  let job, latest, timer, idle, retryAfter = 0;
  const batch = 24;
  // Cover a typical two-hour recording without indexing arbitrarily long
  // files in the background. Explicit queries always search every row.
  const backgroundLimit = 512;

  function close() {
    clearTimeout(timer);
    clearTimeout(idle);
    timer = latest = null;
    if (!job) return;
    job.controller.abort();
    job.worker?.terminate();
    if (job.url) URL.revokeObjectURL(job.url);
    job = null;
  }

  function fail(state) {
    if (job !== state) return;
    if (!latest) return close();
    close();
    // Exact hits already exist. Do not restart a failed transfer on every
    // keystroke or every new paragraph of a long recording.
    retryAfter = performance.now() + 30000;
    update([]);
  }

  function resume() {
    const paused = retryAfter > 0;
    retryAfter = 0;
    return paused;
  }

  function send() {
    timer = null;
    if (!job?.worker || job.busy || !latest) return;
    const { rows, term } = latest;
    const from = job.rows === rows ? job.count : 0;
    // Regrouping creates a new timeline. Refer to unchanged paragraphs
    // by their old positions instead of encoding the same speech again.
    const prior = from === 0 && job.count
      ? new Map(job.rows.slice(0, job.count).map((row, i) => [row.text, i])) : null;
    const paragraphs = rows.slice(from).map(row => prior?.get(row.text) ?? row.text);
    const excluded = [];
    for (let i = 0; i < rows.length; i++) if (rows[i].matched) excluded.push(i);
    job.rows = rows;
    job.term = term;
    job.count = rows.length;
    job.busy = true;
    job.worker.postMessage({ term, from, paragraphs, excluded });
  }

  // Extend an idle index by one small batch. Never queue a backlog ahead
  // of the user's first query. A query supplies any remaining rows itself.
  function extend(rows, finish = false) {
    if (latest || !job) return;
    if (finish) job.finished = true;
    if (!job.worker || job.busy || rows !== job.rows) return;
    const from = job.count;
    if (from >= backgroundLimit || from === rows.length || (!job.finished && rows.length - from < batch)) return;
    const paragraphs = rows.slice(from, Math.min(backgroundLimit, from + batch)).map(row => row.text);
    job.count += paragraphs.length;
    job.busy = true;
    job.worker.postMessage({ from, paragraphs });
  }

  async function open(model, focused) {
    timer = null;
    const state = job = { controller:new AbortController() };
    const {signal} = state.controller;
    try {
      // A focus gesture can overlap verification and indexing with typing.
      // Even a partially evicted model must not initiate a download here.
      let cached;
      if (focused || localOnly()) {
        const storage = await groupState(model.files);
        if (storage === 'saved' || storage === 'session') {
          cached = await loadFiles(model.files, signal, undefined, {cachedOnly:true});
          if (!cached.every(Boolean)) cached = null;
        }
      }
      if (signal.aborted) return;
      if (!cached && focused) {
        job = null;
        if (latest) request(model, latest.term, latest.rows, {immediate:latest.immediate});
        return;
      }
      // Connectivity may have changed during the IndexedDB lookup.
      if (!cached && localOnly()) return fail(state);
      const [source, [weights, tokenizer]] = await Promise.all([
        searchSource(signal),
        cached || loadFiles(model.files, signal)
      ]);
      if (signal.aborted) return;
      workerSource = source;
      state.url = URL.createObjectURL(new Blob([source], {type:'text/javascript'}));
      const worker = state.worker = new Worker(state.url);
      worker.onerror = worker.onmessageerror = event => {
        event.preventDefault();
        fail(state);
      };
      worker.onmessage = ({data}) => {
        if (state !== job) return;
        state.busy = false;
        if (data.indexed) return latest ? send() : extend(state.rows);
        // Edits or regrouping invalidate an answer. Appends do not: publish
        // the searched prefix even if ASR produces text faster than we index.
        if (latest.rows !== state.rows || latest.term !== state.term) return send();
        if (state.count < latest.rows.length) timer = setTimeout(send, 32);
        else idle = setTimeout(close, 60000);
        update(data.rows);
      };
      const paragraphs = latest ? [] : focused.slice(0, batch).map(row => row.text);
      worker.postMessage({weights, tokenizer, paragraphs}, [weights.buffer, tokenizer.buffer]);
      if (!latest) {
        state.rows = focused;
        state.count = paragraphs.length;
        idle = setTimeout(close, 60000);
        extend(focused);
        return;
      }
      send();
    } catch {
      fail(state);
    }
  }

  function prepare(model, rows) {
    if (model && rows.length && !retryAfter && !timer && !job) open(model, rows);
  }

  function request(model, term, rows, {append = false, immediate = false} = {}) {
    clearTimeout(idle);
    if (retryAfter && (append || performance.now() < retryAfter)) return update([]);
    retryAfter = 0;
    latest = { term, rows, immediate };
    if (!job) {
      // A paste or committed phrase is ready now. For single keystrokes
      // allow one short cancellation window starting at the first eligible
      // prefix. A longer phrase must not keep pushing that deadline back.
      if (timer && !immediate) return;
      if (immediate) {
        clearTimeout(timer);
        return open(model);
      }
      const delay = timer = setTimeout(() => open(model), 120);
      groupState(model.files).then(state => {
        if (timer !== delay || (state !== 'saved' && state !== 'session')) return;
        clearTimeout(timer);
        open(model);
      });
    } else if (job.worker && !job.busy) {
      // Batch newly arriving ASR windows. A user edit never waits for them.
      if (append) timer ??= setTimeout(send, 32);
      else {
        clearTimeout(timer);
        send();
      }
    }
  }

  return { request, prepare, extend, close, resume };
}
