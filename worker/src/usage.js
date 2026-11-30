/** Panel de Consumos: cuotas de Cloudflare KV, Vercel y GitHub. */
import {
  KV_KEYS_SOFT_LIMIT,
  KV_LIST_LIMIT_DAY,
  KV_READ_LIMIT_DAY,
  KV_WRITE_LIMIT_DAY,
  VISITS_SOFT_LIMIT_DAY,
  finiteCount,
  meterBump,
  meterLoad,
  meterRow,
  pctUsed,
  utcDay,
} from "./core.js";
import { HIT_FLUSH_SECONDS } from "./stats.js";

const CF_KV_CACHE_SECONDS = 60;

/**
 * Uso real de KV del día (UTC) según Cloudflare, para todo el namespace: incluye lo que
 * el contador propio del Worker no ve (otras versiones, pestañas viejas). Tarda 1-2 min.
 */
async function readCloudflareKvOps(env, day) {
  if (!env.CF_ANALYTICS_TOKEN || !env.CF_ACCOUNT_ID) return null;
  const cacheUrl = `https://padel-fb-api.cache/cf-kv-ops/v1/${day}`;
  try {
    const hit = await caches.default.match(cacheUrl);
    if (hit) return hit.json();
  } catch {
    /* sin caché: se consulta */
  }
  try {
    const res = await fetch("https://api.cloudflare.com/client/v4/graphql", {
      method: "POST",
      headers: { Authorization: `Bearer ${env.CF_ANALYTICS_TOKEN}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        query:
          "query($a:String!,$d:Date!){viewer{accounts(filter:{accountTag:$a}){kvOperationsAdaptiveGroups(limit:20,filter:{date_geq:$d,date_leq:$d}){sum{requests} dimensions{actionType}}}}}",
        variables: { a: env.CF_ACCOUNT_ID, d: day },
      }),
    });
    const data = await res.json().catch(() => ({}));
    const groups = data?.data?.viewer?.accounts?.[0]?.kvOperationsAdaptiveGroups;
    if (!res.ok || !Array.isArray(groups)) return null;
    const ops = { reads: 0, writes: 0, lists: 0 };
    for (const g of groups) {
      const n = Number(g?.sum?.requests) || 0;
      const kind = g?.dimensions?.actionType;
      if (kind === "read") ops.reads += n;
      else if (kind === "write" || kind === "delete") ops.writes += n;
      else if (kind === "list") ops.lists += n;
    }
    try {
      await caches.default.put(
        cacheUrl,
        new Response(JSON.stringify(ops), {
          headers: { "Content-Type": "application/json", "Cache-Control": `max-age=${CF_KV_CACHE_SECONDS}` },
        })
      );
    } catch {
      /* la próxima vuelve a consultar */
    }
    return ops;
  } catch {
    return null;
  }
}

function storedCountKpi(label, n, at, opened) {
  if (n == null) return { label, value: "—", sub: `se cuenta al abrir ${opened}` };
  const when = formatArClock(at);
  return { label, value: String(n), sub: when ? `al abrir ${opened} · ${when}` : `al abrir ${opened}` };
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

export const VERCEL_DEPLOY_LIMIT_DAY = 100; // Hobby · ventana rodante 24 h
export const VERCEL_STORAGE_LIMIT_GB = 10; // Hobby Deployment Storage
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
export async function readVercelUsage(env) {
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
export async function readUsage(env) {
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

  const [meter, real] = await Promise.all([meterLoad(env, day), readCloudflareKvOps(env, day)]);
  const counted = real || meter;
  const writesUsed = writeOk ? counted.writes : KV_WRITE_LIMIT_DAY;
  const readsUsed = counted.reads;
  const listsUsed = counted.lists;
  const listsBlocked = listsUsed >= KV_LIST_LIMIT_DAY;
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
        label: real ? "Lecturas KV (hoy)" : "Lecturas KV (hoy, estimadas)",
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
        used: listsUsed,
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
      `Worker + KV: login, inscripción, comprobantes, visitas y listados. Si se agotan las escrituras o los listados, se corta esa parte hasta las 21:00 AR. ${
        real
          ? "Escrituras, lecturas y listados son los datos reales de Cloudflare (pueden tardar 1-2 min en reflejarse)."
          : "Escrituras, lecturas y listados son un conteo propio del Worker: no ven lo que hicieron otras versiones."
      }`,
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
