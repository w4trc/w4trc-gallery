// Turns a submitted original into the two gallery sizes with the Images
// binding. The binding applies EXIF orientation and drops EXIF/GPS metadata.

import { HttpError } from "./lib.js";

const SIZES = {
  t: { width: 640, quality: 72 }, // grid thumbnail
  d: { width: 2048, quality: 80 }, // lightbox / display copy
};

// A day, so a deleted photo also disappears from browsers and caches that a
// purge doesn't reach. After that the ETag makes checking it again cheap.
const PUBLIC_CACHE = "public, max-age=86400";

export const photoKey = (album, size, file) => `albums/${album}/${size}/${file}.webp`;

async function resize(env, bytes, opts) {
  const result = await env.IMAGES.input(new Blob([bytes]).stream())
    .transform({ width: opts.width, fit: "scale-down" })
    .output({ format: "image/webp", quality: opts.quality });
  return result.response().arrayBuffer();
}

/** Makes both sizes of `bytes` and stores them. Returns the display size. */
export async function publishPhoto(env, bytes, album, file) {
  const out = {};
  try {
    for (const [size, opts] of Object.entries(SIZES)) out[size] = await resize(env, bytes, opts);
  } catch (err) {
    console.error(`Resizing ${file} failed:`, err.message);
    throw new HttpError(422, "This photo couldn't be processed. The file may be damaged.");
  }
  for (const size of Object.keys(SIZES)) {
    await env.PHOTOS.put(photoKey(album, size, file), out[size], {
      httpMetadata: { contentType: "image/webp", cacheControl: PUBLIC_CACHE },
    });
  }
  const info = await env.IMAGES.info(new Blob([out.d]).stream());
  return { width: info.width, height: info.height };
}

/** A small preview of a submitted original for the admin page. */
export async function previewResponse(env, bytes) {
  const result = await env.IMAGES.input(new Blob([bytes]).stream())
    .transform({ width: 480, fit: "scale-down" })
    .output({ format: "image/webp", quality: 70 });
  return result.response({ headers: { "Cache-Control": "private, max-age=3600" } });
}

/** Copies a photo's stored sizes to another album's folder. A missing size is skipped. */
export async function copyPhotoFiles(env, fromAlbum, toAlbum, file) {
  for (const size of Object.keys(SIZES)) {
    const obj = await env.PHOTOS.get(photoKey(fromAlbum, size, file));
    if (!obj) continue;
    await env.PHOTOS.put(photoKey(toAlbum, size, file), await obj.arrayBuffer(), {
      httpMetadata: { contentType: "image/webp", cacheControl: PUBLIC_CACHE },
    });
  }
}

/** Every stored key in an album's folder. */
export async function albumKeys(env, album) {
  const keys = new Set();
  let cursor;
  do {
    const page = await env.PHOTOS.list({ prefix: `albums/${album}/`, cursor });
    for (const o of page.objects) keys.add(o.key);
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
  return keys;
}

const keysOf = (album, files) => files.flatMap((file) => Object.keys(SIZES).map((size) => photoKey(album, size, file)));

/** The files that are in `fromAlbum`'s folder but not completely copied to `toAlbum`'s. */
export async function filesNotCopied(env, fromAlbum, toAlbum, files) {
  const [from, to] = await Promise.all([albumKeys(env, fromAlbum), albumKeys(env, toAlbum)]);
  return files.filter((file) =>
    Object.keys(SIZES).some((size) => from.has(photoKey(fromAlbum, size, file)) && !to.has(photoKey(toAlbum, size, file)))
  );
}

/** Deletes the stored sizes of several photos (R2 allows 1,000 keys a call) and clears them from Cloudflare's cache. */
export async function deletePhotoFiles(env, album, files) {
  const keys = keysOf(album, files);
  for (let i = 0; i < keys.length; i += 1000) await env.PHOTOS.delete(keys.slice(i, i + 1000));
  return purgeCache(env, keys);
}

/**
 * Clears deleted photos from Cloudflare's cache; without this they stay
 * viewable until the cached copy expires. Returns false when it isn't set up
 * or fails, which must not stop the delete itself.
 */
async function purgeCache(env, keys) {
  if (!keys.length) return true;
  if (!env.CACHE_PURGE_TOKEN || !env.CACHE_ZONE_ID) return false;
  try {
    // 30 addresses fit in one call on every Cloudflare plan.
    for (let i = 0; i < keys.length; i += 30) {
      const res = await fetch(`https://api.cloudflare.com/client/v4/zones/${env.CACHE_ZONE_ID}/purge_cache`, {
        method: "POST",
        headers: { Authorization: `Bearer ${env.CACHE_PURGE_TOKEN}`, "Content-Type": "application/json" },
        body: JSON.stringify({ files: keys.slice(i, i + 30).map((key) => `${env.PHOTOS_URL}/${key}`) }),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
    }
    return true;
  } catch (err) {
    console.error("Cache purge failed:", err.message);
    return false;
  }
}
