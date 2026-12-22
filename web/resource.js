import { asset } from './assets.js';

export async function bytes(name, signal, timeoutMs = 120000) {
  const source = await asset(name);
  if (source instanceof ArrayBuffer) return source;
  try {
    const timeout = AbortSignal.timeout(timeoutMs);
    const response = await fetch(source, { signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
    if (!response.ok) throw Error(`HTTP ${response.status}`);
    return await response.arrayBuffer();
  } catch (error) {
    signal?.throwIfAborted();
    throw Error(`Не удалось загрузить файл приложения ${name}. Проверьте доступ к сайту.`, {cause:error});
  }
}

// Compile once and share the WebAssembly.Module with all workers. With prefetch, even a
// newly-created worker after an offline backend switch needs no network.
let runtime, pending;
async function loadRuntime(signal) {
  const [code, wasm] = await Promise.all([
    bytes('worker.js', signal), bytes('runtime_bg.wasm', signal).then(bytes => WebAssembly.compile(bytes))
  ]);
  signal?.throwIfAborted();
  return runtime = {
    worker: URL.createObjectURL(new Blob([code], {type:'text/javascript'})),
    wasm
  };
}

// A click may land during warmup. Share the in-flight fetch and compilation,
// but let each caller cancel immediately without stopping other consumers.
export async function prepareRuntime(signal) {
  signal?.throwIfAborted();
  if (runtime) return runtime;
  if (!pending) {
    const controller = new AbortController();
    pending = { controller, ready:loadRuntime(controller.signal), users:0 };
  }
  const job = pending;
  job.users++;
  let cancel;
  try {
    if (!signal) return await job.ready;
    const cancelled = new Promise((_, reject) => {
      cancel = () => reject(signal.reason);
      signal.addEventListener('abort', cancel, {once:true});
    });
    return await Promise.race([job.ready, cancelled]);
  } finally {
    signal?.removeEventListener('abort', cancel);
    if (!--job.users) {
      pending = null;
      job.controller.abort();
    }
  }
}
