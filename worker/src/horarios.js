/** Modificación de horarios: claves por pareja y cambios por fecha. */
import { cleanDays, isAbandonedPair, validateDays } from "../../src/lib/disponibilidad.js";
import {
  changedWeeks,
  daysEqual,
  daysSnapshot,
  effectiveDays,
  isNoPlay,
  isScheduleCode,
  nextScheduleWeek,
  normalizeScheduleCode,
  scheduleCodeFromBytes,
  scheduleSeason,
} from "../../src/lib/horarios.js";
import { normalizeSeason, seasonLabel, weekNumber } from "../../src/lib/liga.js";
import { FIXTURE_PATH, RESULTS_PATH, meterBump } from "./core.js";
import { readPublicData } from "./github.js";
import { readPairs } from "./pairs.js";

export async function scheduleTarget(env) {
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
    baseDays: base,
    days: effectiveDays(base, real, week),
    noPlay: isNoPlay(real[week]),
    changed: Boolean(real[week]),
  };
}

export async function adminSchedule(env, requestedTemp = "") {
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

export async function lookupSchedule(env, raw) {
  if (!env.AUTH_KV) throw new Error("Ahora no se pueden modificar horarios. Avisá a la organización.");
  const target = await scheduleTarget(env);
  assertScheduleOpen(target);
  const { week } = target;
  const pair = await pairByScheduleCode(env, raw?.code);
  if (!pair) throw new Error("Esa clave no corresponde a ninguna pareja. Pedile la clave a la organización.");
  return schedulePairView(pair, await readPairChanges(env, pair.id), week);
}

async function writeScheduleChange(env, pair, week, days, noPlay = false) {
  const next = { ...(await readPairChanges(env, pair.id)) };
  if (noPlay) next[week] = { noPlay: true };
  else if (daysEqual(pair.days, days)) delete next[week];
  else next[week] = daysSnapshot(days);
  // `{}` también se graba: así tapa lo que hubiera en el registro viejo.
  await env.AUTH_KV.put(pairChangesKey(pair.id), JSON.stringify(next));
  await meterBump(env, { reads: 2, writes: 1 });
  const saved = changedWeeks(pair.days, next);
  return { ok: true, week, changed: Boolean(saved[week]), noPlay: isNoPlay(saved[week]) };
}

export async function saveSchedule(env, raw) {
  if (!env.AUTH_KV) throw new Error("Ahora no se pueden modificar horarios. Avisá a la organización.");
  const target = await scheduleTarget(env);
  assertScheduleOpen(target);
  const { week } = target;
  const pair = await pairByScheduleCode(env, raw?.code);
  if (!pair) throw new Error("Esa clave no corresponde a ninguna pareja. Pedile la clave a la organización.");
  if (raw?.noPlay === true) return writeScheduleChange(env, pair, week, {}, true);
  const days = cleanDays(raw?.days);
  const dayError = validateDays(days);
  if (dayError) throw new Error(dayError);
  return writeScheduleChange(env, pair, week, days);
}

export async function adminSaveSchedule(env, raw) {
  if (!env.AUTH_KV) throw new Error("Falta configurar el guardado de los horarios.");
  assertScheduleOpen(await scheduleTarget(env));
  const week = String(raw?.week || "").trim();
  if (!weekNumber(week)) throw new Error("Esa fecha no es válida.");
  const { json } = await readPairs(env);
  const pair = (json || []).find((p) => p.id === raw?.id && !isAbandonedPair(p) && p.p1 && p.p2);
  if (!pair) throw new Error("No encontré esa pareja.");
  if (raw?.noPlay === true) return writeScheduleChange(env, pair, week, {}, true);
  const days = cleanDays(raw?.days);
  if (!daysEqual(pair.days, days)) {
    const dayError = validateDays(days);
    if (dayError) throw new Error(dayError);
  }
  return writeScheduleChange(env, pair, week, days);
}
