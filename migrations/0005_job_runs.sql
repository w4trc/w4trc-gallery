-- When a repeating job last started. The Worker checks it on some
-- requests, so a job runs about once a day without a cron trigger (src/cleanup.js).
CREATE TABLE job_runs (
  name TEXT PRIMARY KEY,
  ran_at TEXT NOT NULL
);
