// Admin routes under /admin/api/. Every one needs the club Google login
// (checked in index.js before these run).

import { removeSubmission } from "./cleanup.js";
import { copyPhotoFiles, deletePhotoFiles, filesNotCopied, previewResponse, publishPhoto } from "./images.js";
import {
  HttpError,
  clean,
  isDate,
  isSlug,
  json,
  randomToken,
  readJson,
  readPhoto,
  slugify,
  UPLOAD_WINDOW_MINUTES,
} from "./lib.js";

// ---- Submissions ----------------------------------------------------------

/**
 * GET /admin/api/submissions: waiting for review, with their uploads.
 * ?view=finished: fully reviewed, plus uploads that were never completed.
 */
export async function listSubmissions(request, env) {
  const finished = new URL(request.url).searchParams.get("view") === "finished";
  const { results: subs } = await env.DB.prepare(
    `SELECT id, name, callsign, email, event, event_date, notes, expected_files, status, created_at
     FROM submissions
     WHERE ${finished ? `status = 'done' OR (status = 'uploading' AND created_at < datetime('now', '-${UPLOAD_WINDOW_MINUTES} minutes'))` : "status = 'pending'"}
     ORDER BY created_at DESC, id DESC LIMIT 200`
  ).all();
  if (!subs.length) return json([]);

  // The ids go in as one JSON value: D1 allows only 100 bound values per query.
  const { results: uploads } = await env.DB.prepare(
    `SELECT id, submission_id, original_name, size, status FROM uploads
     WHERE submission_id IN (SELECT value FROM json_each(?)) ORDER BY id`
  )
    .bind(JSON.stringify(subs.map((s) => s.id)))
    .all();
  const bySub = Map.groupBy(uploads, (u) => u.submission_id);
  return json(subs.map((s) => ({ ...s, uploads: bySub.get(s.id) ?? [] })));
}

async function getUpload(env, id) {
  const upload = await env.DB.prepare("SELECT * FROM uploads WHERE id = ?").bind(id).first();
  if (!upload) throw new HttpError(404, "Photo not found");
  return upload;
}

async function readOriginal(env, upload) {
  const obj = await env.INBOX.get(upload.inbox_key);
  if (!obj) throw new HttpError(404, "The original file is missing.");
  return obj.arrayBuffer();
}

/** GET /admin/api/uploads/:id/preview */
export async function previewUpload(env, id) {
  return previewResponse(env, await readOriginal(env, await getUpload(env, id)));
}

/** Marks a submission done once none of its uploads are pending. */
async function settleSubmission(env, submissionId) {
  await env.DB.prepare(
    `UPDATE submissions SET status = 'done', finished_at = datetime('now')
     WHERE id = ?1 AND status = 'pending'
       AND NOT EXISTS (SELECT 1 FROM uploads WHERE submission_id = ?1 AND status = 'pending')`
  )
    .bind(submissionId)
    .run();
}

/**
 * POST /admin/api/uploads/:id/approve  { album }
 * Makes the gallery sizes, adds the photo to the album, and marks the upload
 * approved. The admin page calls this once per photo.
 */
