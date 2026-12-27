import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import request from 'supertest';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, resolve } from 'node:path';
import { createApp } from '../src/app.js';
import { sha } from '../src/auth.js';
import { AudioRendererBusy, ClipCache } from '../src/audio-renderer.js';
import * as renderer from '../src/audio-renderer.js';
import { sign } from '../src/books.js';
import { Database } from '../src/db.js';
import { ImportService } from '../src/importer.js';
import { projectPath } from '../src/paths.js';
import { prepareFirstChapterPreview } from '../src/preview.js';
import { Storage } from '../src/storage.js';

const bookId = 'a-quiet-morning', original = 'original-speech-v1', build = 'timeline-v2';
const fixture = projectPath('contracts/fixtures', bookId);
const reference = { bookId, textRevision: 'original-text-v1', chapterId: 'c01', sentenceId: 'c01-s0001' };
const base = '/v1/books/' + bookId + '/builds/';
const playback = base + build + '/sentences/' + reference.sentenceId + '/playback';
const db = new Database('', 'memory://');
let root: string, storage: Storage, ops: ImportService, server: Awaited<ReturnType<typeof createApp>>;
let auth: string, other: string, favoriteId: string, initialProgress: unknown;

const http = () => request(server.app.getHttpServer());
const get = (path: string) => http().get(path).set('Authorization', auth);
const post = (path: string) => http().post(path).set('Authorization', auth);
const media = (url: string) => { const u = new URL(url); return u.pathname + u.search; };
const signed = (id: string, exp: number) => '/media/' + id + '?exp=' + exp + '&sig=' + sign('media:' + id + ':' + exp);

// The bundled speech fixture exercises all three storage modes in the same build:
// c01 private source only, c02 explicitly playable full chapter, c03 legacy clips.
async function createMixedPackage(path: string) {
  await cp(fixture, path, { recursive: true });
  const book = JSON.parse(await readFile(resolve(path, 'book.json'), 'utf8'));
  book.buildId = build;
  for (const entry of book.chapters) {
    const file = resolve(path, entry.data);
    const c = JSON.parse(await readFile(file, 'utf8'));
    c.buildId = build;
    if (entry.id !== 'c03') {
      const audio = c.chapterAudio.audio;
      c.sentenceSource = { audio, sha256: sha(await readFile(resolve(path, audio))) };
      if (entry.id === 'c01') delete c.chapterAudio;
      // Synthetic time windows test the transport and renderer, not speech alignment.
      for (const [i, s] of c.sentences.entries()) {
        s.sourceTiming = { start: 2 * i + 0.4, end: 2 * i + 1.4, timebase: 'chapter_seconds' };
        s.padding = { leadingSilence: 0.2, trailingSilence: 0.3, method: 'digital_silence' };
        if (s.audio) s.duration = 1.5;
        s.audio = null;
      }
    }
    await writeFile(file, JSON.stringify(c));
  }
  await writeFile(resolve(path, 'book.json'), JSON.stringify(book));
}

beforeAll(async () => {
  root = await mkdtemp(resolve(tmpdir(), 'quill-playback-'));
  await db.migrate();
  storage = new Storage(resolve(root, 'media'));
  server = await createApp(db, storage, false);
  ops = new ImportService(db, storage);
  await ops.import(fixture, 'private', 'test');
  await ops.publish(bookId, original, null, 'test');
  const user = await server.services.auth.session('test', 'reader');
  auth = 'Bearer ' + user.accessToken;
  other = 'Bearer ' + (await server.services.auth.session('test', 'other')).accessToken;
  await db.query('INSERT INTO book_access(user_id,book_id) VALUES($1,$2)', [user.user.id, bookId]);
  const input = { ...reference, sourceBuildId: original };
  initialProgress = await server.services.progress.mutate(user.user.id, bookId, {
    textRevision: reference.textRevision, chapterId: reference.chapterId, sentenceId: reference.sentenceId,
    sourceBuildId: original, preferredSpeed: 1.25, expectedVersion: 0, clientMutationId: randomUUID(),
  });
  favoriteId = (await server.services.favorites.put(user.user.id, {
    ...input, clientMutationId: randomUUID(), clientMutationCreatedAt: new Date().toISOString(),
  })).favoriteId;
  const path = resolve(root, 'package');
  await createMixedPackage(path);
  await ops.import(path, 'private', 'test');
  await ops.publish(bookId, build, original, 'test');
  await db.migrate(); // Re-running 003 on populated tables must preserve media and user data.
});

