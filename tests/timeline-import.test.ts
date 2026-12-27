import { beforeAll, it, expect, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { cp, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { Database } from '../src/db.js';
import { Storage } from '../src/storage.js';
import { decodedDuration } from '../src/audio-renderer.js';
import { exportSnapshot, importSnapshot, verifySnapshot } from '../src/data-transfer.js';
import { ImportService, validatePackage } from '../src/importer.js';
import { projectPath } from '../src/paths.js';
import { sha } from '../src/auth.js';

const sample = projectPath('contracts/fixtures/a-quiet-morning');
const id = 'a-quiet-morning', original = 'original-speech-v1', timeline = 'timeline-v1';
const temp = () => mkdtemp(resolve(tmpdir(), 'quill-timeline-import-'));
const read = async (path: string) => JSON.parse(await readFile(path, 'utf8'));
const save = (path: string, obj: unknown) => writeFile(path, JSON.stringify(obj));
const sourcePath = 'audio/c01-full.mp3';
let seconds: number, hash: string;
beforeAll(async () => {
  const file = resolve(sample, sourcePath);
  seconds = await decodedDuration(file);
  hash = sha(await readFile(file));
});

// Synthetic speech. The first chapter uses timeline delivery, the others stay legacy.
async function fixture(edit?: (book: any, chapter: any) => void) {
  const dir = await temp();
  await cp(sample, dir, { recursive: true });
  const book = await read(resolve(dir, 'book.json'));
  book.buildId = timeline;
  for (const entry of book.chapters) {
    const path = resolve(dir, entry.data);
    const chapter = await read(path);
    chapter.buildId = timeline;
    if (entry.id === 'c01') {
      chapter.sentenceSource = { audio: sourcePath, sha256: hash };
      entry.duration = chapter.chapterDuration = seconds;
      delete chapter.chapterAudio;
      for (const s of chapter.sentences) {
        s.sourceTiming = { timebase: 'chapter_seconds', start: s.index - 1, end: s.index };
        s.padding = { method: 'digital_silence', leadingSilence: 0.2, trailingSilence: 0.5 };
        s.duration = s.audio ? 1.7 : null;
        s.audio = null;
      }
      edit?.(book, chapter);
    }
    await save(path, chapter);
  }
  await save(resolve(dir, 'book.json'), book);
  return dir;
}

it.each([
  ['malformed source', (_: any, c: any) => { c.sentenceSource = null; }],
  ['unexpected source key', (_: any, c: any) => { c.sentenceSource.public = true; }],
  ['digest mismatch', (_: any, c: any) => { c.sentenceSource.sha256 = '0'.repeat(64); }],
  ['wrong chapter length', (b: any, c: any) => { b.chapters[0].duration = c.chapterDuration = seconds + 1; }],
  ['missing timing', (_: any, c: any) => { delete c.sentences[0].sourceTiming; }],
  ['old sentence file', (_: any, c: any) => { c.sentences[0].audio = 'audio/c01-s1.mp3'; }],
  ['wrong timebase', (_: any, c: any) => { c.sentences[0].sourceTiming.timebase = 'video_seconds'; }],
  ['sub-millisecond interval', (_: any, c: any) => {
    c.sentences[0].sourceTiming.end = 0.0009; c.sentences[0].duration = 0.7009;
  }],
  ['decoded boundary violation within declared length', (b: any, c: any) => {
    b.chapters[0].duration = c.chapterDuration = seconds + 0.05;
    c.sentences[0].sourceTiming.end = seconds + 0.01; c.sentences[0].duration = seconds + 0.71;
  }],
  ['duration mismatch', (_: any, c: any) => { c.sentences[0].duration += 0.002; }],
  ['unapproved review', (b: any, c: any) => { c.sentences[2].duration = 1.7; b.chapters[0].playableCount++; }],
  ['excluded audio', (_: any, c: any) => { c.sentences[0].alignment = {status: 'excluded', reasons: ['test']}; }],
  ['invalid padding', (_: any, c: any) => { c.sentences[0].padding.leadingSilence = 0.19; }],
  ['different full chapter', (_: any, c: any) => {
    c.chapterAudio = {status:'available', audio:'audio/c02-full.mp3', duration:seconds, reasons:[]};
  }],
] as const)('rejects %s', async (_name, edit) => {
  await expect(validatePackage(await fixture(edit))).rejects.toThrow();
});

it.each([0, 0.0005, 0.001])('checks actual audio overlap at EOF (%s seconds)', async overlap => {
  const path = await fixture((_book, c) => {
    const sentence = c.sentences.at(-1);
    sentence.sourceTiming.start = seconds - overlap;
    sentence.sourceTiming.end = seconds + 0.001;
    sentence.duration = overlap + 0.001 + 0.7;
  });
  if (overlap === 0.001) await expect(validatePackage(path)).resolves.toBeDefined();
  else await expect(validatePackage(path)).rejects.toThrow('不足一毫秒');
});

it.each(['source', 'legacy chapter', 'legacy sentence', 'reverse order'])(
  'rejects reusing a private recording as a different unit’s %s, including aliases', async role => {
    const path = await fixture(), alias = 'audio/another-name.mp3';
    await cp(resolve(path, sourcePath), resolve(path, alias));
    const bp = resolve(path, 'book.json'), book = await read(bp);
    const entry = book.chapters[1], file = resolve(path, entry.data), chapter = await read(file);
    if (role === 'source' || role === 'legacy chapter') {
      entry.duration = chapter.chapterDuration = seconds;
      if (role === 'source') {
        const first = await read(resolve(path, book.chapters[0].data));
        chapter.sentenceSource = { audio: alias, sha256: hash };
        delete chapter.chapterAudio;
        chapter.sentences = first.sentences.map((s: any) => ({ ...s, id: 'other-' + s.id }));
        entry.playableCount = book.chapters[0].playableCount;
      } else chapter.chapterAudio = { status: 'available', audio: alias, duration: seconds, reasons: [] };
    } else {
      chapter.sentences[0].audio = role === 'reverse order' ? sourcePath : alias;
      chapter.sentences[0].duration = seconds;
    }
    if (role === 'reverse order') book.chapters.reverse();
    await save(bp, book);
    await save(file, chapter);
    await expect(validatePackage(path)).rejects.toThrow('逐句原音不可');
  },
);

it('allows existing non-source clips to be reused across chapters', async () => {
  const path = await fixture();
  const old = (await read(resolve(path, 'chapters/c02.json'))).sentences[0];
  const file = resolve(path, 'chapters/c03.json'), chapter = await read(file);
  chapter.sentences[0].audio = old.audio;
  chapter.sentences[0].duration = old.duration;
  await save(file, chapter);
  await expect(validatePackage(path)).resolves.toBeDefined();
});

it('checks the 120s rendered limit including both pads', async () => {
  const path = await fixture();
  const audio = resolve(path, sourcePath);
  execFileSync(process.env.FFMPEG_PATH || 'ffmpeg', ['-nostdin','-loglevel','error','-y',
    '-f','lavfi','-i','anullsrc=r=16000:cl=mono','-t','120','-b:a','32k',audio], { windowsHide: true });
  const bp = resolve(path, 'book.json'), b = await read(bp);
  const cp = resolve(path, b.chapters[0].data), c = await read(cp);
  c.sentenceSource.sha256 = sha(await readFile(audio));
  c.chapterDuration = b.chapters[0].duration = 120;
  await save(bp, b);
  c.sentences[0].sourceTiming.end = 119.3;
  c.sentences[0].duration = 120;
  await save(cp, c);
  await expect(validatePackage(path)).resolves.toBeDefined();
  c.sentences[0].sourceTiming.end += 0.01;
  c.sentences[0].duration += 0.01;
  await save(cp, c);
  await expect(validatePackage(path)).rejects.toThrow('成品时长');
});

it('imports one private source, rejects public import, retains old clips and round-trips v3 data', async () => {
  const db = new Database('', 'memory://'), target = new Database('', 'memory://');
  try {
    await db.migrate(); await target.migrate();
    const media = await temp(), store = new Storage(media), ops = new ImportService(db, store);
    const path = await fixture((_b, c) => { c.sentences[0].duration += 0.0008; });
    await expect(ops.import(path, 'sample-public', 'test')).rejects.toThrow('私人内容');
    expect((await db.query('SELECT * FROM books')).rows).toHaveLength(0);
    await ops.import(sample, 'private', 'test');
    await ops.publish(id, original, null, 'test');
    const uploads = vi.spyOn(store, 'put');
    await ops.import(path, 'private', 'test');
    await db.migrate();
    expect(await ops.import(path, 'private', 'test')).toMatchObject({reused: true});
    expect(uploads).toHaveBeenCalledTimes(19); // 1 recording + 2 legacy chapters with 8 clips each
    const [source] = (await db.query('SELECT * FROM audio_sources')).rows;
    expect(source).toMatchObject({ chapter_id: 'c01', duration: seconds, hash });
    expect((await db.query("SELECT * FROM audio_assets WHERE build_id=$1 AND chapter_id='c01'", [timeline])).rows).toEqual([]);
    const clips = (await db.query('SELECT * FROM audio_segments ORDER BY sentence_id')).rows;
    expect(clips).toHaveLength(7);
    expect(clips[0]).toMatchObject({
      audio_id: sha(JSON.stringify([id, timeline, 'c01', 'c01-s0001'])),
      start_seconds: 0, end_seconds: 1, leading_silence: 0.2, trailing_silence: 0.5, duration: 1.7,
    });
    const dto = (await db.query("SELECT content FROM chapters WHERE build_id=$1 AND chapter_id='c01'",[timeline])).rows[0].content;
    expect(dto).not.toHaveProperty('sentenceSource');
    expect(dto.chapterAudio.status).toBe('unavailable');
    expect(dto.sentences[0]).not.toHaveProperty('sourceTiming');
    expect(dto.sentences[0]).toMatchObject({audioId: clips[0].audio_id, duration:1.7});
    expect(dto.sentences[2]).toMatchObject({audioId: null, duration:null});
    const file = resolve(media, source.object_key);
    const good = await readFile(file);
    await writeFile(file, Buffer.alloc(good.length));
    await expect(ops.publish(id, timeline, original, 'test')).rejects.toThrow('原音摘要');
    expect((await db.query('SELECT active_build_id FROM books')).rows[0].active_build_id).toBe(original);
    await writeFile(file, good);
    await ops.publish(id, timeline, original, 'test');
    const copy = await exportSnapshot(db);
    await importSnapshot(target, copy);
    expect(verifySnapshot(await exportSnapshot(target), copy)).toBe(true);
    await new ImportService(target, store).publish(id, original, timeline, 'test');
    expect((await target.query('SELECT active_build_id FROM books')).rows[0].active_build_id).toBe(original);
  } finally { await db.close(); await target.close(); }
});

it('uses a single physical recording for explicitly enabled chapter and review playback', async () => {
  const db = new Database('', 'memory://');
  try {
    await db.migrate();
    const store = new Storage(await temp()), ops = new ImportService(db, store);
    const put = vi.spyOn(store, 'put');
    const path = await fixture((b, c) => {
      b.allowReviewAudio = true;
      b.chapters[0].playableCount++;
      c.sentences[2].duration = 1.7;
      c.chapterAudio = {status: 'available', audio: sourcePath, duration: seconds, reasons: []};
    });
    await ops.import(path, 'private', 'test');
    await ops.publish(id, timeline, null, 'test');
    const [source] = (await db.query('SELECT object_key FROM audio_sources')).rows;
    const [asset] = (await db.query("SELECT object_key,kind FROM audio_assets WHERE chapter_id='c01'")).rows;
    expect(asset).toEqual({object_key: source.object_key, kind: 'chapter'});
    expect(put.mock.calls.filter(([key]) => key === source.object_key)).toHaveLength(1);
    expect((await db.query('SELECT audio_id FROM audio_segments')).rows).toHaveLength(8);
    const [review] = (await db.query("SELECT content FROM sentences WHERE sentence_id='c01-s0003'")).rows;
    expect(review.content.alignment.status).toBe('needs_review');
    expect(review.content.audioId).toBeTruthy();
  } finally { await db.close(); }
});
