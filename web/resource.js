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

// Each speech worker is compiled with its own WASM module. Its helpers
// share that module. Only a selected engine is fetched or compiled.
const runtimes=new Map();
async function loadRuntime(prefix,signal) {
  const [code, wasm] = await Promise.all([
    bytes(prefix+'worker.js', signal), bytes(prefix+'runtime_bg.wasm', signal).then(bytes => WebAssembly.compile(bytes))
  ]);
  signal?.throwIfAborted();
  return {
    worker: URL.createObjectURL(new Blob([code], {type:'text/javascript'})),
    wasm
  };
}

// A click may land during warmup. Share the in-flight fetch and compilation,
// but let each caller cancel immediately without stopping other consumers.
export async function prepareRuntime(signal,model) {
  signal?.throwIfAborted();
  const prefix=model?.engine==='gigaam' ? 'giga/' : '';
  let job=runtimes.get(prefix);
  if (!job) {
    const controller=new AbortController();
    job={controller,users:0};
    job.ready=loadRuntime(prefix,controller.signal).then(runtime=>job.runtime=runtime);
    runtimes.set(prefix,job);
  }
  if(job.runtime)return job.runtime;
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
    if (!--job.users && !job.runtime) {
      runtimes.delete(prefix);
      job.controller.abort();
    }
  }
}
