/** Sesión del admin: tokens firmados, contraseña (PBKDF2), TOTP y bloqueo por intentos fallidos. */
import {
  PASS_SALT,
  PBKDF2_ITERS,
  SESSION_SECONDS,
  bytesToHex,
  clientIp,
  decodeBase64,
  encodeBase64Url,
  meterBump,
  sha256hex,
  timingEqual,
} from "./core.js";

async function hmac(secret, value) {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  return new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(value)));
}

function sessionTokenFrom(request) {
  return (request.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
}

export async function createSession(env) {
  const now = Math.floor(Date.now() / 1000);
  const jti = crypto.randomUUID();
  const payload = encodeBase64Url(JSON.stringify({ sub: "admin", iat: now, exp: now + SESSION_SECONDS, jti }));
  const signature = encodeBase64Url(await hmac(env.SESSION_SECRET, payload));
  if (env.AUTH_KV) {
    await env.AUTH_KV.put(`sess:${jti}`, "1", { expirationTtl: SESSION_SECONDS });
    await meterBump(env, { writes: 1 });
  }
  return { token: `${payload}.${signature}`, exp: (now + SESSION_SECONDS) * 1000 };
}

async function parseSession(request, env) {
  const token = sessionTokenFrom(request);
  const [payload, signature] = token.split(".");
  if (!payload || !signature) return null;
  const expected = encodeBase64Url(await hmac(env.SESSION_SECRET, payload));
  if (!timingEqual(signature, expected)) return null;
  try {
    const json = JSON.parse(decodeBase64(payload.replace(/-/g, "+").replace(/_/g, "/")));
    if (json.sub !== "admin" || Number(json.exp) <= Date.now() / 1000 || !json.jti) return null;
    return json;
  } catch {
    return null;
  }
}

const SESSION_OK_SECONDS = 45;
const sessionCacheUrl = (jti) => `https://padel-fb-api.cache/sess/${jti}`;

export async function validSession(request, env) {
  const json = await parseSession(request, env);
  if (!json || !env.AUTH_KV) return false;
  const url = sessionCacheUrl(json.jti);
  try {
    if (await caches.default.match(url)) return true;
  } catch {
    /* sin caché: se lee KV */
  }
  const ok = Boolean(await env.AUTH_KV.get(`sess:${json.jti}`));
  if (!ok) return false;
  try {
    await caches.default.put(
      url,
      new Response("1", { headers: { "Cache-Control": `max-age=${SESSION_OK_SECONDS}` } })
    );
  } catch {
    /* la próxima vez vuelve a leer KV */
  }
  return true;
}

export async function revokeSession(request, env) {
  const json = await parseSession(request, env);
  if (!json?.jti || !env.AUTH_KV) return;
  await env.AUTH_KV.delete(`sess:${json.jti}`);
  try {
    await caches.default.delete(sessionCacheUrl(json.jti));
  } catch {
    /* el cache de la sesión vence solo */
  }
}

function base32Decode(input) {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  const clean = String(input).toUpperCase().replace(/=+$/g, "").replace(/[^A-Z2-7]/g, "");
  let bits = "";
  for (const char of clean) bits += alphabet.indexOf(char).toString(2).padStart(5, "0");
  const bytes = [];
  for (let i = 0; i + 8 <= bits.length; i += 8) bytes.push(parseInt(bits.slice(i, i + 8), 2));
  return new Uint8Array(bytes);
}

async function hotp(secretBytes, counter) {
  const key = await crypto.subtle.importKey("raw", secretBytes, { name: "HMAC", hash: "SHA-1" }, false, ["sign"]);
  const buffer = new ArrayBuffer(8);
  const view = new DataView(buffer);
  view.setUint32(0, Math.floor(counter / 0x100000000));
  view.setUint32(4, counter >>> 0);
  const signature = new Uint8Array(await crypto.subtle.sign("HMAC", key, buffer));
  const offset = signature[signature.length - 1] & 0xf;
  const code =
    ((signature[offset] & 0x7f) << 24) |
    (signature[offset + 1] << 16) |
    (signature[offset + 2] << 8) |
    signature[offset + 3];
  return String(code % 1_000_000).padStart(6, "0");
}

export async function validTotp(secret, value) {
  const wanted = String(value || "").replace(/\s/g, "");
  if (!/^\d{6}$/.test(wanted)) return false;
  const bytes = base32Decode(secret);
  const current = Math.floor(Date.now() / 1000 / 30);
  for (const delta of [-1, 0, 1]) {
    if (timingEqual(await hotp(bytes, current + delta), wanted)) return true;
  }
  return false;
}

async function pbkdf2Hex(password, saltBytes, iterations = PBKDF2_ITERS) {
  const keyMaterial = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(String(password || "")),
    "PBKDF2",
    false,
    ["deriveBits"]
  );
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", salt: saltBytes, iterations, hash: "SHA-256" },
    keyMaterial,
    256
  );
  return bytesToHex(new Uint8Array(bits));
}