export async function approveUpload(request, env, id) {
  const { album } = await readJson(request);
  const upload = await getUpload(env, id);
  if (upload.status === "approved") throw new HttpError(409, "This photo is already in the gallery.");
  const exists = await env.DB.prepare("SELECT 1 FROM albums WHERE slug = ?").bind(String(album ?? "")).first();
  if (!exists) throw new HttpError(400, "Choose an album first.");

  // Unique within the album because the upload id is in it.
  const file = `${slugify(upload.original_name.replace(/\.[^.]*$/, ""), 40) || "photo"}-${upload.id}`;
  const { width, height } = await publishPhoto(env, await readOriginal(env, upload), album, file);

  // One transaction, and only while the upload isn't approved yet, so two
  // officers can't both add the same photo.
  const [{ results }] = await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO photos (album_slug, file, width, height, sort, upload_id)
       SELECT ?1, ?2, ?3, ?4, (SELECT COALESCE(MAX(sort), 0) + 1 FROM photos WHERE album_slug = ?1), ?5
       WHERE EXISTS (SELECT 1 FROM uploads WHERE id = ?5 AND status != 'approved')
       RETURNING id, file, width, height`
    ).bind(album, file, width, height, id),
    env.DB.prepare("UPDATE uploads SET status = 'approved' WHERE id = ?").bind(id),
  ]);
  if (!results.length) {
    // Same album means same files, which now belong to the other approval.
    const taken = await env.DB.prepare("SELECT 1 FROM photos WHERE album_slug = ? AND file = ?").bind(album, file).first();
    if (!taken) await deletePhotoFiles(env, album, [file]);
    throw new HttpError(409, "This photo is already in the gallery.");
  }
  await settleSubmission(env, upload.submission_id);
  return json(results[0]);
}

/** PATCH /admin/api/uploads/:id  { status: "rejected" | "pending" } */
export async function updateUpload(request, env, id) {
  const { status } = await readJson(request);
  if (!["rejected", "pending"].includes(status)) throw new HttpError(400, "Invalid status");
  const upload = await getUpload(env, id);
  if (upload.status === "approved") throw new HttpError(409, "Delete the photo from its album instead.");
  await env.DB.prepare("UPDATE uploads SET status = ? WHERE id = ?").bind(status, id).run();
  if (status === "pending")
    await env.DB.prepare("UPDATE submissions SET status = 'pending', finished_at = NULL WHERE id = ? AND status = 'done'")
      .bind(upload.submission_id)
      .run();
  else await settleSubmission(env, upload.submission_id);
  return json({ ok: true });
}

/** DELETE /admin/api/submissions/:id: removes the originals. Approved photos stay in their albums. */
export async function deleteSubmission(env, id) {
  await removeSubmission(env, id);
  return json({ ok: true });
}

// ---- Albums and photos ----------------------------------------------------

/** GET /admin/api/albums: every album, published or not, with its photos */
export async function listAlbums(env) {
  const [{ results: albums }, { results: photos }] = await env.DB.batch([
    env.DB.prepare("SELECT * FROM albums ORDER BY pinned DESC, date DESC, slug"),
    // original_name: the name the file had when it was added or submitted, if known.
    env.DB.prepare(
      `SELECT p.id, p.album_slug, p.file, p.width, p.height, p.alt, p.caption, p.sort,
              COALESCE(NULLIF(p.original_name, ''), u.original_name) AS original_name
       FROM photos p LEFT JOIN uploads u ON u.id = p.upload_id ORDER BY p.sort, p.id`
    ),
  ]);
  const byAlbum = Map.groupBy(photos, (p) => p.album_slug);
  return json({ photosUrl: env.PHOTOS_URL, albums: albums.map((a) => ({ ...a, photos: byAlbum.get(a.slug) ?? [] })) });
}

function albumFields(body, { partial }) {
  const out = {};
  if (!partial || "title" in body) {
    out.title = clean(body.title, 150);
    if (!out.title) throw new HttpError(400, "The album needs a title.");
  }
  if (!partial || "date" in body) {
    out.date = clean(body.date, 10);
    if (!isDate(out.date)) throw new HttpError(400, "The album needs a date (YYYY-MM-DD).");
  }
  if ("description" in body) out.description = clean(body.description, 2000);
  if ("published" in body) out.published = body.published ? 1 : 0;
  if ("pinned" in body) out.pinned = body.pinned ? 1 : 0;
  if ("cover_photo_id" in body) out.cover_photo_id = Number.isInteger(body.cover_photo_id) ? body.cover_photo_id : null;
  return out;
}

/** POST /admin/api/albums  { title, date, description?, slug? } */
export async function createAlbum(request, env) {
  const body = await readJson(request);
  const fields = albumFields(body, { partial: false });
  const slug = body.slug ? clean(body.slug, 60) : slugify(fields.title);
  if (!isSlug(slug)) throw new HttpError(400, "The web address can only use lowercase letters, numbers and hyphens.");
  if (await env.DB.prepare("SELECT 1 FROM albums WHERE slug = ?").bind(slug).first())
    throw new HttpError(409, `There is already an album at /gallery/${slug}/.`);

  await env.DB.prepare("INSERT INTO albums (slug, title, date, description) VALUES (?, ?, ?, ?)")
    .bind(slug, fields.title, fields.date, fields.description ?? "")
    .run();
  return json({ slug });
}

/** PATCH /admin/api/albums/:slug  { title?, date?, description?, published?, pinned?, cover_photo_id? } */
export async function updateAlbum(request, env, slug) {
  const fields = albumFields(await readJson(request), { partial: true });
  const cols = Object.keys(fields);
  if (!cols.length) return json({ ok: true });
  const { meta } = await env.DB.prepare(`UPDATE albums SET ${cols.map((c) => `${c} = ?`).join(", ")} WHERE slug = ?`)
    .bind(...Object.values(fields), slug)
    .run();
  if (!meta.changes) throw new HttpError(404, "Album not found");
  return json({ ok: true });
}

// Renaming an album moves its files, because image addresses contain the
// slug. The admin page copies the files one photo per request (copyForRename),
// then finishRename switches the database over and deletes the old files.
// Until then the site still uses the old slug, so nothing breaks halfway.

/** Checks a new slug for :slug and returns it. */
async function renameTarget(env, slug, body) {
  const to = clean(body.to, 60);
  if (!isSlug(to)) throw new HttpError(400, "The web address can only use lowercase letters, numbers and hyphens.");
  if (to === slug) throw new HttpError(400, "That is already the album's web address.");
  if (!(await env.DB.prepare("SELECT 1 FROM albums WHERE slug = ?").bind(slug).first()))
    throw new HttpError(404, "Album not found");
  if (await env.DB.prepare("SELECT 1 FROM albums WHERE slug = ?").bind(to).first())
    throw new HttpError(409, `There is already an album at /gallery/${to}/.`);
  return to;
}

/** POST /admin/api/albums/:slug/rename/photos/:id  { to } */
export async function copyForRename(request, env, slug, id) {
  const to = await renameTarget(env, slug, await readJson(request));
  const photo = await env.DB.prepare("SELECT file FROM photos WHERE id = ? AND album_slug = ?").bind(id, slug).first();
  if (!photo) throw new HttpError(404, "Photo not found");
  await copyPhotoFiles(env, slug, to, photo.file);
  return json({ ok: true });
}

/**
 * POST /admin/api/albums/:slug/rename  { to }: call after the photos are copied.
 * Photos added since the page loaded aren't copied yet: their ids come back as
 * { missing: [...] } and nothing changes until they are.
 */
export async function finishRename(request, env, slug) {
  const to = await renameTarget(env, slug, await readJson(request));
  const { results } = await env.DB.prepare("SELECT id, file FROM photos WHERE album_slug = ?").bind(slug).all();
  const files = results.map((r) => r.file);
  const missing = new Set(await filesNotCopied(env, slug, to, files));
  if (missing.size) return json({ missing: results.filter((r) => missing.has(r.file)).map((r) => r.id) });

  // One transaction; the new album row has to exist before photos point at it.
  // Only the photos checked above move. If another was added in between, the
  // old album row can't be deleted and everything is rolled back.
  try {
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO albums (slug, title, date, description, cover_photo_id, published, pinned, created_at)
         SELECT ?, title, date, description, cover_photo_id, published, pinned, created_at FROM albums WHERE slug = ?`
      ).bind(to, slug),
      env.DB.prepare("UPDATE photos SET album_slug = ? WHERE album_slug = ? AND id IN (SELECT value FROM json_each(?))").bind(
        to,
        slug,
        JSON.stringify(results.map((r) => r.id))
      ),
      env.DB.prepare("DELETE FROM albums WHERE slug = ?").bind(slug),
    ]);
  } catch (err) {
    if (/FOREIGN KEY/i.test(err.message))
      throw new HttpError(409, "A photo was added to the album during the move, so nothing was moved. Please try again.");
    throw err;
  }
  await deletePhotoFiles(env, slug, files);
  return json({ slug: to });
}

