import { PENDING_AWAY, isPendingMatch, isPlaceholderPair, sideRecoveryNote } from "../lib/fixturer.js";
import { parseCourtSlotRows } from "../lib/slots.js";
import { CAT_MAP, CATS, RANK_COLS, VENUE_MAP } from "./constants.js";
import { num } from "./ui.js";

export function csvCell(v) {
  const s = String(v ?? "");
  return /[",\n;]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function downloadCsv(filename, cols, data) {
  const body = [cols.join(","), ...data.map((row) => cols.map((c) => csvCell(row[c])).join(","))].join("\n");
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob(["\uFEFF" + body + "\n"], { type: "text/csv;charset=utf-8" }));
  a.download = filename;
  a.click();
}

/** Descarga .xlsx con SheetJS (columnas + filas de objetos). */
export async function downloadXlsx(filename, cols, data, sheetName = "Fixture") {
  const XLSX = await import("xlsx");
  const rows = (data || []).map((row) => {
    const out = {};
    for (const c of cols) out[c] = row[c] ?? "";
    return out;
  });
  const ws = XLSX.utils.json_to_sheet(rows, { header: cols });
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, String(sheetName || "Fixture").slice(0, 31));
  XLSX.writeFile(wb, filename.endsWith(".xlsx") ? filename : `${filename}.xlsx`);
}

const DAY_ORDER_DL = ["lunes", "martes", "miércoles", "miercoles", "jueves", "viernes", "sábado", "sabado", "domingo"];

function dayIdxDl(d) {
  const i = DAY_ORDER_DL.indexOf(String(d || "").trim().toLowerCase());
  return i < 0 ? 99 : i;
}

/** Ordena partidos para export: fecha (día+hora) | complejo | pareja. Pendientes siempre arriba. */
export function sortMatchesForExport(matches = [], mode = "fecha") {
  const list = (matches || []).slice();
  const byFecha = (a, b) =>
    dayIdxDl(a.day) - dayIdxDl(b.day) ||
    String(a.time || "").localeCompare(String(b.time || ""), "es") ||
    String(a.venue || "").localeCompare(String(b.venue || ""), "es");
  /** Pendientes primero (sin importar si el admin tenía cancha reservada). */
  const pendingFirst = (a, b) => Number(isPendingMatch(b)) - Number(isPendingMatch(a));
  if (mode === "complejo") {
    return list.sort(
      (a, b) =>
        pendingFirst(a, b) ||
        String(a.venue || "").localeCompare(String(b.venue || ""), "es") ||
        // Dentro del mismo complejo, pendientes otra vez arriba por si rank empató.
        Number(isPendingMatch(b)) - Number(isPendingMatch(a)) ||
        byFecha(a, b) ||
        String(a.home || "").localeCompare(String(b.home || ""), "es")
    );
  }
  if (mode === "pareja") {
    return list.sort(
      (a, b) =>
        pendingFirst(a, b) ||
        String(a.home || "").localeCompare(String(b.home || ""), "es") ||
        String(a.away || "").localeCompare(String(b.away || ""), "es") ||
        byFecha(a, b)
    );
  }
  return list.sort(
    (a, b) => pendingFirst(a, b) || byFecha(a, b) || String(a.cat || "").localeCompare(String(b.cat || ""), "es")
  );
}

function pairExportName(name, note) {
  const label = String(name || "").trim();
  const debt = String(note || "").trim();
  return debt ? `${label} · ${debt}` : label;
}

export function fixtureExportRows(matches = []) {
  return matches.map((m) => {
    const pending = isPendingMatch(m);
    return {
      fecha: m.week || "",
      // Pendiente sin rival: no lleva día/horario/sede (aunque el admin haya reservado cancha).
      dia: pending ? "" : m.day || "",
      horario: pending ? "" : m.time || "",
      categoria: m.cat || "",
      complejo: pending ? "" : m.venue || "",
      cancha: pending ? "" : m.court || "",
      pareja1: pairExportName(m.home, sideRecoveryNote(m, "home")),
      pareja2: pending ? PENDING_AWAY : pairExportName(m.away, sideRecoveryNote(m, "away")),
      resultado: pending ? "" : m.result || "",
    };
  });
}

/** Etiqueta del Excel según orden: "Fecha 1- Complejos", "Fecha 1- Fecha", … */
export function fixtureExportLabel(week = "", mode = "complejo") {
  const fecha = String(week || "Fixture").trim() || "Fixture";
  const suffix =
    mode === "complejo" ? "Complejos" : mode === "pareja" ? "Parejas" : mode === "fecha" ? "Fecha" : mode || "Fixture";
  return `${fecha}- ${suffix}`;
}

