/** Visitas: registro de hits, filtros de ruido y estadísticas. */
import { clientIp, meterBump, sha256hex, siteOrigins, utcDay } from "./core.js";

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
export async function hitRateOk(env, request) {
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
export const HIT_FLUSH_SECONDS = 300;

export async function recordHit(env, request, raw) {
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

export async function readStats(env, days = 14) {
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