afterAll(async () => {
  await server?.app.close();
  await db.close();
  if (root) await rm(root, { recursive: true, force: true });
});

it('persists intervals only for playable sentences and keeps the original recording private', async () => {
  const sources = (await db.query('SELECT chapter_id, object_key FROM audio_sources ORDER BY chapter_id')).rows;
  expect(sources.map(s => s.chapter_id)).toEqual(['c01', 'c02']);
  const assets = (await db.query('SELECT * FROM audio_assets WHERE build_id=$1 AND chapter_id<>$2', [build, 'c03'])).rows;
  expect(assets).toHaveLength(1);
  expect(assets[0]).toMatchObject({ kind: 'chapter', chapter_id: 'c02', object_key: sources[1].object_key });
  const segments = (await db.query('SELECT * FROM audio_segments ORDER BY sentence_id')).rows;
  expect(segments).toHaveLength(15);
  expect(segments[0]).toMatchObject({ start_seconds: 0.4, end_seconds: 1.4, leading_silence: 0.2, trailing_silence: 0.3 });
  const chapter = (await get(base + build + '/chapters/c01').expect(200)).body.data;
  expect(chapter).not.toHaveProperty('sentenceSource');
  expect(chapter.chapterAudio).toMatchObject({ status: 'unavailable', audioId: null });
  expect(chapter.sentences[0]).toMatchObject({ audioId: segments[0].audio_id, duration: 1.5 });
  expect(chapter.sentences[0]).not.toHaveProperty('sourceTiming');
  expect(chapter.sentences[2]).toMatchObject({ audioId: null, duration: null, alignment: { status: 'needs_review' } });
  await http().post(playback).expect(401);
  await http().post(playback).set('Authorization', other).expect(403);
  await post(base + build + '/chapters/c01/playback').expect(422);
  await post(base + build + '/sentences/c01-s0003/playback').expect(422);
  await post(base + build + '/sentences/missing/playback').expect(404);
  // Even an otherwise valid media signature cannot turn a private source into an asset.
  const id = basename(sources[0].object_key, '.mp3');
  await http().get(signed(id, Math.floor(Date.now() / 1000) + 60)).expect(404);
  await expect(prepareFirstChapterPreview(db, storage, bookId, build, 'preview', resolve(root, 'preview')))
    .rejects.toThrow(/cannot be exported/);
  await expect(ops.import(resolve(root, 'package'), 'sample-public', 'test')).rejects.toThrow(/私人/);
});

it('renders a bounded MP3 with digital silence and serves HEAD and byte ranges over the clip', async () => {
  const grant = await post(playback).send({ start: 0, end: 20 }).expect(201);
  const clip = grant.body.data, url = media(clip.url);
  expect(clip.duration).toBeCloseTo(1.5);
  const head = await http().head(url).expect(200);
  const response = await http().get(url).expect(200);
  const bytes: Buffer = response.body;
  expect(response.headers['content-type']).toContain('audio/mpeg');
  expect(response.headers['accept-ranges']).toBe('bytes');
  expect(Number(head.headers['content-length'])).toBe(bytes.length);
  expect(Number(response.headers['content-length'])).toBe(bytes.length);
  const pcm = execFileSync(process.env.FFMPEG_PATH || 'ffmpeg', [
    '-v', 'error', '-nostdin', '-f', 'mp3', '-i', 'pipe:0', '-ac', '1', '-ar', '16000', '-f', 's16le', 'pipe:1',
  ], { input: bytes, timeout: 8000, windowsHide: true });
  const samples = new Int16Array(pcm.buffer, pcm.byteOffset, pcm.byteLength / 2);
  // Leave a short margin for MP3 encoder delay and filter ringing.
  expect(Math.abs(samples.length / 16000 - 1.5)).toBeLessThan(0.1);
  const peak = (x: Int16Array) => x.reduce((m, n) => Math.max(m, Math.abs(n)), 0);
  expect(peak(samples.subarray(0, 2400))).toBeLessThan(30);
  expect(peak(samples.subarray(-2400))).toBeLessThan(30);
  expect(peak(samples)).toBeGreaterThan(300);
  const partial = await http().get(url).set('Range', 'bytes=15-35').expect(206);
  expect(partial.headers['content-range']).toBe('bytes 15-35/' + bytes.length);
  expect(partial.body).toEqual(bytes.subarray(15, 36));
  const suffix = await http().get(url).set('Range', 'bytes=-16').expect(206);
  expect(suffix.body).toEqual(bytes.subarray(-16));
  const past = await http().get(url).set('Range', 'bytes=' + bytes.length + '-').expect(416);
  expect(past.headers['content-range']).toBe('bytes */' + bytes.length);
  await http().get(url).set('Range', 'bytes=12-4').expect(400);
  await http().get(new URL(clip.url).pathname).expect(403);
  await http().head(url + 'x').expect(403);
  await http().get(signed(clip.audioId, Math.floor(Date.now() / 1000) - 1)).expect(403);
  await http().post(url).expect(405);
});

