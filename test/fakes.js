// In-memory stand-ins for D1, R2 and Images. D1 runs the real migrations on
// real SQLite, with foreign keys on and D1's limit of 100 bound values.

import { timingSafeEqual } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

// Workers have this, Node doesn't.
crypto.subtle.timingSafeEqual ??= (a, b) => timingSafeEqual(Buffer.from(a), Buffer.from(b));

export function fakeD1() {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON");
  const dir = new URL("../migrations/", import.meta.url);
  for (const f of readdirSync(dir).sort()) db.exec(readFileSync(new URL(f, dir), "utf8"));

  const exec = (sql, args) => {
    if (args.length > 100) throw new Error("D1_ERROR: too many SQL variables");
    const st = db.prepare(sql);
    if (st.columns().length) return { results: st.all(...args), meta: {} };
    return { results: [], meta: { changes: Number(st.run(...args).changes) } };
  };
  const prepare = (sql, args = []) => ({
    bind: (...a) => prepare(sql, a),
    all: async () => exec(sql, args),
    run: async () => exec(sql, args),
    first: async () => exec(sql, args).results[0] ?? null,
    sync: () => exec(sql, args),
  });
  return {
    raw: db,
    prepare: (sql) => prepare(sql),
    async batch(list) {
      db.exec("BEGIN");
      try {
        const out = list.map((s) => s.sync());
        db.exec("COMMIT");
        return out;
      } catch (err) {
        db.exec("ROLLBACK");
        throw err;
      }
    },
  };
}

export function fakeR2() {
  const files = new Map();
  return {
    files,
    put: async (key, body) => void files.set(key, Buffer.from(body)),
    get: async (key) => (files.has(key) ? { arrayBuffer: async () => Uint8Array.from(files.get(key)).buffer } : null),
    delete: async (keys) => [keys].flat().forEach((k) => files.delete(k)),
    list: async ({ prefix }) => ({
      objects: [...files.keys()].filter((k) => k.startsWith(prefix)).map((key) => ({ key })),
      truncated: false,
    }),
  };
}

/** Fails on photos whose bytes contain "broken", as Images does on a damaged file. */
export const fakeImages = {
  input: (stream) => ({
    transform: () => ({
      output: async () => {
        const bytes = await new Response(stream).arrayBuffer();
        if (Buffer.from(bytes).includes("broken")) throw new Error("unsupported image format");
        return { response: () => new Response(bytes) };
      },
    }),
  }),
  info: async () => ({ width: 2048, height: 1365 }),
};

export const jpeg = (text = "photo") => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.from(text)]);
