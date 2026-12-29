// Small helpers shared by the public and admin routes.

import { accessEmail, isSameOrigin } from "./access.js";

export const MAX_FILES = 50;
// The Images binding reads at most 20 MB per image.
export const MAX_FILE_BYTES = 20 * 1024 * 1024;
// An upload session must finish within this long of being started.
export const UPLOAD_WINDOW_MINUTES = 120;

export class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export const json = (body, status = 200, headers = {}) =>
  Response.json(body, { status, headers: { "Cache-Control": "no-store", ...headers } });

export async function readJson(request) {
  const body = await request.json().catch(() => null);
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new HttpError(400, "Invalid JSON");
  return body;
}

export const clean = (v, max) => String(v ?? "").trim().slice(0, max);

/** A real calendar date as YYYY-MM-DD, so not 2026-13-45 or 2026-02-30. */
export function isDate(s) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().startsWith(s);
}

/** The photo type its first bytes say it is, or null. Browsers go by the file name, which can be wrong. */
export function imageType(buffer) {
  const b = new Uint8Array(buffer, 0, Math.min(12, buffer.byteLength));
  const text = (from, to) => String.fromCharCode(...b.slice(from, to));
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "image/jpeg";
  if (b[0] === 0x89 && text(1, 4) === "PNG") return "image/png";
  if (text(0, 4) === "RIFF" && text(8, 12) === "WEBP") return "image/webp";
  return null;
}

/** Reads an uploaded photo from a request body and checks its size and type. */
export async function readPhoto(request) {
  if (Number(request.headers.get("Content-Length")) > MAX_FILE_BYTES)
    throw new HttpError(413, "That photo is larger than 20 MB.");
  const bytes = await request.arrayBuffer();
  if (!bytes.byteLength) throw new HttpError(400, "The photo is empty.");
  if (bytes.byteLength > MAX_FILE_BYTES) throw new HttpError(413, "That photo is larger than 20 MB.");
  const type = imageType(bytes);
  if (!type) throw new HttpError(415, "This file isn't a JPEG, PNG or WebP photo.");
  return { bytes, type };
}

/** "Field Day 2026!" -> "field-day-2026" */
export const slugify = (s, max = 60) =>
  String(s ?? "")
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, max)
    .replace(/-$/, "");

export const isSlug = (s) => /^[a-z0-9]+(-[a-z0-9]+)*$/.test(s);

export const randomToken = () =>
  [...crypto.getRandomValues(new Uint8Array(24))].map((b) => b.toString(16).padStart(2, "0")).join("");

// Constant-time comparison; hashing first makes both sides the same length.
export async function safeEqual(a, b) {
  const enc = new TextEncoder();
  const [ha, hb] = await Promise.all([
    crypto.subtle.digest("SHA-256", enc.encode(String(a))),
    crypto.subtle.digest("SHA-256", enc.encode(String(b))),
  ]);
  return crypto.subtle.timingSafeEqual(ha, hb);
}

/** Admin requests need the club Google login, and changes have to come from our own page. */
export async function requireAdmin(request, env) {
  if (!(await accessEmail(request, env)))
    throw new HttpError(403, "This page needs a W4TRC Google login that has access.");
  if (!["GET", "HEAD"].includes(request.method) && !isSameOrigin(request)) throw new HttpError(403, "Bad origin");
}

export async function verifyTurnstile(token, request, env) {
  if (!env.TURNSTILE_SECRET_KEY) throw new HttpError(503, "The bot check is not configured.");
  if (!token) throw new HttpError(400, "Please complete the bot check.");
  const form = new FormData();
  form.append("secret", env.TURNSTILE_SECRET_KEY);
  form.append("response", token);
  const ip = request.headers.get("CF-Connecting-IP");
  if (ip) form.append("remoteip", ip);
  const res = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", { method: "POST", body: form });
  const out = await res.json().catch(() => ({}));
  if (!out.success) throw new HttpError(400, "The bot check failed. Please reload the page and try again.");
}