// A photo deleted from an album leaves its submitted original marked rejected,
// so it doesn't come back for review by itself but can still be put back.
const REJECT_ORIGINALS = "UPDATE uploads SET status = 'rejected' WHERE id IN (SELECT upload_id FROM photos WHERE";

/** DELETE /admin/api/albums/:slug: deletes the album and all its photos */
export async function deleteAlbum(env, slug) {
  const { results } = await env.DB.prepare("SELECT file FROM photos WHERE album_slug = ?").bind(slug).all();
  const cachePurged = await deletePhotoFiles(env, slug, results.map((r) => r.file));
  await env.DB.batch([
    env.DB.prepare(`${REJECT_ORIGINALS} album_slug = ?)`).bind(slug),
    env.DB.prepare("DELETE FROM photos WHERE album_slug = ?").bind(slug),
    env.DB.prepare("DELETE FROM albums WHERE slug = ?").bind(slug),
  ]);
  return json({ ok: true, cachePurged });
}

/**
 * PUT /admin/api/albums/:slug/order  { ids: [3, 1, 2] }
 * Saves the order of the whole album at once. Photos not listed (just added by
 * someone else) go last.
 */
export async function orderPhotos(request, env, slug) {
  const { ids } = await readJson(request);
  if (!Array.isArray(ids) || !ids.every(Number.isInteger)) throw new HttpError(400, "Invalid photo order");
  const list = JSON.stringify(ids);
  await env.DB.prepare(
    `UPDATE photos SET sort = COALESCE((SELECT key + 1 FROM json_each(?1) WHERE value = photos.id), ?2 + sort)
     WHERE album_slug = ?3`
  )
    .bind(list, ids.length, slug)
    .run();
  return json({ ok: true });
}

