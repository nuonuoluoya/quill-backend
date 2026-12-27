BEGIN;
-- A source recording does not itself grant chapter playback. Only audio_assets
-- can represent an explicitly enabled full chapter.
CREATE TABLE IF NOT EXISTS audio_sources (
  book_id text NOT NULL, build_id text NOT NULL, chapter_id text NOT NULL,
  object_key text NOT NULL UNIQUE, bytes bigint NOT NULL CHECK(bytes>0),
  hash text NOT NULL CHECK(hash ~ '^[a-f0-9]{64}$'),
  duration double precision NOT NULL CHECK(duration>0 AND duration<'Infinity'),
  PRIMARY KEY(book_id,build_id,chapter_id),
  FOREIGN KEY(book_id,build_id,chapter_id) REFERENCES chapters(book_id,build_id,chapter_id)
);
CREATE TABLE IF NOT EXISTS audio_segments (
  audio_id text PRIMARY KEY CHECK(audio_id ~ '^[a-f0-9]{64}$'),
  book_id text NOT NULL, build_id text NOT NULL, chapter_id text NOT NULL, sentence_id text NOT NULL,
  start_seconds double precision NOT NULL CHECK(start_seconds>=0),
  end_seconds double precision NOT NULL CHECK(end_seconds<'Infinity'),
  leading_silence double precision NOT NULL CHECK(leading_silence BETWEEN 0.2 AND 0.5),
  trailing_silence double precision NOT NULL CHECK(trailing_silence BETWEEN 0.2 AND 0.5),
  duration double precision NOT NULL CHECK(duration>0 AND duration<=120),
  CHECK(end_seconds-start_seconds>=0.001-1e-9),
  CHECK(abs(duration-(end_seconds-start_seconds+leading_silence+trailing_silence))<=0.001),
  UNIQUE(book_id,build_id,sentence_id),
  FOREIGN KEY(book_id,build_id,chapter_id) REFERENCES audio_sources(book_id,build_id,chapter_id),
  FOREIGN KEY(book_id,build_id,sentence_id) REFERENCES sentences(book_id,build_id,sentence_id)
);
COMMIT;
