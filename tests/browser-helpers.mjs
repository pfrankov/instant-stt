import {readFile} from 'node:fs/promises';
import {execFileSync} from 'node:child_process';
import {join,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {serve} from '../scripts/serve.mjs';
import {createHash} from 'node:crypto';
import assert from 'node:assert/strict';
import {voiceModels} from '../web/voice-models.js';
import {searchModelFor} from '../web/search-models.js';

// Run the same scenarios against the automatic site and the isolated build.
export async function testSite({standalone=false}={}) {
  const lite=process.argv.includes('--lite');
  if(process.argv.includes('--public')){
    if(lite)throw Error('Use --mobile to exercise the public mobile path');
    return {url:'https://pfrankov.github.io/instant-stt/'};
  }
  if(standalone)return {url:pathToFileURL(resolve(lite?'target/instant-stt-lite.html':'target/instant-stt.html')).href};
  return serve(0,{prefix:'/instant-stt/',directory:lite?'dist-lite':'dist'});
}

export function waitForResult(page,options){
  return page.locator('body:has(#result:not([hidden],.processing)) #again').waitFor(options);
}

// Keep repeated public benchmarks out of product metrics. The public smoke
// scenarios still fail on any outbound POST, including an ignored opt-out.
export async function privateRun(page) {
  if (process.argv.includes('--public'))
    await page.addInitScript(() => Object.defineProperty(navigator, 'globalPrivacyControl', {value:true}));
}

// Alternate the two readers of the actual English example. No extra samples
// or microphone access are required to exercise the speaker pipeline.
export function twoReaders(file) {
  const inputs=[0,1820,52,1990].flatMap(s=>['-ss',String(s),'-t','8','-i','web/example-en.opus']);
  execFileSync('ffmpeg',['-nostdin','-v','error',...inputs,'-filter_complex',
    '[0:a][1:a][2:a][3:a]concat=n=4:v=0:a=1,aresample=16000,apad=whole_len=512000,atrim=end_sample=512000',
    '-ar','16000','-ac','1','-c:a','pcm_s16le','-bitexact',file],
    {timeout:30000});
}

export async function localWeights(page,languages=['ru','en']){
  const folder=process.env.TEST_WEIGHTS;
  if(!folder)return;
  const files=new Set(voiceModels);
  for(const code of languages)for(const file of searchModelFor(code)?.files??[])files.add(file);
  for(const spec of files){
    const file=join(folder,spec.name+(voiceModels.includes(spec)?'.onnx':''));
    const bytes=await readFile(file);
    assert.equal(createHash('sha256').update(bytes).digest('hex'),spec.sha256);
    await page.route(spec.url,r=>r.fulfill({path:file,contentType:'application/octet-stream',headers:{'access-control-allow-origin':'*'}}));
  }
}
