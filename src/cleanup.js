// Removing submissions and their originals, by hand from the admin page or in
// the daily run.
//
// The daily run has no cron trigger: the club's Cloudflare account is on the
// free plan, whose 5 triggers are all used by other Workers. It starts
// when w4trc.org reads /api/gallery for its daily rebuild instead, or when
// someone opens the upload form (/api/config).

import { notifyOfficers } from "./notify.js";

// An upload that was never finished can't be resumed after a few hours.
export const UNFINISHED_KEEP_DAYS = 7;
// Originals of a fully reviewed submission, counted from the last decision.
export const FINISHED_KEEP_DAYS = 90;
// Keeps one run inside the Workers Free plan's 50-subrequest limit.
const PER_RUN = 10;

/** Deletes a submission's originals and rows. Approved photos stay in their albums. */
export async function removeSubmission(env, id) {
  // By folder rather than by row, so files whose row was never written go too.
  const prefix = `submissions/${id}/`;
  let cursor;
  do {
    const page = await env.INBOX.list({ prefix, cursor });
    if (page.objects.length) await env.INBOX.delete(page.objects.map((o) => o.key));
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);

  await env.DB.batch([
    // Gallery photos keep the original file name after the upload row is gone.
    env.DB.prepare(
      `UPDATE photos SET
         original_name = COALESCE(NULLIF(original_name, ''), (SELECT original_name FROM uploads WHERE id = photos.upload_id), ''),
         upload_id = NULL
       WHERE upload_id IN (SELECT id FROM uploads WHERE submission_id = ?)`
    ).bind(id),
    env.DB.prepare("DELETE FROM uploads WHERE submission_id = ?").bind(id),
    env.DB.prepare("DELETE FROM submissions WHERE id = ?").bind(id),
  ]);
}

/** Starts the daily run unless one started in the last 20 hours. Never throws. */
export async function cleanupIfDue(env) {
  try {
    // One statement, so two requests at the same moment can't both start it.
    const due = await env.DB.prepare(
      `INSERT INTO job_runs (name, ran_at) VALUES ('cleanup', datetime('now'))
       ON CONFLICT (name) DO UPDATE SET ran_at = excluded.ran_at WHERE ran_at < datetime('now', '-20 hours')
       RETURNING name`
    ).first();
    if (due) await dailyCleanup(env);
  } catch (err) {
    console.error("Daily cleanup failed:", err);
  }
}

/** The daily run: removes old submissions and repeats Discord notices that failed. */
async function dailyCleanup(env) {
  const { results: old } = await env.DB.prepare(
    `SELECT id FROM submissions
     WHERE (status = 'uploading' AND created_at < datetime('now', ?))
        OR (status = 'done' AND finished_at < datetime('now', ?))
     ORDER BY id LIMIT ?`
  )
    .bind(`-${UNFINISHED_KEEP_DAYS} days`, `-${FINISHED_KEEP_DAYS} days`, PER_RUN)
    .all();
  for (const { id } of old) await removeSubmission(env, id);

  const { results: untold } = await env.DB.prepare(
    "SELECT id FROM submissions WHERE status = 'pending' AND notified = 0 ORDER BY id LIMIT 3"
  ).all();
  for (const { id } of untold) await notifyOfficers(env, id);
}
