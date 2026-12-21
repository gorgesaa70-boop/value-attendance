-- 124 — moving the files still stored INSIDE PostgreSQL to R2 (the backfill of 091). PROPOSED: not applied anywhere;
-- runs on the single database (before the 4-database split) only with the owner's approval. Additive only: one table.
--
-- 091 keeps a row's bytes in exactly one place (CHECK num_nonnulls(<bytes>, <bytes>_file_id) <= 1, = 1 on some tables).
-- So the backfill NEVER touches the business row: it writes the bytes to R2 through the normal path (file_objects:
-- pending → stored → verified by HEAD size + SHA-256), and records here which row the copy belongs to and the SHA-256
-- of the row's bytes at copy time. Verification downloads the object again and compares it with the row's CURRENT
-- bytes. Linking the row to its R2 copy (which clears the Postgres bytes) is a separate step, run only after a clean
-- verification and the owner's approval — until then the original stays exactly where it is.
--
-- Rollback: DROP TABLE file_backfill; (the R2 copies stay as verified, never-linked file records; nothing is lost).
-- PostgreSQL 16 and 18. Safe to re-run.

CREATE TABLE IF NOT EXISTS file_backfill (
  table_name     text NOT NULL,
  row_key        jsonb NOT NULL,                       -- the row's primary key, {"col": value, …}
  bytes_column   text NOT NULL,
  file_id        uuid NOT NULL UNIQUE REFERENCES file_objects(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  category       text NOT NULL,
  size_bytes     integer NOT NULL CHECK (size_bytes > 0),
  sha256         text NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),   -- of the row's bytes when copied
  copied_at      timestamptz NOT NULL DEFAULT now(),
  verified_at    timestamptz,                         -- last verification that found R2 = the row's bytes
  verify_result  text CHECK (verify_result IS NULL OR verify_result IN ('match', 'row_changed', 'r2_missing', 'r2_mismatch', 'row_gone', 'row_linked')),
  linked_at      timestamptz,                         -- the approved switch linked the row (its Postgres bytes cleared)
  PRIMARY KEY (table_name, row_key, bytes_column)
);
CREATE INDEX IF NOT EXISTS file_backfill_unverified ON file_backfill (copied_at) WHERE verify_result IS DISTINCT FROM 'match';
COMMENT ON TABLE file_backfill IS 'R2 copies of files still stored in PostgreSQL (124): the business row is untouched until the approved switch.';
