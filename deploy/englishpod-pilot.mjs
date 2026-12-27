// Run only via run-englishpod-pilot.sh inside the isolated Docker network namespace.
import { randomBytes } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { readFile, readdir } from 'node:fs/promises';
import { networkInterfaces } from 'node:os';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

const mode = process.env.EP4_MODE || 'sample';
const all = mode === 'all';
const concurrent = mode === 'concurrent';

let step = 'isolation';
function check(ok, reason) {
  if (!ok) throw new Error(reason);
}
const secret = () => randomBytes(32).toString('hex');
const load = name => import(pathToFileURL(resolve('dist/src', name + '.js')).href);
const book = 'englishpod-timeline-pilot';
const build = 'englishpod-7422aebc61c4bdf70dfb';
const chapterIds = ['ep001-dg', 'ep001-pb', 'ep156-dg', 'ep156-pb', 'ep337-dg', 'ep365-dg', 'ep365-pb'];
const directory = '/tmp/ep4';
const root = '/tmp/ep4-media';
const stats = { book, build, mode, chapters: 0, playable: 0, disabled: 0, denied: 0, fullTrackDenied: 0,
  decoded: 0, maxDurationErrorMs: 0, bytes: 0, ranges: 0, cached: 0 };
const cold = [], warm = [];
const metric = values => {
  const sorted = [...values].sort((a, b) => a - b);
  const at = p => Number(sorted[Math.ceil(sorted.length * p) - 1].toFixed(2));
  return { n: sorted.length, p50: at(.5), p95: at(.95), max: at(1) };
};

function decode(s, full) {
  check(full.headers.get('content-type')?.includes('audio/mpeg') &&
    +full.headers.get('content-length') === full.buffer.length && full.buffer.length > 128, 'MPEG length');
  stats.bytes += full.buffer.length;
  const pcm = execFileSync('ffmpeg', ['-v','error','-nostdin','-xerror','-f','mp3','-i','pipe:0',
    '-ac','1','-ar','16000','-f','s16le','pipe:1'], { input: full.buffer, timeout: 10000, maxBuffer: 4194304 });
  const delta = Math.abs(pcm.length / 32 - s.duration * 1000);
  check(delta < 100 && pcm.some(x => x), 'duration or silent');
  stats.maxDurationErrorMs = Math.max(stats.maxDurationErrorMs, Math.round(delta));
  stats.decoded++;
}

