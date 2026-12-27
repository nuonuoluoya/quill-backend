import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { expect, it } from 'vitest';
import { prepareTimeline } from '../scripts/prepare-timeline.js';

const digest = (data: string) => createHash('sha256').update(data).digest('hex');
const json = async (path: string) => JSON.parse(await readFile(path, 'utf8'));
const save = (path: string, data: unknown) => writeFile(path, JSON.stringify(data));

async function fixture() {
  const root = await mkdtemp(resolve(tmpdir(), 'quill-timeline-'));
  const source = resolve(root, 'segment'), media = resolve(root, 'originals');
  const output = resolve(root, 'package');
  await mkdir(media);
  for (const number of [156, 337]) {
    const bookId = 'ep' + number + '-en', dir = resolve(source, bookId);
    const identity = { schemaVersion: 2, buildId: 'build-v1', textRevision: 'text-v1' };
    const chapters = [];
    await mkdir(resolve(dir, 'chapters'), { recursive: true });
    await mkdir(resolve(dir, 'reports'));
    for (const [id, kind] of [['c01', 'dg'], ['c02', 'pb']]) {
      if (number === 337 && kind === 'pb') continue;
      const key = 'ep' + number + '-' + kind;
      // Deliberately reversed labels. No individual clip files exist in this fixture.
      const name = number + (kind === 'dg' ? 'pb' : 'dg') + '.mp3';
      await writeFile(resolve(media, name), key);
      await save(resolve(dir, 'reports', kind + '-validation.json'), {
        key, kind, episode: number, sourceUnchanged: true, sourceSha256: digest(key), sentenceCount: 2,
      });
      const entry = { id, data: 'chapters/' + id + '.json', duration: 5, sentenceCount: 2, playableCount: 1 };
      chapters.push(entry);
      const sentences = [1, 2].map(index => ({
        id: id + '-s' + index, index, text: 'Line ' + index, duration: 1.55, audio: 'old.mp3',
        alignment: index === 1 ? { status: 'auto_passed', reasons: [] }
          : { status: 'needs_review', reasons: ['uncertain'] },
        sourceTiming: { start: index - 1, end: index, timebase: 'chapter_seconds' },
        padding: { method: 'digital_silence', leadingSilence: 0.2, trailingSilence: 0.4 },
      }));
      await save(resolve(dir, entry.data), { ...identity, bookId, chapterId: id, chapterDuration: 5, sentences });
    }
    await save(resolve(dir, 'book.json'), {
      ...identity, book: { id: bookId, language: 'en', title: 'EnglishPod ' + number + ' — Test' },
      chapters, contentScope: 'partial',
    });
  }
  return { root, source, media, output };
}

it('matches the original by hash, preserves episode gaps and review state, and rebuilds deterministically', async () => {
  const { root, source, media, output } = await fixture();
  const original = resolve(source, 'ep156-en/chapters/c01.json');
  const before = await readFile(original);
  const result = await prepareTimeline(source, media, output, [337, 156]);
  expect(result).toMatchObject({
    bookId: 'englishpod-timeline-pilot', episodes: 2, chapters: 3, sentences: 6, playable: 3, unavailable: 3,
    missing: [{ number: 337, part: 'lesson' }],
  });
  expect(result).toEqual(await json(resolve(output, 'preparation-report.json')));
  const book = await json(resolve(output, 'book.json'));
  expect(book.episodes.map((e: any) => e.number)).toEqual([156, 337]);
  expect(book.contentScope).toBe('sample');
  expect(await readdir(resolve(output, 'audio'))).toHaveLength(3);
  const identity = [];
  for (const entry of book.chapters) {
    const c = await json(resolve(output, entry.data));
    expect(c).toMatchObject({
      bookId: result.bookId, chapterId: entry.id, chapterDuration: 5, buildId: result.buildId,
      textRevision: result.textRevision, sentenceSource: { sha256: digest(entry.id) },
    });
    expect(c).not.toHaveProperty('chapterAudio');
    expect(await readFile(resolve(output, c.sentenceSource.audio), 'utf8')).toBe(entry.id);
    expect(c.sentences[0]).toMatchObject({ audio: null, sourceTiming: { start: 0, end: 1 } });
    expect(c.sentences[0].duration).toBeCloseTo(1.6);
    expect(c.sentences[1]).toMatchObject({
      audio: null, duration: null, alignment: { status: 'needs_review', reasons: ['uncertain'] },
    });
    identity.push([entry.id, c.sentences.map((s: any) => [s.id, s.index, s.text])]);
  }
  expect(identity[0][1][0][0]).toBe('ep156-c01-s1');
  expect(result.textRevision).toBe('englishpod-text-' + digest(JSON.stringify(identity)).slice(0, 20));
  expect(await prepareTimeline(source, media, resolve(root, 'again'), [156, 337])).toEqual(result);
  expect(await readFile(original)).toEqual(before);
  await expect(prepareTimeline(source, media, output, [156])).rejects.toThrow(/EEXIST/);
});

it('fails closed on missing originals, incorrectly assigned reports and out-of-range timings', async () => {
  const { source, media, output } = await fixture();
  const report = resolve(source, 'ep156-en/reports/dg-validation.json');
  const r = await json(report);
  await save(report, { ...r, episode: 337 });
  await expect(prepareTimeline(source, media, output, [156])).rejects.toThrow('validation report');
  await save(report, r);
  const chapter = resolve(source, 'ep156-en/chapters/c01.json');
  const c = await json(chapter);
  c.sentences[0].sourceTiming.end = 6;
  await save(chapter, c);
  await expect(prepareTimeline(source, media, output, [156])).rejects.toThrow('source timing');
  c.sentences[0].sourceTiming.end = 1;
  await save(chapter, c);
  await writeFile(resolve(media, '156pb.mp3'), 'different edition');
  await expect(prepareTimeline(source, media, output, [156])).rejects.toThrow('mismatched source');
  await expect(readdir(output)).rejects.toMatchObject({ code: 'ENOENT' });
});

it('requires distinct pilot episodes, rejects incomplete full inputs and protects both source trees', async () => {
  const { source, media, output } = await fixture();
  for (const selection of [[], [156, 156], [-1], [366], [1.5]]) {
    await expect(prepareTimeline(source, media, output, selection)).rejects.toThrow('episode number');
  }
  await expect(prepareTimeline(source, media, output)).rejects.toThrow(/ENOENT/);
  for (const tree of [source, media]) {
    await expect(prepareTimeline(source, media, resolve(tree, 'nested'), [156])).rejects.toThrow('outside');
  }
});
