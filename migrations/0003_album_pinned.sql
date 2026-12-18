-- Pinned albums are listed before all others on w4trc.org/gallery/, newest first.
ALTER TABLE albums ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0;
