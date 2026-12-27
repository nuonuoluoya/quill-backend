import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { prepareBookAudio } from '../scripts/prepare-book-audio.js';

const sha = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');
const save = (file: string, value: unknown) => writeFile(file, JSON.stringify(value));
const json = async (file: string) => JSON.parse(await readFile(file, 'utf8'));
let root: string, input: string;
const file = (name: string) => resolve(input, name);
const out = (name = 'invalid') => resolve(root, name);

function silence(id: string, seconds: number, tag = id) {
  execFileSync(process.env.FFMPEG_PATH || 'ffmpeg', [
    '-nostdin', '-loglevel', 'error', '-f', 'lavfi', '-i', 'anullsrc=r=16000:cl=mono',
    '-t', String(seconds), '-c:a', 'libmp3lame', '-metadata', 'title=' + tag, '-y', file('audio/' + id + '.mp3'),
  ], { windowsHide: true });
}

// Synthetic DTOs and short silent recordings exercise the real release gates and importer.
// The first chapter has two permitted sentences separated by a disabled one.
beforeAll(async () => {
  root = await mkdtemp(resolve(tmpdir(), 'quill-book-audio-'));
  input = resolve(root, 'snapshot');
  await mkdir(file('audio'), { recursive: true });
  await mkdir(file('timeline'));
  const key = { bookId: 'hp1-en', buildId: 'hp1-6c286991f6e4365f', textRevision: 'test-only' };
  const chapters = [], textIdentity = [];
  for (let i = 0; i < 17; i++) {
    const id = 'c' + String(i + 1).padStart(2, '0');
    const duration = 3 + i / 10;
    silence(id, duration);
    const sourceSha256 = sha(await readFile(file('audio/' + id + '.mp3')));
    const sentenceCount = i === 0 ? 4 : Math.floor((6440 - 4 + i - 1) / 16);
    const playableCount = i === 0 ? 2 : Math.floor((6245 - 2 + i - 1) / 16);
    const segments: any[] = [];
    const sentences = Array.from({ length: sentenceCount }, (_, j) => {
      const sid = id + '-s' + (j + 1);
      const playable = i === 0 ? j === 0 || j === 2 : j < playableCount;
      const status = playable ? (j === 2 ? 'verified' : 'auto_passed') : j === 3 ? 'excluded' : 'needs_review';
      if (playable) {
        const start = j * 0.006;
        segments.push({ id: sid, start, end: start + 0.004, leadingSilence: 0.2, trailingSilence: 0.4, verified: true });
      }
      return {
        id: sid, index: j + 1, text: 'Synthetic ' + j, sourceText: 'Source ' + j,
        duration: playable ? 0.60609 : null,
        alignment: { status, reasons: playable ? [] : ['restricted'] },
        audioId: playable ? sha(JSON.stringify([key.bookId, key.buildId, id, sid])) : null,
      };
    });
    chapters.push({ id, title: id, duration, sentenceCount, playableCount, chapterAudioStatus: 'unavailable' });
    textIdentity.push([id, sentences.map(s => [s.id, s.index, s.text])]);
    await save(file(id + '.json'), {
      ...key, chapterId: id, chapterDuration: duration, sentences,
      chapterAudio: { status: 'unavailable', audioId: null, duration: null, reasons: ['test'] },
    });
    await save(file('timeline/' + id + '.json'), { chapterId: id, sourceSha256, verified: true, sentences: segments });
  }
  await save(file('meta.json'), {
    metadata: {
      ...key, visibility: 'private', language: 'en', title: 'Fixture', edition: 'Test', contentScope: 'complete', chapters,
    },
    digest: sha('fixture'), text_digest: sha(JSON.stringify(textIdentity)),
  });
}, 30000);

afterAll(async () => {
  if (root) await rm(root, { recursive: true, force: true });
});

async function withEdit(path: string, edit: (v: any) => void, check: () => Promise<void>) {
  const original = await readFile(file(path));
  const copy = JSON.parse(original.toString());
  edit(copy);
  await save(file(path), copy);
  try { await check(); } finally { await writeFile(file(path), original); }
}

it('validates a whole private volume, produces one immutable MP3 per chapter and preserves eligibility', async () => {
  const path = out('complete');
  const before = await readFile(file('c01.json'));
  const summary = await prepareBookAudio(input, path);
  expect(summary).toMatchObject({
    bookId: 'hp1-en', chapters: 17, files: 35, sentences: 6440, playable: 6245, unavailable: 195,
    textDigest: (await json(file('meta.json'))).text_digest, textRevision: 'test-only',
  });
  const book = await json(resolve(path, 'book.json'));
  expect(book.buildId).toEqual(summary.buildId);
  expect(book.buildId).not.toEqual(JSON.parse(before.toString()).buildId);
  expect(book.book).toEqual({ id: 'hp1-en', language: 'en', title: 'Fixture', edition: 'Test' });
  expect(await readdir(resolve(path, 'audio'))).toHaveLength(17);
  const c = await json(resolve(path, book.chapters[0].data));
  expect(c.chapterAudio).toEqual({ audio: 'audio/c01.mp3', duration: 3, status: 'available', reasons: [] });
  expect(c.sentenceSource).toEqual({ audio: c.chapterAudio.audio, sha256: sha(await readFile(file('audio/c01.mp3'))) });
  expect(c.sentences[0]).toMatchObject({
    sourceText: 'Source 0', text: 'Synthetic 0', audio: null,
    sourceTiming: { timebase: 'chapter_seconds', start: 0, end: 0.004 },
    padding: { leadingSilence: 0.2, trailingSilence: 0.4, method: 'digital_silence' },
  });
  expect(c.sentences[0].duration).toBeCloseTo(0.604, 9);
  expect(c.sentences[0]).not.toHaveProperty('audioId');
  expect(c.sentences[1]).toMatchObject({
    audio: null, duration: null, alignment: { status: 'needs_review', reasons: ['restricted'] },
  });
  expect(c.sentences[1]).not.toHaveProperty('sourceTiming');
  expect(c.sentences[2].alignment.status).toBe('verified');
  expect(c.sentences[3].alignment.status).toBe('excluded');
  expect(await readFile(file('c01.json'))).toEqual(before);
  expect(await prepareBookAudio(input, out('repeat'))).toEqual(summary);
  await expect(prepareBookAudio(input, path)).rejects.toThrow('exists');
  expect(await json(resolve(path, 'book.json'))).toEqual(book);
}, 30000);

