import { mergeDriveFixtureRows, parseDriveSheetValues } from "../../src/lib/drive-sheet.js";
import { addPairsToRanking, findPairIndex, pairsMatch } from "../../src/lib/scoring.js";
import { closeStatus, deadlinePassed, validDeadline } from "../../src/lib/cierre.js";
import { buildMail, cleanDays, isAbandonedPair, pairLabel, validateDays, validateMail } from "../../src/lib/disponibilidad.js";
import {
  changedWeeks,
  daysEqual,
  daysSnapshot,
  effectiveDays,
  isScheduleCode,
  nextScheduleWeek,
  normalizeScheduleCode,
  scheduleCodeFromBytes,
  scheduleSeason,
} from "../../src/lib/horarios.js";
import { normalizeSeason, seasonLabel, weekNumber } from "../../src/lib/liga.js";
import {
  MAX_PAIR_MATCHES,
  PENDING_AWAY,
  adminFixtureRows,
  countPairMatches,
  isPendingMatch,
} from "../../src/lib/fixturer.js";

// No renombrar: el hash de la clave admin depende de este salt histórico.
const PASS_SALT = "liga-fb-admin-v1";
// Cloudflare Workers: Web Crypto PBKDF2 topea en 100_000 iteraciones.
const PBKDF2_ITERS = 100_000;
const SESSION_SECONDS = 3 * 86400;
const FORM_DAY_MAX = { pairs: 8, form: 12, horarios: 40 };
const RANK_PATH = "src/data/ranking.json";
const DISP_PATH = "src/data/disponibilidad.json";
const PAIRS_PATH = "src/data/parejas.json";
const PAIRS_CONFIG_PATH = "src/data/inscripcion-parejas.json";
const FIXTURE_PATH = "src/data/fixture.json";
const FIXTURE_PENDING_PATH = "src/data/fixture-pending.json";
const RESULTS_PATH = "src/data/results.json";
const DAYS = ["Lunes", "Martes", "Miércoles", "Jueves", "Viernes", "Sábado"];
const CATS = ["A Masculina", "B Masculina", "C Masculina", "A Femenino", "B Femenino", "C Femenino"];
const PAIRS_CACHE = "https://padel-fb-api.cache/pairs";
const FIXTURE_CACHE = "https://padel-fb-api.cache/fixture";
const LIVE_SHA_CACHE = "https://padel-fb-api.cache/admin-live-sha";
const LIVE_FILES = [
  ["ranking", RANK_PATH],
  ["fixture", FIXTURE_PATH],
  ["fixturePending", FIXTURE_PENDING_PATH],
  ["site", "src/data/site.json"],
  ["disp", DISP_PATH],
  ["results", RESULTS_PATH],
  ["playoff", "src/data/playoff.json"],
  ["pairs", PAIRS_PATH],
  ["pairsConfig", PAIRS_CONFIG_PATH],
  ["ascensos", "src/data/ascensos.json"],
];

const DATA_FILE = /^src\/data\/[a-z0-9_-]+\.json$/;
const IMAGE_FILE = /^public\/images\/(sponsors\/)?[a-z0-9_-]+\.(png|jpg|webp|gif)$/;

function siteOrigins(env) {
  return String(env.SITE_ORIGIN || "")
    .split(",")
    .map((origin) => origin.trim())
    .filter(Boolean);
}

function cors(request, env) {
  const origin = request.headers.get("Origin") || "";
  const origins = siteOrigins(env);
  const allowed = origins.includes(origin) || origin === "http://localhost:4321";
  return {
    "Access-Control-Allow-Origin": allowed ? origin : origins[0] || "",
    "Access-Control-Allow-Headers": "Authorization, Content-Type",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Max-Age": "86400",
    Vary: "Origin",
  };
}

function response(request, env, data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", ...cors(request, env) },
  });
}

