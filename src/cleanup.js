// Removing submissions and their originals, by hand from the admin page or on
// the daily schedule (see triggers in wrangler.jsonc).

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

/** The daily run: removes old submissions and repeats Discord notices that failed. */
export async function dailyCleanup(env) {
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