async function runConcurrent({ groups, storage, request, play, readers, denied }) {
  let active = 0, peak = 0, starts = 0;
  const saturated = Promise.withResolvers();
  let bursting = false;
  const original = storage.withSource.bind(storage);
  storage.withSource = async (...args) => {
    starts++;
    peak = Math.max(peak, ++active);
    if (bursting && active === 2) saturated.resolve();
    try { return await original(...args); } finally { active--; }
  };
  const sign = async (s, i) => {
    const grant = (await request(play(s), 201, 'POST', readers[i % 2])).data();
    const url = new URL(grant.url);
    check(url.origin === 'https://pilot.invalid' && url.pathname === '/media/' + s.audioId, 'wrong grant');
    return url.pathname + url.search;
  };
  // One batch per chapter offset. Each chapter contributes its beginning and end
  // at width 2 and four interior samples at width 4. Reserve late, slow inputs for overload.
  const byWidth = {};
  const longest = groups[chapterIds.indexOf('ep156-pb')];
  const shared = longest.at(-2), burst = longest.slice(-19, -3);
  const used = new Set([shared.audioId, ...burst.map(s => s.audioId)]);
  for (const width of [2, 4]) {
    const offset = cold.length;
    for (let batch = 0; batch < groups.length; batch++) {
      step = 'concurrent width ' + width + ' batch ' + batch;
      const samples = (width === 2 ? [0, 5] : [1, 2, 3, 4]).map((p, i) => {
        const group = groups[(batch + i) % groups.length];
        return group[Math.floor((group.length - 1) * p / 5)];
      });
      samples.forEach(s => used.add(s.audioId));
      const before = starts;
      const clips = await Promise.all(samples.map(async (s, i) => {
        const start = performance.now();
        const path = await sign(s, i);
        const full = await request(path, 200);
        cold.push(performance.now() - start);
        return { s, path, full };
      }));
      await Promise.all(clips.map(async ({ path, full }) => {
        const start = performance.now();
        const repeat = await request(path, 200);
        warm.push(performance.now() - start);
        check(repeat.buffer.equals(full.buffer), 'cache mismatch');
        stats.cached++;
      }));
      check(starts - before === width && active === 0, 'unexpected renderer starts');
      // Decode only after requests have settled. The verifier shares the API event loop.
      for (const { s, full } of clips) decode(s, full);
    }
    const attempts = groups.length * width;
    byWidth[width] = { attempts, successRate: (cold.length - offset) / attempts,
      grantAndColdGetMs: metric(cold.slice(offset)), repeatGetMs: metric(warm.slice(offset)) };
  }
  check(used.size === 59, 'sample overlap');
  step = 'concurrent shared clip';
  const links = await Promise.all([sign(shared, 0), sign(shared, 1)]);
  const before = starts;
  const mix = await Promise.all(Array.from({length:16}, (_, i) => {
    const range = i % 4 === 3;
    return request(links[i % 2], range ? 206 : 200, i % 4 === 2 ? 'HEAD' : 'GET', null, range ? '15-35' : null);
  }));
  const full = mix[0];
  const sharedStarts = starts - before;
  check(sharedStarts === 1, 'same clip rendered more than once');
  for (const [i, r] of mix.entries()) {
    if (i % 4 === 2) check(!r.buffer.length && +r.headers.get('content-length') === full.buffer.length, 'shared HEAD');
    else if (i % 4 === 3) {
      check(r.buffer.equals(full.buffer.subarray(15, 36)) &&
        r.headers.get('content-range') === 'bytes 15-35/' + full.buffer.length, 'shared range');
      stats.ranges++;
    } else check(r.buffer.equals(full.buffer), 'shared response differs');
  }
  decode(shared, full);

  step = 'concurrent burst';
  const signed = await Promise.all(burst.map(sign));
  bursting = true;
  const load = Promise.all(signed.map(path => request(path, [200, 503])));
  const probes = Promise.race([saturated.promise, load]).then(async () => {
    check(active === 2, 'did not reach concurrent renders');
    const start = performance.now();
    const [hit] = await Promise.all([
      request(links[0], 200), request('/v1/health/live', 200),
      request('/v1/health/ready', 200, 'GET', process.env.READY_TOKEN),
      request(links[0].split('?')[0], 403), request(play(shared), 403, 'POST', denied),
    ]);
    check(hit.buffer.equals(full.buffer), 'hot clip unavailable');
    return Number((performance.now() - start).toFixed(2));
  });
  const [responses, probesMs] = await Promise.all([load, probes]);
  bursting = false;
  const rejected = [];
  for (const [i, r] of responses.entries()) {
    if (r.status === 503) {
      check(r.headers.get('retry-after') === '1' && JSON.parse(r.buffer.toString()).error.code === 'SERVICE_UNAVAILABLE', 'missing retry hint');
      rejected.push(i);
    } else decode(burst[i], r);
  }
  check(rejected.length > 0 && rejected.length < burst.length, 'expected bounded overload');
  step = 'concurrent recovery';
  await sleep(1000);
  let recovered = 0;
  for (const i of rejected) {
    decode(burst[i], await request(signed[i], 200));
    recovered++;
  }
  check(starts === used.size && peak === 2 && active === 0, 'concurrency invariant');
  stats.concurrent = { byWidth, starts, peak, sharedRequests: mix.length, sharedStarts, probesMs,
    burst: { attempts: burst.length, immediate: burst.length - rejected.length, rejected: rejected.length, recovered } };
}