/**
 * POST /admin/api/albums/:slug/photos?name=photo.jpg (body: one image)
 * An admin adding a photo straight to an album, skipping /submit and review.
 * The original is not kept; only the gallery sizes are stored.
 */
export async function addPhoto(request, env, slug) {
  const exists = await env.DB.prepare("SELECT 1 FROM albums WHERE slug = ?").bind(slug).first();
  if (!exists) throw new HttpError(404, "Album not found");

  const { bytes } = await readPhoto(request);
  const name = clean(new URL(request.url).searchParams.get("name") || "photo", 200);
  const file = `${slugify(name.replace(/\.[^.]*$/, ""), 40) || "photo"}-${randomToken().slice(0, 8)}`;
  const { width, height } = await publishPhoto(env, bytes, slug, file);

  const photo = await env.DB.prepare(
    `INSERT INTO photos (album_slug, file, width, height, sort, original_name)
     VALUES (?1, ?2, ?3, ?4, (SELECT COALESCE(MAX(sort), 0) + 1 FROM photos WHERE album_slug = ?1), ?5)
     RETURNING id, file, width, height`
  )
    .bind(slug, file, width, height, name)
    .first();
  return json(photo);
}

/** PATCH /admin/api/photos/:id  { alt?, caption? } */
export async function updatePhoto(request, env, id) {
  const body = await readJson(request);
  const fields = {};
  if ("alt" in body) fields.alt = clean(body.alt, 300);
  if ("caption" in body) fields.caption = clean(body.caption, 500);
  const cols = Object.keys(fields);
  if (!cols.length) return json({ ok: true });
  const { meta } = await env.DB.prepare(`UPDATE photos SET ${cols.map((c) => `${c} = ?`).join(", ")} WHERE id = ?`)
    .bind(...Object.values(fields), id)
    .run();
  if (!meta.changes) throw new HttpError(404, "Photo not found");
  return json({ ok: true });
}

/** DELETE /admin/api/photos/:id */
export async function deletePhoto(env, id) {
  const photo = await env.DB.prepare("SELECT album_slug, file FROM photos WHERE id = ?").bind(id).first();
  if (!photo) throw new HttpError(404, "Photo not found");
  const cachePurged = await deletePhotoFiles(env, photo.album_slug, [photo.file]);
  await env.DB.batch([
    env.DB.prepare(`${REJECT_ORIGINALS} id = ?)`).bind(id),
    env.DB.prepare("UPDATE albums SET cover_photo_id = NULL WHERE cover_photo_id = ?").bind(id),
    env.DB.prepare("DELETE FROM photos WHERE id = ?").bind(id),
  ]);
  return json({ ok: true, cachePurged });
}

/** POST /admin/api/rebuild: asks w4trc.org to rebuild so changes go live */
export async function rebuildSite(env) {
  if (!env.DEPLOY_HOOK_URL)
    return json({ ok: false, message: "No rebuild hook is set up, so changes appear with the next daily rebuild." });
  const res = await fetch(env.DEPLOY_HOOK_URL, { method: "POST" });
  if (!res.ok) throw new HttpError(502, `The rebuild hook returned HTTP ${res.status}.`);
  return json({ ok: true, message: "Rebuild started. Changes will be live on w4trc.org in a few minutes." });
}
