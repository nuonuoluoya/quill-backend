import { createHash } from 'node:crypto';
import { mkdir, readFile, readdir, realpath, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';

const sha = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
const check = (ok: unknown, message: string) => { if (!ok) throw Error(message); };
const officialRevision = 'englishpod-text-2207e9698c56b68ea8d2';
const parts = [
  ['c01', 'dg', 'dialogue', '对话'],
  ['c02', 'pb', 'lesson', '教学'],
] as const;

function inside(root: string, path: string) {
  const rel = relative(root, path);
  return !isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep);
}

async function readJson(root: string, name: string) {
  const file = await realpath(resolve(root, name));
  check(inside(root, file), 'Metadata escapes its episode');
  const bytes = await readFile(file, 'utf8');
  try { return JSON.parse(bytes); }
  catch { throw Error('Invalid JSON: ' + name); }
}

// Validation reports identify original recordings by digest, not filename (notably episode 156).
// Ignore report paths entirely: the caller chooses the only allowed recording tree.
async function* recordings(root: string): AsyncGenerator<string> {
  for (const entry of await readdir(root, { withFileTypes: true })) {
    const file = resolve(root, entry.name);
    if (entry.isDirectory()) yield* recordings(file);
    else if (entry.isFile() && /\.mp3$/i.test(entry.name)) yield file;
  }
}

async function findSources(root: string, hashes: Set<string>) {
  const found = new Map<string, string>();
  for await (const file of recordings(root)) {
    const path = await realpath(file);
    check(inside(root, path), 'Recording escapes root');
    const size = (await stat(path)).size;
    if (!size || size >= 256 * 1024 ** 2) continue;
    const hash = sha(await readFile(path));
    if (hashes.has(hash)) found.set(hash, path);
    if (found.size === hashes.size) break;
  }
  check(found.size === hashes.size, 'Missing or mismatched source MP3: ' + (hashes.size - found.size));
  return found;
}

function adaptSentences(chapter: any, episodeId: string, ids: Set<string>) {
  let playable = 0;
  for (const [index, s] of chapter.sentences.entries()) {
    const id = episodeId + '-' + s.id;
    check(typeof s.id === 'string' && /^[a-zA-Z0-9_-]{1,96}$/.test(id) && !ids.has(id) &&
      s.index === index + 1 && typeof s.text === 'string' && s.text.length, 'Invalid sentence identity/order');
    ids.add(id);
    const status = s.alignment?.status;
    check(['verified', 'auto_passed', 'needs_review', 'unmatched', 'excluded'].includes(status) &&
      Array.isArray(s.alignment.reasons), 'Unknown review status');
    const canPlay = status === 'verified' || status === 'auto_passed';
    if (!canPlay) check(s.alignment.reasons.some((r: string) => r.trim()), 'Missing review reason');
    const t = s.sourceTiming, p = s.padding;
    check(!s.timing, 'Unexpected clip timing');
    if (canPlay || t || p) {
      check(t?.timebase === 'chapter_seconds' && Number.isFinite(t.start) && Number.isFinite(t.end) &&
        t.start >= 0 && t.start < t.end && t.end <= chapter.chapterDuration &&
        p?.method === 'digital_silence' && [p.leadingSilence, p.trailingSilence].every(
          v => Number.isFinite(v) && v >= 0.2 && v <= 0.5), 'Invalid source timing or padding: ' + id);
    }
    s.id = id;
    s.audio = null;
    s.duration = canPlay ? t.end - t.start + p.leadingSilence + p.trailingSilence : null;
    if (canPlay) playable++;
  }
  return playable;
}