export const FX_EXPORT_COLS = [
  "fecha",
  "dia",
  "horario",
  "categoria",
  "complejo",
  "cancha",
  "pareja1",
  "pareja2",
  "resultado",
];

export function splitLine(line, sep) {
  const out = [];
  let cur = "";
  let q = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') q = !q;
    else if (ch === sep && !q) {
      out.push(cur.trim());
      cur = "";
    } else cur += ch;
  }
  out.push(cur.trim());
  return out;
}

export function normCat(c) {
  const s = String(c || "").trim().toUpperCase().replace(/\s+/g, " ");
  return CAT_MAP[s] || String(c || "").trim();
}

export function normVenue(v) {
  const s = String(v || "").trim().toUpperCase();
  return VENUE_MAP[s] || String(v || "").trim();
}

export function normTime(t) {
  return String(t || "")
    .replace(/(\d):\.(?=\d)/g, "$1:")
    .replace(/\s+/g, " ")
    .trim();
}

export function splitPartido(partido) {
  const raw = String(partido || "").trim();
  const parts = raw.split(/\s+vs\.?\s+/i);
  const pair = (s) => s.trim().replace(/\s*[–—-]\s*/g, " / ");
  if (parts.length >= 2) return { home: pair(parts[0]), away: pair(parts.slice(1).join(" vs ")) };
  return { home: pair(raw), away: "" };
}

export function cleanRow(r, currentSeason = "T4") {
  return {
    name: String(r.name || "").trim(),
    cat: String(r.cat || "").trim(),
    pts: num(r.pts),
    pj: num(r.pj),
    dif: num(r.dif),
    pos: num(r.pos),
    temp: String(r.temp || currentSeason).trim().toUpperCase(),
  };
}

export function cleanMatch(m, defaults = {}, currentSeason = "T4") {
  const fromPartido =
    !m.home && !m.away && (m.partido || "")
      ? splitPartido(m.partido)
      : { home: m.home, away: m.away };
  const away = String(fromPartido.away || "").trim();
  const pendingAway = isPlaceholderPair(away) || (!!m.pending && !away);
  const extra = {};
  if (pendingAway) {
    extra.pending = true;
    if (m.reason) extra.reason = String(m.reason).trim();
    if (m.avail) extra.avail = String(m.avail).trim();
    if (m.note) extra.note = String(m.note).trim();
    // Conservar disponibilidad para poder cubrir con turnos del Drive.
    if (m.days && typeof m.days === "object") extra.days = m.days;
    if (m.homeDays && typeof m.homeDays === "object") extra.homeDays = m.homeDays;
    if (m.recoverLater) extra.recoverLater = true;
    if (m.woKey) extra.woKey = String(m.woKey).trim();
    if (m.woWinner) extra.woWinner = String(m.woWinner).trim();
  }
  if (m.recoverFrom) extra.recoverFrom = String(m.recoverFrom).trim();
  if (m.recoverFromAway) extra.recoverFromAway = String(m.recoverFromAway).trim();
  // recoveredIn también en cruces ya cubiertos (Duplicados / publicar recupero).
  if (m.recoveredIn) extra.recoveredIn = String(m.recoveredIn).trim();
  if (m.dupHold) extra.dupHold = true;
  if (m.dupReleased) extra.dupReleased = true;
  if (m.notPlaying) extra.notPlaying = true;
  const observation = String(m.observation || "").trim().slice(0, 160);
  if (observation) extra.observation = observation;
  return {
    ...extra,
    week: String(m.week || defaults.week || "").trim(),
    day: String(m.day || m.dia || "").trim(),
    date: String(m.date || "").trim(),
    temp: String(m.temp || defaults.temp || currentSeason).trim().toUpperCase(),
    cat: normCat(m.cat || m.categoria || m.categoría || ""),
    time: normTime(m.time || m.horario || m.hora || ""),
    venue: normVenue(m.venue || m.complejo || m.sede || ""),
    court: String(m.court || m.cancha || "").trim(),
    home: String(fromPartido.home || "").trim(),
    away: pendingAway ? PENDING_AWAY : away,
    result: String(m.result || m.resultado || "").trim(),
    appliedResult: String(m.appliedResult || "").trim(),
    // Cubrir con “horario cercano” (admin confirmó aflojar inscripción).
    ...(m.flexAvail ? { flexAvail: true } : {}),
  };
}

