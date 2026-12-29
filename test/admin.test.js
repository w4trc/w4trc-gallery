import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { SignJWT, exportJWK, generateKeyPair } from "jose";
import worker from "../src/index.js";

const TEAM = "team.test";
const AUD = "club-aud";
const SITE = "https://gallery.w4trc.org";
const club = await generateKeyPair("RS256");
const stranger = await generateKeyPair("RS256");
const jwk = { ...(await exportJWK(club.publicKey)), kid: "k1", alg: "RS256", use: "sig" };

globalThis.fetch = async (url) => {
  assert.equal(String(url), `https://${TEAM}/cdn-cgi/access/certs`);
  return Response.json({ keys: [jwk] });
};

const token = ({ aud = AUD, iss = `https://${TEAM}`, exp = "1h", key = club, claims = { email: "officer@w4trc.org" } } = {}) =>
  new SignJWT(claims).setProtectedHeader({ alg: "RS256", kid: "k1" }).setIssuer(iss).setAudience(aud).setIssuedAt().setExpirationTime(exp).sign(key.privateKey);

let queries;
const statement = { bind: () => statement, run: async () => ({ meta: { changes: 1 } }), all: async () => ({ results: [] }), first: async () => null };
const env = {
  ACCESS_TEAM_DOMAIN: TEAM,
  ACCESS_AUD: AUD,
  SITE_URL: "https://w4trc.org",
  DB: {
    prepare(sql) { queries.push(sql); return statement; },
    batch: async (list) => list.map(() => ({ results: [] })),
  },
  INBOX: { list: async () => ({ objects: [], truncated: false }) },
};
beforeEach(() => { queries = []; });

const call = (method, path, { headers = {}, site = SITE, vars = {} } = {}) =>
  worker.fetch(new Request(site + path, { method, headers }), { ...env, ...vars }, { waitUntil() {} });

const adminRoutes = [
  ["GET", "/admin/api/submissions"], ["DELETE", "/admin/api/submissions/1"],
  ["GET", "/admin/api/uploads/1/preview"], ["POST", "/admin/api/uploads/1/approve"], ["PATCH", "/admin/api/uploads/1"],
  ["GET", "/admin/api/albums"], ["POST", "/admin/api/albums"], ["PATCH", "/admin/api/albums/a"], ["DELETE", "/admin/api/albums/a"],
  ["POST", "/admin/api/albums/a/rename"], ["POST", "/admin/api/albums/a/rename/photos/1"], ["POST", "/admin/api/albums/a/photos"], ["PUT", "/admin/api/albums/a/order"],
  ["PATCH", "/admin/api/photos/1"], ["DELETE", "/admin/api/photos/1"], ["POST", "/admin/api/rebuild"],
];
async function assertClosed({ headers, ...options } = {}) {
  queries = [];
  for (const [method, path] of adminRoutes) {
    const res = await call(method, path, { ...options, headers: { Origin: SITE, ...headers } });
    assert.equal(res.status, 403, `${method} ${path}`);
  }
  assert.deepEqual(queries, []);
}
const withToken = async (o) => ({ headers: { "Cf-Access-Jwt-Assertion": await token(o) } });

test("closed without a login, and to the old password", async () => {
  await assertClosed();
  await assertClosed({ headers: { Authorization: "Bearer old-key" }, vars: { ADMIN_KEY: "old-key" } });
});

test("closed to forged, expired and wrong-application tokens", async () => {
  await assertClosed({ headers: { "Cf-Access-Jwt-Assertion": "junk" } });
  await assertClosed(await withToken({ key: stranger }));
  await assertClosed(await withToken({ exp: 1 }));
  await assertClosed(await withToken({ aud: "another-app" }));
  await assertClosed(await withToken({ iss: "https://other.cloudflareaccess.com" }));
  await assertClosed(await withToken({ claims: {} }));
});

test("closed until Access is configured", async () => {
  await assertClosed({ ...(await withToken()), vars: { ACCESS_AUD: "" } });
  await assertClosed({ ...(await withToken()), vars: { ACCESS_TEAM_DOMAIN: "" } });
});

test("open for a signed-in officer", async () => {
  const { headers } = await withToken();
  assert.equal((await call("GET", "/admin/api/albums", { headers })).status, 200);
  assert.equal((await call("DELETE", "/admin/api/submissions/1", { headers: { ...headers, Origin: SITE } })).status, 200);
});

test("changes from other sites are refused", async () => {
  const { headers } = await withToken();
  assert.equal((await call("DELETE", "/admin/api/submissions/1", { headers: { ...headers, Origin: "https://evil.test" } })).status, 403);
  assert.equal((await call("DELETE", "/admin/api/submissions/1", { headers })).status, 403);
  assert.deepEqual(queries, []);
});

test("DEV_ADMIN_EMAIL works on localhost only", async () => {
  const vars = { DEV_ADMIN_EMAIL: "dev@example.com", ACCESS_AUD: "" };
  assert.equal((await call("GET", "/admin/api/albums", { site: "http://localhost:8787", vars })).status, 200);
  await assertClosed({ vars });
});

test("the old admin API is gone and the public gallery needs no login", async () => {
  assert.equal((await call("GET", "/api/admin/albums", await withToken())).status, 404);
  assert.equal((await call("GET", "/api/gallery")).status, 200);
});
