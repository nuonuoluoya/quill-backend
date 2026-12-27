import { spawn } from 'node:child_process';
import { isAbsolute } from 'node:path';
import { findSeek, type Seek } from './mp3-seek.js';

export type Segment = {
  start_seconds: number;
  end_seconds: number;
  leading_silence: number;
  trailing_silence: number;
};

const sampleRate = 24000;
const maxBytes = 2 * 1024 ** 2;
const maxSeconds = 120;

// The input is an operator-validated local path, never a request parameter.
// Avoid inheriting the API's secrets or including media paths in diagnostics.
function decode(path: string, args: string[], timeout: number, limit: number,
                consume?: (chunk: Buffer) => void, byteOffset?: number): Promise<number> {
  if (!isAbsolute(path)) throw Error('Expected a local audio source');
  return new Promise((resolve, reject) => {
    const child = spawn(process.env.FFMPEG_PATH || 'ffmpeg', [
      '-nostdin', '-nostats', '-v', 'error', '-xerror', '-protocol_whitelist', 'file',
      ...(byteOffset ? ['-skip_initial_bytes', String(byteOffset)] : []),
      '-threads', '1', '-f', 'mp3', '-i', path, '-map', '0:a:0', '-map_metadata', '-1',
      '-threads', '1', ...args, 'pipe:1',
    ], {
      shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'],
      env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot },
    });
    let size = 0;
    let aborted = false;
    const fail = () => {
      aborted = true;
      child.kill('SIGKILL');
    };
    const timer = setTimeout(fail, timeout);
    child.once('error', () => {
      clearTimeout(timer);
      reject(Error('FFmpeg 无法启动，请检查 FFMPEG_PATH'));
    });
    child.stdout.on('error', fail);
    child.stdout.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > limit) fail();
      else if (!aborted) consume?.(chunk);
    });
    child.once('close', code => {
      clearTimeout(timer);
      if (code !== 0 || aborted || !size) reject(Error('音频解码失败或超过处理限制'));
      else resolve(size);
    });
  });
}

export async function decodedDuration(path: string): Promise<number> {
  // Count decoded PCM without retaining a chapter in memory. Container durations
  // can include encoder delay and padding, especially for older MP3 recordings.
  const bytes = await decode(path, ['-ac', '1', '-ar', '16000', '-f', 's16le'], 120000, 2 ** 32);
  return bytes / 32000;
}

export async function renderSentence(path: string, segment: Segment, verifiedHash?: string): Promise<Buffer> {
  const { start_seconds: start, end_seconds: end, leading_silence: lead, trailing_silence: tail } = segment;
  if (![start, end, lead, tail].every(Number.isFinite) || start < 0 || end - start < 0.001 - 1e-9 ||
      lead < 0.2 || lead > 0.5 || tail < 0.2 || tail > 0.5 || end - start + lead + tail > maxSeconds + 1e-9)
    throw Error('Invalid segment bounds');
  const samples = (s: number) => Math.round(s * sampleRate);
  const deadline = performance.now() + 8000;
  const seek = verifiedHash ? await findSeek(path, verifiedHash, start, end) : null;
  const encode = async (anchor: Seek | null) => {
    const remaining = Math.floor(deadline - performance.now());
    if (remaining <= 0) throw Error('Audio decoding failed or exceeded limit');
    const base = anchor?.base ?? 0;
    // Trim before adding silence. A verified anchor restores the original
    // resampling phase. Without one, decode from the original zero.
    const filters = [
      ...(anchor?.trim ? ['atrim=start_sample=' + anchor.trim, 'asetpts=N/SR/TB'] : []),
      'aresample=' + sampleRate,
      'atrim=start_sample=' + (samples(start) - base) + ':end_sample=' + (samples(end) - base),
      'adelay=' + samples(lead) + 'S:all=1',
      'apad=pad_len=' + samples(tail),
      'asetpts=N/SR/TB',
    ].join(',');
    const chunks: Buffer[] = [];
    const size = await decode(path, [
      '-af', filters, '-ac', '1', '-c:a', 'libmp3lame', '-b:a', '80k', '-f', 'mp3',
    ], remaining, maxBytes, chunk => chunks.push(chunk), anchor?.byte);
    // Reject truncated output; 80 kb/s CBR includes at most a few extra MP3 frames.
    const expected = (end - start + lead + tail) * 10000;
    if (size < expected - 100 || size > expected + 1400) throw Error('Unexpected rendered length');
    return Buffer.concat(chunks, size);
  };
  if (seek) {
    try { return await encode(seek); }
    catch { /* Retry from zero, sharing the same time budget and queue slot. */ }
  }
  return encode(null);
}

export class AudioRendererBusy extends Error {
  constructor() { super('Audio renderer busy'); }
}

const maxActive = 2;
const maxWaiting = 4;
const maxWaitMs = 1500;

// Per API instance. Only call after signature validation and database lookup.
export class ClipCache {
  private readonly ready = new Map<string, { expires: number; data: Buffer }>();
  private readonly pending = new Map<string, Promise<Buffer>>();
  private readonly waiting = new Map<string, {
    deadline: number;
    timer: ReturnType<typeof setTimeout>;
    resolve: () => void;
    reject: (error: Error) => void;
  }>();
  private active = 0;
  private bytes = 0;

  constructor(private readonly capacity = 32 * 1024 ** 2, private readonly ttlMs = 300000,
              private readonly now: () => number = () => performance.now()) {}

  private acquire(key: string): Promise<void> {
    if (this.active < maxActive) {
      this.active++;
      return Promise.resolve();
    }
    if (this.waiting.size >= maxWaiting) throw new AudioRendererBusy();
    return new Promise<void>((resolve, reject) => {
      const deadline = this.now() + maxWaitMs;
      const timer = setTimeout(() => {
        this.waiting.delete(key);
        reject(new AudioRendererBusy());
      }, maxWaitMs);
      this.waiting.set(key, { deadline, timer, resolve, reject });
    });
  }

  private release() {
    // Transfer the slot to the oldest live waiter. A timer can run late if
    // the event loop was busy, so also check the deadline at handoff.
    for (const [key, next] of this.waiting) {
      this.waiting.delete(key);
      clearTimeout(next.timer);
      if (this.now() >= next.deadline) {
        next.reject(new AudioRendererBusy());
        continue;
      }
      next.resolve();
      return;
    }
    this.active--;
  }

  private remove(key: string) {
    const item = this.ready.get(key);
    if (item) this.bytes -= item.data.length;
    this.ready.delete(key);
  }

  async get(key: string, make: () => Promise<Buffer>): Promise<Buffer> {
    const now = this.now();
    for (const [id, item] of this.ready) {
      if (item.expires > now) break;
      this.remove(id);
    }
    const cached = this.ready.get(key);
    if (cached) return cached.data;
    // Both queued and running work are shared, even when the queue is full.
    const shared = this.pending.get(key);
    if (shared) return shared;
    const job = this.acquire(key).then(async () => {
      try {
        return await make();
      } finally {
        this.release();
      }
    }).then(data => {
      if (data.length && data.length <= this.capacity) {
        while (this.bytes + data.length > this.capacity)
          this.remove(this.ready.keys().next().value!);
        this.ready.set(key, { data, expires: this.now() + this.ttlMs });
        this.bytes += data.length;
      }
      return data;
    }).finally(() => this.pending.delete(key));
    this.pending.set(key, job);
    return job;
  }
}
