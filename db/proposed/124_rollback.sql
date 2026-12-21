-- rollback of 124_file_backfill.sql: the copy register only. The R2 copies stay as verified, never-linked file records
-- (file_objects is 091's); no business row or file record is touched. Rows the approved switch already linked keep
-- their link (their file id is in the row itself, not here).
DROP INDEX IF EXISTS file_backfill_unverified;
DROP TABLE IF EXISTS file_backfill;