/** No episode selection means a full replacement with the existing production text identity. */
export async function prepareTimeline(source: string, originals: string, destination: string, selection?: number[]) {
  const root = await realpath(source), media = await realpath(originals);
  const target = resolve(destination);
  const output = resolve(await realpath(dirname(target)), basename(target));
  check(!inside(root, output) && !inside(media, output), 'Output must be outside both source trees');
  const pilot = selection !== undefined;
  const numbers = pilot ? [...selection].sort((a,b) => a - b) : Array.from({length:365}, (_,i) => i+1);
  check(numbers.length && new Set(numbers).size === numbers.length &&
    numbers.every(n => Number.isInteger(n) && n > 0 && n <= 365), 'Invalid or duplicate episode number');
  const book: any = {
    schemaVersion: 2, buildId: '', textRevision: '', contentType: 'podcast', contentScope: pilot ? 'sample' : 'complete',
    book: { id: pilot ? 'englishpod-timeline-pilot' : 'englishpod-en', title: 'English Pod', language: 'en',
      edition: 'User-supplied EnglishPod; dialogue and teaching; original review states retained' },
    episodes: [], chapters: [],
  };
  const chapters: any[] = [], missing: {number:number;part:string}[] = [];
  const hashes = new Set<string>(), ids = new Set<string>();
  let playable = 0, audioBytes = 0;
  for (const number of numbers) {
    const folder = 'ep' + number + '-en', episodeId = 'ep' + String(number).padStart(3, '0');
    const base = await realpath(resolve(root, folder));
    check(inside(root, base), 'Source episode escapes root');
    const old = await readJson(base, 'book.json');
    check(old.schemaVersion === 2 && old.book.id === folder && old.book.language === 'en' &&
      ['complete','partial','sample'].includes(old.contentScope), 'Source book identity mismatch');
    if (old.contentScope !== 'complete') book.contentScope = 'sample';
    const title = old.book.title.replace(/^EnglishPod\s+\d+\s*[—–-]\s*/, '').trim();
    check(title && Array.isArray(old.chapters) && old.chapters.length, 'Empty episode');
    book.episodes.push({id:episodeId, number, title});
    const entries = new Map<string,any>();
    for (const e of old.chapters) {
      check(parts.some(([id]) => id === e.id) && !entries.has(e.id) &&
        e.data === 'chapters/' + e.id + '.json', 'Unexpected or duplicate source chapter');
      entries.set(e.id,e);
    }
    for (const [sourceId,kind,part,label] of parts) {
      const entry = entries.get(sourceId);
      if (!entry) { missing.push({number,part}); continue; }
      const chapterId = episodeId + '-' + kind;
      const c = await readJson(base,entry.data);
      check(c.schemaVersion === 2 && c.bookId === folder && c.chapterId === sourceId &&
        c.buildId === old.buildId && c.textRevision === old.textRevision &&
        !('chapterAudio' in c) && !('sentenceSource' in c), 'Unexpected source chapter: ' + chapterId);
      check(c.sentences.length === entry.sentenceCount && Number.isFinite(c.chapterDuration) &&
        c.chapterDuration > 0 && Math.abs(c.chapterDuration - entry.duration) <= 0.1, 'Invalid source counts/duration');
      const r = await readJson(base,'reports/' + kind + '-validation.json');
      check(r.key === chapterId && r.episode === number && r.kind === kind && r.sourceUnchanged === true &&
        r.sentenceCount === c.sentences.length && /^[0-9a-f]{64}$/.test(r.sourceSha256), 'Invalid validation report: ' + chapterId);
      const count = adaptSentences(c, episodeId, ids);
      check(count === entry.playableCount, 'Source playable count mismatch: ' + chapterId);
      playable += count;
      c.bookId = book.book.id;
      c.chapterId = chapterId;
      c.sentenceSource = {audio:'audio/' + chapterId + '.mp3', sha256:r.sourceSha256};
      hashes.add(r.sourceSha256);
      chapters.push(c);
      book.chapters.push({id:chapterId,episodeId,part,title:label,sentenceCount:c.sentences.length,
        playableCount:count,duration:c.chapterDuration,data:'chapters/' + chapterId + '.json'});
    }
  }
  if (missing.length) book.contentScope = 'sample';
  book.textRevision = 'englishpod-text-' + sha(JSON.stringify(chapters.map(c =>
    [c.chapterId,c.sentences.map((s:any) => [s.id,s.index,s.text])]))).slice(0,20);
  check(pilot || book.textRevision === officialRevision, 'Production text identity changed, refusing migration');
  const manifest = createHash('sha256').update('englishpod-timeline-v1').update(JSON.stringify(book));
  for (const c of chapters) manifest.update(JSON.stringify(c));
  book.buildId = 'englishpod-' + manifest.digest('hex').slice(0,20);

  const sources = await findSources(media, hashes);
  await mkdir(output); // A fresh directory is mandatory, including after an interrupted copy.
  await mkdir(resolve(output,'audio'));
  await mkdir(resolve(output,'chapters'));
  for (const c of chapters) {
    const {audio,sha256} = c.sentenceSource;
    const bytes = await readFile(sources.get(sha256)!);
    check(sha(bytes) === sha256, 'Recording changed during preparation: ' + c.chapterId);
    await writeFile(resolve(output,audio),bytes,{flag:'wx'});
    audioBytes += bytes.length;
    c.buildId = book.buildId;
    c.textRevision = book.textRevision;
    await writeFile(resolve(output,'chapters',c.chapterId + '.json'), JSON.stringify(c) + '\n',{flag:'wx'});
  }
  const report = {bookId:book.book.id,buildId:book.buildId,textRevision:book.textRevision,
    episodes:numbers.length,chapters:chapters.length,sentences:ids.size,playable,unavailable:ids.size-playable,audioBytes,missing};
  await writeFile(resolve(output,'preparation-report.json'), JSON.stringify(report,null,2) + '\n',{flag:'wx'});
  await writeFile(resolve(output,'book.json'), JSON.stringify(book) + '\n',{flag:'wx'});
  return report;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [source,originals,output,...episodes] = process.argv.slice(2);
  if (!output) throw Error('Usage: tsx scripts/prepare-timeline.ts SEGMENT ORIGINALS NEW_OUTPUT [EPISODE,...]');
  const selection = episodes.length ? episodes.flatMap(s => s.split(',').map(Number)) : undefined;
  console.log(JSON.stringify(await prepareTimeline(source,originals,output,selection),null,2));
}
