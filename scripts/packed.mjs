// Read the portable HTML assets only when a feature needs them.
import { gzipSync } from 'node:zlib';

function decode(encoded, mime) {
  const padding = encoded.endsWith('==') ? 2 : Number(encoded.endsWith('='));
  const bytes = new Uint8Array(encoded.length * 3 / 4 - padding);
  for (let start = 0; start < encoded.length; start += 262144) {
    const data = atob(encoded.slice(start, start + 262144));
    const offset = start * 3 / 4;
    for (let i = 0; i < data.length; i++) bytes[i + offset] = data.charCodeAt(i);
  }
  return mime === 'application/gzip'
    ? new Response(new Response(bytes).body.pipeThrough(new DecompressionStream('gzip'))).arrayBuffer()
    : bytes.buffer;
}

export function runtimeAssets(worker, wasm, prefix='') {
  return {
    [prefix+'worker.js']:['text/javascript', worker],
    [prefix+'runtime_bg.wasm']:['application/gzip', gzipSync(wasm,{level:9})]
  };
}

export function embeddedAssets() {
  const get = `
    function unpack(name) {
      const source = document.getElementById('asset-' + name);
      const value = decode(source.textContent, source.dataset.mime);
      source.remove();
      return value;
    }`;
  return {
    name:'local-assets',
    setup(build) {
      build.onLoad({ filter:/[/\\]assets\.js$/ }, () => ({
        contents:`
          ${decode.toString()}
          ${get}
          const resources = new Map();
          export function asset(name) {
            if (!resources.has(name)) resources.set(name, unpack(name));
            return resources.get(name);
          }
        `
      }));
    }
  };
}
