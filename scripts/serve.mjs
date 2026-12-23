import { createServer } from 'node:http';
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { resolve, extname, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { pipeline } from 'node:stream/promises';

const types = {'.html':'text/html; charset=utf-8', '.js':'text/javascript; charset=utf-8', '.mjs':'text/javascript; charset=utf-8',
  '.css':'text/css; charset=utf-8', '.wasm':'application/wasm', '.opus':'audio/ogg',
  '.svg':'image/svg+xml', '.woff2':'font/woff2', '.txt':'text/plain; charset=utf-8', '.md':'text/plain; charset=utf-8'};

export async function serve(port=0, {prefix='/', directory}={}) {
  const root = directory ? resolve(directory)+sep : fileURLToPath(new URL('../dist/', import.meta.url));
  await stat(resolve(root, 'runtime_bg.wasm'));
  const server = createServer(async (req, res) => {
    try {
      const path = decodeURIComponent(new URL(req.url, 'http://localhost').pathname);
      if (!path.startsWith(prefix)) throw Error();
      const file = resolve(root, path.slice(prefix.length) || 'index.html');
      if (!file.startsWith(root) || !['GET', 'HEAD'].includes(req.method)) throw Error();
      const info = await stat(file);
      if (!info.isFile()) throw Error();
      res.writeHead(200, {
        'Content-Type': types[extname(file)] || 'application/octet-stream',
        'Content-Length': info.size,
        'Cache-Control': 'no-cache',
        'X-Content-Type-Options': 'nosniff'
      });
      if (req.method === 'HEAD') return res.end();
      await pipeline(createReadStream(file), res);
    } catch {
      if (!res.headersSent) res.writeHead(404);
      res.end();
    }
  });
  await new Promise((ok, fail) => server.once('error',fail).listen(port,'127.0.0.1',ok));
  return {server, url: `http://127.0.0.1:${server.address().port}${prefix}`};
}

if (resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const {url} = await serve(Number(process.env.PORT || 8787),{
    directory:process.argv.includes('--lite') ? fileURLToPath(new URL('../dist-lite/',import.meta.url)) : undefined
  });
  console.log(url);
}