function encodeBase64Url(value) {
  const bytes = typeof value === "string" ? new TextEncoder().encode(value) : value;
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function encodeBase64(value) {
  const bytes = typeof value === "string" ? new TextEncoder().encode(value) : value;
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function decodeBase64(value) {
  const raw = String(value || "").replace(/\n/g, "");
  const clean = raw + "=".repeat((4 - (raw.length % 4)) % 4);
  const binary = atob(clean);
  const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
  return new TextDecoder().decode(bytes);
}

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

async function createSession(env) {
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

async function validSession(request, env) {
  const json = await parseSession(request, env);
  if (!json || !env.AUTH_KV) return false;
  return Boolean(await env.AUTH_KV.get(`sess:${json.jti}`));
}

async function revokeSession(request, env) {
  const json = await parseSession(request, env);
  if (json?.jti && env.AUTH_KV) await env.AUTH_KV.delete(`sess:${json.jti}`);
}

function timingEqual(a, b) {
  if (a.length !== b.length) return false;
  let result = 0;
  for (let i = 0; i < a.length; i++) result |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return result === 0;
}

async function sha256hex(value) {
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return [...new Uint8Array(hash)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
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

async function validTotp(secret, value) {
  const wanted = String(value || "").replace(/\s/g, "");
  if (!/^\d{6}$/.test(wanted)) return false;
  const bytes = base32Decode(secret);
  const current = Math.floor(Date.now() / 1000 / 30);
  for (const delta of [-1, 0, 1]) {
    if (timingEqual(await hotp(bytes, current + delta), wanted)) return true;
  }
  return false;
}

function bytesToHex(bytes) {
  return [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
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

async function validPassword(env, user, password) {
  if (String(user || "").trim().toLowerCase() !== String(env.ADMIN_USER).toLowerCase()) return false;
  return verifyStoredPassword(await storedPassHash(env), password);
}

async function maybeUpgradePassword(env, password) {
  try {
    if (!env.AUTH_KV) return;
    const stored = await storedPassHash(env);
    if (stored.startsWith("pbkdf2$")) return;
    await env.AUTH_KV.put("admin:passhash", await createPbkdf2Hash(password));
  } catch {
    /* el login no debe fallar si el upgrade del hash no sale */
  }
}

async function formDayOk(env, request, scope) {
  if (!env.AUTH_KV) return true;
  const max = FORM_DAY_MAX[scope] ?? FORM_DAY_MAX.form;
  const day = new Date().toISOString().slice(0, 10);
  const key = `formday:${scope}:${clientIp(request)}:${day}`;
  // Preferir Cache API para no gastar puts KV en el contador anti-spam.
  const cacheUrl = `https://padel-fb-api.cache/${key}`;
  try {
    const cache = caches.default;
    const hit = await cache.match(cacheUrl);
    const n = hit ? Number(await hit.text()) || 0 : Number((await env.AUTH_KV.get(key)) || 0);
    if (n >= max) return false;
    await cache.put(
      cacheUrl,
      new Response(String(n + 1), {
        headers: { "Cache-Control": "max-age=90000", "Content-Type": "text/plain" },
      })
    );
    // Espejo en KV como mucho 1 de cada 5 (auditoría), sin tumbar si la cuota está llena.
    if ((n + 1) % 5 === 0) {
      try {
        await env.AUTH_KV.put(key, String(n + 1), { expirationTtl: 90_000 });
      } catch {
        /* cuota KV: el cache alcanza para el día */
      }
    }
    return true;
  } catch {
    try {
      const n = Number((await env.AUTH_KV.get(key)) || 0);
      if (n >= max) return false;
      await env.AUTH_KV.put(key, String(n + 1), { expirationTtl: 90_000 });
      return true;
    } catch (err) {
      const msg = String(err?.message || err || "");
      if (/limit exceeded/i.test(msg)) {
        const e = new Error("KV put() limit exceeded for the day.");
        throw e;
      }
      throw err;
    }
  }
}

function receiptLooksValid(mime, b64) {
  try {
    const head = atob(String(b64 || "").slice(0, 48));
    const bytes = [...head].slice(0, 16).map((c) => c.charCodeAt(0));
    const kind = String(mime || "").toLowerCase();
    if (kind.includes("pdf")) return head.startsWith("%PDF");
    if (kind.includes("jpeg") || kind.includes("jpg")) return bytes[0] === 0xff && bytes[1] === 0xd8;
    if (kind.includes("png")) return bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47;
    if (kind.includes("gif")) return head.startsWith("GIF8");
    if (kind.includes("webp")) return head.startsWith("RIFF") && head.slice(8, 12) === "WEBP";
  } catch {
    return false;
  }
  return false;
}

async function github(env, path, options = {}) {
  const prefix = `/repos/${env.GITHUB_OWNER}/${env.GITHUB_REPO}`;
  if (!(path === prefix || path.startsWith(`${prefix}/`))) {
    return new Response(JSON.stringify({ message: "Ruta no permitida." }), { status: 403 });
  }
  const method = String(options.method || "GET").toUpperCase();
  if (!["GET", "POST", "PUT", "PATCH"].includes(method)) {
    return new Response(JSON.stringify({ message: "Método no permitido." }), { status: 405 });
  }
  return fetch(`https://api.github.com${path}`, {
    method,
    cache: options.cache,
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${env.GITHUB_TOKEN}`,
      "Content-Type": "application/json",
      "User-Agent": "Padel-FB-Worker",
      "X-GitHub-Api-Version": "2022-11-28",
    },
    body: method === "GET" ? undefined : options.body,
  });
}

function writableFile(path) {
  return DATA_FILE.test(path) || IMAGE_FILE.test(path);
}

function parseBody(body) {
  try {
    return JSON.parse(body || "{}");
  } catch {
    return null;
  }
}

// Solo deja pasar lo que usa el admin: leer y escribir datos/fotos y armar commits sobre main.
function adminRequest(env, path, method, rawBody) {
  const prefix = `/repos/${env.GITHUB_OWNER}/${env.GITHUB_REPO}`;
  if (!String(path || "").startsWith(`${prefix}/`)) return null;
  const [route, query = ""] = path.slice(prefix.length + 1).split("?");
  if (query && query !== "ref=main") return null;
  const body = method === "GET" ? undefined : parseBody(rawBody);
  if (body === null) return null;

  if (route.startsWith("contents/")) {
    const file = route.slice("contents/".length);
    if (!writableFile(file)) return null;
    if (method === "GET") return { path, method };
    if (method !== "PUT" || typeof body.content !== "string" || !body.message) return null;
    const clean = { message: String(body.message), content: body.content, branch: "main" };
    if (body.sha) clean.sha = String(body.sha);
    return { path: `${prefix}/${route}`, method, body: JSON.stringify(clean) };
  }
  if (route === "git/refs/heads/main") {
    if (method === "GET") return { path, method };
    if (method !== "PATCH" || !/^[0-9a-f]{40}$/.test(body.sha || "")) return null;
    return { path, method, body: JSON.stringify({ sha: body.sha, force: false }) };
  }
  if (/^git\/commits\/[0-9a-f]{40}$/.test(route) && method === "GET") return { path, method };
  if (route === "git/commits" && method === "POST") {
    const sha = /^[0-9a-f]{40}$/;
    const parents = Array.isArray(body.parents) ? body.parents : [];
    if (!sha.test(body.tree || "") || parents.length !== 1 || !sha.test(parents[0])) return null;
    return { path, method, body: JSON.stringify({ message: String(body.message || ""), tree: body.tree, parents }) };
  }
  // Fotos: el blob no toca main hasta que un árbol lo use en public/images/.
  if (route === "git/blobs" && method === "POST") {
    if (body.encoding !== "base64" || typeof body.content !== "string" || !body.content) return null;
    return { path, method, body: JSON.stringify({ content: body.content, encoding: "base64" }) };
  }
  if (route === "git/trees" && method === "POST") {
    const tree = Array.isArray(body.tree) ? body.tree : [];
    const sha = /^[0-9a-f]{40}$/;
    const entryOk = (f) =>
      writableFile(f.path) &&
      f.mode === "100644" &&
      f.type === "blob" &&
      (typeof f.content === "string" || (IMAGE_FILE.test(f.path) && sha.test(f.sha || "")));
    const ok = sha.test(body.base_tree || "") && tree.length > 0 && tree.every(entryOk);
    if (!ok) return null;
    const clean = tree.map((f) =>
      typeof f.content === "string"
        ? { path: f.path, mode: "100644", type: "blob", content: f.content }
        : { path: f.path, mode: "100644", type: "blob", sha: f.sha }
    );
    return { path, method, body: JSON.stringify({ base_tree: body.base_tree, tree: clean }) };
  }
  return null;
}

const MAX_FAILS = 5;
const LOCK_SECONDS = 3600;

function clientIp(request) {
  return request.headers.get("CF-Connecting-IP") || "anon";
}

async function loginLock(env, request) {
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
async function loginFailed(env, request) {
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

async function loginOk(request) {
  try {
    await caches.default.delete(loginFailUrl(request));
  } catch {
    /* el contador vence solo */
  }
}

async function allowed(limiter, request, scope) {
  if (!limiter) return true;
  const { success } = await limiter.limit({ key: `${scope}:${clientIp(request)}` });
  return success;
}

async function readData(env, file, fallback) {
  const path = `/repos/${env.GITHUB_OWNER}/${env.GITHUB_REPO}/contents/${file}?ref=main`;
  const res = await github(env, path);
  if (res.status === 404 && fallback !== undefined) return { sha: undefined, json: fallback };
  const data = await res.json();
  if (!res.ok) throw new Error(data.message || "No se pudieron leer los datos.");
  return { sha: data.sha, json: JSON.parse(decodeBase64(data.content)) };
}

async function writeData(env, file, json, sha, message) {
  const body = { message, content: encodeBase64(JSON.stringify(json, null, 2) + "\n"), branch: "main" };
  if (sha) body.sha = sha;
  const path = `/repos/${env.GITHUB_OWNER}/${env.GITHUB_REPO}/contents/${file}`;
  const saved = await github(env, path, { method: "PUT", body: JSON.stringify(body) });
  if (saved.ok) {
    await forgetLiveSha();
    return true;
  }
  if (saved.status === 409 || saved.status === 422) return false;
  const data = await saved.json().catch(() => ({}));
  throw new Error(data.message || "No se pudo guardar.");
}

/** Un solo commit con varios archivos: o salen todos o no sale ninguno. */
async function writeFiles(env, files, message) {
  const prefix = `/repos/${env.GITHUB_OWNER}/${env.GITHUB_REPO}`;
  const refRes = await github(env, `${prefix}/git/refs/heads/main`);
  const ref = await refRes.json();
  if (!refRes.ok) throw new Error(ref.message || "No se pudo leer main.");
  const baseSha = ref.object?.sha;
  if (!baseSha) throw new Error("No se encontró el commit actual de main.");

  const commitRes = await github(env, `${prefix}/git/commits/${baseSha}`);
  const baseCommit = await commitRes.json();
  if (!commitRes.ok) throw new Error(baseCommit.message || "No se pudo leer el commit base.");

  const treeRes = await github(env, `${prefix}/git/trees`, {
    method: "POST",
    body: JSON.stringify({
      base_tree: baseCommit.tree.sha,
      tree: files.map((f) => ({
        path: f.path,
        mode: "100644",
        type: "blob",
        content: typeof f.content === "string" ? f.content : JSON.stringify(f.content, null, 2) + "\n",
      })),
    }),
  });
  const tree = await treeRes.json();
  if (!treeRes.ok) throw new Error(tree.message || "No se pudo armar el commit.");

  const newCommitRes = await github(env, `${prefix}/git/commits`, {
    method: "POST",
    body: JSON.stringify({ message, tree: tree.sha, parents: [baseSha] }),
  });
  const newCommit = await newCommitRes.json();
  if (!newCommitRes.ok) throw new Error(newCommit.message || "No se pudo crear el commit.");

  const patchRes = await github(env, `${prefix}/git/refs/heads/main`, {
    method: "PATCH",
    body: JSON.stringify({ sha: newCommit.sha, force: false }),
  });
  if (patchRes.ok) {
    await forgetLiveSha();
    return true;
  }
  if (patchRes.status === 409 || patchRes.status === 422) return false;
  const patch = await patchRes.json().catch(() => ({}));
  throw new Error(patch.message || "No se pudo actualizar main.");
}

async function forgetLiveSha() {
  try {
    await Promise.all([
      caches.default.delete(LIVE_SHA_CACHE),
      ...PUBLIC_DATA_FILES.map((file) => caches.default.delete(publicDataUrl(file))),
    ]);
  } catch {
    /* el próximo pedido vuelve a leer main */
  }
}

// Lo que leen las páginas públicas (inscripción, horarios) en cada visita. Se guarda
// unos segundos para no pedirle lo mismo a GitHub por cada visitante; al publicar
// desde el admin se borra (en el mismo punto de Cloudflare) y si no vence solo.
const PUBLIC_DATA_SECONDS = 20;
const PUBLIC_DATA_FILES = [PAIRS_CONFIG_PATH, "src/data/site.json", FIXTURE_PATH, RESULTS_PATH];
const publicDataUrl = (file) => `https://padel-fb-api.cache/public-data/v1/${encodeURIComponent(file)}`;

async function readPublicData(env, file, fallback) {
  const url = publicDataUrl(file);
  try {
    const hit = await caches.default.match(url);
    if (hit) return { sha: undefined, json: await hit.json() };
  } catch {
    /* sin caché: se lee de GitHub */
  }
  const data = await readData(env, file, fallback);
  try {
    await caches.default.put(
      url,
      new Response(JSON.stringify(data.json), {
        headers: { "Content-Type": "application/json", "Cache-Control": `max-age=${PUBLIC_DATA_SECONDS}` },
      })
    );
  } catch {
    /* la próxima visita vuelve a leer */
  }
  return data;
}

async function readMainSha(env) {
  const hit = await caches.default.match(LIVE_SHA_CACHE);
  if (hit) return hit.text();
  const prefix = `/repos/${env.GITHUB_OWNER}/${env.GITHUB_REPO}`;
  const res = await github(env, `${prefix}/git/refs/heads/main`, { cache: "no-store" });
  const data = await res.json();
  if (!res.ok) throw new Error(data.message || "No se pudo leer main.");
  const sha = String(data.object?.sha || "");
  if (!/^[0-9a-f]{40}$/.test(sha)) throw new Error("No se encontró el commit actual.");
  await caches.default.put(
    LIVE_SHA_CACHE,
    new Response(sha, { headers: { "Cache-Control": "max-age=2" } })
  );
  return sha;
}

async function liveSnapshot(env, sha) {
  const cacheUrl = `https://padel-fb-api.cache/admin-live/v2/${sha}`;
  const hit = await caches.default.match(cacheUrl);
  if (hit) return hit.json();
  const prefix = `/repos/${env.GITHUB_OWNER}/${env.GITHUB_REPO}`;
  const commitRes = await github(env, `${prefix}/git/commits/${sha}`);
  const commit = await commitRes.json();
  if (!commitRes.ok) throw new Error(commit.message || "No se pudo leer el commit.");
  const treeRes = await github(env, `${prefix}/git/trees/${commit.tree.sha}?recursive=1`);
  const tree = await treeRes.json();
  if (!treeRes.ok) throw new Error(tree.message || "No se pudieron leer los archivos.");
  const files = {};
  if (tree.truncated) {
    await Promise.all(
      LIVE_FILES.map(async ([key, path]) => {
        const file = await readData(env, path, null);
        files[key] = file.json;
      })
    );
  } else {
    const byPath = new Map((tree.tree || []).map((node) => [node.path, node.sha]));
    await Promise.all(
      LIVE_FILES.map(async ([key, path]) => {
        const blobSha = byPath.get(path);
        if (!blobSha) {
          files[key] = null;
          return;
        }
        const blobRes = await github(env, `${prefix}/git/blobs/${blobSha}`);
        const blob = await blobRes.json();
        if (!blobRes.ok) throw new Error(blob.message || "No se pudo leer un archivo.");
        files[key] = JSON.parse(decodeBase64(blob.content));
      })
    );
  }
  files.fixture = adminFixtureRows(files.fixture, files.fixturePending);
  delete files.fixturePending;
  const payload = { sha, files };
  await caches.default.put(
    cacheUrl,
    new Response(JSON.stringify(payload), {
      headers: { "Content-Type": "application/json", "Cache-Control": "max-age=86400" },
    })
  );
  return payload;
}

async function readAvailability(env) {
  return readData(env, DISP_PATH);
}

async function readPairs(env) {
  const file = await readData(env, PAIRS_PATH, []);
  return { ...file, json: Array.isArray(file.json) ? file.json : [] };
}

function cleanName(value) {
  return String(value || "").replace(/\s+/g, " ").trim().slice(0, 80);
}

function cleanPhone(value) {
  return String(value || "").replace(/\D/g, "").slice(0, 15);
}

function copyFields(json) {
  const clip = (value, max) => String(value || "").replace(/\s+/g, " ").trim().slice(0, max);
  const alias = String(json.alias || "")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, "")
    .replace(/[^a-z0-9._-]/g, "")
    .slice(0, 60);
  const fee = (value, fallback) =>
    String(value || "")
      .trim()
      .replace(/\s+/g, "")
      .replace(/[^\d.,]/g, "")
      .slice(0, 20) || fallback;
  return {
    title: clip(json.title, 80),
    intro: clip(json.intro, 400),
    hint: clip(json.hint, 300),
    cta: clip(json.cta, 40),
    alias: alias || "ligafbpadel",
    feeReturning: fee(json.feeReturning, "10.000"),
    feeNew: fee(json.feeNew, "20.000"),
  };
}

async function registrationState(env) {
  const [{ json }, siteFile] = await Promise.all([
    readPublicData(env, PAIRS_CONFIG_PATH, {}),
    readPublicData(env, "src/data/site.json", {}),
  ]);
  const deadline = validDeadline(json.deadline);
  const copy = copyFields(json);
  const phase = String(siteFile.json?.seasonPhase || "").toLowerCase();
  const closedBySeason = phase === "live" || phase === "done";
  if (closedBySeason || json.open === false || deadlinePassed(deadline)) {
    return {
      open: false,
      deadline,
      ...copy,
      message: closedBySeason ? "Inscripción cerrada." : `${closeStatus(false, deadline)}.`,
    };
  }
  return { open: true, deadline, ...copy };
}

async function registerPair(env, raw) {
  const days = cleanDays(raw.days);
  const note = clip(raw.note, 500);
  const pair = {
    id: `p${Date.now().toString(36)}${crypto.randomUUID().slice(0, 4)}`,
    createdAt: new Date().toISOString(),
    temp: String(raw.temp || "").trim().toUpperCase(),
    cat: String(raw.cat || "").trim(),
    p1: cleanName(raw.p1),
    p2: cleanName(raw.p2),
    days,
    note,
  };
  const mail1 = buildMail(raw.mail1local ?? String(raw.mail1 || "").split("@")[0], raw.mail1domain ?? String(raw.mail1 || "").split("@")[1]);
  const mail2 = buildMail(raw.mail2local ?? String(raw.mail2 || "").split("@")[0], raw.mail2domain ?? String(raw.mail2 || "").split("@")[1]);
  const contact = {
    tel1: cleanPhone(raw.tel1),
    tel2: cleanPhone(raw.tel2),
    mail1,
    mail2,
  };
  if (!pair.p1 || !pair.p2) throw new Error("Completá los dos integrantes de la pareja.");
  if (fold(pair.p1) === fold(pair.p2)) throw new Error("Los dos integrantes no pueden ser la misma persona.");
  if (contact.tel1.length < 8 || contact.tel2.length < 8) {
    throw new Error("Dejá el WhatsApp de cada integrante, con característica (ej. 343 555 0000).");
  }
  if (!mail1 || !mail2) throw new Error("Completá el mail de cada integrante.");
  const mail1Error = validateMail(mail1);
  if (mail1Error) throw new Error(`Mail del primer integrante: ${mail1Error}`);
  const mail2Error = validateMail(mail2);
  if (mail2Error) throw new Error(`Mail del segundo integrante: ${mail2Error}`);
  if (!CATS.includes(pair.cat)) throw new Error("Elegí la categoría.");
  if (!/^T\d{1,3}$/.test(pair.temp)) throw new Error("Temporada inválida.");
  const dayError = validateDays(days);
  if (dayError) throw new Error(dayError);
  const state = await registrationState(env);
  if (!state.open) throw new Error(state.message);
  if (!env.AUTH_KV) throw new Error("Falta configurar el guardado de contactos y comprobantes.");
  // Validar comprobante antes de grabar la pareja.
  const receiptMime = String(raw.receiptMime || raw.mime || "").toLowerCase();
  const receiptData = cleanReceiptData(raw.receiptData || raw.receipt || "");
  if (!PAY_MIME.test(receiptMime)) throw new Error("El comprobante tiene que ser una imagen (JPG/PNG) o un PDF.");
  if (!receiptData) throw new Error("Adjuntá el comprobante de pago o abono de la inscripción.");
  if (receiptData.length > MAX_RECEIPT_B64) {
    throw new Error("El comprobante es muy pesado. Sacá una foto más liviana (menos de 1,5 MB).");
  }
  if (!receiptLooksValid(receiptMime, receiptData)) {
    throw new Error("El archivo no parece una imagen o PDF válido. Probá con otra foto del comprobante.");
  }
  const duplicateOf = (rows) => rows.find((row) => row.temp === pair.temp && pairKey(row) === pairKey(pair));
  const first = duplicateOf((await readPairs(env)).json);
  if (first) throw new Error(`Esta pareja ya está inscrita en ${first.cat}: no hace falta inscribirla de nuevo.`);
  // Contacto y comprobante van antes que la pareja: si KV falla (cuota), no queda
  // una pareja publicada sin WhatsApp ni pago. Si el commit no sale, se borran.
  await env.AUTH_KV.put(`contact:${pair.id}`, "", { metadata: contact });
  await savePayment(env, pair.id, { receiptMime, receiptData });
  await meterBump(env, { writes: 2 });
  const undoKv = async () => {
    await Promise.allSettled([env.AUTH_KV.delete(`contact:${pair.id}`), deletePayment(env, pair.id)]);
  };
  for (let attempt = 0; attempt < 6; attempt++) {
    let file;
    try {
      file = await readPairs(env);
    } catch (err) {
      await undoKv();
      throw err;
    }
    const same = duplicateOf(file.json);
    if (same) {
      await undoKv();
      throw new Error(`Esta pareja ya está inscrita en ${same.cat}: no hace falta inscribirla de nuevo.`);
    }
    let saved;
    try {
      const nextPairs = [...file.json, pair];
      const rankFile = await readData(env, RANK_PATH, []);
      const rankRows = Array.isArray(rankFile.json) ? structuredClone(rankFile.json) : [];
      const added = addPairsToRanking(rankRows, [pair]);
      // Parejas + ranking en el MISMO commit: no puede quedar una sin la otra.
      const files = [{ path: PAIRS_PATH, content: nextPairs }];
      if (added.length) files.push({ path: RANK_PATH, content: rankRows });
      saved = await writeFiles(
        env,
        files,
        added.length
          ? `Inscribe a ${pair.p1} / ${pair.p2} en ${pair.cat} y lo suma al ranking.`
          : `Inscribe a ${pair.p1} / ${pair.p2} en ${pair.cat}.`
      );
    } catch (err) {
      await undoKv();
      throw err;
    }
    if (saved) {
      await caches.default.delete(PAIRS_CACHE);
      // La clave de horarios la genera el admin al abrir Modificación horarios: un solo escritor.
      return { ok: true, pair: { id: pair.id, p1: pair.p1, p2: pair.p2, cat: pair.cat } };
    }
    await new Promise((r) => setTimeout(r, 400 * (attempt + 1)));
  }
  await undoKv();
  throw new Error("Hubo muchos envíos juntos. Probá de nuevo en unos segundos.");
}

async function listPairs(env) {
  const cached = await caches.default.match(PAIRS_CACHE);
  if (cached) return cached.json();
  const file = await readPairs(env);
  const list = file.json.map((p) => ({
    id: p.id,
    temp: p.temp,
    cat: p.cat,
    p1: p.p1,
    p2: p.p2,
    days: p.days && typeof p.days === "object" ? p.days : {},
  }));
  await caches.default.put(
    PAIRS_CACHE,
    new Response(JSON.stringify(list), { headers: { "Content-Type": "application/json", "Cache-Control": "max-age=30" } })
  );
  return list;
}

// Los WhatsApp y comprobantes quedan en KV y no en el repo, que es público.
function clip(value, max) {
  return String(value || "").replace(/\s+/g, " ").trim().slice(0, max);
}

const PAY_MIME = /^(image\/(jpeg|jpg|png|webp|gif)|application\/pdf)$/i;
const MAX_RECEIPT_B64 = 1_900_000;

function cleanReceiptData(raw) {
  return String(raw || "")
    .replace(/^data:[^;]+;base64,/i, "")
    .replace(/\s+/g, "");
}

async function savePayment(env, pairId, raw) {
  if (!env.AUTH_KV) throw new Error("Falta configurar el guardado de comprobantes.");
  if (!/^p[a-z0-9]{4,30}$/i.test(String(pairId || ""))) throw new Error("Pareja inválida.");
  const mime = String(raw.receiptMime || raw.mime || "image/jpeg").toLowerCase();
  const data = cleanReceiptData(raw.receiptData || raw.receipt || "");
  if (!PAY_MIME.test(mime)) throw new Error("El comprobante tiene que ser una imagen (JPG/PNG) o un PDF.");
  if (!data) throw new Error("Adjuntá el comprobante de pago o abono de la inscripción.");
  if (data.length > MAX_RECEIPT_B64) throw new Error("El comprobante es muy pesado. Sacá una foto más liviana (menos de 1,5 MB).");
  if (!receiptLooksValid(mime, data)) {
    throw new Error("El archivo no parece una imagen o PDF válido. Probá con otra foto del comprobante.");
  }
  const entry = {
    mime: mime === "image/jpg" ? "image/jpeg" : mime,
    data,
    verified: true,
    at: new Date().toISOString(),
  };
  await env.AUTH_KV.put(`pay:${pairId}`, JSON.stringify(entry), {
    metadata: { verified: true, mime: entry.mime, at: entry.at, hasReceipt: true },
  });
  return { ok: true, verified: true, hasReceipt: true };
}

async function listPayments(env) {
  if (!env.AUTH_KV) return {};
  const out = {};
  let cursor;
  do {
    const page = await kvList(env, { prefix: "pay:", cursor });
    for (const key of page.keys) {
      const id = key.name.slice("pay:".length);
      const meta = key.metadata || {};
      const hasReceipt =
        typeof meta.hasReceipt === "boolean" ? meta.hasReceipt : Boolean(meta.mime);
      out[id] = {
        hasReceipt,
        verified: meta.forcedUnverified ? false : Boolean(meta.verified) || hasReceipt,
        mime: meta.mime || "",
        at: meta.at || "",
      };
    }
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);
  await rememberKvCount(env, "payments", Object.keys(out).length);
  return out;
}

async function readPayment(env, id) {
  if (!env.AUTH_KV) throw new Error("Falta configurar el guardado de comprobantes.");
  if (!/^p[a-z0-9]{4,30}$/i.test(String(id || ""))) throw new Error("Pareja inválida.");
  const raw = await env.AUTH_KV.get(`pay:${id}`, "json");
  if (!raw || !raw.data) throw new Error("No hay comprobante para esa pareja.");
  return {
    id,
    mime: raw.mime || "image/jpeg",
    data: raw.data,
    verified: Boolean(raw.verified),
    at: raw.at || "",
  };
}

async function setPaymentVerified(env, id, verified) {
  if (!env.AUTH_KV) throw new Error("Falta configurar el guardado de comprobantes.");
  if (!/^p[a-z0-9]{4,30}$/i.test(String(id || ""))) throw new Error("Pareja inválida.");
  const raw = (await env.AUTH_KV.get(`pay:${id}`, "json")) || {};
  const next = {
    mime: raw.mime || "",
    data: raw.data || "",
    verified: Boolean(verified),
    at: raw.at || new Date().toISOString(),
    note: raw.note || (raw.data ? "" : "manual"),
  };
  await env.AUTH_KV.put(`pay:${id}`, JSON.stringify(next), {
    metadata: {
      verified: next.verified,
      forcedUnverified: !next.verified,
      mime: next.mime || "",
      at: next.at,
      hasReceipt: Boolean(next.data),
    },
  });
  return { ok: true, verified: next.verified, hasReceipt: Boolean(next.data) };
}

async function deletePayment(env, id) {
  if (!env.AUTH_KV) return;
  if (!/^p[a-z0-9]{4,30}$/i.test(String(id || ""))) return;
  await env.AUTH_KV.delete(`pay:${id}`);
}

async function saveAcademy(env, raw) {
  if (!env.AUTH_KV) throw new Error("Falta configurar el guardado de inscripciones.");
  const entry = {
    id: `a${Date.now().toString(36)}${crypto.randomUUID().slice(0, 4)}`,
    createdAt: new Date().toISOString(),
    para: raw.para === "Infantiles" ? "Infantiles" : "Adultos",
    nombre: cleanName(raw.nombre),
    tel: cleanPhone(raw.tel),
    edad: clip(raw.edad, 3).replace(/\D/g, ""),
    nivel: clip(raw.nivel, 40),
    sede: clip(raw.sede, 60),
    horario: clip(raw.horario, 120),
    nota: clip(raw.nota, 500),
  };
  if (!entry.nombre) throw new Error("Completá el nombre.");
  if (entry.tel.length < 8) throw new Error("Dejá un WhatsApp con característica (ej. 343 555 0000).");
  if (entry.para === "Infantiles" && !entry.edad) throw new Error("Para infantiles, completá la edad.");
  await env.AUTH_KV.put(`acad:${entry.id}`, JSON.stringify(entry));
  return { ok: true };
}

async function listAcademy(env) {
  if (!env.AUTH_KV) return [];
  const out = [];
  let cursor;
  do {
    const page = await kvList(env, { prefix: "acad:", cursor });
    const values = await Promise.all(page.keys.map((key) => env.AUTH_KV.get(key.name)));
    for (const value of values) {
      try {
        if (value) out.push(JSON.parse(value));
      } catch {
        /* una entrada vieja mal grabada no frena el listado */
      }
    }
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);
  out.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
  await rememberKvCount(env, "academia", out.length);
  return out;
}

async function deleteAcademy(env, id) {
  if (!env.AUTH_KV) throw new Error("Falta configurar el guardado de inscripciones.");
  if (!/^a[a-z0-9]{6,40}$/.test(String(id || ""))) throw new Error("Inscripción inválida.");
  await env.AUTH_KV.delete(`acad:${id}`);
  return { ok: true };
}

async function listContacts(env) {
  if (!env.AUTH_KV) return {};
  const out = {};
  let cursor;
  do {
    const page = await kvList(env, { prefix: "contact:", cursor });
    for (const key of page.keys) out[key.name.slice("contact:".length)] = key.metadata || {};
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);
  await rememberKvCount(env, "contacts", Object.keys(out).length);
  return out;
}

async function saveContacts(env, raw) {
  if (!env.AUTH_KV) throw new Error("Falta configurar el guardado de contactos.");
  const entries = Object.entries(raw && typeof raw === "object" ? raw : {});
  if (entries.length > 500) throw new Error("Demasiados contactos juntos.");
  let writes = 0;
  for (const [id, value] of entries) {
    if (!/^p[a-z0-9]{4,30}$/.test(id)) continue;
    writes += 1;
    const mail1 = buildMail(
      value?.mail1local ?? String(value?.mail1 || "").split("@")[0],
      value?.mail1domain ?? String(value?.mail1 || "").split("@")[1]
    );
    const mail2 = buildMail(
      value?.mail2local ?? String(value?.mail2 || "").split("@")[0],
      value?.mail2domain ?? String(value?.mail2 || "").split("@")[1]
    );
    const contact = {
      tel1: cleanPhone(value?.tel1),
      tel2: cleanPhone(value?.tel2),
      mail1,
      mail2,
    };
    if (!value || (!contact.tel1 && !contact.tel2 && !contact.mail1 && !contact.mail2)) {
      await env.AUTH_KV.delete(`contact:${id}`);
    } else {
      await env.AUTH_KV.put(`contact:${id}`, "", { metadata: contact });
    }
  }
  if (writes) await meterBump(env, { writes });
  return { ok: true };
}

async function scheduleTarget(env) {
  const { json } = await readPublicData(env, "src/data/site.json", {});
  const site = json && typeof json === "object" ? json : {};
  const season = scheduleSeason(site);
  if (!season.open) {
    return {
      open: false,
      temp: season.temp,
      label: season.label,
      week: "",
      manual: season.manual,
      message:
        season.manual === false
          ? "La modificación de horarios está cerrada."
          : "No hay una temporada en juego. Cuando arranque, acá se puede cambiar el horario de la próxima fecha.",
    };
  }
  const [fixture, results] = await Promise.all([
    readPublicData(env, FIXTURE_PATH, []),
    readPublicData(env, RESULTS_PATH, []),
  ]);
  const matches = [
    ...(Array.isArray(fixture.json) ? fixture.json : []),
    ...(Array.isArray(results.json) ? results.json : []),
  ];
  return {
    open: true,
    temp: season.temp,
    label: season.label,
    week: nextScheduleWeek(matches, season.temp),
    manual: season.manual,
  };
}

function assertScheduleOpen(target) {
  if (!target?.open) {
    throw new Error(target?.message || "La modificación de horarios está cerrada.");
  }
}

const SCHEDULE_KEYS = "horarios:keys";
const SCHEDULE_CHANGES = "horarios:changes";

async function readKeyBook(env) {
  const raw = await env.AUTH_KV.get(SCHEDULE_KEYS, "json");
  return raw && typeof raw === "object" ? raw : {};
}

async function readChangeBook(env) {
  const raw = await env.AUTH_KV.get(SCHEDULE_CHANGES, "json");
  return raw && typeof raw === "object" ? raw : {};
}

// Cada pareja guarda sus cambios en su propia clave: dos parejas que guardan a la vez
// no se pisan. `horarios:changes` queda como lectura de lo guardado antes.
const pairChangesKey = (id) => `horarios:chg:${id}`;

async function readPairChanges(env, pairId, legacy) {
  const own = await env.AUTH_KV.get(pairChangesKey(pairId), "json");
  if (own && typeof own === "object") return own;
  const book = legacy || (await readChangeBook(env));
  return book[pairId] || {};
}

async function readChangesFor(env, pairIds) {
  const [legacy, own] = await Promise.all([
    readChangeBook(env),
    Promise.all(pairIds.map((id) => env.AUTH_KV.get(pairChangesKey(id), "json"))),
  ]);
  await meterBump(env, { reads: pairIds.length + 1 });
  const out = {};
  pairIds.forEach((id, i) => {
    const row = own[i];
    out[id] = row && typeof row === "object" ? row : legacy[id] || {};
  });
  return out;
}

function freshScheduleCode(used) {
  for (let n = 0; n < 8; n++) {
    const bytes = new Uint8Array(8);
    crypto.getRandomValues(bytes);
    const code = scheduleCodeFromBytes(bytes);
    if (!used.has(code)) return code;
  }
  return "";
}

/** Una sola escritura para todas las parejas que todavía no tienen clave. */
async function ensureScheduleCodes(env, pairIds) {
  const book = await readKeyBook(env);
  const used = new Set(Object.values(book).map((code) => normalizeScheduleCode(code)).filter(isScheduleCode));
  let dirty = false;
  for (const id of pairIds) {
    if (!id) continue;
    const current = normalizeScheduleCode(book[id]);
    if (isScheduleCode(current)) {
      book[id] = current;
      continue;
    }
    const code = freshScheduleCode(used);
    if (!code) throw new Error("No pude generar una clave. Probá de nuevo.");
    book[id] = code;
    used.add(code);
    dirty = true;
  }
  if (dirty) await env.AUTH_KV.put(SCHEDULE_KEYS, JSON.stringify(book));
  return book;
}

async function pairByScheduleCode(env, rawCode) {
  const code = normalizeScheduleCode(rawCode);
  if (!isScheduleCode(code)) return null;
  const book = await readKeyBook(env);
  const pairId = Object.keys(book).find((id) => normalizeScheduleCode(book[id]) === code);
  if (!pairId) return null;
  const { json } = await readPairs(env);
  const pair = (json || []).find((p) => p.id === pairId && !isAbandonedPair(p));
  return pair || null;
}

function schedulePairView(pair, changes, week) {
  const base = daysSnapshot(pair.days);
  const real = changedWeeks(base, changes);
  return {
    week,
    pair: { p1: pair.p1, p2: pair.p2, cat: pair.cat },
    baseDays: base,
    days: effectiveDays(base, real, week),
    changed: Boolean(real[week]),
  };
}

async function adminSchedule(env, requestedTemp = "") {
  if (!env.AUTH_KV) throw new Error("Falta configurar el guardado de las claves.");
  const target = await scheduleTarget(env);
  const asked = normalizeSeason(requestedTemp);
  const archive = Boolean(asked) && asked !== target.temp;
  if (!archive && !target.open) {
    return {
      open: false,
      archive: false,
      week: "",
      temp: target.temp,
      label: target.label,
      message: target.message || "",
      pairs: [],
    };
  }
  const temp = archive ? asked : target.temp;
  if (!temp) {
    return { open: false, archive: false, week: "", temp: "", label: "", message: target.message || "", pairs: [] };
  }
  const week = archive ? "" : target.week;
  const label = archive ? seasonLabel(temp) : target.label;
  const { json } = await readPairs(env);
  const pairs = (json || []).filter((p) => String(p.temp || "").toUpperCase() === temp && !isAbandonedPair(p) && p.p1 && p.p2);
  const known = archive ? await readKeyBook(env) : await ensureScheduleCodes(env, pairs.map((p) => p.id));
  const changeBook = await readChangesFor(env, pairs.map((p) => p.id));
  const rows = [];
  for (const pair of pairs) {
    const code = known[pair.id];
    const changes = changedWeeks(pair.days, changeBook[pair.id]);
    rows.push({
      id: pair.id,
      cat: pair.cat,
      p1: pair.p1,
      p2: pair.p2,
      code,
      baseDays: daysSnapshot(pair.days),
      changes,
    });
  }
  rows.sort(
    (a, b) =>
      String(a.cat || "").localeCompare(String(b.cat || ""), "es") ||
      `${a.p1} ${a.p2}`.localeCompare(`${b.p1} ${b.p2}`, "es")
  );
  return { open: !archive, archive, week, temp, label, pairs: rows };
}

async function lookupSchedule(env, raw) {
  if (!env.AUTH_KV) throw new Error("Ahora no se pueden modificar horarios. Avisá a la organización.");
  const target = await scheduleTarget(env);
  assertScheduleOpen(target);
  const { week } = target;
  const pair = await pairByScheduleCode(env, raw?.code);
  if (!pair) throw new Error("Esa clave no corresponde a ninguna pareja. Pedile la clave a la organización.");
  return schedulePairView(pair, await readPairChanges(env, pair.id), week);
}

async function writeScheduleChange(env, pair, week, days) {
  const next = { ...(await readPairChanges(env, pair.id)) };
  if (daysEqual(pair.days, days)) delete next[week];
  else next[week] = daysSnapshot(days);
  // `{}` también se graba: así tapa lo que hubiera en el registro viejo.
  await env.AUTH_KV.put(pairChangesKey(pair.id), JSON.stringify(next));
  await meterBump(env, { reads: 2, writes: 1 });
  const saved = changedWeeks(pair.days, next);
  return { ok: true, week, changed: Boolean(saved[week]) };
}

async function saveSchedule(env, raw) {
  if (!env.AUTH_KV) throw new Error("Ahora no se pueden modificar horarios. Avisá a la organización.");
  const target = await scheduleTarget(env);
  assertScheduleOpen(target);
  const { week } = target;
  const pair = await pairByScheduleCode(env, raw?.code);
  if (!pair) throw new Error("Esa clave no corresponde a ninguna pareja. Pedile la clave a la organización.");
  const days = cleanDays(raw?.days);
  const dayError = validateDays(days);
  if (dayError) throw new Error(dayError);
  return writeScheduleChange(env, pair, week, days);
}

async function adminSaveSchedule(env, raw) {
  if (!env.AUTH_KV) throw new Error("Falta configurar el guardado de los horarios.");
  assertScheduleOpen(await scheduleTarget(env));
  const week = String(raw?.week || "").trim();
  if (!weekNumber(week)) throw new Error("Esa fecha no es válida.");
  const { json } = await readPairs(env);
  const pair = (json || []).find((p) => p.id === raw?.id && !isAbandonedPair(p) && p.p1 && p.p2);
  if (!pair) throw new Error("No encontré esa pareja.");
  const days = cleanDays(raw?.days);
  if (!daysEqual(pair.days, days)) {
    const dayError = validateDays(days);
    if (dayError) throw new Error(dayError);
  }
  return writeScheduleChange(env, pair, week, days);
}

const STATS_TTL = 60 * 60 * 24 * 45;
const COUNTRY_NAMES = {
  AR: "Argentina",
  UY: "Uruguay",
  CL: "Chile",
  BR: "Brasil",
  PY: "Paraguay",
  BO: "Bolivia",
  PE: "Perú",
  ES: "España",
  US: "Estados Unidos",
  MX: "México",
  XX: "Desconocido",
  T1: "Tor / proxy",
};

function utcDay(offset = 0) {
  const d = new Date();
  d.setUTCDate(d.getUTCDate() + offset);
  return d.toISOString().slice(0, 10);
}

function deviceOf(ua) {
  const s = String(ua || "").toLowerCase();
  if (/bot|crawl|spider|slurp|facebookexternalhit|preview/i.test(s)) return "Bot";
  if (/ipad|tablet|kindle|playbook/i.test(s)) return "Tablet";
  if (/mobi|iphone|ipod|android|webos|opera mini|iemobile/i.test(s)) return "Móvil";
  return "Desktop";
}

// Tráfico que no aporta (previews, CI, pruebas desde afuera): no lo contamos.
function noiseHit(request, country, device) {
  if (device === "Bot") return true;
  if (country === "US") return true;
  const ua = String(request.headers.get("user-agent") || "").toLowerCase();
  if (!ua) return true;
  if (/curl|wget|python|axios|node-fetch|httpclient|vercel-favicon|headless|phantom|selenium/i.test(ua)) return true;
  return false;
}

function cleanHitPath(raw) {
  let p = String(raw || "/")
    .split("?")[0]
    .split("#")[0]
    .replace(/\\/g, "/")
    .replace(/^\/Padel-FB/i, "")
    .replace(/\/{2,}/g, "/");
  if (!p.startsWith("/")) p = `/${p}`;
  if (p.length > 1 && p.endsWith("/")) p = p.slice(0, -1);
  return (p || "/").slice(0, 120);
}

function bump(map, key) {
  const k = String(key || "").slice(0, 80) || "—";
  map[k] = (map[k] || 0) + 1;
}

function referrerHost(raw, env) {
  const value = String(raw || "").trim();
  if (!value) return "Directo";
  try {
    const host = new URL(value).hostname.replace(/^www\./i, "").toLowerCase();
    if (!host) return "Directo";
    const own = siteOrigins(env).map((o) => {
      try {
        return new URL(o).hostname.replace(/^www\./i, "").toLowerCase();
      } catch {
        return "";
      }
    });
    if (
      own.includes(host) ||
      host === "localhost" ||
      host.endsWith(".workers.dev") ||
      host.endsWith(".vercel.app")
    ) {
      return "Directo";
    }
    return host.slice(0, 80);
  } catch {
    return "Directo";
  }
}

// Rate limit de /hit sin gastar cuota KV (usa Cache API del edge).
async function hitRateOk(env, request) {
  const hash = (await sha256hex(clientIp(request))).slice(0, 16);
  const url = `https://padel-fb-api.cache/hitrl/${hash}`;
  const cache = caches.default;
  const hit = await cache.match(url);
  const n = hit ? Number(await hit.text()) || 0 : 0;
  if (n >= 40) return false;
  await cache.put(
    url,
    new Response(String(n + 1), {
      headers: { "Cache-Control": "max-age=60", "Content-Type": "text/plain" },
    })
  );
  return true;
}

/** Cuota free de KV: ~1000 puts/día. Visitas NO pueden escribir en cada hit. */
const HIT_FLUSH_SECONDS = 300; // como mucho 1 flush KV / 5 min / colo
/** Límites orientativos Workers Free (Cloudflare). */
const KV_WRITE_LIMIT_DAY = 1000;
const KV_LIST_LIMIT_DAY = 1000;
const KV_READ_LIMIT_DAY = 100_000;
const KV_KEYS_SOFT_LIMIT = 10_000;
const VISITS_SOFT_LIMIT_DAY = 2_000;
const METER_FLUSH_SECONDS = 120;

async function meterLoad(env, day = utcDay(0)) {
  const empty = { writes: 0, reads: 0, lists: 0 };
  if (!env.AUTH_KV) return empty;
  const cacheUrl = `https://padel-fb-api.cache/meter/${day}`;
  try {
    const hit = await caches.default.match(cacheUrl);
    if (hit) {
      const j = await hit.json();
      return {
        writes: Number(j.writes || 0),
        reads: Number(j.reads || 0),
        lists: Number(j.lists || 0),
      };
    }
  } catch {
    /* seguir con KV */
  }
  try {
    const fromKv = (await env.AUTH_KV.get(`usage:meter:${day}`, "json")) || null;
    if (fromKv) {
      return {
        writes: Number(fromKv.writes || 0),
        reads: Number(fromKv.reads || 0) + 1,
        lists: Number(fromKv.lists || 0),
      };
    }
  } catch {
    /* vacío */
  }
  return empty;
}

async function meterSaveCache(day, meter) {
  try {
    await caches.default.put(
      `https://padel-fb-api.cache/meter/${day}`,
      new Response(JSON.stringify(meter), {
        headers: { "Cache-Control": "max-age=86400", "Content-Type": "application/json" },
      })
    );
  } catch {
    /* ignore */
  }
}

/** Cuenta escrituras/lecturas propias para el panel Consumos (aproximado). */
async function meterBump(env, { writes = 0, reads = 0, lists = 0 } = {}) {
  if (!env.AUTH_KV) return;
  const day = utcDay(0);
  const cur = await meterLoad(env, day);
  cur.writes += Number(writes) || 0;
  cur.reads += Number(reads) || 0;
  cur.lists += Number(lists) || 0;
  await meterSaveCache(day, cur);
  const gateUrl = `https://padel-fb-api.cache/meterflush/${day}`;
  try {
    if (await caches.default.match(gateUrl)) return;
    await caches.default.put(
      gateUrl,
      new Response("1", { headers: { "Cache-Control": `max-age=${METER_FLUSH_SECONDS}`, "Content-Type": "text/plain" } })
    );
  } catch {
    return;
  }
  try {
    await env.AUTH_KV.put(`usage:meter:${day}`, JSON.stringify(cur), { expirationTtl: 90_000 });
    cur.writes += 1; // el propio flush
    await meterSaveCache(day, cur);
  } catch {
    /* si la cuota está llena no persistimos el medidor */
  }
}

function pctUsed(used, limit) {
  const u = Math.max(0, Number(used) || 0);
  const lim = Math.max(1, Number(limit) || 1);
  return Math.min(100, Math.round((u / lim) * 1000) / 10);
}

function meterRow({ id, label, used, limit, unit = "", blocked = false }) {
  const safeUsed = blocked ? limit : Math.max(0, Number(used) || 0);
  const usedPct = blocked ? 100 : pctUsed(safeUsed, limit);
  const left = Math.max(0, limit - safeUsed);
  const leftPct = Math.max(0, Math.round((100 - usedPct) * 10) / 10);
  let tone = "ok";
  if (blocked || usedPct >= 95) tone = "critical";
  else if (usedPct >= 70) tone = "warn";
  return {
    id,
    label,
    used: safeUsed,
    limit,
    left,
    usedPct,
    leftPct,
    unit,
    tone,
    blocked: !!blocked,
  };
}

async function recordHit(env, request, raw) {
  if (!env.AUTH_KV) return { ok: true };
  const country = String(request.cf?.country || "XX")
    .toUpperCase()
    .slice(0, 3);
  const device = deviceOf(request.headers.get("user-agent"));
  if (noiseHit(request, country, device)) return { ok: true };
  const day = utcDay(0);
  const key = `stats:day:${day}`;
  const path = cleanHitPath(raw?.path || "/");
  const ref = referrerHost(raw?.ref || request.headers.get("Referer"), env);
  const ip = String(clientIp(request) || "anon").slice(0, 45);
  const cache = caches.default;
  const bufUrl = `https://padel-fb-api.cache/hitbuf/${day}`;
  const flushUrl = `https://padel-fb-api.cache/hitflush/${day}`;

  // Acumular en Cache API (no gasta cuota KV).
  let cur = {
    total: 0,
    countries: {},
    devices: {},
    paths: {},
    refs: {},
    recent: [],
  };
  try {
    const prev = await cache.match(bufUrl);
    if (prev) cur = { ...cur, ...(await prev.json()) };
  } catch {
    /* buffer vacío */
  }
  // Semilla desde KV solo si el buffer está frío (1 get, barato).
  if (!cur.total) {
    try {
      const fromKv = (await env.AUTH_KV.get(key, "json")) || null;
      if (fromKv && typeof fromKv === "object") {
        cur.total = Number(fromKv.total || 0);
        cur.countries = fromKv.countries || {};
        cur.devices = fromKv.devices || {};
        cur.paths = fromKv.paths || {};
        cur.refs = fromKv.refs || {};
      }
    } catch {
      /* si KV está bloqueado, seguimos solo con buffer */
    }
  }
  cur.total = Number(cur.total || 0) + 1;
  bump(cur.countries, country);
  bump(cur.devices, device);
  bump(cur.paths, path);
  bump(cur.refs, ref);
  cur.recent = Array.isArray(cur.recent) ? cur.recent : [];
  cur.recent.unshift({
    at: new Date().toISOString(),
    ip,
    path,
    country: COUNTRY_NAMES[country] || country,
    device,
    ref,
  });
  cur.recent = cur.recent.slice(0, 50);
  try {
    await cache.put(
      bufUrl,
      new Response(JSON.stringify(cur), {
        headers: { "Cache-Control": "max-age=86400", "Content-Type": "application/json" },
      })
    );
  } catch {
    /* sin buffer no contamos */
  }

  // Flush a KV como mucho cada HIT_FLUSH_SECONDS (protege la cuota free).
  try {
    if (await cache.match(flushUrl)) return { ok: true };
    await cache.put(
      flushUrl,
      new Response("1", { headers: { "Cache-Control": `max-age=${HIT_FLUSH_SECONDS}`, "Content-Type": "text/plain" } })
    );
  } catch {
    return { ok: true };
  }

  try {
    const payload = {
      total: cur.total,
      countries: cur.countries,
      devices: cur.devices,
      paths: cur.paths,
      refs: cur.refs,
    };
    await env.AUTH_KV.put(key, JSON.stringify(payload), { expirationTtl: STATS_TTL });
    let writeN = 1;
    if (cur.recent.length) {
      await env.AUTH_KV.put("stats:recent", JSON.stringify(cur.recent.slice(0, 50)), { expirationTtl: STATS_TTL });
      writeN = 2;
    }
    await meterBump(env, { writes: writeN, reads: 1 });
  } catch (err) {
    // Si se acabó la cuota del día, no tumbar el sitio: las visitas son best-effort.
    const msg = String(err?.message || err || "");
    if (/limit exceeded|429|put\(\) limit/i.test(msg)) return { ok: true };
    throw err;
  }
  return { ok: true };
}

function isNoiseCountry(codeOrName) {
  const v = String(codeOrName || "");
  return v === "US" || v === "Estados Unidos";
}

function isNoiseRef(ref) {
  const v = String(ref || "").toLowerCase();
  return !v || v === "directo" ? false : v.endsWith(".vercel.app") || v.includes("vercel.app");
}

function mergeMaps(into, from) {
  for (const [k, v] of Object.entries(from || {})) into[k] = (into[k] || 0) + Number(v || 0);
}

async function kvList(env, opts) {
  const page = await env.AUTH_KV.list(opts);
  await meterBump(env, { lists: 1 });
  return page;
}

function finiteCount(n) {
  const v = Number(n);
  return Number.isFinite(v) && v >= 0 ? v : null;
}

function storedCountKpi(label, n, at, opened) {
  if (n == null) return { label, value: "—", sub: `se cuenta al abrir ${opened}` };
  const when = formatArClock(at);
  return { label, value: String(n), sub: when ? `al abrir ${opened} · ${when}` : `al abrir ${opened}` };
}

/** Último conteo real, una clave por tipo. Lo escribe el listado que el admin pidió. */
async function rememberKvCount(env, field, n) {
  const count = finiteCount(n);
  if (!env.AUTH_KV || count == null) return;
  const key = `usage:kv-count:${field}`;
  try {
    const prev = await env.AUTH_KV.get(key, "json");
    if (prev && finiteCount(prev.n) === count) {
      await meterBump(env, { reads: 1 });
      return;
    }
    await env.AUTH_KV.put(key, JSON.stringify({ n: count, at: new Date().toISOString() }));
    await meterBump(env, { reads: 1, writes: 1 });
  } catch {
    /* el listado que pidió el admin ya está armado */
  }
}

async function readStoredKvCounts(env) {
  const empty = { contacts: null, payments: null, academia: null };
  if (!env.AUTH_KV) return empty;
  const fields = ["contacts", "payments", "academia"];
  const rows = await Promise.all(
    fields.map(async (field) => {
      try {
        const raw = await env.AUTH_KV.get(`usage:kv-count:${field}`, "json");
        return raw && typeof raw === "object" ? raw : null;
      } catch {
        return null;
      }
    })
  );
  const out = { ...empty };
  fields.forEach((field, i) => {
    out[field] = rows[i];
  });
  return out;
}

const VERCEL_DEPLOY_LIMIT_DAY = 100; // Hobby · ventana rodante 24 h
const VERCEL_STORAGE_LIMIT_GB = 10; // Hobby Deployment Storage
const GITHUB_CORE_SOFT_LIMIT = 5000; // authenticated REST

function formatArClock(date) {
  const d = date instanceof Date ? date : new Date(date);
  if (Number.isNaN(d.getTime())) return "";
  const parts = new Intl.DateTimeFormat("es-AR", {
    timeZone: "America/Buenos_Aires",
    day: "2-digit",
    month: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(d);
  const part = (type) => parts.find((p) => p.type === type)?.value || "";
  return `${part("day")}/${part("month")} ${part("hour")}:${part("minute")} AR`;
}

/** Cuenta regresiva legible para la UI (min / h / d). */
function formatRemaining(ms, nowMs = Date.now()) {
  const n = Number(ms);
  if (!Number.isFinite(n) || n <= 0) return "";
  const diff = Math.max(0, n - nowMs);
  if (diff <= 0) return "ahora";
  const min = Math.round(diff / 60000);
  if (min < 60) return `en ${min} min`;
  const h = Math.floor(min / 60);
  const m = min % 60;
  if (h < 48) return m ? `en ${h} h ${m} min` : `en ${h} h`;
  const d = Math.floor(h / 24);
  const rh = h % 24;
  return rh ? `en ${d} d ${rh} h` : `en ${d} d`;
}

function renewLabel(absolute, ms, nowMs = Date.now()) {
  const abs = String(absolute || "").trim();
  const rel = formatRemaining(ms, nowMs);
  if (abs && rel) return `${abs} · ${rel}`;
  return abs || rel || "";
}

/** Prefija medidores para la UI vieja (lista plana) y la nueva (providers). */
function tagMeters(providerName, list, fallbackRenew = "", fallbackMs) {
  const nowMs = Date.now();
  return (Array.isArray(list) ? list : []).map((m) => {
    const ownAbs = String(m.renewsAt || "").trim();
    const ownMs = m.renewsAtMs;
    // Si el medidor trae texto propio sin timestamp (ej. retention de storage),
    // no le pegues el countdown del cupo de deploys de Vercel.
    const abs = ownAbs || fallbackRenew || "";
    const ms = ownMs != null ? ownMs : ownAbs ? undefined : fallbackMs;
    return {
      ...m,
      label: m.label?.startsWith(`${providerName} ·`) ? m.label : `${providerName} · ${m.label || ""}`,
      renewsAt: renewLabel(abs, ms, nowMs) || abs,
      renewsAtMs: ms,
    };
  });
}

/** Timestamp de un deploy Vercel (ms). */
function vercelCreatedMs(d, fallback = Date.now()) {
  const raw = d?.created ?? d?.createdAt ?? d?.creating;
  const n = Number(raw);
  if (Number.isFinite(n) && n > 0) {
    // API a veces manda segundos.
    return n < 1e12 ? n * 1000 : n;
  }
  const parsed = Date.parse(String(raw || ""));
  return Number.isFinite(parsed) ? parsed : fallback;
}

/**
 * Lista TODOS los deploys de la cuenta/equipo en la ventana (paginado).
 * Importante: el tope Hobby es de la cuenta, no de un solo projectId.
 */
async function listVercelDeploymentsWindow(env, { sinceMs, untilMs }) {
  const token = String(env.VERCEL_TOKEN || "").trim();
  const teamId = String(env.VERCEL_TEAM_ID || "").trim();
  if (!token) return { ok: false, deployments: [], error: "Sin VERCEL_TOKEN" };

  const out = [];
  let until = untilMs || Date.now();
  // Hasta 5 páginas × 100 = 500 (de sobra para el tope 100).
  for (let page = 0; page < 5; page++) {
    const url =
      `https://api.vercel.com/v6/deployments?limit=100&since=${sinceMs}&until=${until}` +
      (teamId ? `&teamId=${encodeURIComponent(teamId)}` : "");
    const res = await fetch(url, {
      headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok) {
      return {
        ok: false,
        deployments: out,
        error: json?.error?.message || `HTTP ${res.status}`,
        status: res.status,
      };
    }
    const batch = Array.isArray(json.deployments) ? json.deployments : [];
    if (!batch.length) break;
    out.push(...batch);
    const oldestInBatch = Math.min(...batch.map((d) => vercelCreatedMs(d, until)));
    // Sin más viejos en la ventana → listo.
    if (batch.length < 100 || oldestInBatch <= sinceMs) break;
    // Siguiente página: todo lo anterior al más viejo de esta tanda.
    until = oldestInBatch - 1;
  }

  const seen = new Set();
  const deployments = [];
  for (const d of out) {
    const id = String(d.uid || d.id || `${d.url}|${d.created}`);
    if (seen.has(id)) continue;
    seen.add(id);
    const createdMs = vercelCreatedMs(d);
    if (createdMs < sinceMs) continue;
    deployments.push({
      ...d,
      _createdMs: createdMs,
      _project: d.project?.name || d.name || d.url || "",
    });
  }
  deployments.sort((a, b) => a._createdMs - b._createdMs);

  return { ok: true, deployments };
}

/** Vercel Hobby: deploys en las últimas 24 h (API o estimación vía GitHub statuses). */
async function readVercelUsage(env) {
  const now = Date.now();
  const sinceMs = now - 86_400_000;
  const token = String(env.VERCEL_TOKEN || "").trim();
  const projectId = String(env.VERCEL_PROJECT_ID || "").trim();
  const teamId = String(env.VERCEL_TEAM_ID || "").trim();
  const alerts = [];
  const tips = [
    "Plan Hobby: 100 deploys / 24 h (ventana rodante de toda la cuenta, no solo este proyecto).",
    "Cuentan pushes, previews de PR y publishes del admin en cualquier proyecto del plan.",
    "Si llega a 100%, el sitio público no se actualiza; el admin, KV y Pegar en Drive siguen.",
    "Deployment Storage (10 GB Hobby): los deploys viejos se borran solos por retention (~30 días; se guardan los últimos 3 de producción y 3 recientes). Si pasás 10 GB, Vercel borra antes los no protegidos.",
  ];
  const kpis = [];

  async function countRetainedDeployments() {
    if (!token) return null;
    let retained = 0;
    let until = Date.now();
    try {
      for (let i = 0; i < 8; i++) {
        const url =
          `https://api.vercel.com/v6/deployments?limit=100&until=${until}` +
          (teamId ? `&teamId=${encodeURIComponent(teamId)}` : "");
        const res = await fetch(url, {
          headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
        });
        const json = await res.json().catch(() => ({}));
        if (!res.ok) return retained || null;
        const batch = Array.isArray(json.deployments) ? json.deployments : [];
        if (!batch.length) break;
        retained += batch.length;
        const oldest = Math.min(...batch.map((d) => vercelCreatedMs(d, until)));
        if (batch.length < 100) break;
        until = oldest - 1;
      }
    } catch {
      return retained || null;
    }
    return retained;
  }

  async function readStorageSnapshot() {
    try {
      const raw = await env.AUTH_KV?.get("usage:vercel-storage", "json");
      if (raw && Number.isFinite(Number(raw.usedGb))) {
        return {
          usedGb: Number(raw.usedGb),
          limitGb: Number(raw.limitGb) || VERCEL_STORAGE_LIMIT_GB,
          updatedAt: raw.updatedAt || "",
          source: raw.source || "kv",
        };
      }
    } catch {
      /* ignore */
    }
    return null;
  }

  async function fromGithubStatuses() {
    const owner = String(env.GITHUB_OWNER || "").trim();
    const repo = String(env.GITHUB_REPO || "").trim();
    const ghToken = String(env.GITHUB_TOKEN || "").trim();
    if (!owner || !repo || !ghToken) {
      return { used: null, blocked: false, renewsAt: "", note: "Sin GITHUB_TOKEN para estimar." };
    }
    const sinceIso = new Date(sinceMs).toISOString();
    const listRes = await fetch(
      `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/commits?since=${encodeURIComponent(sinceIso)}&per_page=100`,
      {
        headers: {
          Authorization: `Bearer ${ghToken}`,
          Accept: "application/vnd.github+json",
          "User-Agent": "padel-fb-api",
        },
      }
    );
    if (!listRes.ok) {
      return { used: null, blocked: false, renewsAt: "", note: `GitHub commits ${listRes.status}` };
    }
    const commits = await listRes.json().catch(() => []);
    let used = 0;
    let blocked = false;
    let blockedAt = 0;
    for (const c of Array.isArray(commits) ? commits.slice(0, 20) : []) {
      const sha = c?.sha;
      if (!sha) continue;
      const stRes = await fetch(
        `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/commits/${encodeURIComponent(sha)}/status`,
        {
          headers: {
            Authorization: `Bearer ${ghToken}`,
            Accept: "application/vnd.github+json",
            "User-Agent": "padel-fb-api",
          },
        }
      );
      if (!stRes.ok) continue;
      const st = await stRes.json().catch(() => ({}));
      const vercel = (st.statuses || []).filter((s) => String(s.context || "") === "Vercel");
      if (!vercel.length) continue;
      used += 1;
      for (const s of vercel) {
        if (/rate limited/i.test(String(s.description || ""))) {
          blocked = true;
          const t = Date.parse(s.created_at || s.updated_at || "");
          if (Number.isFinite(t) && t > blockedAt) blockedAt = t;
        }
      }
    }
    const renewMs = blocked && blockedAt ? blockedAt + 86_400_000 : now + 86_400_000;
    return {
      used,
      blocked,
      renewsAtMs: renewMs,
      renewsAt: formatArClock(renewMs),
      note: "Estimación solo de este repo (vía GitHub). El tope Hobby es de toda la cuenta Vercel.",
      source: "github-estimate",
    };
  }

  let used = 0;
  let blocked = false;
  let renewsAtMs = now + 86_400_000;
  let renewsAt = formatArClock(renewsAtMs);
  let oldestAtMs = 0;
  let oldestAt = "";
  let nextFrees = [];
  let source = "none";
  let note = "";
  let latestState = "";
  let latestDesc = "";
  let projectInWindow = 0;

  if (token) {
    try {
      const listed = await listVercelDeploymentsWindow(env, { sinceMs, untilMs: now });
      if (!listed.ok) {
        alerts.push({
          level: "warn",
          title: "No pude leer deploys de Vercel",
          body: listed.error || "Revisá VERCEL_TOKEN / team.",
        });
        const fb = await fromGithubStatuses();
        used = fb.used ?? 0;
        blocked = fb.blocked;
        if (fb.renewsAtMs) renewsAtMs = fb.renewsAtMs;
        renewsAt = fb.renewsAt || formatArClock(renewsAtMs);
        note = fb.note || "";
        source = fb.source || "github-estimate";
      } else {
        const deps = listed.deployments;
        used = deps.length;
        source = "vercel-api";
        note =
          "Cuenta/equipo completa (Hobby). Cuentan todos los proyectos + previews de las últimas 24 h.";
        if (projectId) {
          projectInWindow = deps.filter((d) => String(d.projectId || d.project?.id || "") === projectId).length;
        }
        if (deps.length) {
          oldestAtMs = deps[0]._createdMs;
          oldestAt = formatArClock(oldestAtMs);
          // Para volver a tener 1 cupo libre hace falta bajar a 99 en la ventana.
          const needAgeOut = Math.max(0, used - (VERCEL_DEPLOY_LIMIT_DAY - 1));
          const pivot = deps[Math.min(deps.length, Math.max(1, needAgeOut)) - 1];
          renewsAtMs = (pivot?._createdMs || oldestAtMs) + 86_400_000;
          renewsAt = formatArClock(renewsAtMs);
          // Próximos cupos (cada deploy viejo que sale de la ventana libera 1).
          const from = Math.max(0, needAgeOut - 1);
          nextFrees = deps.slice(from, from + 5).map((d, i) => ({
            n: i + 1,
            freesAtMs: d._createdMs + 86_400_000,
            freesAt: formatArClock(d._createdMs + 86_400_000),
            createdAt: formatArClock(d._createdMs),
            project: d._project,
          }));
          const last = deps[deps.length - 1];
          latestState = String(last?.readyState || last?.state || "");
          latestDesc = String(last?.name || last?.url || "");
        }
        if (used >= VERCEL_DEPLOY_LIMIT_DAY) {
          blocked = true;
          alerts.push({
            level: "critical",
            title: "Cuota de deploys Vercel agotada",
            body: `Hobby: ${used}/${VERCEL_DEPLOY_LIMIT_DAY}+ en 24 h (cuenta). Primer cupo libre: ${renewsAt}. Más viejo de la ventana: ${oldestAt}. Admin y Pegar en Drive siguen.`,
          });
        } else if (used >= Math.floor(VERCEL_DEPLOY_LIMIT_DAY * 0.85)) {
          alerts.push({
            level: "warn",
            title: `Deploys Vercel al ${pctUsed(used, VERCEL_DEPLOY_LIMIT_DAY)}%`,
            body: `Usados ${used} de ${VERCEL_DEPLOY_LIMIT_DAY}. Primer reset de cupo ~${renewsAt}.`,
          });
        }
      }
    } catch (err) {
      alerts.push({
        level: "warn",
        title: "Error al consultar Vercel",
        body: String(err?.message || err),
      });
      const fb = await fromGithubStatuses().catch(() => null);
      if (fb) {
        used = fb.used ?? 0;
        blocked = fb.blocked;
        if (fb.renewsAtMs) renewsAtMs = fb.renewsAtMs;
        renewsAt = fb.renewsAt || formatArClock(renewsAtMs);
        note = fb.note || "";
        source = fb.source || "github-estimate";
      }
    }
  } else {
    const fb = await fromGithubStatuses();
    used = fb.used ?? 0;
    blocked = fb.blocked;
    if (fb.renewsAtMs) renewsAtMs = fb.renewsAtMs;
    renewsAt = fb.renewsAt || formatArClock(renewsAtMs);
    note = fb.note || "Cargá el secret VERCEL_TOKEN para el conteo exacto de la cuenta.";
    source = fb.source || "github-estimate";
    alerts.push({
      level: "warn",
      title: "Vercel sin token de API",
      body: "Estoy estimando con los checks de GitHub de este repo. Para el número real de la cuenta, cargá VERCEL_TOKEN en el Worker.",
    });
    if (blocked) {
      alerts.push({
        level: "critical",
        title: "Vercel rate-limited (visto en GitHub)",
        body: `El último deploy falló por cuota. Reintentá ~${renewsAt}. Mientras, fixtureá en admin / Pegar en Drive.`,
      });
    }
  }

  const usedCount = Number(used) || 0;
  const deployMeter = {
    ...meterRow({
      id: "vercel-deploys",
      label: "Deploys (últimas 24 h)",
      used: Math.min(usedCount, VERCEL_DEPLOY_LIMIT_DAY),
      limit: VERCEL_DEPLOY_LIMIT_DAY,
      unit: "deploys",
      blocked,
    }),
    // Conteo real de la ventana (puede ser > limit si la API lista más).
    usedCount,
    renewsAt: renewsAt || "ventana 24 h",
    renewsAtMs,
  };

  const [storageSnap, retainedCount] = await Promise.all([readStorageSnapshot(), countRetainedDeployments()]);
  const meters = [deployMeter];

  if (storageSnap) {
    const usedGb = storageSnap.usedGb;
    const limitGb = storageSnap.limitGb || VERCEL_STORAGE_LIMIT_GB;
    const usedPct = Math.min(100, Math.round((usedGb / limitGb) * 1000) / 10);
    const leftGb = Math.max(0, Math.round((limitGb - usedGb) * 100) / 100);
    let tone = "ok";
    if (usedPct >= 90) tone = "critical";
    else if (usedPct >= 70) tone = "warn";
    meters.push({
      id: "vercel-storage",
      label: "Deployment Storage (Hobby)",
      used: usedGb,
      limit: limitGb,
      left: leftGb,
      usedPct,
      leftPct: Math.max(0, Math.round((100 - usedPct) * 10) / 10),
      unit: "GB",
      tone,
      blocked: usedPct >= 100,
      // No es un reset por reloj: Hobby libera GB cuando borra deploys viejos.
      renewsAt: "no es diario · retention ~30 d (guarda últimos 3 prod)",
    });
    if (usedPct >= 85) {
      alerts.push({
        level: usedPct >= 95 ? "critical" : "warn",
        title: `Storage Vercel al ${usedPct}%`,
        body: `${usedGb} / ${limitGb} GB. Hobby borra deploys viejos solo; si llega a 10 GB puede frenar deploys hasta liberar espacio.`,
      });
    }
  }

  kpis.push(
    {
      label: "Quedan",
      value: String(Math.max(0, VERCEL_DEPLOY_LIMIT_DAY - usedCount)),
      sub: usedCount > VERCEL_DEPLOY_LIMIT_DAY ? `${usedCount} en ventana` : "deploys libres",
    },
    {
      label: "Storage",
      value: storageSnap ? `${storageSnap.usedGb} GB` : "—",
      sub: storageSnap ? `de ${storageSnap.limitGb || VERCEL_STORAGE_LIMIT_GB} GB Hobby` : "sin dato aún",
    },
    { label: "Estado", value: blocked ? "BLOQUEADA" : "OK", sub: blocked ? "sin deploys nuevos" : "puede publicar sitio" },
    {
      label: "Primer cupo libre",
      value: renewsAt || "—",
      sub: oldestAt ? `más viejo ${oldestAt}` : "ventana 24 h",
    },
    {
      label: "Retenidos",
      value: retainedCount != null ? String(retainedCount) : "—",
      sub: "builds guardados",
    }
  );

  if (!alerts.some((a) => a.level === "critical") && !blocked && source === "vercel-api") {
    alerts.unshift({
      level: "ok",
      title: `Deploys OK · libre ${deployMeter.leftPct}%`,
      body: `Usado ${deployMeter.usedPct}% (${deployMeter.used}/${deployMeter.limit}) en 24 h (cuenta).`,
    });
  }

  return {
    id: "vercel",
    name: "Vercel",
    explain:
      "Publica el sitio estático (padel-fb.vercel.app). El tope Hobby es de toda la cuenta (todos los proyectos + previews). Si se agota, dejan de salir deploys; admin y Pegar en Drive siguen.",
    meters,
    kpis,
    alerts,
    tips,
    note,
    source,
    renewsAt,
    renewsAtMs,
    oldestAt,
    oldestAtMs,
    nextFrees,
    projectInWindow,
    usedCount,
    storage: storageSnap,
    retainedCount,
  };
}

/** GitHub REST: cuota del token que usa el Worker para publish. */
async function readGithubUsage(env) {
  const token = String(env.GITHUB_TOKEN || "").trim();
  const alerts = [];
  const tips = [
    "El Worker usa GITHUB_TOKEN para leer/publicar JSON (fixture, ranking, parejas).",
    "Tope típico autenticado: 5000 requests/hora (se renueva cada hora).",
  ];
  if (!token) {
    return {
      id: "github",
      name: "GitHub",
      explain: "API que usa el admin para publicar archivos al repo.",
      meters: [],
      kpis: [{ label: "Token", value: "Falta GITHUB_TOKEN", sub: "publish no anda" }],
      alerts: [{ level: "critical", title: "Sin GITHUB_TOKEN", body: "No se puede publicar desde el admin." }],
      tips,
    };
  }
  try {
    const res = await fetch("https://api.github.com/rate_limit", {
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/vnd.github+json",
        "User-Agent": "padel-fb-api",
      },
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok) {
      return {
        id: "github",
        name: "GitHub",
        explain: "API que usa el admin para publicar archivos al repo.",
        meters: [],
        kpis: [],
        alerts: [{ level: "warn", title: "No pude leer rate_limit", body: json?.message || `HTTP ${res.status}` }],
        tips,
      };
    }
    const core = json.resources?.core || {};
    const used = Math.max(0, Number(core.limit || GITHUB_CORE_SOFT_LIMIT) - Number(core.remaining || 0));
    const limit = Number(core.limit || GITHUB_CORE_SOFT_LIMIT);
    const resetMs = Number(core.reset || 0) * 1000;
    const renewsAt = resetMs ? formatArClock(resetMs) : "cada hora";
    const meter = {
      ...meterRow({
        id: "github-core",
        label: "API REST (esta hora)",
        used,
        limit,
        unit: "reqs",
        blocked: Number(core.remaining || 0) <= 0,
      }),
      renewsAt,
      renewsAtMs: resetMs || undefined,
    };
    if (meter.usedPct >= 90) {
      alerts.push({
        level: "warn",
        title: `GitHub API al ${meter.usedPct}%`,
        body: `Quedan ${core.remaining} requests hasta ~${renewsAt}.`,
      });
    } else {
      alerts.push({
        level: "ok",
        title: `GitHub OK · libre ${meter.leftPct}%`,
        body: `Quedan ${core.remaining} de ${limit} requests esta hora.`,
      });
    }
    return {
      id: "github",
      name: "GitHub",
      explain: "Cuota del token con el que el Worker publica commits al repo (fixture, ranking, etc.).",
      meters: [meter],
      kpis: [
        { label: "Restantes", value: String(core.remaining ?? "—"), sub: "esta hora" },
        { label: "Repo", value: `${env.GITHUB_OWNER}/${env.GITHUB_REPO}`, sub: "publish" },
      ],
      alerts,
      tips,
      renewsAt,
      renewsAtMs: resetMs || undefined,
    };
  } catch (err) {
    return {
      id: "github",
      name: "GitHub",
      explain: "API que usa el admin para publicar archivos al repo.",
      meters: [],
      kpis: [],
      alerts: [{ level: "warn", title: "Error GitHub rate_limit", body: String(err?.message || err) }],
      tips,
    };
  }
}

/** Panel admin: cuotas / alertas para no volver a tumbar inscripción-publish. */
async function readUsage(env) {
  const day = utcDay(0);
  const alerts = [];
  const tips = [
    "Los % de Cloudflare son del plan Workers Free (orientativos): 1000 escrituras y 1000 listados KV por día.",
    "Un listado KV solo corre cuando hace falta ver los datos: al abrir Parejas, Academia o Fixture (teléfonos), o al tocar Actualizar lista. Este panel no lista claves para mostrar números.",
    "Cloudflare se reinicia a las 00:00 UTC (~21:00 Argentina).",
    "Escrituras KV: login, inscripción, comprobantes y visitas (flush cada ~5 min).",
    "Si Escrituras KV llega a ~100%, se cortan inscripción y publish hasta el reset.",
  ];

  let visitsToday = 0;
  try {
    const cur = (await env.AUTH_KV?.get(`stats:day:${day}`, "json")) || null;
    await meterBump(env, { reads: 1 });
    visitsToday = Math.max(0, Number(cur?.total || 0) - Number(cur?.countries?.US || 0));
  } catch (err) {
    alerts.push({
      level: "warn",
      title: "No pude leer visitas de hoy",
      body: String(err?.message || err),
    });
  }

  let storedCounts = { contacts: null, payments: null, academia: null };
  try {
    storedCounts = await readStoredKvCounts(env);
    if (env.AUTH_KV) await meterBump(env, { reads: 3 });
  } catch (err) {
    alerts.push({
      level: "warn",
      title: "No pude leer el último conteo guardado",
      body: String(err?.message || err),
    });
  }
  const contacts = finiteCount(storedCounts.contacts?.n);
  const payments = finiteCount(storedCounts.payments?.n);
  const acad = finiteCount(storedCounts.academia?.n);

  let kvWriteStatus = "OK";
  let writeOk = true;
  // No probar put en cada refresh: 1 probe / hora (Cache API) para no gastar la cuota.
  const probeGate = `https://padel-fb-api.cache/usageprobe/${day}`;
  let skipProbe = false;
  try {
    skipProbe = Boolean(await caches.default.match(probeGate));
  } catch {
    skipProbe = false;
  }
  if (skipProbe) {
    kvWriteStatus = "OK";
    writeOk = true;
  } else {
    try {
      const probeKey = `usage:probe:${day}`;
      await env.AUTH_KV.put(probeKey, String(Date.now()), { expirationTtl: 300 });
      await meterBump(env, { writes: 1 });
      try {
        await caches.default.put(
          probeGate,
          new Response("1", { headers: { "Cache-Control": "max-age=3600", "Content-Type": "text/plain" } })
        );
      } catch {
        /* sin gate igual seguimos */
      }
    } catch (err) {
      writeOk = false;
      const msg = String(err?.message || err || "");
      if (/put\(\) limit exceeded|limit exceeded for the day/i.test(msg)) {
        kvWriteStatus = "BLOQUEADA";
        alerts.push({
          level: "critical",
          title: "Cuota diaria de escrituras KV agotada (100%)",
          body: "Inscripción, login y comprobantes fallan hasta las 00:00 UTC (~21:00 Argentina). Los datos ya publicados no se borran.",
        });
      } else {
        kvWriteStatus = "ERROR";
        alerts.push({
          level: "critical",
          title: "No se pudo escribir en KV",
          body: msg || "Error desconocido al probar escritura.",
        });
      }
    }
  }

  const meter = await meterLoad(env, day);
  const writesUsed = writeOk ? meter.writes : KV_WRITE_LIMIT_DAY;
  const readsUsed = meter.reads;
  const listsBlocked = meter.lists >= KV_LIST_LIMIT_DAY;
  const keysKnown = contacts != null && payments != null && acad != null;
  const keysUsed = keysKnown ? contacts + payments + acad : null;
  // Reset KV free: 00:00 UTC = 21:00 America/Buenos_Aires (sin DST).
  const now = new Date();
  const nextUtc = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1, 0, 0, 0));
  const resetsAtUtc = nextUtc.toISOString();
  const resetsAtLocal = formatArClock(nextUtc);

  const cfRenewMs = nextUtc.getTime();
  const meters = [
    {
      ...meterRow({
        id: "writes",
        label: "Escrituras KV (hoy)",
        used: writesUsed,
        limit: KV_WRITE_LIMIT_DAY,
        unit: "puts",
        blocked: !writeOk,
      }),
      renewsAt: resetsAtLocal,
      renewsAtMs: cfRenewMs,
    },
    {
      ...meterRow({
        id: "reads",
        label: "Lecturas KV (hoy, estimadas)",
        used: readsUsed,
        limit: KV_READ_LIMIT_DAY,
        unit: "gets",
      }),
      renewsAt: resetsAtLocal,
      renewsAtMs: cfRenewMs,
    },
    {
      ...meterRow({
        id: "lists",
        label: "Listados KV (hoy)",
        used: meter.lists,
        limit: KV_LIST_LIMIT_DAY,
        unit: "lists",
        blocked: listsBlocked,
      }),
      renewsAt: resetsAtLocal,
      renewsAtMs: cfRenewMs,
    },
    {
      ...meterRow({
        id: "visits",
        label: "Visitas web (hoy)",
        used: visitsToday,
        limit: VISITS_SOFT_LIMIT_DAY,
        unit: "hits",
      }),
      renewsAt: resetsAtLocal,
      renewsAtMs: cfRenewMs,
    },
  ];
  if (keysKnown) {
    meters.push({
      ...meterRow({
        id: "keys",
        label: "Almacenamiento (claves)",
        used: keysUsed,
        limit: KV_KEYS_SOFT_LIMIT,
        unit: "keys",
      }),
      renewsAt: "último conteo al abrir la sección",
    });
  }

  const writeMeter = meters.find((m) => m.id === "writes");
  if (writeOk && writeMeter.usedPct >= 70 && writeMeter.usedPct < 95) {
    alerts.push({
      level: "warn",
      title: `Escrituras al ${writeMeter.usedPct}%`,
      body: `Usadas ${writeMeter.used} de ${writeMeter.limit}. Queda ${writeMeter.leftPct}% (~${writeMeter.left} puts). Evitá pruebas masivas de inscripción.`,
    });
  } else if (writeOk && writeMeter.usedPct >= 95) {
    alerts.push({
      level: "critical",
      title: `Escrituras al ${writeMeter.usedPct}%`,
      body: `Queda muy poco (~${writeMeter.left} puts). Riesgo alto de corte antes del reset.`,
    });
  }

  const listMeter = meters.find((m) => m.id === "lists");
  if (listsBlocked) {
    alerts.push({
      level: "critical",
      title: "Cuota diaria de listados KV agotada",
      body: "Hasta las 21:00 AR no se pueden listar contactos, comprobantes ni la academia. Lo que se inscribe igual se guarda; el WhatsApp y el comprobante aparecen después del reset.",
    });
  } else if (listMeter.usedPct >= 70) {
    alerts.push({
      level: listMeter.usedPct >= 95 ? "critical" : "warn",
      title: `Listados KV al ${listMeter.usedPct}%`,
      body: `Usados ${listMeter.used} de ${listMeter.limit}. El listado corre al abrir Parejas, Academia o Fixture, o al tocar Actualizar lista.`,
    });
  }

  if (writeOk && visitsToday >= 400) {
    alerts.push({
      level: "warn",
      title: "Muchas visitas hoy",
      body: `Hay ${visitsToday} visitas contadas (${pctUsed(visitsToday, VISITS_SOFT_LIMIT_DAY)}% del tope suave).`,
    });
  }

  if (writeOk && !alerts.some((a) => a.level === "critical")) {
    alerts.unshift({
      level: "ok",
      title: `Escrituras OK · libre ${writeMeter.leftPct}%`,
      body: `Usado ${writeMeter.usedPct}% (${writeMeter.used}/${writeMeter.limit}). Inscripción y publish deberían andar.`,
    });
  }

  const cfMeters = tagMeters("Cloudflare", meters, resetsAtLocal, cfRenewMs);
  const cloudflare = {
    id: "cloudflare",
    name: "Cloudflare",
    explain:
      "Worker + KV: login, inscripción, comprobantes, visitas y listados. Si se agotan las escrituras o los listados, se corta esa parte hasta las 21:00 AR. Este panel no lista claves: muestra el cupo del día y el último conteo guardado.",
    meters: cfMeters,
    kpis: [
      { label: "Quedan escrituras", value: String(writeMeter.left), sub: `${writeMeter.leftPct}% libre` },
      { label: "Estado escritura", value: kvWriteStatus, sub: writeOk ? "API operativa" : "corte de escritura" },
      { label: "Visitas hoy", value: String(visitsToday), sub: "tráfico web" },
      storedCountKpi("Contactos", contacts, storedCounts.contacts?.at, "Parejas"),
      storedCountKpi("Comprobantes", payments, storedCounts.payments?.at, "Parejas"),
      storedCountKpi("Academia", acad, storedCounts.academia?.at, "Academia"),
    ],
    kpiNote:
      "Contactos, comprobantes y academia no se listan para este panel. El número queda de la última vez que abriste esa sección o tocaste Actualizar lista. No tienen por qué coincidir entre sí.",
    alerts,
    tips,
    renewsAt: renewLabel(resetsAtLocal, cfRenewMs),
    renewsAtMs: cfRenewMs,
  };

  // Cache corto de Vercel/GitHub para no martillar APIs en cada “Actualizar”.
  // v2: invalidar cache viejo al cambiar forma de meters.
  async function cachedProvider(key, loader, ttlSec = 90) {
    const url = `https://padel-fb-api.cache/usageprov/v4/${key}`;
    try {
      const hit = await caches.default.match(url);
      if (hit) {
        const j = await hit.json().catch(() => null);
        if (j && j.id) return j;
      }
    } catch {
      /* sin cache */
    }
    const fresh = await loader();
    try {
      await caches.default.put(
        url,
        new Response(JSON.stringify(fresh), {
          headers: { "Cache-Control": `max-age=${ttlSec}`, "Content-Type": "application/json" },
        })
      );
    } catch {
      /* ignore */
    }
    return fresh;
  }

  const [vercelRaw, githubRaw] = await Promise.all([
    cachedProvider("vercel", () => readVercelUsage(env), 120),
    cachedProvider("github", () => readGithubUsage(env), 60),
  ]);

  // Cartel temporal: recordar publicar la UI en Vercel (se apaga con POST /usage/hacer-deploy).
  const hideDeployBanner = (await env.AUTH_KV?.get("usage:hacer-deploy-banner").catch(() => null)) === "off";
  const hacerDeployBanner = !hideDeployBanner;
  const hacerDeployAlert = {
    id: "hacer-deploy",
    level: "warn",
    title: "HACER DEPLOY",
    body:
      "Solo esto: falta el deploy de Vercel para la UI (Consumos en 3 bloques, alerta ámbar, contraste en Resultados). No toca Fixture. Cuando esté publicado, tocá «Ocultar cartel».",
  };

  const vercel = {
    ...vercelRaw,
    meters: tagMeters("Vercel", vercelRaw.meters, vercelRaw.renewsAt, vercelRaw.renewsAtMs),
    renewsAt: renewLabel(vercelRaw.renewsAt, vercelRaw.renewsAtMs) || vercelRaw.renewsAt,
    hacerDeployBanner,
    alerts: hacerDeployBanner
      ? [hacerDeployAlert, ...((vercelRaw.alerts || []).filter((a) => a?.id !== "hacer-deploy"))]
      : (vercelRaw.alerts || []).filter((a) => a?.id !== "hacer-deploy"),
  };
  const github = {
    ...githubRaw,
    meters: tagMeters("GitHub", githubRaw.meters, githubRaw.renewsAt, githubRaw.renewsAtMs),
    renewsAt: renewLabel(githubRaw.renewsAt, githubRaw.renewsAtMs) || githubRaw.renewsAt,
  };
  const providers = [cloudflare, vercel, github];
  const allAlerts = providers.flatMap((p) =>
    (p.alerts || []).map((a) => ({ ...a, provider: p.name, providerId: p.id }))
  );
  // UI en Vercel todavía vieja (rate limit): lista plana con TODAS las barras.
  const flatMeters = [...cfMeters, ...(vercel.meters || []), ...(github.meters || [])];

  return {
    ok: writeOk,
    generatedAt: now.toISOString(),
    providers,
    // Compat con UI vieja / alertas globales
    kv: {
      writeOk,
      freeWriteBudgetHint: KV_WRITE_LIMIT_DAY,
      hitFlushSeconds: HIT_FLUSH_SECONDS,
      resetsAtUtc,
      resetsAtLocal,
    },
    storage: { contacts, payments, academia: acad, counted: keysKnown },
    kpis: {
      visitsToday,
      kvWriteStatus,
      contacts,
      payments,
      academia: acad,
      writesUsed,
      writesLeft: Math.max(0, KV_WRITE_LIMIT_DAY - writesUsed),
      writesUsedPct: writeMeter.usedPct,
      writesLeftPct: writeMeter.leftPct,
      vercelUsed: vercel.meters?.[0]?.used,
      vercelLeft: vercel.meters?.[0]?.left,
      vercelRenewsAt: vercel.renewsAt,
      githubUsed: github.meters?.[0]?.used,
      githubLeft: github.meters?.[0]?.left,
      githubRenewsAt: github.renewsAt,
    },
    meters: flatMeters,
    hacerDeployBanner,
    limits: {
      kvWritesPerDay: KV_WRITE_LIMIT_DAY,
      kvReadsPerDay: KV_READ_LIMIT_DAY,
      visitsSoftPerDay: VISITS_SOFT_LIMIT_DAY,
      keysSoft: KV_KEYS_SOFT_LIMIT,
      vercelDeploysPerDay: VERCEL_DEPLOY_LIMIT_DAY,
      kvListsPerDay: KV_LIST_LIMIT_DAY,
      note: "Cloudflare = Workers Free (KV): 1000 escrituras y 1000 listados por día. Vercel = Hobby deploys/24h. GitHub = rate_limit del token.",
    },
    alerts: allAlerts,
    tips: [
      ...(hacerDeployBanner
        ? ["HACER DEPLOY en Vercel: UI de Consumos (3 bloques) + contraste Resultados. Fixture no se toca."]
        : []),
      "Cada barra indica el proveedor: Cloudflare · … / Vercel · … / GitHub · …",
      ...tips.slice(0, 2),
      ...(vercel.tips || []).slice(0, 1),
      ...(github.tips || []).slice(0, 1),
    ],
  };
}

async function readStats(env, days = 14) {
  const n = Math.min(Math.max(Number(days) || 14, 1), 30);
  const daily = [];
  const countries = {};
  const devices = {};
  const paths = {};
  const refs = {};
  let total = 0;
  for (let i = n - 1; i >= 0; i--) {
    const day = utcDay(-i);
    const cur = (await env.AUTH_KV?.get(`stats:day:${day}`, "json")) || null;
    const noise = Number(cur?.countries?.US || 0);
    const dayTotal = Math.max(0, Number(cur?.total || 0) - noise);
    daily.push({ day, total: dayTotal });
    total += dayTotal;
    if (!cur) continue;
    mergeMaps(countries, cur.countries);
    mergeMaps(devices, cur.devices);
    mergeMaps(paths, cur.paths);
    mergeMaps(refs, cur.refs);
  }
  const namedCountries = {};
  for (const [code, count] of Object.entries(countries)) {
    if (isNoiseCountry(code)) continue;
    namedCountries[COUNTRY_NAMES[code] || code] = count;
  }
  const cleanRefs = {};
  for (const [ref, count] of Object.entries(refs)) {
    const key = isNoiseRef(ref) ? "Directo" : ref;
    cleanRefs[key] = (cleanRefs[key] || 0) + Number(count || 0);
  }
  const recentRaw = (await env.AUTH_KV?.get("stats:recent", "json")) || [];
  const recent = (Array.isArray(recentRaw) ? recentRaw : [])
    .filter((row) => !isNoiseCountry(row?.country) && row?.device !== "Bot")
    .slice(0, 50);
  return {
    days: n,
    total,
    daily,
    countries: namedCountries,
    devices,
    paths,
    refs: cleanRefs,
    recent,
  };
}

function fold(value) {
  return String(value || "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function personKey(name) {
  return fold(name).split(" ").filter(Boolean).sort().join(" ");
}

function pairKey(entry) {
  return [personKey(entry.p1), personKey(entry.p2)].sort().join("|");
}

function cleanAvailability(raw) {
  const days = {};
  for (const day of DAYS) {
    if (raw.days && Object.prototype.hasOwnProperty.call(raw.days, day)) {
      days[day] = String(raw.days[day] || "").trim().slice(0, 40);
    }
  }
  const bye = Boolean(raw.bye);
  return {
    id: `${Date.now()}-${crypto.randomUUID().slice(0, 6)}`,
    createdAt: new Date().toISOString(),
    p1: String(raw.p1 || "").trim().slice(0, 80),
    p2: String(raw.p2 || "").trim().slice(0, 80),
    cat: String(raw.cat || "").trim().slice(0, 40),
    recover: Boolean(raw.recover),
    bye,
    days: bye ? {} : days,
    note: String(raw.note || "").trim().slice(0, 500),
  };
}

function validateAvailability(entry) {
  if (!entry.p1 || !entry.p2) return "Completá los dos integrantes de la pareja.";
  if (!entry.cat) return "Elegí la categoría.";
  if (!entry.bye && !Object.keys(entry.days).length) return "Marcá al menos un día.";
  if (!entry.bye && Object.values(entry.days).some((hours) => !hours)) return "Completá todos los horarios.";
  return "";
}

async function appendAvailability(env, raw) {
  const pairId = String(raw.pairId || "").trim();
  if (!pairId) throw new Error("Elegí tu pareja. Si no aparece, inscribila primero en Inscripción de parejas.");
  const pairs = await readPairs(env);
  const pair = pairs.json.find((p) => p.id === pairId);
  if (!pair) throw new Error("No encontramos esa pareja. Inscribila primero en Inscripción de parejas.");
  const entry = { ...cleanAvailability({ ...raw, p1: pair.p1, p2: pair.p2, cat: pair.cat }), pairId };
  const error = validateAvailability(entry);
  if (error) throw new Error(error);
  for (let attempt = 0; attempt < 4; attempt++) {
    const file = await readAvailability(env);
    if (!file.json.open || deadlinePassed(file.json.deadline)) {
      throw new Error(`${closeStatus(false, file.json.deadline, "Fecha")}.`);
    }
    if (file.json.temp && pair.temp && file.json.temp !== pair.temp) {
      throw new Error(`Esa pareja está inscripta en ${pair.temp} y la fecha es de ${file.json.temp}. Inscribila para esta temporada.`);
    }
    if ((file.json.entries || []).some((row) => row.pairId === pairId || pairKey(row) === pairKey(entry))) {
      throw new Error(`Esta pareja ya está anotada en ${file.json.week || "la fecha"}.`);
    }
    const next = { ...file.json, entries: [...(file.json.entries || []), entry] };
    const saved = await writeData(env, DISP_PATH, next, file.sha, `Carga disponibilidad de ${entry.p1} / ${entry.p2} en ${file.json.week}.`);
    if (saved) return { ok: true, week: file.json.week, pair: `${entry.p1} / ${entry.p2}` };
    await new Promise((r) => setTimeout(r, 300 * (attempt + 1)));
  }
  throw new Error("Hubo muchos envíos juntos. Probá de nuevo en unos segundos.");
}

async function readFixture(env) {
  return readData(env, FIXTURE_PATH, []);
}

async function readResults(env) {
  return readData(env, RESULTS_PATH, []);
}

function coverDisplayName(pair, rankingRows) {
  const label = pairLabel(pair);
  const idx = findPairIndex(Array.isArray(rankingRows) ? rankingRows : [], label, pair.cat, pair.temp);
  return idx >= 0 ? rankingRows[idx].name || label : label;
}

/** Una pareja inscripta cubre un pendiente abierto de su misma categoría (doble jornada ok, tope 12 PJ). */
async function coverPendingMatch(env, raw) {
  const pairId = String(raw.pairId || "").trim();
  const week = String(raw.week || "").trim();
  const temp = String(raw.temp || "").trim().toUpperCase();
  const cat = String(raw.cat || "").trim();
  const home = String(raw.home || "").trim();
  if (!pairId) throw new Error("Elegí tu pareja. Tiene que estar inscripta en la temporada.");
  if (!week || !temp || !cat || !home) throw new Error("Faltan datos del partido pendiente.");
  if (!CATS.includes(cat)) throw new Error("Categoría inválida.");

  const pairs = await readPairs(env);
  const pair = pairs.json.find((p) => p.id === pairId);
  if (!pair) throw new Error("No encontramos esa pareja. Inscribila primero en Inscripción de parejas.");
  if (String(pair.temp || "").toUpperCase() !== temp) {
    throw new Error(`Esa pareja está en ${pair.temp || "otra temporada"} y el partido es de ${temp}.`);
  }
  if (pair.cat !== cat) {
    throw new Error(`Solo puede cubrir una pareja de ${cat}. ${pair.p1} / ${pair.p2} está en ${pair.cat}.`);
  }

  const rankFile = await readData(env, RANK_PATH, []);
  const rankingRows = Array.isArray(rankFile.json) ? rankFile.json : [];
  const coverName = coverDisplayName(pair, rankingRows);
  const label = pairLabel(pair);
  if (pairsMatch(coverName, home) || pairsMatch(label, home)) {
    throw new Error("No podés cubrir el partido de tu propia pareja pendiente.");
  }

  const results = await readResults(env);
  const fixture = await readFixture(env);
  const pools = [Array.isArray(results.json) ? results.json : [], Array.isArray(fixture.json) ? fixture.json : []];
  const pj = Math.max(countPairMatches(coverName, cat, temp, pools), countPairMatches(label, cat, temp, pools));
  if (pj >= MAX_PAIR_MATCHES) {
    throw new Error(`Esta pareja ya llegó a ${MAX_PAIR_MATCHES} partidos y no puede cubrir más.`);
  }

  for (let attempt = 0; attempt < 6; attempt++) {
    const file = await readFixture(env);
    const list = Array.isArray(file.json) ? structuredClone(file.json) : [];
    const idx = list.findIndex(
      (m) =>
        isPendingMatch(m) &&
        String(m.week || "") === week &&
        String(m.temp || "").toUpperCase() === temp &&
        String(m.cat || "") === cat &&
        (pairsMatch(m.home, home) || String(m.home || "") === home)
    );
    if (idx < 0) {
      throw new Error("Ese partido ya no está pendiente. Puede que alguien lo haya cubierto hace un momento.");
    }
    const next = {
      ...list[idx],
      away: coverName,
      coveredBy: pairId,
      coveredAt: new Date().toISOString(),
    };
    delete next.pending;
    delete next.reason;
    delete next.avail;
    list[idx] = next;
    const saved = await writeData(
      env,
      FIXTURE_PATH,
      list,
      file.sha,
      `Cubre pendiente de ${week}: ${home} vs ${coverName} (${cat}).`
    );
    if (saved) {
      await caches.default.delete(FIXTURE_CACHE);
      return {
        ok: true,
        week,
        temp,
        cat,
        home,
        away: coverName,
        pair: label,
        message: `Listo: ${home} vs ${coverName}. El fixture se actualiza en ~1 minuto.`,
      };
    }
    await new Promise((r) => setTimeout(r, 400 * (attempt + 1)));
  }
  throw new Error("Hubo muchos envíos juntos. Probá de nuevo en unos segundos.");
}

async function listPendingCovers(env, tempFilter = "") {
  const temp = String(tempFilter || "").toUpperCase();
  const [fixture, results, pairs, rankFile] = await Promise.all([
    readFixture(env),
    readResults(env),
    readPairs(env),
    readData(env, RANK_PATH, []),
  ]);
  const fx = Array.isArray(fixture.json) ? fixture.json : [];
  const res = Array.isArray(results.json) ? results.json : [];
  const rankingRows = Array.isArray(rankFile.json) ? rankFile.json : [];
  const pending = fx.filter((m) => isPendingMatch(m) && (!temp || String(m.temp || "").toUpperCase() === temp));
  return pending.map((m) => {
    const season = String(m.temp || "").toUpperCase();
    const cat = m.cat || "";
    const candidates = (pairs.json || [])
      .filter((p) => String(p.temp || "").toUpperCase() === season && p.cat === cat && p.p1 && p.p2)
      .map((p) => {
        const label = pairLabel(p);
        const name = coverDisplayName(p, rankingRows);
        const pj = Math.max(countPairMatches(name, cat, season, [res, fx]), countPairMatches(label, cat, season, [res, fx]));
        return { id: p.id, label: name, pj };
      })
      .filter((c) => c.pj < MAX_PAIR_MATCHES && !pairsMatch(c.label, m.home))
      .sort((a, b) => a.label.localeCompare(b.label, "es"));
    return {
      week: m.week || "",
      temp: season,
      cat,
      home: m.home || "",
      away: PENDING_AWAY,
      reason: m.reason || "",
      avail: m.avail || "",
      candidates,
    };
  });
}

function pemToArrayBuffer(pem) {
  const b64 = String(pem || "")
    .replace(/-----BEGIN [^-]+-----/g, "")
    .replace(/-----END [^-]+-----/g, "")
    .replace(/\s+/g, "");
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes.buffer;
}

function csvEscape(cell) {
  const s = String(cell ?? "");
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function sheetValuesToCsv(values = []) {
  return values.map((row) => (row || []).map(csvEscape).join(",")).join("\n");
}

async function googleServiceAccount(env) {
  const raw = String(env.GOOGLE_SERVICE_ACCOUNT || "").trim();
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    const err = new Error("El secret GOOGLE_SERVICE_ACCOUNT no es un JSON válido.");
    err.status = 500;
    throw err;
  }
}

async function googleAccessToken(sa, scope = "https://www.googleapis.com/auth/spreadsheets.readonly") {
  const now = Math.floor(Date.now() / 1000);
  const header = encodeBase64Url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const claim = encodeBase64Url(
    JSON.stringify({
      iss: sa.client_email,
      scope,
      aud: "https://oauth2.googleapis.com/token",
      iat: now,
      exp: now + 3600,
    })
  );
  const unsigned = `${header}.${claim}`;
  const key = await crypto.subtle.importKey(
    "pkcs8",
    pemToArrayBuffer(sa.private_key),
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, new TextEncoder().encode(unsigned));
  const jwt = `${unsigned}.${encodeBase64Url(new Uint8Array(sig))}`;
  const tokenRes = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion: jwt,
    }),
  });
  const tokenJson = await tokenRes.json().catch(() => ({}));
  if (!tokenRes.ok || !tokenJson.access_token) {
    const err = new Error(tokenJson.error_description || tokenJson.error || "No se pudo autenticar con Google.");
    err.status = 502;
    throw err;
  }
  return tokenJson.access_token;
}

/** Google a veces guarda horas como Date(1899,11,30,14,30,0); usamos f o parseamos v. */
function gvizCellText(cell) {
  if (!cell) return "";
  if (cell.f != null && String(cell.f).trim() !== "") return String(cell.f).trim();
  const v = cell.v;
  if (v == null || v === "") return "";
  if (typeof v === "string") {
    const m = v.match(/^Date\((\d+),(\d+),(\d+),(\d+),(\d+),(\d+)\)$/);
    if (m) {
      const hh = String(Number(m[4])).padStart(2, "0");
      const mm = String(Number(m[5])).padStart(2, "0");
      return `${hh}:${mm}`;
    }
    return v.trim();
  }
  if (typeof v === "number" && v > 0 && v < 1) {
    // fracción de día
    const mins = Math.round(v * 24 * 60);
    return `${String(Math.floor(mins / 60)).padStart(2, "0")}:${String(mins % 60).padStart(2, "0")}`;
  }
  return String(v).trim();
}

function gvizTableToCsv(table) {
  const cols = (table?.cols || []).map((c) => c.label || c.id || "");
  const rows = (table?.rows || []).map((r) => (r.c || []).map(gvizCellText));
  const header = cols.length ? cols : ["Complejo", "Cancha", "Dia", "Horario"];
  return sheetValuesToCsv([header, ...rows]);
}

/** Mapa nombre de pestaña → gid desde la vista pública (export CSV necesita gid, no el título). */
async function resolvePublicSheetGid(sheetId, week) {
  const want = String(week || "")
    .trim()
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "");
  if (!want) return null;
  const url = `https://docs.google.com/spreadsheets/d/${encodeURIComponent(sheetId)}/htmlview`;
  const res = await fetch(url, {
    redirect: "follow",
    headers: { "User-Agent": "padel-fb-api/1.0", Accept: "text/html,*/*" },
  });
  const html = await res.text();
  if (!res.ok || /accounts\.google\.com/i.test(html) || /Sign in/i.test(html)) return null;
  const re = /items\.push\(\{name:\s*"([^"]+)"[\s\S]*?gid:\s*"(\d+)"/g;
  let m;
  while ((m = re.exec(html))) {
    const name = String(m[1] || "")
      .trim()
      .toLowerCase()
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "");
    if (name === want) return m[2];
  }
  return null;
}

/**
 * Lee pestaña Fecha N.
 * Preferimos export?format=csv&gid=… (respeta rangos tipo 16:30 - 18:00).
 * gviz pierde Horario cuando la columna es datetime; queda de respaldo con SA.
 */
async function readCourtsSheetCsv(env, sheetId, week) {
  let exportFailed = false;
  try {
    const gid = await resolvePublicSheetGid(sheetId, week);
    if (gid != null) {
      const exportUrl =
        `https://docs.google.com/spreadsheets/d/${encodeURIComponent(sheetId)}/export` +
        `?format=csv&gid=${encodeURIComponent(gid)}`;
      const exportRes = await fetch(exportUrl, {
        redirect: "follow",
        headers: { "User-Agent": "padel-fb-api/1.0", Accept: "text/csv,text/plain,*/*" },
      });
      const exportCsv = await exportRes.text();
      const exportHtml =
        /<!DOCTYPE html>/i.test(exportCsv) ||
        /accounts\.google\.com/i.test(exportCsv) ||
        /Sign in/i.test(exportCsv);
      if (exportRes.ok && !exportHtml && String(exportCsv || "").trim()) return exportCsv;
      exportFailed = true;
    } else {
      exportFailed = true;
    }
  } catch {
    exportFailed = true;
  }

  const jsonUrl =
    `https://docs.google.com/spreadsheets/d/${encodeURIComponent(sheetId)}/gviz/tq` +
    `?tqx=out:json&sheet=${encodeURIComponent(week)}`;
  const jsonRes = await fetch(jsonUrl, {
    redirect: "follow",
    headers: { "User-Agent": "padel-fb-api/1.0", Accept: "application/json,text/plain,*/*" },
  });
  const raw = await jsonRes.text();
  const looksHtml = /<!DOCTYPE html>/i.test(raw) || /accounts\.google\.com/i.test(raw) || /Sign in/i.test(raw);
  if (jsonRes.ok && !looksHtml) {
    const m = raw.match(/setResponse\((\{[\s\S]*\})\);?\s*$/);
    if (m) {
      try {
        const payload = JSON.parse(m[1]);
        if (payload?.table) return gvizTableToCsv(payload.table);
      } catch {
        /* sigue con CSV gviz */
      }
    }
  }

  const csvUrl =
    `https://docs.google.com/spreadsheets/d/${encodeURIComponent(sheetId)}/gviz/tq` +
    `?tqx=out:csv&sheet=${encodeURIComponent(week)}`;
  const upstream = await fetch(csvUrl, {
    redirect: "follow",
    headers: { "User-Agent": "padel-fb-api/1.0", Accept: "text/csv,text/plain,*/*" },
  });
  const csv = await upstream.text();
  const csvHtml = /<!DOCTYPE html>/i.test(csv) || /accounts\.google\.com/i.test(csv) || /Sign in/i.test(csv);
  if (upstream.ok && !csvHtml && String(csv || "").trim()) return csv;

  const sa = await googleServiceAccount(env);
  if (!sa?.client_email || !sa?.private_key) {
    const err = new Error(
      looksHtml || csvHtml || exportFailed || !upstream.ok
        ? `No se pudo leer «${week}». Compartí el Sheet como «Cualquiera con el enlace» (Lector) y que la pestaña se llame exactamente «${week}».`
        : `La hoja «${week}» está vacía o no existe.`
    );
    err.status = looksHtml || csvHtml || exportFailed ? 403 : upstream.ok ? 404 : 502;
    throw err;
  }
  const accessToken = await googleAccessToken(sa);
  const range = `'${String(week).replace(/'/g, "''")}'!A:D`;
  const apiUrl =
    `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(sheetId)}/values/` +
    `${encodeURIComponent(range)}?majorDimension=ROWS&valueRenderOption=FORMATTED_VALUE`;
  const res = await fetch(apiUrl, {
    headers: { Authorization: `Bearer ${accessToken}`, Accept: "application/json" },
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const msg = data.error?.message || `Google Sheets ${res.status}`;
    const err = new Error(msg);
    err.status = res.status === 404 ? 404 : 502;
    throw err;
  }
  return sheetValuesToCsv(data.values || []);
}

const FIXTURE_DRIVE_HEADERS = [
  "Fecha",
  "Dia",
  "Horario",
  "Categoria",
  "Complejo",
  "Cancha",
  "Pareja 1",
  "Pareja 2",
  "Resultado",
];

const FIXED_FIXTURE_DRIVE_SHEET = "1OI6ogfmdOAQ5mz3JqP482cDPT_xp-PjWdE07k54AAiQ";

const FIXTURE_DRIVE_HEADER_KEY = {
  Fecha: "fecha",
  Dia: "dia",
  Horario: "horario",
  Categoria: "categoria",
  Complejo: "complejo",
  Cancha: "cancha",
  "Pareja 1": "pareja1",
  "Pareja 2": "pareja2",
  Resultado: "resultado",
};

function sheetsAuthError(msg, sa, status) {
  const err = new Error(
    /permission|forbidden|403/i.test(String(msg || ""))
      ? `Sin permiso de edición. Compartí el Sheet con ${sa.client_email} como Editor.`
      : msg || "Error de Google Sheets."
  );
  err.status = status === 403 ? 403 : status && status >= 400 ? status : 502;
  return err;
}

async function sheetsFetch(accessToken, url, { method = "GET", body } = {}) {
  const res = await fetch(url, {
    method,
    headers: {
      Authorization: `Bearer ${accessToken}`,
      Accept: "application/json",
      ...(body != null ? { "Content-Type": "application/json" } : {}),
    },
    ...(body != null ? { body: typeof body === "string" ? body : JSON.stringify(body) } : {}),
  });
  const json = await res.json().catch(() => ({}));
  return { res, json };
}

/** Nombre de pestaña seguro (máx 100 chars; sin : \\ / ? * [ ]). */
function fixtureSheetTitle(week) {
  const raw = String(week || "Fixture")
    .trim()
    .replace(/[:\\/?*[\]]+/g, " ")
    .replace(/\s+/g, " ")
    .slice(0, 100);
  return raw || "Fixture";
}

function isDefaultSheetTitle(title) {
  const t = String(title || "").trim().toLowerCase();
  return !t || t === "hoja 1" || t === "sheet1" || t === "sheet 1";
}

/** Encabezado + datos centrados, filtro, y columnas autoajustadas (con anchos mínimos). */
function driveSheetFormatRequests({ tabId, cols, endRow, minWidths = [] }) {
  const dataEnd = Math.max(endRow, 2);
  const requests = [
    {
      repeatCell: {
        range: { sheetId: tabId, startRowIndex: 0, endRowIndex: 1, startColumnIndex: 0, endColumnIndex: cols },
        cell: {
          userEnteredFormat: {
            textFormat: { bold: true, fontSize: 11 },
            backgroundColor: { red: 0.93, green: 0.95, blue: 0.9 },
            horizontalAlignment: "CENTER",
            verticalAlignment: "MIDDLE",
          },
        },
        fields: "userEnteredFormat(textFormat,backgroundColor,horizontalAlignment,verticalAlignment)",
      },
    },
    {
      updateSheetProperties: {
        properties: { sheetId: tabId, gridProperties: { frozenRowCount: 1 } },
        fields: "gridProperties.frozenRowCount",
      },
    },
    {
      setBasicFilter: {
        filter: {
          range: {
            sheetId: tabId,
            startRowIndex: 0,
            endRowIndex: dataEnd,
            startColumnIndex: 0,
            endColumnIndex: cols,
          },
        },
      },
    },
    {
      repeatCell: {
        range: {
          sheetId: tabId,
          startRowIndex: 1,
          endRowIndex: dataEnd,
          startColumnIndex: 0,
          endColumnIndex: cols,
        },
        cell: {
          userEnteredFormat: {
            textFormat: { bold: false, fontSize: 10 },
            horizontalAlignment: "CENTER",
            verticalAlignment: "MIDDLE",
            wrapStrategy: "WRAP",
          },
        },
        fields: "userEnteredFormat(textFormat,horizontalAlignment,verticalAlignment,wrapStrategy)",
      },
    },
    {
      autoResizeDimensions: {
        dimensions: { sheetId: tabId, dimension: "COLUMNS", startIndex: 0, endIndex: cols },
      },
    },
  ];
  for (let i = 0; i < cols; i++) {
    const px = Number(minWidths[i]) || 120;
    requests.push({
      updateDimensionProperties: {
        range: { sheetId: tabId, dimension: "COLUMNS", startIndex: i, endIndex: i + 1 },
        properties: { pixelSize: px },
        fields: "pixelSize",
      },
    });
  }
  return requests;
}

/**
 * Escribe el fixture (sin pendientes) en una pestaña = nombre de la fecha.
 * Crea la hoja si no existe y la deja primera (izq); las fechas viejas quedan a la derecha.
 * Encabezado en negrita, fila congelada, columnas autoajustadas.
 * Las filas que ya tienen resultado no se modifican ni se borran.
 */
async function writeFixtureDriveSheet(env, { sheetId, week = "", rows = [] } = {}) {
  if (!Array.isArray(rows) || !rows.length) {
    const err = new Error("No hay partidos con rival para pegar. La hoja de resultados no se tocó.");
    err.status = 400;
    throw err;
  }
  const id = String(sheetId || env.FIXTURE_DRIVE_SHEET_ID || FIXED_FIXTURE_DRIVE_SHEET)
    .trim()
    .replace(/^.*\/spreadsheets\/d\//i, "")
    .replace(/\/.*$/, "");
  if (!/^[a-zA-Z0-9-_]{20,}$/.test(id)) {
    const err = new Error("ID de Google Sheet inválido.");
    err.status = 400;
    throw err;
  }
  const sa = await googleServiceAccount(env);
  if (!sa?.client_email || !sa?.private_key) {
    const err = new Error(
      "Falta el secret GOOGLE_SERVICE_ACCOUNT en el Worker para escribir el Sheet."
    );
    err.status = 500;
    throw err;
  }
  const accessToken = await googleAccessToken(sa, "https://www.googleapis.com/auth/spreadsheets");
  const title = fixtureSheetTitle(week);
  const quoted = `'${title.replace(/'/g, "''")}'`;
  const cols = FIXTURE_DRIVE_HEADERS.length;
  const lastCol = String.fromCharCode("A".charCodeAt(0) + cols - 1); // I

  const meta = await sheetsFetch(
    accessToken,
    `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(id)}?fields=sheets.properties(sheetId,title,index)`
  );
  if (!meta.res.ok) {
    throw sheetsAuthError(meta.json.error?.message || `Google Sheets ${meta.res.status}`, sa, meta.res.status);
  }

  let tabId = null;
  let tabIndex = null;
  const want = title.toLowerCase();
  for (const s of meta.json.sheets || []) {
    const t = String(s?.properties?.title || "");
    if (t.toLowerCase() === want) {
      tabId = s.properties.sheetId;
      tabIndex = s.properties.index;
      break;
    }
  }

  if (tabId == null) {
    // index: 0 → la fecha nueva queda primera; las anteriores se corren a la derecha.
    const created = await sheetsFetch(
      accessToken,
      `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(id)}:batchUpdate`,
      {
        method: "POST",
        body: {
          requests: [
            {
              addSheet: {
                properties: {
                  title,
                  index: 0,
                  gridProperties: { frozenRowCount: 1, columnCount: cols, rowCount: Math.max(50, (rows?.length || 0) + 20) },
                },
              },
            },
          ],
        },
      }
    );
    if (!created.res.ok) {
      throw sheetsAuthError(created.json.error?.message || `No se pudo crear la hoja «${title}».`, sa, created.res.status);
    }
    tabId = created.json.replies?.[0]?.addSheet?.properties?.sheetId;
    tabIndex = 0;
    if (tabId == null) {
      const err = new Error(`No se pudo crear la hoja «${title}».`);
      err.status = 502;
      throw err;
    }
  } else if (tabIndex !== 0) {
    // Re-pegar una fecha ya existente: también la trae al frente.
    const moved = await sheetsFetch(
      accessToken,
      `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(id)}:batchUpdate`,
      {
        method: "POST",
        body: {
          requests: [
            {
              updateSheetProperties: {
                properties: { sheetId: tabId, index: 0 },
                fields: "index",
              },
            },
          ],
        },
      }
    );
    if (!moved.res.ok) {
      console.warn("fixture drive tab order", moved.json.error?.message || moved.res.status);
    } else {
      tabIndex = 0;
    }
  }

  let existingValues = [];
  if (tabId != null) {
    const read = await sheetsFetch(
      accessToken,
      `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(id)}/values/${encodeURIComponent(`${quoted}!A:${lastCol}`)}` +
        `?majorDimension=ROWS&valueRenderOption=FORMATTED_VALUE`
    );
    if (!read.res.ok) {
      throw sheetsAuthError(
        read.json.error?.message || `No se pudo leer «${title}» antes de pegar.`,
        sa,
        read.res.status
      );
    }
    existingValues = read.json.values || [];
  }

  const incoming = (rows || []).map((r) => {
    const obj = {};
    for (const h of FIXTURE_DRIVE_HEADERS) {
      const key = FIXTURE_DRIVE_HEADER_KEY[h];
      obj[key] = String(r?.[key] ?? r?.[h] ?? "");
    }
    return obj;
  });
  const merged = mergeDriveFixtureRows(parseDriveSheetValues(existingValues), incoming);
  const values = [
    FIXTURE_DRIVE_HEADERS,
    ...merged.rows.map((r) => FIXTURE_DRIVE_HEADERS.map((h) => String(r?.[FIXTURE_DRIVE_HEADER_KEY[h]] ?? ""))),
  ];
  const previousDataRows = existingValues.length > 0 ? Math.max(0, existingValues.length - 1) : 0;
  const pad = Math.max(0, previousDataRows - merged.rows.length);
  const writeValues = values.concat(Array.from({ length: pad }, () => Array(cols).fill("")));
  const endRow = values.length;

  const update = await sheetsFetch(
    accessToken,
    `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(id)}/values/${encodeURIComponent(`${quoted}!A1`)}` +
      `?valueInputOption=RAW`,
    { method: "PUT", body: { values: writeValues } }
  );
  if (!update.res.ok) {
    throw sheetsAuthError(update.json.error?.message || `No se pudo escribir «${title}».`, sa, update.res.status);
  }

  // Formato: todo centrado, columnas expandidas.
  const format = await sheetsFetch(
    accessToken,
    `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(id)}:batchUpdate`,
    {
      method: "POST",
      body: {
        requests: driveSheetFormatRequests({
          tabId,
          cols,
          endRow,
          // Fecha, Día, Horario, Cat, Complejo, Cancha, Pareja1, Pareja2, Resultado
          minWidths: [110, 110, 130, 130, 160, 100, 280, 280, 120],
        }),
      },
    }
  );
  if (!format.res.ok) {
    // Datos ya escritos: no fallamos el pegado por un tema cosmético.
    console.warn("fixture drive format", format.json.error?.message || format.res.status);
  }

  return {
    ok: true,
    sheetId: id,
    sheet: title,
    gid: tabId,
    rows: Math.max(0, values.length - 1),
    kept: merged.kept,
    url: `https://docs.google.com/spreadsheets/d/${id}/edit#gid=${tabId}`,
  };
}

const PENDING_DRIVE_HEADERS = ["Fecha", "Categoria", "Pareja", "WhatsApp 1", "WhatsApp 2", "Puede", "Nota"];
const PENDING_DRIVE_HEADER_KEY = {
  Fecha: "fecha",
  Categoria: "categoria",
  Pareja: "pareja",
  "WhatsApp 1": "whatsapp1",
  "WhatsApp 2": "whatsapp2",
  Puede: "puede",
  Nota: "nota",
};
const PENDING_DRIVE_MIN_WIDTHS = [110, 140, 280, 140, 140, 260, 320];
const FREE_COURTS_DRIVE_HEADERS = ["Fecha", "Dia", "Horario", "Complejo", "Cancha"];
const FREE_COURTS_DRIVE_HEADER_KEY = {
  Fecha: "fecha",
  Dia: "dia",
  Horario: "horario",
  Complejo: "complejo",
  Cancha: "cancha",
};
const FREE_COURTS_DRIVE_MIN_WIDTHS = [110, 110, 140, 180, 120];
const FIXED_PENDING_DRIVE_SHEET = "1-iy8HSNkDDUJg4do08aydAK1MMtfhqrWmO4PGebkxe4";
const FIXED_RECOVER_DRIVE_SHEET = "1M4OMDttW86SdOixs-uCbXyZLoPSbf-YLylZO7qwkYrQ";
const FIXED_FREE_COURTS_DRIVE_SHEET = "1yLTWLdIfrZXuho8dwXdYVuJKcDMLEHxymHXMdIv1hAs";

/**
 * Pega filas en un sheet auxiliar (pendientes, recuperan, complejos libres), una pestaña por fecha.
 * Reemplaza esa pestaña: lo que ya no figura deja de aparecer.
 * No escribe el sheet de resultados.
 */
async function writeTabDriveSheet(
  env,
  {
    sheetId,
    week = "",
    rows = [],
    label = "Sheet",
    fallbackId = "",
    headers = PENDING_DRIVE_HEADERS,
    headerKey = PENDING_DRIVE_HEADER_KEY,
    minWidths = PENDING_DRIVE_MIN_WIDTHS,
  } = {}
) {
  const id = String(sheetId || fallbackId || "")
    .trim()
    .replace(/^.*\/spreadsheets\/d\//i, "")
    .replace(/\/.*$/, "");
  if (!/^[a-zA-Z0-9-_]{20,}$/.test(id)) {
    const err = new Error(`ID del Sheet ${label} inválido.`);
    err.status = 400;
    throw err;
  }
  const colsHeaders = Array.isArray(headers) && headers.length ? headers : PENDING_DRIVE_HEADERS;
  const keyMap = headerKey && typeof headerKey === "object" ? headerKey : PENDING_DRIVE_HEADER_KEY;
  const sa = await googleServiceAccount(env);
  if (!sa?.client_email || !sa?.private_key) {
    const err = new Error("Falta el secret GOOGLE_SERVICE_ACCOUNT en el Worker para escribir el Sheet.");
    err.status = 500;
    throw err;
  }
  const accessToken = await googleAccessToken(sa, "https://www.googleapis.com/auth/spreadsheets");
  const title = fixtureSheetTitle(week);
  const quoted = `'${title.replace(/'/g, "''")}'`;
  const cols = colsHeaders.length;
  const lastCol = String.fromCharCode("A".charCodeAt(0) + cols - 1);

  const meta = await sheetsFetch(
    accessToken,
    `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(id)}?fields=sheets.properties(sheetId,title,index)`
  );
  if (!meta.res.ok) {
    throw sheetsAuthError(meta.json.error?.message || `Google Sheets ${meta.res.status}`, sa, meta.res.status);
  }

  let tabId = null;
  let tabIndex = null;
  let defaultTab = null;
  const want = title.toLowerCase();
  for (const s of meta.json.sheets || []) {
    const t = String(s?.properties?.title || "");
    if (t.toLowerCase() === want) {
      tabId = s.properties.sheetId;
      tabIndex = s.properties.index;
      break;
    }
    if (!defaultTab && isDefaultSheetTitle(t)) {
      defaultTab = { id: s.properties.sheetId, index: s.properties.index, title: t };
    }
  }

  if (tabId == null && defaultTab && (meta.json.sheets || []).length === 1) {
    // Sheet nuevo: renombrar «Hoja 1» a la fecha (evita pegar en una pestaña y mirar otra vacía).
    const renamed = await sheetsFetch(
      accessToken,
      `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(id)}:batchUpdate`,
      {
        method: "POST",
        body: {
          requests: [
            {
              updateSheetProperties: {
                properties: {
                  sheetId: defaultTab.id,
                  title,
                  index: 0,
                  gridProperties: { frozenRowCount: 1, columnCount: cols, rowCount: Math.max(50, (rows?.length || 0) + 20) },
                },
                fields: "title,index,gridProperties.frozenRowCount,gridProperties.columnCount,gridProperties.rowCount",
              },
            },
          ],
        },
      }
    );
    if (!renamed.res.ok) {
      throw sheetsAuthError(renamed.json.error?.message || `No se pudo preparar la hoja «${title}».`, sa, renamed.res.status);
    }
    tabId = defaultTab.id;
    tabIndex = 0;
  } else if (tabId == null) {
    const created = await sheetsFetch(
      accessToken,
      `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(id)}:batchUpdate`,
      {
        method: "POST",
        body: {
          requests: [
            {
              addSheet: {
                properties: {
                  title,
                  index: 0,
                  gridProperties: { frozenRowCount: 1, columnCount: cols, rowCount: Math.max(50, (rows?.length || 0) + 20) },
                },
              },
            },
          ],
        },
      }
    );
    if (!created.res.ok) {
      throw sheetsAuthError(created.json.error?.message || `No se pudo crear la hoja «${title}».`, sa, created.res.status);
    }
    tabId = created.json.replies?.[0]?.addSheet?.properties?.sheetId;
    tabIndex = 0;
    if (tabId == null) {
      const err = new Error(`No se pudo crear la hoja «${title}» en ${label}.`);
      err.status = 502;
      throw err;
    }
  } else if (tabIndex !== 0) {
    const moved = await sheetsFetch(
      accessToken,
      `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(id)}:batchUpdate`,
      {
        method: "POST",
        body: {
          requests: [
            {
              updateSheetProperties: {
                properties: { sheetId: tabId, index: 0 },
                fields: "index",
              },
            },
          ],
        },
      }
    );
    if (!moved.res.ok) console.warn(`${label} drive tab order`, moved.json.error?.message || moved.res.status);
  }

  let previousDataRows = 0;
  const read = await sheetsFetch(
    accessToken,
    `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(id)}/values/${encodeURIComponent(`${quoted}!A:${lastCol}`)}` +
      `?majorDimension=ROWS&valueRenderOption=FORMATTED_VALUE`
  );
  if (read.res.ok) previousDataRows = Math.max(0, (read.json.values || []).length - 1);

  const values = [
    colsHeaders,
    ...(rows || []).map((r) => colsHeaders.map((h) => String(r?.[keyMap[h]] ?? ""))),
  ];
  const pad = Math.max(0, previousDataRows - Math.max(0, values.length - 1));
  const writeValues = values.concat(Array.from({ length: pad }, () => Array(cols).fill("")));
  const endRow = values.length;

  const update = await sheetsFetch(
    accessToken,
    `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(id)}/values/${encodeURIComponent(`${quoted}!A1`)}` +
      `?valueInputOption=RAW`,
    { method: "PUT", body: { values: writeValues } }
  );
  if (!update.res.ok) {
    throw sheetsAuthError(update.json.error?.message || `No se pudo escribir «${title}» en ${label}.`, sa, update.res.status);
  }

  const format = await sheetsFetch(
    accessToken,
    `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(id)}:batchUpdate`,
    {
      method: "POST",
      body: {
        requests: driveSheetFormatRequests({
          tabId,
          cols,
          endRow,
          minWidths: Array.isArray(minWidths) && minWidths.length ? minWidths : PENDING_DRIVE_MIN_WIDTHS,
        }),
      },
    }
  );
  if (!format.res.ok) console.warn(`${label} drive format`, format.json.error?.message || format.res.status);

  return {
    ok: true,
    sheetId: id,
    sheet: title,
    gid: tabId,
    rows: Math.max(0, values.length - 1),
    url: `https://docs.google.com/spreadsheets/d/${id}/edit#gid=${tabId}`,
  };
}

async function writePendingDriveSheet(env, opts = {}) {
  return writeTabDriveSheet(env, {
    ...opts,
    label: opts.label || "Pendientes",
    fallbackId: env.PENDING_DRIVE_SHEET_ID || FIXED_PENDING_DRIVE_SHEET,
    headers: PENDING_DRIVE_HEADERS,
    headerKey: PENDING_DRIVE_HEADER_KEY,
    minWidths: PENDING_DRIVE_MIN_WIDTHS,
  });
}

async function writeFreeCourtsDriveSheet(env, opts = {}) {
  return writeTabDriveSheet(env, {
    ...opts,
    label: opts.label || "Complejos libres",
    fallbackId: env.FREE_COURTS_DRIVE_SHEET_ID || FIXED_FREE_COURTS_DRIVE_SHEET,
    headers: FREE_COURTS_DRIVE_HEADERS,
    headerKey: FREE_COURTS_DRIVE_HEADER_KEY,
    minWidths: FREE_COURTS_DRIVE_MIN_WIDTHS,
  });
}

export default {
  async fetch(request, env) {
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors(request, env) });
    const url = new URL(request.url);

    try {
      if (url.pathname === "/health") return response(request, env, { ok: true });

      if (url.pathname === "/auth/login" && request.method === "POST") {
        const lockedMinutes = await loginLock(env, request);
        if (lockedMinutes) {
          const wait = lockedMinutes >= 60 ? "1 hora" : lockedMinutes > 1 ? `${lockedMinutes} minutos` : "1 minuto";
          return response(request, env, { message: `Demasiados intentos fallidos. Probá de nuevo en ${wait}.` }, 429);
        }
        if (!(await allowed(env.LOGIN_LIMITER, request, "login"))) {
          return response(request, env, { message: "Demasiados intentos. Esperá un minuto y probá de nuevo." }, 429);
        }
        const body = await request.json();
        const passwordOk = await validPassword(env, body.user, body.password);
        const otpOk = passwordOk && (await validTotp(env.TOTP_SECRET, body.otp));
        if (!otpOk) {
          await loginFailed(env, request);
          return response(request, env, { message: "Datos de acceso incorrectos." }, 401);
        }
        await maybeUpgradePassword(env, body.password);
        await loginOk(request);
        return response(request, env, await createSession(env));
      }

      if (url.pathname === "/auth/logout" && request.method === "POST") {
        await revokeSession(request, env);
        return response(request, env, { ok: true });
      }

      if (url.pathname === "/admin/live" && request.method === "GET") {
        if (!(await validSession(request, env))) return response(request, env, { message: "Sesión vencida." }, 401);
        try {
          const sha = await readMainSha(env);
          const since = String(url.searchParams.get("sha") || "");
          const payload = since === sha ? { sha, changed: false } : { ...(await liveSnapshot(env, sha)), changed: true };
          const res = response(request, env, payload);
          res.headers.set("Cache-Control", "no-store");
          return res;
        } catch (err) {
          return response(request, env, { message: err.message || "No se pudo leer el sitio." }, 502);
        }
      }

      if (url.pathname === "/github" && request.method === "POST") {
        if (!(await validSession(request, env))) return response(request, env, { message: "Sesión vencida." }, 401);
        const body = await request.json();
        const method = String(body.method || "GET").toUpperCase();
        const call = adminRequest(env, String(body.path || ""), method, body.body);
        if (!call) return response(request, env, { message: "Operación no permitida desde el admin." }, 403);
        const upstream = await github(env, call.path, { method: call.method, body: call.body });
        if (call.method !== "GET" && upstream.ok) await forgetLiveSha();
        return new Response(await upstream.text(), {
          status: upstream.status,
          headers: { "Content-Type": "application/json; charset=utf-8", ...cors(request, env) },
        });
      }

      if (url.pathname === "/availability" && request.method === "POST") {
        const body = await request.json();
        if (body.website) return response(request, env, { ok: true });
        if (!(await allowed(env.FORM_LIMITER, request, "form"))) {
          return response(request, env, { message: "Muchos envíos seguidos. Esperá un minuto y probá de nuevo." }, 429);
        }
        if (!(await formDayOk(env, request, "form"))) {
          return response(request, env, { message: "Llegaste al límite de envíos por hoy. Probá mañana." }, 429);
        }
        return response(request, env, await appendAvailability(env, body));
      }

      if (url.pathname === "/fixture/courts" && request.method === "GET") {
        if (!(await validSession(request, env))) return response(request, env, { message: "Sesión vencida." }, 401);
        const week = String(url.searchParams.get("week") || "").trim();
        // Sheet fijo de canchas (Complejos); pestañas = Fecha 1, Fecha 2…
        const FIXED_COURTS_SHEET = "1OHnpx9ganzFR805yv8f5mmyYH_-o-2bNsOn9agmJcvg";
        const sheetId = String(url.searchParams.get("sheetId") || env.COURTS_SHEET_ID || FIXED_COURTS_SHEET)
          .trim()
          .replace(/^.*\/spreadsheets\/d\//i, "")
          .replace(/\/.*$/, "") || FIXED_COURTS_SHEET;
        if (!week) return response(request, env, { message: "Falta la fecha (ej. Fecha 1)." }, 400);
        if (!/^[a-zA-Z0-9-_]{20,}$/.test(sheetId)) {
          return response(request, env, { message: "ID de Google Sheet inválido." }, 400);
        }
        try {
          const csv = await readCourtsSheetCsv(env, sheetId, week);
          if (!String(csv || "").trim()) {
            return response(request, env, { message: `La hoja «${week}» está vacía o no existe en el Sheet.` }, 404);
          }
          return response(request, env, { ok: true, week, sheetId, csv });
        } catch (err) {
          return response(request, env, { message: err.message || "No se pudo leer el Sheet." }, err.status || 502);
        }
      }

      // Pega resultados + Pendientes + Recuperan + Complejos libres. Un score ya cargado no se pisa.
      if (url.pathname === "/fixture/drive" && request.method === "POST") {
        if (!(await validSession(request, env))) return response(request, env, { message: "Sesión vencida." }, 401);
        const body = await request.json().catch(() => ({}));
        const rows = Array.isArray(body?.rows) ? body.rows : [];
        const hasPending = Array.isArray(body?.pendingRows);
        const pendingRows = hasPending ? body.pendingRows : [];
        const hasRecover = Array.isArray(body?.recoverRows);
        const recoverRows = hasRecover ? body.recoverRows : [];
        const hasFreeCourts = Array.isArray(body?.freeCourtsRows);
        const freeCourtsRows = hasFreeCourts ? body.freeCourtsRows : [];
        if (!rows.length && !hasPending && !hasRecover && !hasFreeCourts) {
          return response(request, env, { message: "No hay partidos para pegar (solo se envían los que tienen rival)." }, 400);
        }
        try {
          const week = String(body.week || "").trim();
          if (!week) {
            return response(request, env, { message: "Falta la fecha (ej. Fecha 1) para elegir la hoja." }, 400);
          }
          let result = { ok: true, rows: 0, kept: 0 };
          if (rows.length) {
            result = await writeFixtureDriveSheet(env, {
              sheetId: body.sheetId || env.FIXTURE_DRIVE_SHEET_ID || FIXED_FIXTURE_DRIVE_SHEET,
              week,
              rows,
            });
          }
          let pending = null;
          let pendingError = "";
          if (hasPending) {
            try {
              pending = await writePendingDriveSheet(env, {
                sheetId: body.pendingSheetId || env.PENDING_DRIVE_SHEET_ID || FIXED_PENDING_DRIVE_SHEET,
                week,
                rows: pendingRows,
                label: "Pendientes",
              });
            } catch (err) {
              pendingError = err.message || "No se pudo pegar en Pendientes.";
            }
          }
          let recover = null;
          let recoverError = "";
          if (hasRecover) {
            try {
              recover = await writePendingDriveSheet(env, {
                sheetId: body.recoverSheetId || env.RECOVER_DRIVE_SHEET_ID || FIXED_RECOVER_DRIVE_SHEET,
                week,
                rows: recoverRows,
                label: "Recuperan",
              });
            } catch (err) {
              recoverError = err.message || "No se pudo pegar en Recuperan fecha.";
            }
          }
          let freeCourts = null;
          let freeCourtsError = "";
          if (hasFreeCourts) {
            try {
              freeCourts = await writeFreeCourtsDriveSheet(env, {
                sheetId: body.freeCourtsSheetId || env.FREE_COURTS_DRIVE_SHEET_ID || FIXED_FREE_COURTS_DRIVE_SHEET,
                week,
                rows: freeCourtsRows,
                label: "Complejos libres",
              });
            } catch (err) {
              freeCourtsError = err.message || "No se pudo pegar en Complejos libres.";
            }
          }
          return response(request, env, {
            ...result,
            pending,
            pendingError,
            recover,
            recoverError,
            freeCourts,
            freeCourtsError,
          });
        } catch (err) {
          return response(request, env, { message: err.message || "No se pudo pegar en Drive." }, err.status || 502);
        }
      }

      if (url.pathname === "/fixture/pending" && request.method === "GET") {
        const temp = String(url.searchParams.get("temp") || "").toUpperCase();
        return response(request, env, await listPendingCovers(env, temp));
      }

      if (url.pathname === "/fixture/cover" && request.method === "POST") {
        const body = await request.json();
        if (body.website) return response(request, env, { ok: true });
        if (!(await allowed(env.FORM_LIMITER, request, "form"))) {
          return response(request, env, { message: "Muchos envíos seguidos. Esperá un minuto y probá de nuevo." }, 429);
        }
        if (!(await formDayOk(env, request, "form"))) {
          return response(request, env, { message: "Llegaste al límite de envíos por hoy. Probá mañana." }, 429);
        }
        return response(request, env, await coverPendingMatch(env, body));
      }

      if (url.pathname === "/pairs" && request.method === "GET") {
        const temp = String(url.searchParams.get("temp") || "").toUpperCase();
        const list = await listPairs(env);
        return response(request, env, temp ? list.filter((p) => p.temp === temp) : list);
      }

      if (url.pathname === "/academia" && request.method === "POST") {
        const body = await request.json();
        if (body.website) return response(request, env, { ok: true });
        if (!(await allowed(env.FORM_LIMITER, request, "form"))) {
          return response(request, env, { message: "Muchos envíos seguidos. Esperá un minuto y probá de nuevo." }, 429);
        }
        if (!(await formDayOk(env, request, "form"))) {
          return response(request, env, { message: "Llegaste al límite de envíos por hoy. Probá mañana." }, 429);
        }
        return response(request, env, await saveAcademy(env, body));
      }

      if (url.pathname === "/academia" && request.method === "GET") {
        if (!(await validSession(request, env))) return response(request, env, { message: "Sesión vencida." }, 401);
        return response(request, env, await listAcademy(env));
      }

      if (url.pathname === "/academia/delete" && request.method === "POST") {
        if (!(await validSession(request, env))) return response(request, env, { message: "Sesión vencida." }, 401);
        const body = await request.json();
        return response(request, env, await deleteAcademy(env, body.id));
      }

      if (url.pathname === "/pairs/status" && request.method === "GET") {
        return response(request, env, await registrationState(env));
      }

      if (url.pathname === "/horarios/week" && request.method === "GET") {
        const target = await scheduleTarget(env);
        return response(request, env, target);
      }

      if (url.pathname === "/horarios/ver" && request.method === "POST") {
        const body = await request.json().catch(() => ({}));
        if (body.website) return response(request, env, { ok: true });
        if (!(await allowed(env.FORM_LIMITER, request, "horarios"))) {
          return response(request, env, { message: "Muchos intentos seguidos. Esperá un minuto y probá de nuevo." }, 429);
        }
        if (!(await formDayOk(env, request, "horarios"))) {
          return response(request, env, { message: "Llegaste al límite de intentos de hoy. Probá mañana." }, 429);
        }
        return response(request, env, await lookupSchedule(env, body));
      }

      if (url.pathname === "/horarios/guardar" && request.method === "POST") {
        const body = await request.json().catch(() => ({}));
        if (body.website) return response(request, env, { ok: true });
        if (!(await allowed(env.FORM_LIMITER, request, "horarios"))) {
          return response(request, env, { message: "Muchos intentos seguidos. Esperá un minuto y probá de nuevo." }, 429);
        }
        if (!(await formDayOk(env, request, "horarios"))) {
          return response(request, env, { message: "Llegaste al límite de intentos de hoy. Probá mañana." }, 429);
        }
        return response(request, env, await saveSchedule(env, body));
      }

      if (url.pathname === "/horarios" && request.method === "GET") {
        if (!(await validSession(request, env))) return response(request, env, { message: "Sesión vencida." }, 401);
        return response(request, env, await adminSchedule(env, url.searchParams.get("temp") || ""));
      }

      if (url.pathname === "/horarios" && request.method === "POST") {
        if (!(await validSession(request, env))) return response(request, env, { message: "Sesión vencida." }, 401);
        return response(request, env, await adminSaveSchedule(env, await request.json().catch(() => ({}))));
      }

      if (url.pathname === "/pairs/contacts") {
        if (!(await validSession(request, env))) return response(request, env, { message: "Sesión vencida." }, 401);
        if (request.method === "GET") return response(request, env, await listContacts(env));
        if (request.method === "POST") return response(request, env, await saveContacts(env, (await request.json()).contacts));
      }

      if (url.pathname === "/pairs/payments" && request.method === "GET") {
        if (!(await validSession(request, env))) return response(request, env, { message: "Sesión vencida." }, 401);
        return response(request, env, await listPayments(env));
      }

      if (url.pathname === "/pairs/payment" && request.method === "GET") {
        if (!(await validSession(request, env))) return response(request, env, { message: "Sesión vencida." }, 401);
        return response(request, env, await readPayment(env, url.searchParams.get("id")));
      }

      if (url.pathname === "/pairs/payment/verify" && request.method === "POST") {
        if (!(await validSession(request, env))) return response(request, env, { message: "Sesión vencida." }, 401);
        const body = await request.json();
        return response(request, env, await setPaymentVerified(env, body.id, body.verified));
      }

      if (url.pathname === "/pairs/payment/delete" && request.method === "POST") {
        if (!(await validSession(request, env))) return response(request, env, { message: "Sesión vencida." }, 401);
        const body = await request.json();
        await deletePayment(env, body.id);
        return response(request, env, { ok: true });
      }

      if (url.pathname === "/pairs" && request.method === "POST") {
        const body = await request.json();
        if (body.website) return response(request, env, { ok: true });
        if (!(await allowed(env.FORM_LIMITER, request, "form"))) {
          return response(request, env, { message: "Muchos envíos seguidos. Esperá un minuto y probá de nuevo." }, 429);
        }
        if (!(await formDayOk(env, request, "pairs"))) {
          return response(request, env, { message: "Llegaste al límite de inscripciones por hoy. Probá mañana." }, 429);
        }
        return response(request, env, await registerPair(env, body));
      }

      if (url.pathname === "/hit" && request.method === "POST") {
        if (!(await hitRateOk(env, request))) return response(request, env, { ok: true });
        let body = {};
        const ct = request.headers.get("Content-Type") || "";
        if (ct.includes("application/json")) {
          body = await request.json().catch(() => ({}));
        } else {
          const text = await request.text().catch(() => "");
          body = parseBody(text) || {};
        }
        return response(request, env, await recordHit(env, request, body));
      }

      if (url.pathname === "/stats" && request.method === "GET") {
        if (!(await validSession(request, env))) return response(request, env, { message: "Sesión vencida." }, 401);
        const days = Number(url.searchParams.get("days") || 14);
        return response(request, env, await readStats(env, days));
      }

      
      
      
      
      
      
      if (url.pathname === "/usage" && request.method === "GET") {
        if (!(await validSession(request, env))) return response(request, env, { message: "Sesión vencida." }, 401);
        return response(request, env, await readUsage(env));
      }

      // Snapshot exacto de la ventana Hobby (cuenta). Solo sesión admin.
      if (url.pathname === "/usage/vercel-window" && request.method === "GET") {
        if (!(await validSession(request, env))) {
          return response(request, env, { message: "Sesión vencida." }, 401);
        }
        const v = await readVercelUsage(env);
        const usedCount = Number(v.usedCount ?? v.meters?.[0]?.usedCount ?? v.meters?.[0]?.used) || 0;
        const snap = {
          ok: true,
          generatedAt: new Date().toISOString(),
          used: usedCount,
          limit: VERCEL_DEPLOY_LIMIT_DAY,
          blocked: usedCount >= VERCEL_DEPLOY_LIMIT_DAY,
          renewsAt: v.renewsAt,
          renewsAtMs: v.renewsAtMs,
          oldestAt: v.oldestAt,
          oldestAtMs: v.oldestAtMs,
          nextFrees: v.nextFrees || [],
          projectInWindow: v.projectInWindow,
          source: v.source,
          note: v.note,
        };
        try {
          await env.AUTH_KV?.put("usage:vercel-window", JSON.stringify(snap), { expirationTtl: 3600 });
        } catch {
          /* ignore */
        }
        return response(request, env, snap);
      }

      // Apaga el cartel temporal «HACER DEPLOY» (solo Vercel UI pendiente).
      if (url.pathname === "/usage/hacer-deploy" && request.method === "POST") {
        if (!(await validSession(request, env))) return response(request, env, { message: "Sesión vencida." }, 401);
        const body = await request.json().catch(() => ({}));
        const hide = body?.hide !== false;
        if (hide) {
          await env.AUTH_KV?.put("usage:hacer-deploy-banner", "off");
        } else {
          await env.AUTH_KV?.delete("usage:hacer-deploy-banner");
        }
        return response(request, env, { ok: true, hacerDeployBanner: !hide });
      }

      // Actualiza el GB de Deployment Storage (Hobby no lo expone por API estable).
      if (url.pathname === "/usage/vercel-storage" && request.method === "POST") {
        if (!(await validSession(request, env))) return response(request, env, { message: "Sesión vencida." }, 401);
        const body = await request.json().catch(() => ({}));
        const usedGb = Number(body?.usedGb);
        const limitGb = Number(body?.limitGb) || VERCEL_STORAGE_LIMIT_GB;
        if (!Number.isFinite(usedGb) || usedGb < 0) {
          return response(request, env, { message: "usedGb inválido." }, 400);
        }
        const snap = {
          usedGb: Math.round(usedGb * 100) / 100,
          limitGb,
          updatedAt: new Date().toISOString(),
          source: body?.source || "admin",
        };
        await env.AUTH_KV?.put("usage:vercel-storage", JSON.stringify(snap));
        return response(request, env, { ok: true, storage: snap });
      }

      return response(request, env, { message: "No encontrado." }, 404);
    } catch (error) {
      const raw = String(error?.message || error || "");
      // Cuota free de Cloudflare KV (~1000 writes/día). Sin esto, login/inscripción/publish mueren con un mensaje críptico.
      if (/KV put\(\) limit exceeded|put\(\) limit exceeded for the day/i.test(raw)) {
        return response(
          request,
          env,
          {
            message:
              "Se agotó la cuota diaria de Cloudflare KV (escrituras). Inscripción, login y comprobantes vuelven solas a las 00:00 UTC (~21:00 Argentina). No es Vercel ni falta de espacio en Google.",
          },
          503
        );
      }
      if (/list\(\) limit exceeded/i.test(raw)) {
        return response(
          request,
          env,
          {
            message:
              "Se agotó la cuota diaria de listados de Cloudflare KV. WhatsApp, comprobantes y academia se vuelven a ver a las 00:00 UTC (~21:00 Argentina). Las inscripciones nuevas se siguen guardando.",
          },
          503
        );
      }
      return response(request, env, { message: raw || "Error inesperado." }, 400);
    }
  },
};
