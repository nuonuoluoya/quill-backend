import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { ClipCache, renderSentence } from '../src/audio-renderer.js';
import { findSeek } from '../src/mp3-seek.js';

const digest = (data: Buffer) => createHash('sha256').update(data).digest('hex');
const clip = (start: number, duration = 1.44123) => ({
  start_seconds: start, end_seconds: start + duration,
  leading_silence: 0.2, trailing_silence: 0.5,
});
let root: string;
let cbr: { file: string; hash: string }, vbr: typeof cbr;

// Non-repeating synthetic data makes even a single displaced sample visible.
// Use a seekable output file so FFmpeg writes the Xing/LAME gapless metadata.
async function fixture(name: string, rate: number, options: string[]) {
  const file = join(root, name + '.mp3');
  execFileSync(process.env.FFMPEG_PATH || 'ffmpeg', [
    '-nostdin', '-nostats', '-v', 'error', '-f', 'lavfi', '-i',
    'anoisesrc=color=pink:seed=506:duration=324:sample_rate=' + rate,
    '-threads', '1', '-c:a', 'libmp3lame', ...options, file,
  ], { windowsHide: true, timeout: 30000 });
  return { file, hash: digest(await readFile(file)) };
}

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'quill-index-'));
  cbr = await fixture('cbr', 32000, ['-b:a', '80k', '-write_xing', '0']);
  vbr = await fixture('vbr', 22050, ['-ac', '2', '-q:a', '4', '-write_xing', '1']);
}, 70000);
afterAll(async () => { if (root) await rm(root, { recursive: true, force: true }); });

it('matches full decoding byte for byte on CBR and gapless VBR, including two concurrent cold clips', async () => {
  expect((await readFile(vbr.file)).subarray(0, 1024).includes('Xing')).toBe(true);
  for (const { file, hash } of [cbr, vbr]) {
    const cache = new ClipCache();
    const windows = [clip(300.00734, 0.01791), clip(317.45109)];
    const results = await Promise.all(windows.map(s =>
      cache.get(String(s.start_seconds), () => renderSentence(file, s, hash))));
    for (const [i, s] of windows.entries()) {
      const seek = await findSeek(file, hash, s.start_seconds, s.end_seconds);
      expect(seek?.byte).toBeGreaterThan(0);
      expect(Number.isSafeInteger(seek?.base)).toBe(true);
      expect(seek!.base).toBeLessThan(24000 * (s.start_seconds - 1));
      expect(digest(results[i])).toBe(digest(await renderSentence(file, s)));
    }
  }
}, 30000);

it('uses the original timeline near the beginning and terminal padding', async () => {
  const { file, hash } = vbr;
  for (const s of [clip(0), clip(299.99), clip(323.5, 0.50)]) {
    expect(await findSeek(file, hash, s.start_seconds, s.end_seconds)).toBeNull();
    expect(digest(await renderSentence(file, s, hash))).toBe(digest(await renderSentence(file, s)));
  }
}, 15000);

it('only shortens the tail guard for untagged MP3 frames starting at byte zero', async () => {
  const data = await readFile(cbr.file);
  expect(data.subarray(0, 3).toString()).toBe('ID3');
  const size = data.subarray(6, 10).reduce((total, n) => total * 128 + n, 0);
  const frames = data.subarray(10 + size);
  const file = join(root, 'bare.mp3');
  await writeFile(file, frames);
  const hash = digest(frames);
  const s = clip(320.12345, 3.45);
  expect(await findSeek(cbr.file, cbr.hash, s.start_seconds, s.end_seconds)).toBeNull();
  expect(await findSeek(vbr.file, vbr.hash, s.start_seconds, s.end_seconds)).toBeNull();
  expect((await findSeek(file, hash, s.start_seconds, s.end_seconds))?.byte).toBeGreaterThan(0);
  expect(await renderSentence(file, s, hash)).toEqual(await renderSentence(file, s));
  expect(await findSeek(file, hash, 323, 323.96)).toBeNull();
}, 15000);

it('ignores invalid sources, changed bytes under a reused path, and damaged frame sequences', async () => {
  expect(await findSeek('https://example.invalid/input.mp3', cbr.hash, 310, 311)).toBeNull();
  expect(await findSeek(cbr.file, 'not-a-hash', 310, 311)).toBeNull();
  const file = join(root, 'mutable.mp3');
  const bytes = await readFile(cbr.file);
  await writeFile(file, bytes);
  const anchor = await findSeek(file, cbr.hash, 310, 311);
  expect(anchor?.byte).toBeGreaterThan(0);
  // The caller's previously verified SHA must still match while indexing.
  await expect(findSeek(file, 'a'.repeat(64), 310, 311)).rejects.toThrow('source changed');
  const damaged = Buffer.from(bytes);
  damaged[anchor!.byte] = 0;
  await writeFile(file, damaged);
  expect(await findSeek(file, digest(damaged), 310, 311)).toBeNull();
  // Unrecognized trailing data disables seeking even if the MP3 still plays.
  const trailing = Buffer.concat([bytes, Buffer.from([42])]);
  await writeFile(file, trailing);
  expect(await findSeek(file, digest(trailing), 310, 311)).toBeNull();
  const s = clip(310);
  expect(digest(await renderSentence(file, s, digest(trailing)))).toBe(digest(await renderSentence(file, s)));
}, 15000);
