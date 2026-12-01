import { DAYS } from "./disponibilidad.js";
import { normalizeSeason, seasonLabel, weekNumber } from "./liga.js";

/** Sin 0/O ni 1/I: se dicta por WhatsApp y no se confunde. */
export const SCHEDULE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

/** Temporada del sistema. En juego abre horarios; el check del admin puede abrirlo o cerrarlo a mano. */
export function scheduleSeason(site) {
  const temp = normalizeSeason(site?.currentSeason);
  const live = String(site?.seasonPhase || "").toLowerCase() === "live";
  const hasManual = site && typeof site.scheduleOpen === "boolean";
  const open = Boolean(temp) && (hasManual ? site.scheduleOpen : live);
  return {
    open,
    temp,
    label: temp ? seasonLabel(temp) : "",
    manual: hasManual ? Boolean(site.scheduleOpen) : null,
  };
}

/**
 * La fecha que se puede modificar: la que todavía no está en el fixture.
 * Si la última publicada es Fecha 3, acá es Fecha 4. Cuando Fecha 4 entra al fixture, pasa a Fecha 5.
 */
export function nextScheduleWeek(matches, season) {
  const temp = String(season || "").trim().toUpperCase();
  let max = 0;
  for (const m of matches || []) {
    if (!m) continue;
    if (temp && String(m.temp || "").trim().toUpperCase() !== temp) continue;
    const n = weekNumber(m.week);
    if (n > max) max = n;
  }
  return `Fecha ${max + 1}`;
}

export function daysSnapshot(raw) {
  const days = {};
  if (!raw || typeof raw !== "object") return days;
  for (const day of DAYS) {
    const value = String(raw[day] || "").trim();
    if (value) days[day] = value;
  }
  return days;
}

export function daysEqual(a, b) {
  const left = daysSnapshot(a);
  const right = daysSnapshot(b);
  const keys = new Set([...Object.keys(left), ...Object.keys(right)]);
  for (const key of keys) {
    if ((left[key] || "") !== (right[key] || "")) return false;
  }
  return true;
}

/** «No podemos jugar» de esa fecha: se guarda como `{ noPlay: true }` en lugar de días. */
export function isNoPlay(entry) {
  return Boolean(entry && typeof entry === "object" && entry.noPlay === true);
}

export function noPlayOn(changes, week) {
  const target = String(week || "").trim();
  return Boolean(target && changes && typeof changes === "object" && isNoPlay(changes[target]));
}

/** Horario de esa fecha: el cambio, si existe y no es igual a la inscripción. Si no, la inscripción. Sin días si no juega. */
export function effectiveDays(base, changes, week) {
  const target = String(week || "").trim();
  const custom = target && changes && typeof changes === "object" ? changes[target] : null;
  if (isNoPlay(custom)) return {};
  if (custom && typeof custom === "object") {
    const snap = daysSnapshot(custom);
    if (Object.keys(snap).length && !daysEqual(base, snap)) return snap;
  }
  return daysSnapshot(base);
}

/** Solo fechas con un horario distinto al de la inscripción o marcadas «No podemos jugar». */
export function changedWeeks(base, changes) {
  const out = {};
  const map = changes && typeof changes === "object" ? changes : {};
  for (const [week, days] of Object.entries(map)) {
    if (!weekNumber(week)) continue;
    if (isNoPlay(days)) {
      out[week] = { noPlay: true };
      continue;
    }
    const snap = daysSnapshot(days);
    if (!Object.keys(snap).length || daysEqual(base, snap)) continue;
    out[week] = snap;
  }
  return out;
}

export function normalizeScheduleCode(raw) {
  return String(raw || "")
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, "");
}

export function isScheduleCode(raw) {
  const code = normalizeScheduleCode(raw);
  if (code.length !== 8) return false;
  return [...code].every((ch) => SCHEDULE_ALPHABET.includes(ch));
}

export function scheduleCodeFromBytes(bytes) {
  let out = "";
  const list = bytes || [];
  for (let i = 0; i < 8; i++) {
    const n = Number(list[i]) || 0;
    out += SCHEDULE_ALPHABET[Math.abs(n) % SCHEDULE_ALPHABET.length];
  }
  return out;
}
