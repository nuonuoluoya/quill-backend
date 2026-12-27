import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { promisify } from 'node:util';

// MPEG-1 / MPEG-2 Layer III bitrate tables (kbit/s). No estimation from
// chapter length or nominal bitrate: even CBR streams have padding bytes.
const mpeg1 = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320];
const mpeg2 = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160];
const rates = [44100, 48000, 32000];
const stride = 256;
const maxFrames = 512 * 1024;
const outputRate = 24000;
type Index = {
  rate: number;
  samples: number;
  skipped: number;
  count: number;
  endGuard: number;
  offsets: Uint32Array;
};
type Frame = { pkt_pos: string; pkt_size: string; nb_samples: number };
class SourceChanged extends Error {}
type Probe = { streams: {sample_rate: string; channels: number}[]; frames: Frame[] };
export type Seek = { byte: number; trim: number; base: number };

async function probe(path: string): Promise<Probe | null> {
  const encoder = process.env.FFMPEG_PATH || 'ffmpeg';
  if (encoder !== basename(encoder) && !isAbsolute(encoder)) return null;
  if (!/^ffmpeg(?:\.exe)?$/i.test(basename(encoder))) return null;
  const name = process.platform === 'win32' ? 'ffprobe.exe' : 'ffprobe';
  const bin = isAbsolute(encoder) ? join(dirname(encoder), name) : name;
  // Ask the matching decoder for actual samples, not raw packet timestamps.
  // Xing/LAME may omit whole packets and shorten the first decoded frame.
  const { stdout, stderr } = await promisify(execFile)(bin, [
    '-v', 'error', '-protocol_whitelist', 'file', '-f', 'mp3', '-threads', '1',
    '-select_streams', 'a:0', '-read_intervals', '%+#8', '-show_entries',
    'stream=sample_rate,channels:frame=nb_samples,pkt_pos,pkt_size', '-of', 'json', path,
  ], {
    encoding: 'utf8', windowsHide: true, timeout: 1000, killSignal: 'SIGKILL', maxBuffer: 16384,
    env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot },
  });
  return stderr ? null : JSON.parse(stdout);
}

async function build(path: string, verifiedHash: string): Promise<Index | null> {
  const signal = AbortSignal.timeout(1500);
  const info = await probe(path);
  if (!info || info.streams.length !== 1 || info.frames.length < 3) return null;
  const { frames, streams } = info;
  const rate = Number(streams[0].sample_rate);
  const samples = rate >= 32000 ? 1152 : 576;
  const skipped = samples - frames[0].nb_samples;
  let pos = Number(frames[0].pkt_pos);
  if (!Number.isSafeInteger(pos) || pos < 0 || !Number.isInteger(skipped) ||
      skipped < 0 || skipped >= samples) return null;
  // Untagged audio with the very first frame decoded in full cannot have
  // an initial Xing/Info frame carrying gapless padding instructions.
  const endGuard = pos === 0 && skipped === 0 ? 0.25 : 1;
  let length = 0, count = 0, ended = false;
  const offsets: number[] = [];
  const digest = createHash('sha256');
  let carry: Buffer = Buffer.alloc(0);
  const input = createReadStream(path, { signal, highWaterMark: 128 * 1024 });
  for await (const chunk of input) {
    digest.update(chunk);
    const start = length - carry.length;
    const data: Buffer = carry.length ? Buffer.concat([carry, chunk]) : chunk;
    length += chunk.length;
    if (length >= 256 * 1024 ** 2) return null;
    while (pos + 4 <= length) {
      if (ended || count >= maxFrames) return null;
      const offset = pos - start;
      const header = data.readUInt32BE(offset);
      if ((header >>> 8) === 0x544147) { // optional 128-byte ID3v1 footer
        pos += 128;
        ended = true;
        break;
      }
      const version = (header >>> 19) & 3;
      const freq = rates[(header >>> 10) & 3];
      const kbps = (version === 3 ? mpeg1 : mpeg2)[(header >>> 12) & 15];
      const channels = ((header >>> 6) & 3) === 3 ? 1 : 2;
      if ((header >>> 21) !== 0x7ff || ((header >>> 17) & 3) !== 1 ||
          version < 2 || !kbps || channels !== streams[0].channels ||
          rate !== (version === 3 ? freq : freq / 2)) return null;
      const size = Math.floor(samples * 125 * kbps / rate) + ((header >>> 9) & 1);
      if (count < frames.length) {
        const f = frames[count];
        if (Number(f.pkt_pos) !== pos || Number(f.pkt_size) !== size ||
            (count && f.nb_samples !== samples)) return null;
      }
      // A demuxer started at this byte must not mistake its first frame for
      // another seek header. Zero denotes an unusable anchor.
      if (count % stride === 0) {
        offsets.push(pos + 48 <= length && !/Xing|Info|VBRI/.test(data.toString('latin1', offset, offset + 48)) ? pos : 0);
      }
      count++;
      pos += size;
    }
    carry = pos < length ? data.subarray(pos - start) : Buffer.alloc(0);
  }
  if (digest.digest('hex') !== verifiedHash) throw new SourceChanged('Audio source changed');
  if (pos !== length || count <= stride) return null;
  return { rate, samples, skipped, count, endGuard, offsets: Uint32Array.from(offsets) };
}

// Only offsets, never PCM. At most 64 * 2048 * 4 bytes of offset data.
// The caller verifies the entire source on every cold render, even on a hit.
const indexes = new Map<string, Promise<Index | null>>();
function gcd(a: number, b: number): number {
  return b ? gcd(b, a % b) : a;
}

export async function findSeek(path: string, verifiedHash: string, start: number, end: number): Promise<Seek | null> {
  if (start < 300 || !isAbsolute(path) || !/^[0-9a-f]{64}$/.test(verifiedHash)) return null;
  let pending = indexes.get(verifiedHash);
  if (!pending) {
    if (indexes.size >= 64) indexes.delete(indexes.keys().next().value!);
    pending = build(path, verifiedHash).catch(error => {
      // A transient probe failure can be retried. A known digest mismatch
      // must never fall back to rendering the modified file.
      if (indexes.get(verifiedHash) === pending) indexes.delete(verifiedHash);
      if (error instanceof SourceChanged) throw error;
      return null;
    });
    indexes.set(verifiedHash, pending);
  }
  const index = await pending;
  if (!index) return null;
  const { rate, samples, skipped, count, offsets } = index;
  // Keep a full second for potential padding, and a smaller guard on bare audio.
  if (end + index.endGuard > (count * samples - skipped) / rate) return null;
  // Warm up the bit reservoir, synthesis filterbank and resampler. Restore
  // the exact resampling phase by trimming at a common sample boundary.
  const i = Math.floor(((start - 2) * rate + skipped) / (samples * stride));
  if (!offsets[i]) return null;
  const native = i * stride * samples - skipped;
  const step = rate / gcd(rate, outputRate);
  const trim = (step - native % step) % step;
  return { byte: offsets[i], trim, base: (native + trim) * outputRate / rate };
}
