import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import worker from "../src/index.js";
import { fakeD1, fakeImages, fakeR2, jpeg } from "./fakes.js";

const SITE = "http://localhost:8787";
let env, sent, discordOk, waiting;

globalThis.fetch = async (url, init) => {
  url = String(url);
  if (url.includes("siteverify")) return Response.json({ success: true });
  sent.push({ url, body: init?.body && JSON.parse(init.body) });
  return new Response("", { status: url.includes("discord") && !discordOk ? 500 : 200 });
};

beforeEach(() => {
  sent = [];
  waiting = [];
  discordOk = true;
  env = {
    DB: fakeD1(), PHOTOS: fakeR2(), INBOX: fakeR2(), IMAGES: fakeImages,
    DEV_ADMIN_EMAIL: "dev@example.com", TURNSTILE_SECRET_KEY: "x",
    SITE_URL: "https://w4trc.org", PHOTOS_URL: "https://photos.test", GALLERY_URL: "https://gallery.test",
    DISCORD_WEBHOOK_URL: "https://discord.test/hook",
  };
});

async function call(method, path, body) {
  const raw = Buffer.isBuffer(body);
  const res = await worker.fetch(
    new Request(SITE + path, { method, headers: { Origin: SITE }, body: body && !raw ? JSON.stringify(body) : body }),
    env,
    { waitUntil: (p) => waiting.push(p) }
  );
  await Promise.all(waiting);
  return { status: res.status, location: res.headers.get("Location"), body: await res.json().catch(() => null) };
}
const admin = (method, path, body) => call(method, "/admin/api" + path, body);
const rows = (sql, ...args) => env.DB.raw.prepare(sql).all(...args).map((r) => ({ ...r }));

const newAlbum = async (title) => (await admin("POST", "/albums", { title, date: "2026-12-01" })).body.slug;
const addPhoto = async (album, name) => (await admin("POST", `/albums/${album}/photos?name=${name}`, jpeg(name))).body.id;

async function begin(count) {
  const { body } = await call("POST", "/api/submissions", {
    name: "Al", callsign: "", email: "al@example.com", event: "Field Day", file_count: count, consent: true, turnstile: "t",
  });
  return { id: body.id, put: (n, name, data = jpeg(name)) => call("PUT", `/api/submissions/${body.id}/files?token=${body.token}&n=${n}&name=${name}`, data),
    complete: () => call("POST", `/api/submissions/${body.id}/complete?token=${body.token}`) };
}
async function submit(...files) {
  const s = await begin(files.length);
  for (const [i, f] of files.entries()) await s.put(i + 1, ...[f].flat());
  await s.complete();
  return { id: s.id, uploads: rows("SELECT id FROM uploads WHERE submission_id = ? ORDER BY seq", s.id).map((r) => r.id) };
}

test("sending the same photo again after a lost answer doesn't duplicate it", async () => {
  const s = await begin(2);
  await s.put(1, "a.jpg");
  assert.equal((await s.put(1, "a.jpg")).status, 200);
  await s.put(2, "a.jpg");
  assert.deepEqual((await s.complete()).body, { ok: true, count: 2 });
  assert.deepEqual((await s.complete()).body, { ok: true, count: 2 });
  assert.equal(env.INBOX.files.size, 2);
  assert.equal(sent.filter((r) => r.url.includes("discord")).length, 1);
});

test("photos sent at the same time can't exceed the number announced", async () => {
  const s = await begin(2);
  const res = await Promise.all([1, 2, 3, 4, 1, 2].map((n) => s.put(n, "same.jpg")));
  assert.deepEqual(res.map((r) => r.status), [200, 200, 400, 400, 200, 200]);
  assert.equal(rows("SELECT * FROM uploads").length, 2);
});

test("a file that isn't a photo is refused, and nothing is accepted after completing", async () => {
  const s = await begin(2);
  assert.equal((await s.put(1, "x.jpg", Buffer.from("hello"))).status, 415);
  await s.put(1, "a.jpg");
  await s.complete();
  assert.equal((await s.put(2, "b.jpg")).status, 409);
});