async function run() {
  check(['sample', 'all', 'concurrent'].includes(mode), 'invalid mode');
  check(process.cwd() === '/app' && process.env.NODE_ENV === 'staging' &&
    !process.env.DATABASE_URL && !process.env.S3_BUCKET && !process.env.MEDIA_SIGNING_SECRET &&
    !process.env.WECHAT_APP_SECRET && !process.env.NEW_USER_BOOK_ID &&
    Object.values(networkInterfaces()).flat().every(addr => addr.internal) &&
    /^[a-f0-9]{64}$/.test(process.env.EP4_PASSWORD || ''), 'isolation');
  const meta = JSON.parse(await readFile(directory + '/book.json', 'utf8'));
  check(meta.book.id === book && meta.buildId === build &&
    meta.chapters.map(c => c.id).join() === chapterIds.join(), 'wrong pilot package');
  const ownerUrl = 'postgresql://ep4_owner:' + process.env.EP4_PASSWORD + '@127.0.0.1:5432/ep4_pilot';
  delete process.env.EP4_PASSWORD;
  const password = secret();
  const runtimeUrl = 'postgresql://ep4_runtime:' + password + '@127.0.0.1:5432/ep4_pilot';
  Object.assign(process.env, { DATABASE_URL: runtimeUrl, MEDIA_ROOT: root, REQUEST_LOG: '0',
    WECHAT_APP_ID: 'isolated-pilot', WECHAT_APP_SECRET: secret(), READY_TOKEN: secret(),
    MEDIA_SIGNING_SECRET: secret(), PUBLIC_BASE_URL: 'https://pilot.invalid' });
  const { Database } = await load('db');
  const { Storage } = await load('storage');
  const { createApp } = await load('app');
  const { ImportService } = await load('importer');
  step = 'fresh postgres';
  const owner = new Database(ownerUrl);
  try {
    const { rows: [info] } = await owner.query(`SELECT current_database() AS name, current_user AS role,
      current_setting('server_version') AS version, to_regclass('public.books') AS books`);
    check(info.name === 'ep4_pilot' && info.role === 'ep4_owner' && info.books === null, 'wrong database');
    stats.postgres = info.version;
    step = 'migration';
    await owner.migrate();
    await owner.migrate();
    await owner.query("CREATE ROLE ep4_runtime LOGIN PASSWORD '" + password + "'");
    await owner.query('GRANT USAGE ON SCHEMA public TO ep4_runtime');
    await owner.query('GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO ep4_runtime');
    await owner.query('GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO ep4_runtime');
  } finally { await owner.close(); }
  const db = new Database(runtimeUrl);
  const storage = new Storage(root);
  let api;
  try {
    step = 'runtime role';
    const { rows: [rights] } = await db.query("SELECT has_schema_privilege('public','CREATE') AS ddl");
    check(!rights.ddl, 'excess permissions');
    const ops = new ImportService(db, storage);
    step = 'import';
    const result = await ops.import(directory, 'private', 'isolated-pilot');
    check(result.bookId === book && result.buildId === build && !result.reused, 'wrong build');
    step = 'publish';
    await ops.publish(book, build, null, 'isolated-pilot');
    const { rows: [counts] } = await db.query(`SELECT
      (SELECT count(*) FROM audio_sources)::int AS sources,
      (SELECT sum(bytes) FROM audio_sources)::int AS bytes,
      (SELECT count(*) FROM audio_segments)::int AS segments,
      (SELECT count(*) FROM audio_assets)::int AS assets,
      (SELECT count(*) FROM sentences)::int AS sentences`);
    check(counts.sources === 7 && counts.bytes === 21993584 && counts.segments === 635 &&
      counts.assets === 0 && counts.sentences === 789, 'wrong counts');
    stats.database = counts;
    step = 'loopback';
    api = await createApp(db, storage, false);
    const reader = await api.services.auth.session('pilot', 'reader');
    const other = await api.services.auth.session('pilot', 'no-access');
    await db.query('INSERT INTO book_access(user_id,book_id) VALUES($1,$2)', [reader.user.id, book]);
    await api.app.listen(0, '127.0.0.1');
    const origin = await api.app.getUrl();
    check(new URL(origin).hostname === '127.0.0.1', 'loopback');
    async function request(path, code, method = 'GET', token, range) {
      const headers = {};
      if (token) headers.Authorization = 'Bearer ' + token;
      if (range) headers.Range = 'bytes=' + range;
      const res = await fetch(origin + path, { method, headers, redirect: 'error', signal: AbortSignal.timeout(15000) });
      const buffer = Buffer.from(await res.arrayBuffer());
      check(Array.isArray(code) ? code.includes(res.status) : code === res.status, 'expected ' + code + ', got ' + res.status);
      return { status: res.status, buffer, headers: res.headers, data: () => JSON.parse(buffer.toString()).data };
    }
    await request('/v1/health/live', 200);
    await request('/v1/health/ready', 403);
    await request('/v1/health/ready', 200, 'GET', process.env.READY_TOKEN);
    const base = '/v1/books/' + book + '/builds/' + build;
    const play = s => base + '/sentences/' + s.id + '/playback';
    const token = reader.accessToken;
    // Eight media requests per sample. Stay below 1,800 per minute even with a fast CPU.
    const minimumIntervalMs = 300;
    let lastStart = -Infinity;
    const groups = [];
    for (const id of chapterIds) {
      step = id + ' metadata';
      const path = base + '/chapters/' + id;
      const chapter = (await request(path, 200, 'GET', token)).data();
      const available = chapter.sentences.filter(s => s.audioId);
      const blocked = chapter.sentences.filter(s => !s.audioId);
      const manifest = meta.chapters.find(c => c.id === id);
      check(!('sentenceSource' in chapter) && !chapter.chapterAudio.audioId &&
        chapter.sentences.every(s => !('sourceTiming' in s)) &&
        available.length === manifest.playableCount && chapter.sentences.length === manifest.sentenceCount, 'metadata');
      stats.chapters++;
      stats.playable += available.length;
      stats.disabled += blocked.length;
      step = id + ' authorization';
      await request(play(available[0]), 401, 'POST');
      await request(play(available[0]), 403, 'POST', other.accessToken);
      await request(path + '/playback', 422, 'POST', token);
      stats.fullTrackDenied++;
      for (const s of blocked) {
        await request(play(s), 422, 'POST', token);
        stats.denied++;
      }
      if (concurrent) {
        groups.push(available);
        continue;
      }
      const selected = all ? available : [0, 1, 2, 3, 4].map(k => available[Math.floor((available.length - 1) * k / 4)]);
      for (const [k, s] of selected.entries()) {
        if (all) {
          while (performance.now() - lastStart < minimumIntervalMs) {
            await sleep(Math.ceil(minimumIntervalMs - (performance.now() - lastStart)));
          }
          lastStart = performance.now();
        }
        step = id + ' sample ' + k + ' cold';
        const start = performance.now();
        const grant = (await request(play(s), 201, 'POST', token)).data();
        const url = new URL(grant.url);
        check(url.origin === 'https://pilot.invalid' && url.pathname === '/media/' + s.audioId, 'wrong grant');
        const media = url.pathname + url.search;
        const full = await request(media, 200);
        cold.push(performance.now() - start);
        const length = full.buffer.length;
        const again = performance.now();
        const repeat = await request(media, 200);
        warm.push(performance.now() - again);
        check(repeat.buffer.equals(full.buffer), 'repeat mismatch');
        stats.cached++;
        step = id + ' sample ' + k + ' ranges';
        const head = await request(media, 200, 'HEAD');
        check(!head.buffer.length && +head.headers.get('content-length') === length, 'HEAD');
        const part = await request(media, 206, 'GET', null, '15-35');
        const tail = await request(media, 206, 'GET', null, '-19');
        check(part.buffer.equals(full.buffer.subarray(15, 36)) &&
          part.headers.get('content-range') === 'bytes 15-35/' + length &&
          tail.buffer.equals(full.buffer.subarray(-19)), 'wrong range');
        await request(media, 416, 'GET', null, length + '-');
        await request(url.pathname, 403);
        await request(media + 'x', 403);
        stats.ranges += 2;
        step = id + ' sample ' + k + ' decode';
        decode(s, full);
      }
      if (all) console.error(JSON.stringify({ chaptersChecked: stats.chapters, decoded: stats.decoded }));
    }
    if (concurrent) {
      step = 'concurrent accounts';
      const second = await api.services.auth.session('pilot', 'second-reader');
      await db.query('INSERT INTO book_access(user_id,book_id) VALUES($1,$2)', [second.user.id, book]);
      await runConcurrent({ groups, storage, request, play, readers: [token, second.accessToken], denied: other.accessToken });
    }
    step = 'storage';
    const files = (await readdir(root, {recursive:true, withFileTypes:true})).filter(f => !f.isDirectory());
    stats.storedFiles = files.length;
    check(files.length === 7 && files.every(f => f.isFile() && f.name.endsWith('.mp3')) &&
      stats.decoded === (concurrent ? 59 : all ? 635 : 35) && stats.denied === 154 && stats.playable === 635, 'unexpected totals');
    stats.grantAndColdGetMs = metric(cold);
    stats.repeatGetMs = metric(warm);
  } finally {
    if (api) await api.app.close();
    await db.close();
  }
}
run().then(() => console.log(JSON.stringify({ ok:true, ...stats }))).catch(error => {
  // Do not log media URLs, content, database queries, secrets or private paths.
  const status = /^expected [\d,]+, got \d+$/.test(error.message) ? error.message : undefined;
  console.error(JSON.stringify({ ok:false, step, type:error.name, status,
    code:/^[A-Z0-9_]{2,25}$/.test(error.code) ? error.code : undefined }));
  process.exitCode = 1;
});
