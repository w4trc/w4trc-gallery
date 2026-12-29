-- Position of a file within its submission (1..expected_files). Sending the
-- same photo again after a lost connection lands on the same row.
ALTER TABLE uploads ADD COLUMN seq INTEGER;
CREATE UNIQUE INDEX uploads_submission_seq ON uploads (submission_id, seq);

-- When the last photo of a submission was approved or rejected. Its originals
-- are deleted FINISHED_KEEP_DAYS later (src/cleanup.js).
ALTER TABLE submissions ADD COLUMN finished_at TEXT;
UPDATE submissions SET finished_at = datetime('now') WHERE status = 'done';

-- 0 = officers have not been told on Discord yet.
ALTER TABLE submissions ADD COLUMN notified INTEGER NOT NULL DEFAULT 0;
UPDATE submissions SET notified = 1;