test("a damaged photo gets a clear error and stays waiting", async () => {
  const album = await newAlbum("Trip");
  const { uploads } = await submit(["bad.jpg", jpeg("broken")]);
  const res = await admin("POST", `/uploads/${uploads[0]}/approve`, { album });
  assert.equal(res.status, 422);
  assert.match(res.body.error, /couldn't be processed/);
  assert.equal(env.PHOTOS.files.size, 0);
  assert.equal(rows("SELECT status FROM uploads")[0].status, "pending");
});

test("two officers approving the same photo add it once", async () => {
  const [a, b] = [await newAlbum("One"), await newAlbum("Two")];
  const { uploads } = await submit("a.jpg");
  const res = await Promise.all([a, b].map((album) => admin("POST", `/uploads/${uploads[0]}/approve`, { album })));
  assert.deepEqual(res.map((r) => r.status).sort(), [200, 409]);
  assert.equal(rows("SELECT * FROM photos").length, 1);
  assert.equal(env.PHOTOS.files.size, 2);
});

test("moving an album keeps a photo that was added meanwhile", async () => {
  const from = await newAlbum("Old");
  const one = await addPhoto(from, "one.jpg");
  const two = await addPhoto(from, "two.jpg"); // the officer's page doesn't know this one
  await admin("POST", `/albums/${from}/rename/photos/${one}`, { to: "new" });

  assert.deepEqual((await admin("POST", `/albums/${from}/rename`, { to: "new" })).body, { missing: [two] });
  assert.equal(rows("SELECT DISTINCT album_slug FROM photos")[0].album_slug, "old");

  await admin("POST", `/albums/${from}/rename/photos/${two}`, { to: "new" });
  assert.deepEqual((await admin("POST", `/albums/${from}/rename`, { to: "new" })).body, { slug: "new" });
  const keys = [...env.PHOTOS.files.keys()];
  assert.equal(keys.length, 4);
  assert.ok(keys.every((k) => k.startsWith("albums/new/")));
  assert.equal(rows("SELECT * FROM photos WHERE album_slug = 'new'").length, 2);
});

test("a photo added in the last instant of a move cancels it", async () => {
  await newAlbum("Old");
  const one = await addPhoto("old", "one.jpg");
  await admin("POST", `/albums/old/rename/photos/${one}`, { to: "new" });
  const { batch } = env.DB;
  env.DB.batch = async (list) => {
    env.DB.raw.exec("INSERT INTO photos (album_slug, file, width, height) VALUES ('old', 'late', 1, 1)");
    return batch(list);
  };
  assert.equal((await admin("POST", "/albums/old/rename", { to: "new" })).status, 409);
  assert.deepEqual(rows("SELECT slug FROM albums"), [{ slug: "old" }]);
  assert.ok([...env.PHOTOS.files.keys()].some((k) => k.startsWith("albums/old/")));
});

test("a deleted photo is cleared from the cache and can be put back for review", async () => {
  Object.assign(env, { CACHE_PURGE_TOKEN: "secret", CACHE_ZONE_ID: "zone" });
  const album = await newAlbum("Trip");
  const { id, uploads } = await submit("a.jpg");
  const photo = (await admin("POST", `/uploads/${uploads[0]}/approve`, { album })).body;
  assert.deepEqual((await admin("DELETE", `/photos/${photo.id}`)).body, { ok: true, cachePurged: true });
  assert.equal(env.PHOTOS.files.size, 0);
  const purge = sent.find((r) => r.url.includes("purge_cache"));
  assert.deepEqual(purge.body.files, ["t", "d"].map((s) => `https://photos.test/albums/trip/${s}/${photo.file}.webp`));

  assert.deepEqual((await admin("GET", "/submissions")).body, []);
  const [finished] = (await admin("GET", "/submissions?view=finished")).body;
  assert.equal(finished.uploads[0].status, "rejected");
  await admin("PATCH", `/uploads/${uploads[0]}`, { status: "pending" });
  assert.equal((await admin("GET", "/submissions")).body[0].id, id);
  assert.equal((await admin("POST", `/uploads/${uploads[0]}/approve`, { album })).status, 200);
});

test("deleting works without the cache secrets, and says so", async () => {
  const id = await addPhoto(await newAlbum("Trip"), "a.jpg");
  assert.deepEqual((await admin("DELETE", `/photos/${id}`)).body, { ok: true, cachePurged: false });
});

test("the order of an album is saved in one request, with unlisted photos last", async () => {
  const album = await newAlbum("Trip");
  const ids = [];
  for (const n of ["a", "b", "c", "d"]) ids.push(await addPhoto(album, n));
  const [a, b, c, d] = ids;
  await admin("PUT", `/albums/${album}/order`, { ids: [c, a, b] });
  assert.deepEqual((await admin("GET", "/albums")).body.albums[0].photos.map((p) => p.id), [c, a, b, d]);
});

test("more than 100 waiting submissions still load", async () => {
  for (let i = 0; i < 120; i++)
    env.DB.raw.exec("INSERT INTO submissions (name, email, event, expected_files, upload_token, status) VALUES ('A', 'a@b.co', 'E', 1, 't', 'pending')");
  assert.equal((await admin("GET", "/submissions")).body.length, 120);
});

test("deleting a submission removes every original and keeps the gallery photo's name", async () => {
  const album = await newAlbum("Trip");
  const { id, uploads } = await submit("Tower_work.jpg", "b.jpg");
  await admin("POST", `/uploads/${uploads[0]}/approve`, { album });
  env.INBOX.files.set(`submissions/${id}/99-stray.jpg`, jpeg());
  env.INBOX.files.set(`submissions/${id}0/01-other.jpg`, jpeg()); // another submission
  await admin("DELETE", `/submissions/${id}`);
  assert.deepEqual([...env.INBOX.files.keys()], [`submissions/${id}0/01-other.jpg`]);
  assert.deepEqual(rows("SELECT original_name, upload_id FROM photos"), [{ original_name: "Tower_work.jpg", upload_id: null }]);
});

test("the daily run removes only what is old enough", async () => {
  const age = (id, col, days) => env.DB.raw.prepare(`UPDATE submissions SET ${col} = datetime('now', ?) WHERE id = ?`).run(`-${days} days`, id);
  const make = async (finish) => {
    const s = finish ? await submit("a.jpg") : await begin(1);
    if (finish) await admin("PATCH", `/uploads/${s.uploads[0]}`, { status: "rejected" });
    else await s.put(1, "a.jpg");
    return s.id;
  };
  const oldDone = await make(true), newDone = await make(true), oldOpen = await make(false), newOpen = await make(false);
  const waitingLong = (await submit("a.jpg")).id;
  age(oldDone, "finished_at", 91); age(newDone, "finished_at", 89); age(newDone, "created_at", 200);
  age(oldOpen, "created_at", 8); age(newOpen, "created_at", 6); age(waitingLong, "created_at", 400);
  await call("GET", "/api/gallery");
  assert.deepEqual(rows("SELECT id FROM submissions ORDER BY id").map((r) => r.id), [newDone, newOpen, waitingLong]);
  assert.equal(env.INBOX.files.size, 3);
});

test("a failed Discord notice is sent again by the daily run, once", async () => {
  discordOk = false;
  await submit("a.jpg");
  discordOk = true;
  sent = [];
  await call("GET", "/api/gallery");
  await call("GET", "/api/gallery");
  assert.equal(sent.length, 1);
  assert.equal(sent[0].body.embeds[0].url, "https://gallery.test/admin");
});

test("the daily run starts at most once a day, and never breaks the album list", async () => {
  const unfinished = async () => {
    const { id } = await begin(1);
    env.DB.raw.prepare("UPDATE submissions SET created_at = datetime('now', '-8 days') WHERE id = ?").run(id);
  };
  const left = () => rows("SELECT id FROM submissions").length;
  await unfinished();
  await call("GET", "/api/gallery");
  assert.equal(left(), 0);
  await unfinished();
  await call("GET", "/api/gallery");
  assert.equal(left(), 1);
  env.DB.raw.exec("UPDATE job_runs SET ran_at = datetime('now', '-21 hours')");
  await call("GET", "/api/gallery");
  assert.equal(left(), 0);
  env.DB.raw.exec("DROP TABLE job_runs");
  assert.equal((await call("GET", "/api/gallery")).status, 200);
});

test("impossible dates and malformed requests are refused", async () => {
  for (const date of ["2026-13-45", "2026-02-30", "soon"]) assert.equal((await admin("POST", "/albums", { title: "X", date })).status, 400);
  assert.equal((await call("POST", "/api/submissions", "text")).status, 400);
});

test("old links redirect without browsers remembering them", async () => {
  const album = await newAlbum("Trip");
  assert.deepEqual([(await call("GET", `/${album}/`)).status, (await call("GET", `/${album}/`)).location], [302, "https://w4trc.org/gallery/trip/"]);
  await admin("PATCH", `/albums/${album}`, { published: false });
  assert.deepEqual([(await call("GET", `/${album}/`)).status, (await call("GET", `/${album}/`)).location], [302, "https://w4trc.org/gallery/"]);
});
