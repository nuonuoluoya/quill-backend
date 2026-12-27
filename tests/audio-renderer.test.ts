import { describe, expect, it, vi } from 'vitest';
import { Readable } from 'node:stream';
import { readFile, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { sha } from '../src/auth.js';
import { AudioRendererBusy, ClipCache, renderSentence } from '../src/audio-renderer.js';
import { Storage } from '../src/storage.js';

function barrier() {
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  return { wait, release };
}

describe('private clip cache', () => {
  it('limits cold work to two active and four FIFO waiters, sharing keys even at capacity', async () => {
    const cache = new ClipCache();
    const hot = await cache.get('hot', async () => Buffer.from('hot'));
    const started: string[] = [];
    const gates = Array.from({ length: 6 }, () => barrier());
    const jobs = gates.map(({ wait }, i) => cache.get(String(i), async () => {
      started.push(String(i));
      await wait;
      return Buffer.from(String(i));
    }));
    const extra = vi.fn(async () => Buffer.from('extra'));
    const active = cache.get('0', extra);
    const queued = cache.get('5', extra);
    expect(await cache.get('hot', extra)).toBe(hot);
    await expect(cache.get('6', extra)).rejects.toBeInstanceOf(AudioRendererBusy);
    expect(started).toEqual(['0', '1']);
    // Keep the first worker busy and free the other slot one job at a time.
    for (let i = 1; i < gates.length; i++) {
      gates[i].release();
      expect((await jobs[i]).toString()).toBe(String(i));
      expect(started).toEqual(['0', '1', '2', '3', '4', '5'].slice(0, i + 2));
    }
    gates[0].release();
    expect(await active).toBe(await jobs[0]);
    expect(await queued).toBe(await jobs[5]);
    expect(extra).not.toHaveBeenCalled();
    expect((await cache.get('6', extra)).toString()).toBe('extra');
  });

  it('hands off a failed slot and permits retry of the failed key', async () => {
    const cache = new ClipCache();
    const gate = barrier();
    const a = cache.get('a', async () => { await gate.wait; return Buffer.from('a'); });
    const b = cache.get('b', async () => { throw Error('offline'); });
    const render = vi.fn(async () => Buffer.from('ok'));
    const c = cache.get('c', render);
    await expect(b).rejects.toThrow('offline');
    expect((await c).toString()).toBe('ok');
    expect((await cache.get('b', render)).toString()).toBe('ok');
    expect(render).toHaveBeenCalledTimes(2);
    gate.release();
    await a;
  });

  it('expires shared waiters at 1500 ms without starting them or leaking a place', async () => {
    vi.useFakeTimers();
    try {
      const cache = new ClipCache();
      const gate = barrier();
      const hold = async () => { await gate.wait; return Buffer.from('active'); };
      const running = [cache.get('a', hold), cache.get('b', hold)];
      const render = vi.fn(async () => Buffer.from('ok'));
      const first = cache.get('c', render).catch(error => error);
      await vi.advanceTimersByTimeAsync(1499);
      const shared = cache.get('c', render).catch(error => error);
      const queue = ['d', 'e', 'f'].map(key => cache.get(key, render));
      await expect(cache.get('g', render)).rejects.toBeInstanceOf(AudioRendererBusy);
      await vi.advanceTimersByTimeAsync(1);
      expect(await first).toBeInstanceOf(AudioRendererBusy);
      expect(await shared).toBe(await first);
      expect(render).not.toHaveBeenCalled();
      const retry = cache.get('c', render);
      gate.release();
      await Promise.all([...running, ...queue, retry]);
      expect(render).toHaveBeenCalledTimes(4);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('skips overdue jobs when a worker finishes before the timeout callback runs', async () => {
    let now = 0;
    const cache = new ClipCache(undefined, undefined, () => now);
    const gate = barrier();
    const hold = async () => { await gate.wait; return Buffer.from('active'); };
    const active = [cache.get('a', hold), cache.get('b', hold)];
    const stale = vi.fn(async () => Buffer.from('stale'));
    const expired = cache.get('c', stale).catch(error => error);
    now = 700;
    const fresh = cache.get('d', async () => Buffer.from('fresh'));
    now = 1500;
    gate.release();
    await Promise.all(active);
    expect(await expired).toBeInstanceOf(AudioRendererBusy);
    expect(stale).not.toHaveBeenCalled();
    expect((await fresh).toString()).toBe('fresh');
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
