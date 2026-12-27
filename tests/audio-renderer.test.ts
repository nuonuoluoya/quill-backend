import { describe, expect, it, vi } from 'vitest';
import { Readable } from 'node:stream';
import { readFile, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { sha } from '../src/auth.js';
import { ClipCache, renderSentence } from '../src/audio-renderer.js';
import { Storage } from '../src/storage.js';

describe('private clip cache', () => {
  it('shares concurrent work, bounds distinct jobs and releases a failed slot', async () => {
    const cache = new ClipCache();
    let resolveWork!: (value: Buffer) => void;
    const render = vi.fn(() => new Promise<Buffer>(resolve => { resolveWork = resolve; }));
    const a = cache.get('a', render);
    const same = cache.get('a', render);
    const b = cache.get('b', async () => { throw Error('offline'); });
    const c = vi.fn(async () => Buffer.from('third'));
    const rejected = expect(b).rejects.toThrow('offline');
    await expect(cache.get('c', c)).rejects.toThrow('busy');
    expect(c).not.toHaveBeenCalled();
    await rejected;
    const result = Buffer.from('result');
    resolveWork(result);
    expect(await a).toBe(result);
    expect(await same).toBe(result);
    expect(render).toHaveBeenCalledTimes(1);
    expect(await cache.get('b', c)).toEqual(Buffer.from('third'));
    expect(await cache.get('a', render)).toBe(result);
  });

  it('expires without sliding, evicts by byte budget, and does not retain oversized outputs', async () => {
    let now = 0;
    const cache = new ClipCache(6, 50, () => now);
    const render = vi.fn(async () => Buffer.from('abcd'));
    await cache.get('a', render);
    now = 48;
    await cache.get('a', render);
    expect(render).toHaveBeenCalledTimes(1);
    now = 50;
    await cache.get('a', render);
    await cache.get('b', render);
    await cache.get('a', render);
    expect(render).toHaveBeenCalledTimes(4);
    const big = vi.fn(async () => Buffer.alloc(7));
    await cache.get('big', big);
    await cache.get('big', big);
    expect(big).toHaveBeenCalledTimes(2);
  });
});

it('stages private object storage data only during conversion and checks the hash', async () => {
  const storage = new Storage(tmpdir());
  const bytes = Buffer.from('fixture');
  const key = ['a'.repeat(64), 'b'.repeat(64), 'c'.repeat(64) + '.mp3'].join('/');
  const send = vi.fn(async () => ({ Body: Readable.from([bytes]) }));
  Object.assign(storage, { s3: { send } });
  let used = '';
  const render = vi.fn(async (path: string) => {
    used = path;
    expect(await readFile(path)).toEqual(bytes);
    throw Error('encoder failed');
  });
  await expect(storage.withSource(key, bytes.length, sha(bytes), render)).rejects.toThrow('encoder failed');
  await expect(stat(used)).rejects.toMatchObject({ code: 'ENOENT' });
  await expect(storage.withSource(key, bytes.length, sha('other'), render)).rejects.toThrow('changed');
  await expect(storage.withSource(key, bytes.length - 1, sha(bytes), render)).rejects.toThrow('size');
  expect(render).toHaveBeenCalledTimes(1);
});

it('rejects invalid bounds or a URL before launching the decoder', async () => {
  const clip = {start_seconds: 1, end_seconds: 2, leading_silence: 0.3, trailing_silence: 0.3};
  await expect(renderSentence('https://example.invalid/a.mp3', clip)).rejects.toThrow('local');
  for (const invalid of [{ start_seconds: -1 }, { end_seconds: Infinity }, { end_seconds: 121 },
      { start_seconds: 2 }, { leading_silence: NaN }, { trailing_silence: 0.6 }]) {
    await expect(renderSentence(resolve('unused.mp3'), { ...clip, ...invalid })).rejects.toThrow('bounds');
  }
});