export function matchKey(m) {
  return [m.week, m.temp, m.cat, m.home, m.away, m.day, m.time]
    .map((v) => String(v || "").toLowerCase().trim())
    .join("|");
}

export const RES_IMPORT_COLS = ["fecha", "categoria", "pareja1", "pareja2", "resultado"];

function foldHeader(h) {
  return String(h || "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[_./]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function pickField(map, names) {
  for (const name of names) {
    if (map[name] != null && String(map[name]).trim() !== "") return String(map[name]).trim();
  }
  return "";
}

function importRowFromMap(map, currentSeason) {
  return cleanMatch(
    {
      week: pickField(map, ["fecha", "week", "jornada", "semana"]),
      temp: pickField(map, ["temp", "temporada", "season"]) || currentSeason,
      cat: pickField(map, ["categoria", "cat", "category"]),
      home: pickField(map, ["pareja1", "pareja 1", "home", "local", "jugador1"]),
      away: pickField(map, ["pareja2", "pareja 2", "away", "visitante", "jugador2"]),
      partido: pickField(map, ["partido", "match"]),
      result: pickField(map, ["resultado", "result", "score", "resultado final"]),
      day: pickField(map, ["dia", "day"]),
      time: pickField(map, ["horario", "hora", "time"]),
    },
    {},
    currentSeason
  );
}

/** Filas de objetos (Excel) → partidos con resultado. */
export function parseResultsImportObjects(objects, currentSeason = "T4") {
  const parsed = (objects || [])
    .map((obj) => {
      const map = {};
      Object.entries(obj || {}).forEach(([k, v]) => {
        map[foldHeader(k)] = v;
      });
      return importRowFromMap(map, currentSeason);
    })
    .filter((m) => m.home && m.away && String(m.result || "").trim());
  if (!parsed.length) {
    throw new Error(
      "No encontré filas con resultado. Columnas: fecha, categoria, pareja1, pareja2, resultado."
    );
  }
  return parsed;
}

/** CSV/texto → partidos con resultado. */
export function parseResultsImportText(text, currentSeason = "T4") {
  const raw = String(text || "").replace(/^\uFEFF/, "").trim();
  if (!raw) throw new Error("El archivo está vacío.");
  const first = raw.split(/\r?\n/, 1)[0] || "";
  const sep = first.includes("\t") ? "\t" : first.includes(";") ? ";" : ",";
  const lines = raw.split(/\r?\n/).filter((l) => l.trim());
  const header = splitLine(lines[0], sep).map(foldHeader);
  const looksHeader = header.some((h) =>
    ["fecha", "week", "jornada", "categoria", "cat", "pareja1", "pareja 1", "home", "partido", "resultado", "result"].includes(h)
  );
  if (!looksHeader) {
    throw new Error("Falta la fila de títulos: fecha, categoria, pareja1, pareja2, resultado.");
  }
  const objects = lines.slice(1).map((line) => {
    const cols = splitLine(line, sep);
    const obj = {};
    header.forEach((h, i) => {
      obj[h] = cols[i] || "";
    });
    return obj;
  });
  return parseResultsImportObjects(objects, currentSeason);
}

/** Filas de Excel/CSV → slots de cancha (Complejo, Cancha, Dia, Horario). */
export function parseCourtSlotObjects(objects) {
  const slots = parseCourtSlotRows(objects || []);
  if (!slots.length) {
    throw new Error("No encontré canchas. Columnas: Complejo, Cancha, Dia, Horario.");
  }
  return slots;
}

export function courtSlotObjectsFromText(text) {
  const raw = String(text || "").replace(/^\uFEFF/, "").trim();
  if (!raw) throw new Error("El archivo está vacío.");
  const first = raw.split(/\r?\n/, 1)[0] || "";
  const sep = first.includes("\t") ? "\t" : first.includes(";") ? ";" : ",";
  const lines = raw.split(/\r?\n/).filter((l) => l.trim());
  const header = splitLine(lines[0], sep).map(foldHeader);
  const looksHeader = header.some((h) =>
    ["complejo", "venue", "sede", "cancha", "court", "horario", "hora", "time", "dia", "day"].includes(h)
  );
  if (!looksHeader) {
    throw new Error("Falta la fila de títulos: Complejo, Cancha, Dia, Horario.");
  }
  return lines.slice(1).map((line, index) => {
    const cols = splitLine(line, sep);
    const obj = { _sheetRow: index + 2 };
    header.forEach((h, i) => {
      obj[h] = cols[i] || "";
    });
    return obj;
  });
}

export { RANK_COLS, CATS };
