import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { copyFile, lstat, mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { Book, Chapter, ChapterEntry } from '../contracts/src/index.js';
import { validatePackage } from '../src/importer.js';

// Frozen private catalog from deploy/CONTENT-IMPORT-2026-09-30.md.
// The input cannot relax completeness checks or select a different release.
const volumes = new Map([
  ['hp1-en', { build: 'hp1-6c286991f6e4365f', chapters: 17, sentences: 6440, playable: 6245 }],
  ['hp2-en', { build: 'hp2-39679f9ea241276c', chapters: 18, sentences: 6706, playable: 6539 }],
  ['hp3-en', { build: 'hp3-e884c8dc6bdb86e0', chapters: 22, sentences: 9001, playable: 8721 }],
  ['hp4-en', { build: 'hp4-b46f79330d7b266e', chapters: 37, sentences: 13944, playable: 13556 }],
  ['hp5-en', { build: 'hp5-fac34fc6bba19bf3', chapters: 38, sentences: 17575, playable: 17053 }],
  ['hp6-en', { build: 'hp6-15583b94ebe63f2e', chapters: 30, sentences: 11762, playable: 11412 }],
  ['hp7-en', { build: 'hp7-d8020f835db6b315', chapters: 37, sentences: 14440, playable: 14092 }],
]);

type Snapshot = { metadata: Book; digest: string; text_digest: string };
type Timeline = {
  chapterId: string;
  sourceSha256: string;
  verified: boolean;
  sentences: {
    id: string;
    start: number;
    end: number;
    leadingSilence: number;
    trailingSilence: number;
    verified: boolean;
  }[];
};

const isDigest = (v: unknown) => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v);
const sha = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

class InvalidInput extends Error {}
function check(ok: unknown, error: string): asserts ok {
  if (!ok) throw new InvalidInput(error);
}

function inside(root: string, path: string) {
  const rel = relative(root, path);
  return !isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep);
}

// Resolve fixed relative names only. A junction or symlink must not redirect a file.
async function sourceFile(root: string, name: string) {
  const path = resolve(root, name);
  check(relative(path, await realpath(path)) === '', 'Snapshot link or path escape');
  const info = await lstat(path);
  check(info.isFile() && info.size > 0 && info.size < 256 * 1024 ** 2, 'Invalid snapshot file');
  return path;
}

async function json<T>(root: string, name: string): Promise<T> {
  const raw = await readFile(await sourceFile(root, name), 'utf8');
  try {
    return JSON.parse(raw.replace(/^\uFEFF/, ''));
  } catch {
    throw new InvalidInput('Invalid snapshot JSON: ' + name);
  }
}

function prepareChapter(
  book: Book, entry: ChapterEntry, chapter: Chapter, timeline: Timeline,
  ids: Set<string>, assets: Set<string>,
) {
  const id = entry.id;
  check(chapter.bookId === book.bookId && chapter.buildId === book.buildId &&
    chapter.chapterId === id && chapter.textRevision === book.textRevision &&
    Number.isFinite(chapter.chapterDuration) && chapter.chapterDuration > 0 &&
    Math.abs(chapter.chapterDuration - entry.duration) <= 0.1 &&
    chapter.chapterAudio?.status === 'unavailable' && entry.chapterAudioStatus === 'unavailable' &&
    Array.isArray(chapter.sentences) && chapter.sentences.length === entry.sentenceCount,
    'Chapter identity, status or counts differ: ' + id);
  check(timeline.chapterId === id && timeline.verified === true && isDigest(timeline.sourceSha256) &&
    Array.isArray(timeline.sentences) && timeline.sentences.length === entry.playableCount,
    'Incomplete or unverified timeline: ' + id);

  let cursor = 0, previousEnd = 0;
  const sentences = chapter.sentences.map((s, index) => {
    check(s.index === index + 1 && typeof s.id === 'string' && !ids.has(s.id),
      'Duplicate or unordered sentence: ' + id);
    ids.add(s.id);
    const { status, reasons } = s.alignment;
    const item = {
      id: s.id, index: s.index, text: s.text, sourceText: s.sourceText,
      alignment: { status, reasons }, audio: null,
    };
    if (status !== 'auto_passed' && status !== 'verified') {
      check(s.audioId === null && s.duration === null, 'Unexpected review audio: ' + id);
      return { ...item, duration: null };
    }
    check(s.audioId === sha([book.bookId, book.buildId, id, s.id]) && !assets.has(s.audioId) &&
      s.duration !== null && Number.isFinite(s.duration) && s.duration > 0,
      'Mismatched or duplicate original sentence audio: ' + id);
    assets.add(s.audioId);
    const t = timeline.sentences[cursor++];
    check(t?.verified === true && t.id === s.id, 'Unverified or misplaced interval: ' + id);
    const { start, end, leadingSilence, trailingSilence } = t;
    const duration = end - start + leadingSilence + trailingSilence;
    check([start, end, leadingSilence, trailingSilence].every(Number.isFinite) &&
      start >= previousEnd && end - start >= 0.001 - 1e-9 && end <= chapter.chapterDuration + 0.001 &&
      [leadingSilence, trailingSilence].every(n => n >= 0.2 && n <= 0.5) && duration <= 120,
      'Invalid interval, order or silence: ' + id);
    // Legacy MP3 durations include encoder rounding. Use the original v2 tolerance
    // only to reject mismatched evidence, then derive the new duration from the verified interval.
    check(Math.abs(s.duration - duration) <= 0.1, 'Original and verified durations disagree: ' + id);
    previousEnd = end;
    return {
      ...item, duration, sourceTiming: { timebase: 'chapter_seconds', start, end },
      padding: { method: 'digital_silence', leadingSilence, trailingSilence },
    };
  });
  check(cursor === timeline.sentences.length, 'Unmatched interval: ' + id);
  const audio = 'audio/' + id + '.mp3';
  return {
    schemaVersion: 2, bookId: book.bookId, textRevision: book.textRevision,
    chapterId: id, chapterDuration: chapter.chapterDuration,
    chapterAudio: { status: 'available', audio, duration: chapter.chapterDuration, reasons: [] },
    sentenceSource: { audio, sha256: timeline.sourceSha256 }, sentences,
  };
}