async function createPbkdf2Hash(password) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const hash = await pbkdf2Hex(password, salt, PBKDF2_ITERS);
  return `pbkdf2$${PBKDF2_ITERS}$${encodeBase64Url(salt)}$${hash}`;
}

async function storedPassHash(env) {
  const fromKv = env.AUTH_KV ? await env.AUTH_KV.get("admin:passhash") : null;
  return String(fromKv || env.PASSWORD_HASH || "");
}

async function verifyStoredPassword(stored, password) {
  if (!stored) return false;
  if (stored.startsWith("pbkdf2$")) {
    const [, itersRaw, saltB64, want] = stored.split("$");
    const iterations = Number(itersRaw) || PBKDF2_ITERS;
    if (!saltB64 || !want) return false;
    const salt = Uint8Array.from(
      atob(saltB64.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (saltB64.length % 4)) % 4)),
      (c) => c.charCodeAt(0)
    );
    const got = await pbkdf2Hex(password, salt, iterations);
    return timingEqual(got, want);
  }
  const hash = await sha256hex(PASS_SALT + String(password || ""));
  return timingEqual(hash, stored);
}

export async function validPassword(env, user, password) {
  if (String(user || "").trim().toLowerCase() !== String(env.ADMIN_USER).toLowerCase()) return false;
  return verifyStoredPassword(await storedPassHash(env), password);
}

export async function maybeUpgradePassword(env, password) {
  try {
    if (!env.AUTH_KV) return;
    const stored = await storedPassHash(env);
    if (stored.startsWith("pbkdf2$")) return;
    await env.AUTH_KV.put("admin:passhash", await createPbkdf2Hash(password));
  } catch {
    /* el login no debe fallar si el upgrade del hash no sale */
  }
}

const MAX_FAILS = 5;
const LOCK_SECONDS = 3600;

export async function loginLock(env, request) {
  if (!env.AUTH_KV) return null;
  const state = await env.AUTH_KV.get(`fail:${clientIp(request)}`, "json");
  const left = Number(state?.until || 0) - Math.floor(Date.now() / 1000);
  return left > 0 ? Math.ceil(left / 60) : null;
}

function loginFailUrl(request) {
  return `https://padel-fb-api.cache/loginfail/${encodeURIComponent(clientIp(request))}`;
}

// Los fallos se cuentan en Cache API; KV se escribe una sola vez, al bloquear.
// Así un ataque de claves no puede vaciar las 1000 escrituras del día.
export async function loginFailed(env, request) {
  if (!env.AUTH_KV) return;
  let n = 1;
  try {
    const hit = await caches.default.match(loginFailUrl(request));
    n = (hit ? Number(await hit.text()) || 0 : 0) + 1;
    await caches.default.put(
      loginFailUrl(request),
      new Response(String(n), { headers: { "Cache-Control": `max-age=${LOCK_SECONDS}`, "Content-Type": "text/plain" } })
    );
  } catch {
    const state = (await env.AUTH_KV.get(`fail:${clientIp(request)}`, "json")) || { n: 0 };
    n = Number(state.n || 0) + 1;
    if (n < MAX_FAILS) {
      await env.AUTH_KV.put(`fail:${clientIp(request)}`, JSON.stringify({ n, until: 0 }), { expirationTtl: LOCK_SECONDS });
      return;
    }
  }
  if (n < MAX_FAILS) return;
  const until = Math.floor(Date.now() / 1000) + LOCK_SECONDS;
  await env.AUTH_KV.put(`fail:${clientIp(request)}`, JSON.stringify({ n, until }), { expirationTtl: LOCK_SECONDS });
}

export async function loginOk(request) {
  try {
    await caches.default.delete(loginFailUrl(request));
  } catch {
    /* el contador vence solo */
  }
}