it('sends Retry-After only on render overload and keeps signature checks ahead of the queue', async () => {
  const grant = await post(playback).expect(201);
  const url = media(grant.body.data.url);
  const busy = vi.spyOn(ClipCache.prototype, 'get').mockRejectedValue(new AudioRendererBusy());
  try {
    await http().get(url + 'x').expect(403);
    expect(busy).not.toHaveBeenCalled();
    const response = await http().get(url).expect(503);
    expect(response.headers['retry-after']).toBe('1');
    expect(response.body.error.code).toBe('SERVICE_UNAVAILABLE');
    await http().head(url).expect('Retry-After', '1').expect(503);
    expect(busy).toHaveBeenCalledTimes(2);
  } finally {
    busy.mockRestore();
  }
  await http().get(url).expect(200);
});

it('never falls back to the full track on a changed source, and recovers when it is restored', async () => {
  const grant = await post(base + build + '/sentences/c01-s0002/playback').expect(201);
  const url = media(grant.body.data.url);
  const row = (await db.query('SELECT object_key FROM audio_sources WHERE chapter_id=$1', ['c01'])).rows[0];
  const file = resolve(root, 'media', row.object_key);
  const originalBytes = await readFile(file);
  const corrupted = Buffer.from(originalBytes);
  corrupted[0] ^= 1;
  try {
    await writeFile(file, corrupted);
    const response = await http().get(url).expect(503);
    expect(response.body.error.code).toBe('SERVICE_UNAVAILABLE');
    expect(response.headers['retry-after']).toBeUndefined();
    expect(response.text).not.toContain(row.object_key);
    await http().head(url).expect(503);
  } finally {
    await writeFile(file, originalBytes);
  }
  const recovered = await http().get(url).expect(200);
  expect(recovered.body.length).toBeLessThan(originalBytes.length);
});

it('only enables indexed decoding when the source is also the chapter asset', async () => {
  const spy = vi.spyOn(renderer, 'renderSentence');
  try {
    for (const sentence of ['c01-s0004', 'c02-s0001', 'c03-s0002']) {
      const grant = await post(base + build + '/sentences/' + sentence + '/playback').expect(201);
      await http().get(media(grant.body.data.url)).expect(200);
    }
    const shared = (await db.query("SELECT hash FROM audio_sources WHERE chapter_id='c02'")).rows[0];
    expect(spy.mock.calls.map(args => args[2])).toEqual([undefined, shared.hash]);
  } finally {
    spy.mockRestore();
  }
});

it('plays explicitly enabled chapter audio and old clips unchanged', async () => {
  for (const [version, target, file] of [
    [build, 'chapters/c02', 'c02-full.mp3'],
    [build, 'sentences/c03-s0001', 'c03-s1.mp3'],
    [original, 'sentences/c01-s0001', 'c01-s1.mp3'],
  ]) {
    const grant = await post(base + version + '/' + target + '/playback').expect(201);
    const response = await http().get(media(grant.body.data.url)).expect(200);
    expect(sha(response.body)).toBe(sha(await readFile(resolve(fixture, 'audio', file))));
  }
});

it('keeps progress and resolves the same favorite across migration, rollback and re-publication', async () => {
  async function verify(version: string) {
    const position = await get('/v1/me/progress/' + bookId + '?textRevision=' + reference.textRevision).expect(200);
    expect(position.body.data).toEqual(initialProgress);
    const favorite = (await get('/v1/me/favorites/' + favoriteId).expect(200)).body.data;
    expect(favorite).toMatchObject({ favoriteId, reference, resolvedBuildId: version, playable: true });
    const grant = await post(base + version + '/sentences/' + reference.sentenceId + '/playback').expect(201);
    expect(grant.body.data.audioId).toBe(favorite.sentence.audioId);
    return favorite.sentence.audioId;
  }
  const segmentId = await verify(build);
  await ops.publish(bookId, original, build, 'test');
  try {
    expect(await verify(original)).not.toBe(segmentId);
  } finally {
    await ops.publish(bookId, build, original, 'test');
  }
  expect(await verify(build)).toBe(segmentId);
});
