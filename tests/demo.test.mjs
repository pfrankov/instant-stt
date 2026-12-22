import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { examples } from '../web/examples.js';

const expected = {
  ru: '6813c582e3562d59f2b0d08b45b71d43ad9a748964eb0b18622f463136213022',
  en: '568fa0866d6d2ba24a9a27ca7b8b80f51b4dc1a8a4ce04ab6e3b20537f3378c0'
};

for (const [language, digest] of Object.entries(expected)) {
  test(language + ' demo contains exactly one hour of mono Opus below 2.5 MB', async () => {
    const {file, bytes} = examples[language];
    const clip = await readFile('web/' + file);
    assert.equal(clip.length, bytes);
    assert.ok(clip.length < 2500000);
    assert.equal(createHash('sha256').update(clip).digest('hex'), digest);
    const header = clip.indexOf('OpusHead');
    assert.ok(header>0);
    assert.equal(clip[header+9],1);
    const preSkip = clip.readUInt16LE(header+10);
    const end = clip.lastIndexOf('OggS');
    assert.ok(clip[end+5] & 4);
    // Ogg Opus granule positions use a fixed 48 kHz clock.
    const frames = Number(clip.readBigUInt64LE(end+6)) - preSkip;
    assert.equal(frames,3600*48000);
  });
}