it('binds the build to timings, book metadata and source bytes', async () => {
  const baseline = (await prepareBookAudio(input, out('baseline'))).buildId;
  const ids = new Set([baseline]);
  await withEdit('timeline/c01.json', t => { t.sentences[0].end = 0.003; }, async () => {
    ids.add((await prepareBookAudio(input, out('timing'))).buildId);
  });
  await withEdit('meta.json', m => { m.metadata.title = 'Other'; }, async () => {
    ids.add((await prepareBookAudio(input, out('title'))).buildId);
  });
  const original = await readFile(file('audio/c01.mp3'));
  try {
    silence('c01', 3, 'another');
    const hash = sha(await readFile(file('audio/c01.mp3')));
    await withEdit('timeline/c01.json', t => { t.sourceSha256 = hash; }, async () => {
      ids.add((await prepareBookAudio(input, out('audio'))).buildId);
    });
  } finally { await writeFile(file('audio/c01.mp3'), original); }
  expect(ids.size).toBe(4);
}, 45000);

it.each([
  ['partial scope', 'meta.json', (o: any) => { o.metadata.contentScope = 'sample'; }],
  ['wrong original sentence ID', 'c01.json', (o: any) => { o.sentences[0].audioId = sha('another sentence'); }],
  ['non-private', 'meta.json', (o: any) => { o.metadata.visibility = 'sample-public'; }],
  ['preview', 'meta.json', (o: any) => { o.metadata.previewOfBookId = 'other'; }],
  ['other build', 'meta.json', (o: any) => { o.metadata.buildId = 'wrong'; }],
  ['missing chapter', 'meta.json', (o: any) => { o.metadata.chapters.pop(); }],
  ['path escape', 'meta.json', (o: any) => { o.metadata.chapters[0].id = '../c01'; }],
  ['reordered chapters', 'meta.json', (o: any) => { o.metadata.chapters.reverse(); }],
  ['changed text', 'c01.json', (o: any) => { o.sentences[0].text += '!'; }],
  ['unavailable promoted', 'c01.json', (o: any) => { o.sentences[1].audioId = sha('a'); }],
  ['duplicate sentence', 'c01.json', (o: any) => { o.sentences[1].id = o.sentences[0].id; }],
  ['duration mismatch', 'c01.json', (o: any) => { o.sentences[0].duration = 4; }],
  ['bad index', 'c01.json', (o: any) => { o.sentences[0].index = 3; }],
  ['wrong chapter identity', 'c01.json', (o: any) => { o.textRevision = 'other'; }],
  ['unverified chapter', 'timeline/c01.json', (o: any) => { o.verified = false; }],
  ['wrong source', 'timeline/c01.json', (o: any) => { o.sourceSha256 = sha('other'); }],
  ['missing segment', 'timeline/c01.json', (o: any) => { o.sentences.pop(); }],
  ['extra segment', 'timeline/c01.json', (o: any) => { o.sentences.push(o.sentences[0]); }],
  ['reordered segments', 'timeline/c01.json', (o: any) => { o.sentences.reverse(); }],
  ['unverified segment', 'timeline/c01.json', (o: any) => { o.sentences[0].verified = false; }],
  ['overlap', 'timeline/c01.json', (o: any) => { o.sentences[1].start = 0; }],
  ['out of range', 'timeline/c01.json', (o: any) => { o.sentences[1].end = 3.1; }],
  ['bad padding', 'timeline/c01.json', (o: any) => { o.sentences[0].leadingSilence = 0.19; }],
] as const)('rejects %s before exposing any output', async (_, path, change) => {
  await withEdit(path, change, async () => {
    await expect(prepareBookAudio(input, out())).rejects.toThrow();
    expect(await outputAbsent()).toBe(true);
  });
});

async function outputAbsent() {
  return !(await readdir(root)).some(name => name === 'invalid' || name.startsWith('.quill-book-'));
}

it('rejects nested output and a directory junction escaping the snapshot', async () => {
  await expect(prepareBookAudio(input, file('new'))).rejects.toThrow('outside');
  const moved = out('external');
  await rename(file('timeline'), moved);
  try {
    await symlink(moved, file('timeline'), 'junction');
    await expect(prepareBookAudio(input, out())).rejects.toThrow('escape');
    expect(await outputAbsent()).toBe(true);
  } finally {
    await rm(file('timeline'), { force: true });
    await rename(moved, file('timeline'));
  }
});
