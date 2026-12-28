import { expect, it } from 'vitest';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { sha } from '../src/auth.js';
import { Database } from '../src/db.js';
import { ImportService } from '../src/importer.js';
import { projectPath } from '../src/paths.js';
import { Storage } from '../src/storage.js';

const fixture = projectPath('contracts/fixtures/a-quiet-morning');
const track = 'audio/c02-full.mp3';

it.each(['dialogue', 'lesson', 'tv'])('streams the full %s independently of sentence eligibility', async kind => {
  const root = await mkdtemp(resolve(tmpdir(), 'quill-episode-'));
  const db = new Database('', 'memory://');
  const storage = new Storage(resolve(root, 'media'));
  let server: Awaited<ReturnType<typeof createApp>> | undefined;
  try {
    await db.migrate();
    server = await createApp(db, storage, false);
    const http = request(server.app.getHttpServer());
    const ops = new ImportService(db, storage);
    const id = 'practice-' + kind;
    const input = resolve(root, 'input');
    await mkdir(resolve(input, 'audio'), { recursive: true });
    await copyFile(resolve(fixture, track), resolve(input, track));
    const bytes = await readFile(resolve(input, track));
    const book = JSON.parse(await readFile(resolve(fixture, 'book.json'), 'utf8'));
    const chapter = JSON.parse(await readFile(resolve(fixture, 'chapters/c02.json'), 'utf8'));
    const reviewAudio = kind !== 'dialogue';
    book.book.id = chapter.bookId = id;
    book.allowReviewAudio = reviewAudio;
    book.contentType = kind === 'tv' ? 'tv' : 'podcast';
    const entry = { ...book.chapters[1], data: 'unit.json', sentenceCount: 1, playableCount: reviewAudio ? 1 : 0 };
    book.chapters = [entry];
    if (kind === 'tv') {
      book.seasons = [{ id: 'spring', order: 1, title: 'Spring' }];
      Object.assign(entry, { seasonId: 'spring', episodeNumber: 48 });
    } else {
      if (kind === 'lesson') book.podcastParts = ['lesson'];
      book.episodes = [{ id: 'episode', number: 66, title: 'Practice' }];
      Object.assign(entry, { episodeId: 'episode', part: kind });
    }
    chapter.sentenceSource = { audio: track, sha256: sha(bytes) };
    chapter.sentences = [{
      ...chapter.sentences[0], audio: null, duration: reviewAudio ? 1.5 : null,
      alignment: { status: 'needs_review', reasons: ['low_confidence'] },
      sourceTiming: { start: 0.4, end: 1.4, timebase: 'chapter_seconds' },
      padding: { leadingSilence: 0.2, trailingSilence: 0.3, method: 'digital_silence' },
    }];
    await writeFile(resolve(input, 'book.json'), JSON.stringify(book));
    await writeFile(resolve(input, 'unit.json'), JSON.stringify(chapter));
    await ops.import(input, 'private', 'test');
    await ops.publish(id, book.buildId, null, 'test');
    const user = await server.services.auth.session('test', 'reader');
    const auth = 'Bearer ' + user.accessToken;
    const base = '/v1/books/' + id + '/builds/' + book.buildId;
    const full = base + '/chapters/c02/playback';
    await http.post(full).expect(401);
    await http.post(full).set('Authorization', auth).expect(403);
    await db.query('INSERT INTO book_access(user_id,book_id) VALUES($1,$2)', [user.user.id, id]);
    for (const enabled of [false, true]) {
      const headers = { Authorization: auth, 'X-Quill-Capabilities': enabled ? 'review-audio-v1' : '' };
      const detail = (await http.get(base).set(headers).expect(200)).body.data;
      expect(detail.chapters[0]).toMatchObject({
        chapterAudioStatus: 'available', playableCount: enabled && reviewAudio ? 1 : 0,
      });
      const grant = (await http.post(full).set(headers).expect(201)).body.data;
      const url = new URL(grant.url);
      const response = await http.get(url.pathname + url.search).set('Range', 'bytes=-64').expect(206);
      expect(response.body).toEqual(bytes.subarray(-64));
    }
    await http.post(base + '/sentences/c02-s0001/playback').set('Authorization', auth)
      .expect(reviewAudio ? 201 : 422);
    const joined = await db.query(
      'SELECT bytes, hash FROM audio_sources JOIN audio_assets USING (book_id, build_id, chapter_id, object_key, bytes, hash)',
    );
    expect(joined.rows).toHaveLength(1);
    expect(joined.rows[0].hash).toBe(sha(bytes));
  } finally {
    await server?.app.close();
    await db.close();
    await rm(root, { recursive: true, force: true });
  }
});
