/** Constantes, respuestas HTTP, base64, contadores de cupo KV y utilidades compartidas. */

// No renombrar: el hash de la clave admin depende de este salt histórico.
export const PASS_SALT = "liga-fb-admin-v1";
// Cloudflare Workers: Web Crypto PBKDF2 topea en 100_000 iteraciones.
export const PBKDF2_ITERS = 100_000;
export const SESSION_SECONDS = 3 * 86400;
const FORM_DAY_MAX = { pairs: 8, form: 12, horarios: 40 };
export const RANK_PATH = "src/data/ranking.json";
export const DISP_PATH = "src/data/disponibilidad.json";
export const PAIRS_PATH = "src/data/parejas.json";
export const PAIRS_CONFIG_PATH = "src/data/inscripcion-parejas.json";
export const FIXTURE_PATH = "src/data/fixture.json";
const FIXTURE_PENDING_PATH = "src/data/fixture-pending.json";
export const RESULTS_PATH = "src/data/results.json";
export const DAYS = ["Lunes", "Martes", "Miércoles", "Jueves", "Viernes", "Sábado"];
export const CATS = ["A Masculina", "B Masculina", "C Masculina", "A Femenino", "B Femenino", "C Femenino"];
export const PAIRS_CACHE = "https://padel-fb-api.cache/pairs";
export const FIXTURE_CACHE = "https://padel-fb-api.cache/fixture";
export const LIVE_SHA_CACHE = "https://padel-fb-api.cache/admin-live-sha";
export const LIVE_FILES = [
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

export const DATA_FILE = /^src\/data\/[a-z0-9_-]+\.json$/;
export const IMAGE_FILE = /^public\/images\/(sponsors\/)?[a-z0-9_-]+\.(png|jpg|webp|gif)$/;

export function siteOrigins(env) {
  return String(env.SITE_ORIGIN || "")
    .split(",")
    .map((origin) => origin.trim())
    .filter(Boolean);
}

export function cors(request, env) {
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

export function response(request, env, data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", ...cors(request, env) },
  });
}

export function encodeBase64Url(value) {
  const bytes = typeof value === "string" ? new TextEncoder().encode(value) : value;
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

export function encodeBase64(value) {
  const bytes = typeof value === "string" ? new TextEncoder().encode(value) : value;
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

export function decodeBase64(value) {
  const raw = String(value || "").replace(/\n/g, "");
  const clean = raw + "=".repeat((4 - (raw.length % 4)) % 4);
  const binary = atob(clean);
  const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
  return new TextDecoder().decode(bytes);
}

export function timingEqual(a, b) {
  if (a.length !== b.length) return false;
  let result = 0;
  for (let i = 0; i < a.length; i++) result |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return result === 0;
}

export async function sha256hex(value) {
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return [...new Uint8Array(hash)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

export function bytesToHex(bytes) {
  return [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

export async function formDayOk(env, request, scope) {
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

export function clientIp(request) {
  return request.headers.get("CF-Connecting-IP") || "anon";
}

export async function allowed(limiter, request, scope) {
  if (!limiter) return true;
  const { success } = await limiter.limit({ key: `${scope}:${clientIp(request)}` });
  return success;
}

// Los WhatsApp y comprobantes quedan en KV y no en el repo, que es público.
export function clip(value, max) {
  return String(value || "").replace(/\s+/g, " ").trim().slice(0, max);
}

export function utcDay(offset = 0) {
  const d = new Date();
  d.setUTCDate(d.getUTCDate() + offset);
  return d.toISOString().slice(0, 10);
} // como mucho 1 flush KV / 5 min / colo
/** Límites orientativos Workers Free (Cloudflare). */
export const KV_WRITE_LIMIT_DAY = 1000;
export const KV_LIST_LIMIT_DAY = 1000;
export const KV_READ_LIMIT_DAY = 100_000;
export const KV_KEYS_SOFT_LIMIT = 10_000;
export const VISITS_SOFT_LIMIT_DAY = 2_000;
const METER_FLUSH_SECONDS = 120;

export async function meterLoad(env, day = utcDay(0)) {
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
export async function meterBump(env, { writes = 0, reads = 0, lists = 0 } = {}) {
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

export function pctUsed(used, limit) {
  const u = Math.max(0, Number(used) || 0);
  const lim = Math.max(1, Number(limit) || 1);
  return Math.min(100, Math.round((u / lim) * 1000) / 10);
}

export function meterRow({ id, label, used, limit, unit = "", blocked = false }) {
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

export async function kvList(env, opts) {
  const page = await env.AUTH_KV.list(opts);
  await meterBump(env, { lists: 1 });
  return page;
}

export function finiteCount(n) {
  const v = Number(n);
  return Number.isFinite(v) && v >= 0 ? v : null;
}

/** Último conteo real, una clave por tipo. Lo escribe el listado que el admin pidió. */
export async function rememberKvCount(env, field, n) {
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

export function fold(value) {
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

export function pairKey(entry) {
  return [personKey(entry.p1), personKey(entry.p2)].sort().join("|");
}
