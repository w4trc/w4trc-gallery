-- The file name a photo had when an admin added it with "Add photos".
-- Photos approved from /submit get theirs from uploads.original_name.
ALTER TABLE photos ADD COLUMN original_name TEXT NOT NULL DEFAULT '';
