// Each CPU worker has a separate WASM memory and a copy of the model.
// Use at most half the advertised logical cores. Only increase the default
// beyond two workers on browsers that report sufficient device memory.
export function workerLimit(requested, cores, memory) {
  if (requested !== undefined) {
    if (!Number.isInteger(requested) || requested < 1 || requested > 6) {
      throw new RangeError('cpuWorkers must be an integer from 1 to 6');
    }
    return requested;
  }
  const capacity = memory >= 16 ? 6 : memory >= 8 ? 4 : memory < 4 ? 1 : 2;
  return Math.max(1, Math.min(capacity, Math.floor((cores || 1) / 2)));
}

export const fileWindowSeconds = 20;

// Size the CPU pool by typical work per lane. With a 10–20 s pause search
// several shorter windows can run concurrently on a minute-long file.
export function workerCount(limit, seconds) {
  return Number.isFinite(seconds) && seconds >= 60 ? Math.min(limit, Math.floor(seconds / 16)) : 1;
}

// A GPU storage binding limit says nothing about free RAM. Keep the
// encoder width and decoder queue small on constrained or unknown devices.
export function gpuWindowLimit(cores, memory) {
  if (!(cores > 4) || memory <= 4) return 16;
  if (!(cores >= 8 && memory >= 8)) return 48;
  return 96;
}

// The browser can keep buffering the secondary responses while their
// readers yield. Only keep yielding if speech actually gets faster. On
// independent links a permanent preference would just delay the speakers.
export function speechLead(signal) {
  const {promise, resolve} = Promise.withResolvers();
  const stallMs = 900;
  let last, deadline, timer, first, baseline, offset = 0;
  // A picker can stay open for seconds while only speech downloads.
  // Measure the shared link starting with the first speaker request.
  function start() {
    if (timer === undefined) {
      last = performance.now();
      deadline = last + 12000;
      timer = setTimeout(check, stallMs);
    }
    return promise;
  }
  function release() {
    if (timer === null) return;
    clearTimeout(timer);
    timer = null;
    signal.removeEventListener('abort', release);
    resolve();
  }
  function check() {
    const left = Math.min(last + stallMs, deadline) - performance.now();
    if (left > 0) timer = setTimeout(check, left);
    else release();
  }
  function progress(loaded, total) {
    if (timer === null) return;
    if (loaded >= total) return release();
    if (timer === undefined) {
      offset = loaded;
      return;
    }
    last = performance.now();
    if (last >= deadline) return release();
    const remaining = total - offset;
    loaded -= offset;
    // Some browsers buffer several MB after the speaker readers pause.
    // Sample up to a quarter of the full pack before judging the gain.
    // A late file selection should never need over half the remaining data.
    first ??= {loaded, at:last};
    if (!baseline && loaded >= remaining * .08) baseline = {loaded, at:last};
    if (loaded < Math.min(total * .25, remaining * .5)) return;
    if (baseline.at === first.at || last === baseline.at) return release();
    const initial = (baseline.loaded - first.loaded) / (baseline.at - first.at);
    const current = (loaded - baseline.loaded) / (last - baseline.at);
    if (current < initial * 1.25) release();
  }
  signal.addEventListener('abort', release, {once:true});
  return {start, progress, release};
}
