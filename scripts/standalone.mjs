// Pack the existing app and worker into a single file:// document. The binary
// data stays out of the JS parser and is materialized once, on first use.
import { build } from 'esbuild';
import { examples } from '../web/examples.js';
import { embeddedAssets, runtimeAssets } from './packed.mjs';
import { readFile, writeFile } from 'node:fs/promises';
import { gzipSync } from 'node:zlib';

const bundle = async (entry, plugins = []) => {
  const { outputFiles } = await build({
    entryPoints: ['dist/' + entry], bundle: true, write: false, format: 'iife', define: { 'import.meta.url': 'self.location.href' },
    minify: true, target: 'es2022', plugins
  });
  return outputFiles[0].contents;
};

const assets = runtimeAssets(await readFile('dist/worker.js'), await readFile('dist/runtime_bg.wasm'));
for (const worker of ['search-worker.js','wer-worker.js']) {
  assets[worker] = ['text/javascript', await readFile('dist/'+worker)];
}
for (const {file,reference} of Object.values(examples)) {
  assets[file] = ['audio/ogg', await readFile('dist/' + file)];
  assets[reference] = ['application/gzip',gzipSync(await readFile('dist/'+reference),{level:9})];
}
const app = await bundle('app.js', [embeddedAssets()]);

let css = await readFile('dist/style.css', 'utf8');
for (const set of ['latin', 'cyrillic']) {
  const file = 'fonts/onest-' + set + '.woff2';
  const font = (await readFile('dist/' + file)).toString('base64');
  css = css.replace('url(./' + file + ')', 'url(data:font/woff2;base64,' + font + ')');
}
const embedded = Object.entries(assets).map(([name, [mime, data]]) =>
  `<script id="asset-${name}" type="application/octet-stream" data-mime="${mime}">${Buffer.from(data).toString('base64')}</script>`
).join('\n');
const notices = ['LICENSE','NOTICE.md','models/recordings.tsv','fonts/OFL.txt',
  'models/GIGAAM-LICENSE','models/PYANNOTE-LICENSE','models/TITANET-LICENSE','models/TITANET-NOTICE'];
const license = (await Promise.all(notices.map(file=>readFile('dist/'+file,'utf8')))).join('\n');
// The standalone app is already bundled. Only the hosted page needs
// modulepreload links for external dependencies.
const html = (await readFile('web/index.html', 'utf8'))
  .replace('<link rel="stylesheet" href="./style.css">', () => `<style>${css}</style>`)
  .replace('<script type="module" src="./app.js"></script>', () =>
    `<script type="module">${new TextDecoder().decode(app)}</script>`)
  .replace('</body>', () => `<script type="text/plain" id="license">${license}</script>\n${embedded}\n</body>`);
await writeFile('target/instant-stt.html', html);
console.log('Built target/instant-stt.html');
