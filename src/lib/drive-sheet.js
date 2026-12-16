import { isPendingMatch } from "./fixturer.js";
import { fold, pairsMatch, playersMatch, splitPair } from "./scoring.js";

export const DRIVE_FIELDS = [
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

const HEADER_ALIASES = {
  fecha: ["fecha"],
  dia: ["dia"],
  horario: ["horario"],
  categoria: ["categoria"],
  complejo: ["complejo"],
  cancha: ["cancha"],
  pareja1: ["pareja 1", "pareja1"],
  pareja2: ["pareja 2", "pareja2"],
  resultado: ["resultado", "result"],
};

function columnIndex(headerRow) {
  const cells = (headerRow || []).map((c) => fold(c));
  const idx = {};
  let hits = 0;
  for (const [key, aliases] of Object.entries(HEADER_ALIASES)) {
    const names = aliases.map((a) => fold(a));
    const at = cells.findIndex((c) => names.includes(c));
    if (at >= 0) {
      idx[key] = at;
      hits += 1;
    }
  }
  return { idx, hits };
}

/** Filas de la hoja (con o sin encabezado) → objetos de partido. */
export function parseDriveSheetValues(values = []) {
  if (!Array.isArray(values) || !values.length) return [];
  const { idx, hits } = columnIndex(values[0]);
  const header = hits >= 2;
  const map = header ? idx : Object.fromEntries(DRIVE_FIELDS.map((key, i) => [key, i]));
  const lines = header ? values.slice(1) : values;
  const rows = [];
  for (const line of lines) {
    if (!line || !line.some((c) => String(c || "").trim())) continue;
    const row = {};
    for (const key of DRIVE_FIELDS) {
      const i = map[key];
      row[key] = i == null ? "" : String(line[i] ?? "").trim();
    }
    rows.push(row);
  }
  return rows;
}

export function driveRowHasResult(row) {
  return String(row?.resultado || "").trim().length > 0;
}

/** Un solo jugador en común: cambió el integrante, es la misma ficha. */
function onePlayerContinues(oldLabel, newLabel) {
  if (!oldLabel || !newLabel || pairsMatch(oldLabel, newLabel)) return false;
  const oldP = splitPair(oldLabel);
  const newP = splitPair(newLabel);
  if (oldP.length < 2 || newP.length < 2) return false;
  const shared = newP.filter((player) => oldP.some((other) => playersMatch(player, other))).length;
  return shared === 1;
}

function categoryKey(cat) {
  return fold(String(cat || "").replace(/\s*(?:·\s*)?recupera\b.*$/i, ""));
}

function sameCategory(a, b) {
  const catA = categoryKey(a?.categoria);
  const catB = categoryKey(b?.categoria);
  return !catA || !catB || catA === catB;
}

/** Mismo partido: misma categoría y las dos parejas (aunque cambien de lado). */
export function sameDriveMatch(a, b) {
  if (!a || !b) return false;
  if (!String(a.pareja1 || "").trim() || !String(b.pareja1 || "").trim()) return false;
  if (!String(a.pareja2 || "").trim() || !String(b.pareja2 || "").trim()) return false;
  if (!sameCategory(a, b)) return false;
  const direct = pairsMatch(a.pareja1, b.pareja1) && pairsMatch(a.pareja2, b.pareja2);
  const swap = pairsMatch(a.pareja1, b.pareja2) && pairsMatch(a.pareja2, b.pareja1);
  return direct || swap;
}

/**
 * El mismo cruce después de cambiar un integrante: el rival coincide y la otra punta
 * sigue con un solo jugador. La pareja vieja no es un partido aparte.
 */
export function renamedDriveMatch(a, b) {
  if (!a || !b || sameDriveMatch(a, b)) return false;
  if (!String(a.pareja1 || "").trim() || !String(b.pareja1 || "").trim()) return false;
  if (!String(a.pareja2 || "").trim() || !String(b.pareja2 || "").trim()) return false;
  if (!sameCategory(a, b)) return false;
  const side = (left, right) => (pairsMatch(left, right) ? "same" : onePlayerContinues(left, right) ? "renamed" : "");
  const direct = side(a.pareja1, b.pareja1) === "same" && side(a.pareja2, b.pareja2) === "renamed";
  const directSwap = side(a.pareja1, b.pareja1) === "renamed" && side(a.pareja2, b.pareja2) === "same";
  const crossed = side(a.pareja1, b.pareja2) === "same" && side(a.pareja2, b.pareja1) === "renamed";
  const crossedSwap = side(a.pareja1, b.pareja2) === "renamed" && side(a.pareja2, b.pareja1) === "same";
  return direct || directSwap || crossed || crossedSwap;
}

function withRenamedPair(lockedRow, incoming) {
  const next = { ...lockedRow };
  const align = (lockedSide, incomingSide) => (onePlayerContinues(lockedSide, incomingSide) ? incomingSide : lockedSide);
  if (pairsMatch(lockedRow.pareja1, incoming.pareja1) || onePlayerContinues(lockedRow.pareja1, incoming.pareja1)) {
    next.pareja1 = align(lockedRow.pareja1, incoming.pareja1);
    next.pareja2 = align(lockedRow.pareja2, incoming.pareja2);
  } else {
    next.pareja1 = align(lockedRow.pareja1, incoming.pareja2);
    next.pareja2 = align(lockedRow.pareja2, incoming.pareja1);
  }
  next.resultado = lockedRow.resultado;
  return next;
}

/**
 * Una fila que ya tiene resultado queda igual, en su lugar.
 * El partido nuevo no se escribe ahí: ocupa otra fila.
 * A una fila sin resultado sí se le actualizan horario y parejas, con Resultado vacío.
 */
export function mergeDriveFixtureRows(existingRows = [], incomingRows = []) {
  const existing = existingRows || [];
  const incoming = incomingRows || [];
  const used = new Set();
  const out = [];
  let keptExtra = 0;

  const claim = (prev) => {
    const idx = incoming.findIndex(
      (row, i) => !used.has(i) && (sameDriveMatch(prev, row) || renamedDriveMatch(prev, row))
    );
    if (idx >= 0) used.add(idx);
    return idx;
  };

  for (const prev of existing) {
    if (driveRowHasResult(prev)) {
      out.push({ ...prev });
      // El mismo partido, aunque haya cambiado un integrante, ya tiene su fila. No se agrega otra.
      if (claim(prev) < 0) keptExtra += 1;
      continue;
    }
    const idx = claim(prev);
    if (idx < 0) continue;
    const row = incoming[idx];
    if (renamedDriveMatch(prev, row)) out.push({ ...withRenamedPair(prev, row), resultado: "" });
    else out.push({ ...row, resultado: "" });
  }

  incoming.forEach((row, i) => {
    if (used.has(i)) return;
    out.push({ ...row, resultado: "" });
  });

  return { rows: out, kept: existing.filter(driveRowHasResult).length, keptExtra };
}

const DAY_RANK = ["lunes", "martes", "miercoles", "jueves", "viernes", "sabado", "domingo"];

function dayRank(day) {
  const key = fold(day).replace(/\s/g, "");
  const i = DAY_RANK.indexOf(key);
  return i < 0 ? 99 : i;
}

function timeRank(time) {
  const m = String(time || "").match(/(\d{1,2})\s*:\s*(\d{2})/);
  if (!m) return 24 * 60 + 1;
  return Number(m[1]) * 60 + Number(m[2]);
}

/** Vacío al final, para que un complejo sin nombre no se meta arriba del grupo. */
function venueKey(venue) {
  return fold(venue) || "\uffff";
}

/**
 * Orden del Excel de partidos después de conservar los resultados.
 * complejo: agrupa el mismo complejo (aunque el partido nuevo haya quedado al final).
 * fecha: día y horario. pareja: pareja 1.
 */
export function sortDriveFixtureRows(rows = [], mode = "complejo") {
  const list = (rows || []).slice();
  const byFecha = (a, b) =>
    dayRank(a?.dia) - dayRank(b?.dia) ||
    timeRank(a?.horario) - timeRank(b?.horario) ||
    venueKey(a?.complejo).localeCompare(venueKey(b?.complejo), "es") ||
    fold(a?.cancha).localeCompare(fold(b?.cancha), "es");
  if (mode === "pareja") {
    return list.sort(
      (a, b) =>
        fold(a?.pareja1).localeCompare(fold(b?.pareja1), "es") ||
        fold(a?.pareja2).localeCompare(fold(b?.pareja2), "es") ||
        byFecha(a, b)
    );
  }
  if (mode === "fecha") {
    return list.sort(
      (a, b) => byFecha(a, b) || fold(a?.categoria).localeCompare(fold(b?.categoria), "es")
    );
  }
  return list.sort(
    (a, b) =>
      venueKey(a?.complejo).localeCompare(venueKey(b?.complejo), "es") ||
      byFecha(a, b) ||
      fold(a?.pareja1).localeCompare(fold(b?.pareja1), "es")
  );
}

function driveContactRows(matches, { includeRecover = false } = {}, puedeOf = () => "", phonesOf = () => ({})) {
  return (matches || [])
    .filter((m) => {
      if (!isPendingMatch(m) || m.notPlaying) return false;
      const owed = String(m?.recoverFrom || "").trim();
      return includeRecover ? !!owed : !owed;
    })
    .map((m) => {
      const bits = [];
      const owed = String(m?.recoverFrom || "").trim();
      if (includeRecover && owed) bits.push(`Le falta 1 partido en ${owed}.`);
      const reason = String(m?.reason || "").trim();
      if (reason) bits.push(reason);
      const phones = phonesOf(m) || {};
      return {
        // En Recuperan: la fecha en que aparecen (recoveredIn). En Pendientes: su week.
        fecha: String(
          includeRecover ? m?.recoveredIn || m?.week || "" : m?.week || ""
        ).trim(),
        categoria: String(m?.cat || "").trim(),
        pareja: String(m?.home || "").trim(),
        whatsapp1: String(phones.tel1 || phones.whatsapp1 || "").trim(),
        whatsapp2: String(phones.tel2 || phones.whatsapp2 || "").trim(),
        puede: String(puedeOf(m) || "").trim(),
        nota: bits.join(" "),
      };
    })
    .sort(
      (a, b) =>
        a.categoria.localeCompare(b.categoria, "es") || a.pareja.localeCompare(b.pareja, "es")
    );
}

/** Pendientes de la fecha (sin rival). No incluye Recuperan ni W.O. (tienen recoverFrom). */
export function pendingDriveRows(matches = [], puedeOf = () => "", phonesOf = () => ({})) {
  return driveContactRows(matches, { includeRecover: false }, puedeOf, phonesOf);
}

/** Parejas que recuperan fecha (recoverFrom), incluye ausentes por W.O. */
export function recoverDriveRows(matches = [], puedeOf = () => "", phonesOf = () => ({})) {
  return driveContactRows(matches, { includeRecover: true }, puedeOf, phonesOf);
}