export async function prepareBookAudio(snapshot: string, destination: string) {
  const root = await realpath(snapshot);
  const parent = await realpath(dirname(resolve(destination)));
  const output = resolve(parent, basename(resolve(destination)));
  check(!inside(root, output) && !inside(resolve(snapshot), resolve(destination)),
    'Output must be outside the snapshot');
  const existing = await lstat(output).catch((err: NodeJS.ErrnoException) => {
    if (err.code !== 'ENOENT') throw err;
  });
  check(!existing, 'Output already exists');
  const { metadata: m, digest, text_digest } = await json<Snapshot>(root, 'meta.json');
  const expected = volumes.get(m.bookId);
  check(expected && m.buildId === expected.build && isDigest(digest) && isDigest(text_digest) &&
    m.visibility === 'private' && m.contentScope === 'complete' && (m.contentType ?? 'book') === 'book' &&
    !('previewOfBookId' in m) && !('lockedChapters' in m) &&
    Array.isArray(m.chapters) && m.chapters.length === expected.chapters &&
    (m.unitCount === undefined || m.unitCount === expected.chapters), 'Unexpected private volume or release');

  const book = {
    schemaVersion: 2, contentType: 'book', contentScope: m.contentScope, textRevision: m.textRevision,
    book: { id: m.bookId, title: m.title, language: m.language, edition: m.edition },
    ...(m.coverUrl !== undefined ? { coverUrl: m.coverUrl } : {}),
    chapters: m.chapters.map(({ id, title, sentenceCount, playableCount, duration }, i) => {
      check(id === 'c' + String(i + 1).padStart(2, '0'), 'Invalid chapter ID or order');
      return { id, title, sentenceCount, playableCount, duration, data: 'chapters/' + id + '.json' };
    }),
  };
  const ids = new Set<string>(), assets = new Set<string>();
  const chapters = [];
  for (const entry of m.chapters) {
    const c = await json<Chapter>(root, entry.id + '.json');
    const t = await json<Timeline>(root, 'timeline/' + entry.id + '.json');
    chapters.push(prepareChapter(m, entry, c, t, ids, assets));
  }
  check(ids.size === expected.sentences && assets.size === expected.playable, 'Incomplete volume');
  const textDigest = sha(chapters.map(c => [c.chapterId, c.sentences.map(s => [s.id, s.index, s.text])]));
  check(textDigest === text_digest, 'Snapshot text digest mismatch');
  const buildId = m.bookId.slice(0, 3) + '-timeline-' + sha([digest, book, chapters]).slice(0, 20);

  const staging = await mkdtemp(resolve(parent, '.quill-book-'));
  try {
    await mkdir(resolve(staging, 'chapters'));
    await mkdir(resolve(staging, 'audio'));
    const save = (file: string, data: unknown) =>
      writeFile(resolve(staging, file), JSON.stringify(data) + '\n', { flag: 'wx', mode: 0o600 });
    for (const [i, c] of chapters.entries()) {
      const audio = c.sentenceSource.audio;
      await copyFile(await sourceFile(root, audio), resolve(staging, audio), constants.COPYFILE_EXCL);
      await save(book.chapters[i].data, { ...c, buildId });
    }
    await save('book.json', { ...book, buildId });
    // Validate the actual copies, including every MP3 digest, decoded length and both playback paths.
    const result = await validatePackage(staging);
    check(result.textDigest === text_digest && result.files.size === 1 + 2 * chapters.length,
      'Unexpected output manifest');
    const audioBytes = chapters.reduce((total, c) => total + result.files.get(c.sentenceSource.audio)!.bytes, 0);
    // Reserve exclusively after validation. The catalog becomes visible last.
    await mkdir(output, { mode: 0o700 });
    for (const name of ['audio', 'chapters', 'book.json']) {
      await rename(resolve(staging, name), resolve(output, name));
    }
    return {
      bookId: m.bookId, buildId, textRevision: m.textRevision, chapters: chapters.length,
      sentences: ids.size, playable: assets.size, unavailable: ids.size - assets.size,
      audioBytes, files: result.files.size, digest: result.digest, textDigest,
    };
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [source, output, ...rest] = process.argv.slice(2);
  if (!source || !output || rest.length) {
    console.error('Usage: node --import tsx scripts/prepare-book-audio.ts SNAPSHOT NEW_OUTPUT');
    process.exitCode = 1;
  } else {
    try {
      console.log(JSON.stringify(await prepareBookAudio(source, output), null, 2));
    } catch (err) {
      // Keep absolute file names, private text, validation inputs and secrets out of CLI logs.
      console.error(err instanceof InvalidInput ? err.message : 'Package validation failed. Check files, SHA-256, FFmpeg and decoded lengths.');
      process.exitCode = 1;
    }
  }
}
