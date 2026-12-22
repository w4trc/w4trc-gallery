// Officer sign-in. Cloudflare Access sits in front of the admin paths, handles the club Google login, and adds
// a signed token to each request it lets through. The token is checked here as well, so the admin data stays
// closed if the Access application is changed, removed or bypassed (for example through a workers.dev address).
// With ACCESS_TEAM_DOMAIN or ACCESS_AUD empty, nobody gets in.

import { createRemoteJWKSet, jwtVerify } from "jose";

// Holds public signing keys only, so it is safe to keep between requests.
const jwksByTeam = new Map();

function jwksFor(team) {
  if (!jwksByTeam.has(team)) {
    jwksByTeam.set(team, createRemoteJWKSet(new URL(`https://${team}/cdn-cgi/access/certs`)));
  }
  return jwksByTeam.get(team);
}

/** The signed-in person's email, or null when the request has no valid Access token. */
export async function accessEmail(request, env) {
  // Local development only: a deployed site is never reached as localhost.
  if (env.DEV_ADMIN_EMAIL && ["localhost", "127.0.0.1"].includes(new URL(request.url).hostname)) {
    return env.DEV_ADMIN_EMAIL;
  }

  const team = env.ACCESS_TEAM_DOMAIN?.trim();
  const audience = env.ACCESS_AUD?.trim();
  const token = request.headers.get("Cf-Access-Jwt-Assertion");
  if (!team || !audience || !token) return null;
  try {
    const { payload } = await jwtVerify(token, jwksFor(team), { issuer: `https://${team}`, audience });
    return typeof payload.email === "string" && payload.email ? payload.email : null;
  } catch (err) {
    console.warn("Access token rejected:", err.message);
    return null;
  }
}

/** True when a change request came from this site. The Access cookie alone doesn't stop other sites sending one. */
export function isSameOrigin(request) {
  return request.headers.get("Origin") === new URL(request.url).origin;
}
