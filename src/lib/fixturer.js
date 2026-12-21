import { DAYS, isAbandonedPair, pairLabel } from "./disponibilidad.js";
import { weekKey, weekNumber } from "./liga.js";
import { findPairIndex, fold, pairsMatch, parseWalkover, playersMatch, soleContinuingPair, splitPair } from "./scoring.js";

export const MATCH_MINUTES = 90;
export const PENDING_AWAY = "Pendiente / Pendiente";
export const MAX_PAIR_MATCHES = 12;
const DAY_START = 8 * 60;
const DAY_END = 24 * 60;
const REMATCH_COST = 1000;
const TRIES = 400;

export function isPlaceholderPair(name) {
  const raw = String(name || "").trim();
  if (!raw) return true;
  return fold(raw) === fold(PENDING_AWAY);
}

export function isPendingMatch(m) {
  if (!m) return false;
  return !!m.pending || isPlaceholderPair(m.away);
}

/** Lo que ve el admin: partidos publicados más el archivo de pendientes. */
export function adminFixtureRows(published = [], pending = []) {
  const live = (Array.isArray(published) ? published : []).filter((m) => m && !isPendingMatch(m));
  const extra = (Array.isArray(pending) ? pending : []).filter((m) => m);
  return [...live, ...extra];
}

export function isRealPairMatch(m) {
  return Boolean(m && String(m.home || "").trim() && !isPlaceholderPair(m.home) && !isPlaceholderPair(m.away));
}

/**
 * Fechas de esta temporada donde el mismo cruce ya se jugó (otro week).
 * Sirve para mandar a Duplicados al cubrir pendientes / recuperan.
 */
export function rematchWeeks(match, history = []) {
  if (!isRealPairMatch(match) || isPendingMatch(match)) return [];
  const season = String(match.temp || "").toUpperCase();
  const week = match.week || "";
  const cat = match.cat || "";
  const weeks = (history || [])
    .filter((p) => {
      if (p === match) return false;
      if (!isRealPairMatch(p) || p.dupHold) return false;
      if (String(p.temp || "").toUpperCase() !== season) return false;
      if ((p.cat || "") !== cat) return false;
      if ((p.week || "") === week) return false;
      return (
        (pairsMatch(p.home, match.home) && pairsMatch(p.away, match.away)) ||
        (pairsMatch(p.home, match.away) && pairsMatch(p.away, match.home))
      );
    })
    .map((p) => p.week)
    .filter(Boolean);
  return [...new Set(weeks)].sort((a, b) => weekNumber(a) - weekNumber(b));
}

/** Pendiente que no juega esa fecha: se recupera en una fecha siguiente. */
export function isRecoverLater(m) {
  return !!(m && isPendingMatch(m) && m.recoverLater);
}

/** La pareja no juega esa fecha (queda en «No juegan» y recupera en la siguiente). */
export function isNotPlaying(m) {
  return !!(m && m.notPlaying);
}

/** «Nombre / Nombre» o «Nombre / Nombre (2)» si debe más de una fecha. */
export function recoverDebtLabel(name, count) {
  const label = String(name || "").trim();
  const n = Number(count) || 0;
  return n > 1 ? `${label} (${n})` : label;
}

/**
 * Una tarjeta por pareja. Si debe dos fechas, no se lista dos veces: el nombre lleva (2).
 * `rows` puede ser partidos o `{ m, i }`.
 */
export function groupRecoverRows(rows = []) {
  const map = new Map();
  for (const row of rows || []) {
    const m = row?.m || row;
    if (!m || !String(m.home || "").trim()) continue;
    const key = `${String(m.temp || "").toUpperCase()}|${m.cat || ""}|${fold(m.home)}`;
    if (!map.has(key)) map.set(key, []);
    const bucket = map.get(key);
    const from = String(m.recoverFrom || m.week || "").trim();
    const sameDebt = bucket.some((prev) => {
      const other = prev?.m || prev;
      return String(other.recoverFrom || other.week || "").trim() === from;
    });
    if (sameDebt) continue;
    bucket.push(row);
  }
  return [...map.values()].map((bucket) => {
    const m = bucket[0]?.m || bucket[0];
    const count = bucket.length;
    return {
      rows: bucket,
      count,
      home: m.home,
      cat: m.cat || "",
      label: recoverDebtLabel(m.home, count),
    };
  });
}

/** Pendiente traído a otra fecha para cubrir el partido que debe. */
export function isMakeupPending(m) {
  return !!(m && isPendingMatch(m) && m.recoverFrom && !m.recoverLater);
}

function pendingKind(m) {
  return m && m.recoverFrom && !m.recoverLater ? "makeup" : "normal";
}

function samePendingKind(a, b) {
  return pendingKind(a) === pendingKind(b);
}

/** El pendiente sale solo si este partido cubre esa misma fecha para la pareja. */
function pendingCoveredByMatch(pending, covered, name) {
  if (!samePendingKind(pending, covered)) return false;
  if (pendingKind(pending) === "makeup") return true;
  const credit = weekCreditForPair(covered, name);
  return !!credit && credit === String(pending.week || "").trim();
}

/** Partidos contables (ambas puntas reales) de una pareja en la temporada. */
export function countPairMatches(name, cat, temp, pools = []) {
  if (!String(name || "").trim() || isPlaceholderPair(name)) return 0;
  const season = String(temp || "").toUpperCase();
  let n = 0;
  const seen = new Set();
  for (const pool of pools) {
    for (const m of Array.isArray(pool) ? pool : []) {
      if (!isRealPairMatch(m)) continue;
      if (String(m.temp || "").toUpperCase() !== season) continue;
      if (cat && m.cat && m.cat !== cat) continue;
      const isHome = pairsMatch(m.home, name);
      const isAway = pairsMatch(m.away, name);
      if (!isHome && !isAway) continue;
      // W.O.: solo suma PJ al ganador (el ausente queda en 0, como en el ranking).
      const wo = parseWalkover(m.appliedResult || m.result);
      if (wo) {
        const won = wo.homeWin ? isHome : isAway;
        if (!won) continue;
      }
      const key = `${m.week || ""}|${m.day || ""}|${m.time || ""}|${fold(m.home)}|${fold(m.away)}`;
      if (seen.has(key)) continue;
      seen.add(key);
      n += 1;
    }
  }
  return n;
}

/** PJ de cada pareja, una sola pasada. La clave es nombre plegado + categoría + temporada. */
export function pairPjIndex(pairs = [], pools = [], temp = "") {
  const season = String(temp || "").toUpperCase();
  const index = new Map();
  for (const p of pairs || []) {
    if (!p?.p1 || !p?.p2) continue;
    const label = pairLabel(p);
    const cat = p.cat || "";
    const key = `${fold(label)}|${cat}|${season}`;
    if (index.has(key)) continue;
    index.set(key, countPairMatches(label, cat, season, pools));
  }
  return index;
}

/**
 * El borrador de una fecha reemplaza lo ya publicado de esa misma fecha.
 * Así, pasar un partido a pendiente baja el PJ en el admin antes de publicar.
 * Si el borrador no se guarda, la fecha publicada sigue contando.
 *
 * Importante: el borrador debe conservar las otras fechas (partidos reales).
 * Si al armar Fecha 2 se tiran los de Fecha 1, el PJ de «Cubrir con» queda en 0.
 */
export function draftAwarePools(results = [], published = [], draft = [], season = "") {
  const key = (m) => `${String(m?.temp || season || "").toUpperCase()}|${m?.week || ""}`;
  const weeks = new Set((draft || []).map(key));
  const rest = (published || []).filter((m) => !weeks.has(key(m)));
  return [results || [], rest, draft || []];
}

/**
 * Al cubrir un pendiente con otra pareja que también estaba pendiente,
 * saca de la lista el pendiente de quien cubrió (y cualquier duplicado del local).
 * `covered` es el partido ya convertido a cruce real.
 */
export function absorbCoveredPending(matches = [], covered, coverLabel = "") {
  if (!covered || !Array.isArray(matches)) return matches.slice();
  const week = covered.week || "";
  const temp = String(covered.temp || "").toUpperCase();
  const cover = String(coverLabel || covered.away || "").trim();
  const home = String(covered.home || "").trim();
  return matches.filter((m) => {
    if (m === covered) return true;
    if (!isPendingMatch(m)) return true;
    if ((m.week || "") !== week) return true;
    if (String(m.temp || "").toUpperCase() !== temp) return true;
    if (home && pairsMatch(m.home, home)) return !pendingCoveredByMatch(m, covered, home);
    if (cover && !isPlaceholderPair(cover) && pairsMatch(m.home, cover)) return !pendingCoveredByMatch(m, covered, cover);
    return true;
  });
}

function sameSeason(m, season) {
  return String(m?.temp || "").toUpperCase() === season;
}

function involvesPair(m, name) {
  if (!m || !name) return false;
  if (pairsMatch(m.home, name)) return true;
  return !isPendingMatch(m) && pairsMatch(m.away, name);
}

/** Un solo jugador en común: la ficha siguió, con el compañero reemplazado. */
function onePlayerContinues(oldLabel, newLabel) {
  if (!oldLabel || !newLabel || pairsMatch(oldLabel, newLabel)) return false;
  const oldP = splitPair(oldLabel);
  const newP = splitPair(newLabel);
  if (oldP.length < 2 || newP.length < 2) return false;
  const shared = newP.filter((player) => oldP.some((other) => playersMatch(player, other))).length;
  return shared === 1;
}

function uniquePairNames(labels) {
  const out = [];
  for (const label of labels || []) {
    const name = String(label || "").trim();
    if (!name || out.some((other) => pairsMatch(other, name))) continue;
    out.push(name);
  }
  return out;
}

/** Deuda explícita (no se presentó / no juega). No se cancela por el conteo de la pareja nueva. */
function keepsExplicitDebt(m) {
  if (m?.woKey) return true;
  const reason = String(m?.reason || "");
  return /no se presentó/i.test(reason) || /^no jugó/i.test(reason);
}

/** Partido de la fecha, no el que se está recuperando. */
function isWeekMatch(m) {
  return isRealPairMatch(m) && !m.recoverFrom;
}

/**
 * Esa fecha ya está cubierta para la pareja: tiene PJ (score o W.O. ganado)
 * o un partido fixtureado todavía sin resultado. Un W.O. perdido no cubre:
 * el ausente no suma PJ y esa fecha sigue debiendo recuperarse,
 * salvo que además tenga otro partido armado en la misma fecha.
 */
/**
 * Fecha que este partido le cubre a esa pareja.
 * Quien recupera una fecha anterior no suma la fecha en que se juega.
 * El local de un pendiente normal sí suma esa fecha, aunque el visitante esté recuperando.
 */
function weekCreditForPair(m, name) {
  if (!m || !name || !isRealPairMatch(m) || isPendingMatch(m)) return "";
  if (pairsMatch(m.home, name)) {
    return String(m.recoverFrom || "").trim() || String(m.week || "").trim();
  }
  if (pairsMatch(m.away, name)) {
    const awayDebt = String(m.recoverFromAway || "").trim();
    if (awayDebt) return awayDebt;
    if (String(m.recoverFrom || "").trim()) return "";
    return String(m.week || "").trim();
  }
  return "";
}

function weekCoveredForPair(pool, name, week, season) {
  const target = String(week || "").trim();
  if (!target || !name) return false;
  return (pool || []).some((m) => {
    if (!sameSeason(m, season)) return false;
    if (m.dupHold) return false;
    if (weekCreditForPair(m, name) !== target) return false;
    const result = String(m.appliedResult || m.result || "").trim();
    if (!result) return true;
    const wo = parseWalkover(result);
    if (!wo) return true;
    const home = pairsMatch(m.home, name);
    return wo.homeWin ? home : !home;
  });
}

function recoverySettled(pool, name, from, season) {
  return pool.some((m) => {
    if (!sameSeason(m, season)) return false;
    if (!(isRealPairMatch(m) || isMakeupPending(m))) return false;
    if (isPendingMatch(m)) return String(m.recoverFrom || "") === from && pairsMatch(m.home, name);
    if (pairsMatch(m.home, name) && String(m.recoverFrom || "") === from) return true;
    return pairsMatch(m.away, name) && String(m.recoverFromAway || "") === from;
  });
}

/** Texto del fixture: la fecha que no pudieron jugar. Si no coinciden, van las dos. */
export function recoveryFixtureNote(m) {
  const home = String(m?.recoverFrom || "").trim();
  const away = String(m?.recoverFromAway || "").trim();
  if (!home && !away) return "";
  if (!home || !away || away === home) return `Recuperan ${home || away}`;
  return `Recuperan ${home} y ${away}`;
}

/** Leyenda de una sola punta. Vacío si esa pareja no está recuperando. */
export function sideRecoveryNote(m, side) {
  const debt =
    side === "away" ? String(m?.recoverFromAway || "").trim() : String(m?.recoverFrom || "").trim();
  return debt ? `Recuperan ${debt}` : "";
}

function opponentRecoveryRows(matches, covered, coverLabel) {
  const list = Array.isArray(matches) ? matches : [];
  const playing = covered?.recoveredIn || covered?.week || "";
  return list.filter((m) => {
    if (!covered || m === covered || !isMakeupPending(m)) return false;
    if (!pairsMatch(m.home, coverLabel)) return false;
    if ((m.recoveredIn || "") === playing) return true;
    return !m.recoveredIn && (m.week || "") === playing;
  });
}

/** Fechas que quien cubre todavía tiene en Recuperan para la fecha en que se arma el partido. */
export function opponentRecoveryDebts(matches = [], covered, coverLabel = "") {
  const debts = [];
  for (const m of opponentRecoveryRows(matches, covered, coverLabel)) {
    const from = String(m.recoverFrom || m.week || "").trim();
    if (from && !debts.includes(from)) debts.push(from);
  }
  return debts.sort((a, b) => weekNumber(a) - weekNumber(b));
}

/**
 * Si quien cubre también está en Recuperan de esta fecha, consume una sola deuda
 * y la devuelve para anotarla en el partido.
 * Con `wanted`, consume esa fecha. Sin `wanted`, usa la misma fecha del pendiente
 * si existe; si no, la más vieja.
 */
export function takeOpponentRecovery(matches = [], covered, coverLabel = "", wanted = "") {
  const list = Array.isArray(matches) ? matches.slice() : [];
  const rows = opponentRecoveryRows(list, covered, coverLabel);
  if (!rows.length) return { matches: list, debt: "" };
  const want = String(wanted || "").trim();
  const prefer = String(covered?.recoverFrom || "").trim();
  const pick = want
    ? rows.find((m) => String(m.recoverFrom || m.week || "").trim() === want)
    : rows.find((m) => String(m.recoverFrom || m.week || "").trim() === prefer) ||
      rows.slice().sort((a, b) => weekNumber(a.recoverFrom || a.week) - weekNumber(b.recoverFrom || b.week))[0];
  if (!pick) return { matches: list, debt: "" };
  return {
    matches: list.filter((m) => m !== pick),
    debt: String(pick.recoverFrom || pick.week || "").trim(),
  };
}

function sameTeams(a, b) {
  if (!a || !b) return false;
  return (
    (pairsMatch(a.home, b.home) && pairsMatch(a.away, b.away)) ||
    (pairsMatch(a.home, b.away) && pairsMatch(a.away, b.home))
  );
}

/**
 * El pendiente de recupero sigue en la fecha que falta (`recoverFrom`).
 * El partido ya armado se ve en la fecha en que se juega (`recoveredIn`).
 */
export function normalizeRecoveryWeeks(matches = []) {
  const list = Array.isArray(matches) ? matches.slice() : [];
  let changed = 0;
  for (const m of list) {
    const owed = String(m?.recoverFrom || "").trim();
    if (!owed || m.recoverLater) continue;
    const playing = String(m?.recoveredIn || "").trim();
    const scheduled = playing && !isPendingMatch(m) && isRealPairMatch(m);
    if (scheduled) {
      if ((m.week || "") !== playing) {
        m.week = playing;
        changed += 1;
      }
      continue;
    }
    if ((m.week || "") === owed) continue;
    if (!m.recoveredIn) m.recoveredIn = m.week || "";
    m.week = owed;
    changed += 1;
  }
  const makeups = list.filter(isMakeupPending);
  const next = list.filter((m) => {
    // «No juegan» convive con el recupero de esa misma fecha: no es un pendiente duplicado.
    if (!isPendingMatch(m) || m.recoverFrom || m.recoverLater || m.notPlaying) return true;
    const dup = makeups.some(
      (k) =>
        (k.week || "") === (m.week || "") &&
        String(k.temp || "").toUpperCase() === String(m.temp || "").toUpperCase() &&
        (k.cat || "") === (m.cat || "") &&
        pairsMatch(k.home, m.home)
    );
    if (dup) changed += 1;
    return !dup;
  });
  return { matches: next, changed };
}

/**
 * Un partido ya cubierto que recupera una fecha anterior se publica en esa fecha.
 * Si la fecha sigue en el fixture, se suma ahí. Si ya pasó a resultados, se suma al historial.
 * No reemplaza el resto de los partidos de esa fecha.
 */
export function fileOwedRecoveries({ published = [], results = [], owed = [] } = {}) {
  const live = published.slice();
  const archive = results.slice();
  const liveWeeks = new Set(live.map((m) => weekKey(m)));
  for (const rec of owed) {
    if (!rec?.recoverFrom) continue;
    const key = weekKey(rec);
    const same = (m) => weekKey(m) === key && sameTeams(m, rec);
    if (liveWeeks.has(key)) {
      const idx = live.findIndex(same);
      if (idx >= 0) live[idx] = rec;
      else live.push(rec);
    } else {
      const idx = archive.findIndex(same);
      if (idx >= 0) {
        archive[idx] = { ...archive[idx], ...rec, result: rec.result || archive[idx].result || "" };
      } else archive.push(rec);
    }
  }
  return { published: live, results: archive };
}

/**
 * Marca en la fecha que se arma a quien tiene menos partidos que el resto de su categoría.
 * En Fecha 2, quien tiene 0 partidos jugados recupera Fecha 1.
 * El partido queda en la fecha que falta: no se copia como un segundo partido de esta fecha.
 * Lo jugado cuenta en cualquier categoría de la temporada (ascensos) y con nombres anteriores
 * (`aliases`: filas del ranking con `aka`, o el compañero que se reemplazó en la misma ficha).
 * Si cambió un integrante, esos PJ se mantienen. Con el total completo no va a Recuperan;
 * si le falta alguno, recupera solo esa fecha.
 */
export function importRecoveryDebts(matches = [], { temp = "", week = "", history = null, pairs = [], aliases = [] } = {}) {
  const season = String(temp || "").toUpperCase();
  const here = weekNumber(week);
  const normalized = normalizeRecoveryWeeks(matches);
  let list = normalized.matches;
  const pool = Array.isArray(history) ? history : list;
  if (!season || !week || !here) return { matches: list, added: normalized.changed, waiting: 0 };

  const abandonedLabels = (pairs || [])
    .filter((p) => isAbandonedPair(p) && String(p?.temp || "").toUpperCase() === season && p.p1 && p.p2)
    .map((p) => pairLabel(p));
  const isAbandonedName = (label) => abandonedLabels.some((name) => pairsMatch(name, label));
  const akaRows = (aliases || []).filter(
    (r) => r?.name && Array.isArray(r.aka) && r.aka.length && String(r.temp || season).toUpperCase() === season
  );

  // Sacá pendientes de recupero/normal de parejas que abandonaron.
  const beforePrune = list.length;
  list = list.filter((m) => {
    if (!sameSeason(m, season) || !isPendingMatch(m)) return true;
    return !isAbandonedName(m.home);
  });
  let added = normalized.changed + (beforePrune - list.length);

  const seasonRows = pool.filter((m) => sameSeason(m, season));
  const inscribedLabels = (pairs || [])
    .filter((p) => !isAbandonedPair(p) && String(p?.temp || "").toUpperCase() === season && p?.p1 && p?.p2)
    .map((p) => pairLabel(p));
  // El lado viejo cubre la fecha solo si ya no es una ficha activa y comparte un jugador.
  const previousPartnerCovers = (label, week) => {
    if (!inscribedLabels.some((name) => pairsMatch(name, label))) return false;
    return seasonRows.some((row) => {
      if ((row.week || "") !== week || !isRealPairMatch(row) || isPendingMatch(row)) return false;
      if (weekCreditForPair(row, label) === week) return true;
      if (String(row.recoverFrom || "").trim()) return false;
      return [row.home, row.away].some(
        (side) =>
          onePlayerContinues(side, label) && !inscribedLabels.some((name) => pairsMatch(name, side))
      );
    });
  };
  const beforeCovered = list.length;
  list = list.filter((m) => {
    if (!sameSeason(m, season) || !isPendingMatch(m) || m.notPlaying || keepsExplicitDebt(m)) return true;
    const debt = String(m.recoverFrom || m.week || "").trim();
    return !previousPartnerCovers(m.home, debt);
  });
  added += beforeCovered - list.length;
  const activePairs = (pairs || [])
    .filter((p) => !isAbandonedPair(p) && String(p?.temp || "").toUpperCase() === season && p?.p1 && p?.p2 && p?.cat)
    .map((p) => ({ label: pairLabel(p), cat: p.cat || "" }));
  const groups = [];
  const groupOf = (label) => groups.find((g) => g.names.some((n) => pairsMatch(n, label)));
  for (const row of akaRows) {
    if (!groupOf(row.name)) groups.push({ names: uniquePairNames([row.name, ...row.aka]) });
  }
  for (const active of activePairs) {
    if (!groupOf(active.label)) groups.push({ names: [active.label] });
  }
  const historical = [];
  const remember = (label) => {
    const name = String(label || "").trim();
    if (!name || isPlaceholderPair(name) || isAbandonedName(name)) return;
    if (historical.some((other) => pairsMatch(other, name))) return;
    historical.push(name);
  };
  for (const m of seasonRows) {
    remember(m.home);
    if (!isPendingMatch(m)) remember(m.away);
  }
  const catsOfLabel = (label) => {
    const cats = new Set();
    for (const m of seasonRows) {
      if (!m?.cat) continue;
      if (pairsMatch(m.home, label) || (!isPendingMatch(m) && pairsMatch(m.away, label))) cats.add(m.cat);
    }
    return cats;
  };
  for (const oldLabel of historical) {
    if (groupOf(oldLabel)) continue;
    const oldCats = catsOfLabel(oldLabel);
    const candidates = activePairs.filter((a) => oldCats.has(a.cat)).map((a) => a.label);
    const continued = soleContinuingPair(oldLabel, candidates);
    if (!continued) continue;
    const group = groupOf(continued);
    if (group) group.names.push(oldLabel);
    else groups.push({ names: [continued, oldLabel] });
  }
  const namesOf = (label) => {
    const group = groupOf(label);
    return group ? group.names.slice() : [String(label || "").trim()];
  };
  const weekCoveredForNames = (names, week) =>
    names.some((n) => weekCoveredForPair(pool, n, week, season) || weekCoveredForPair(list, n, week, season));
  const rankedPj = (names, cat) => {
    let n = 0;
    for (const row of akaRows) {
      if (cat && row.cat && row.cat !== cat) continue;
      const labels = [row.name, ...(Array.isArray(row.aka) ? row.aka : [])];
      if (!names.some((name) => labels.some((label) => pairsMatch(label, name)))) continue;
      n = Math.max(n, Number(row.pj) || 0);
    }
    return n;
  };
  const playedCount = (names, weeks) => {
    const want = new Set(weeks || []);
    const seen = new Set();
    let n = 0;
    for (const m of seasonRows) {
      if (!want.has(m.week || "")) continue;
      if (!isRealPairMatch(m) || isPendingMatch(m) || m.dupHold) continue;
      if (!names.some((name) => weekCreditForPair(m, name) === (m.week || ""))) continue;
      const result = String(m.appliedResult || m.result || "").trim();
      if (result) {
        const wo = parseWalkover(result);
        if (wo) {
          const home = names.some((name) => pairsMatch(m.home, name));
          if (wo.homeWin ? !home : home) continue;
        }
      }
      const key = `${m.week || ""}|${fold(m.home)}|${fold(m.away)}`;
      if (seen.has(key)) continue;
      seen.add(key);
      n += 1;
    }
    return n;
  };
  // Total de la pareja renombrada (nombre nuevo + anterior, o el PJ que ya guardó el ranking).
  const totalOk = (names, cat, playedWeeks) => {
    const listNames = uniquePairNames(names);
    if (listNames.length < 2 || !playedWeeks?.length) return false;
    return Math.max(playedCount(listNames, playedWeeks), rankedPj(listNames, cat)) >= playedWeeks.length;
  };
  const cats = [
    ...new Set(
      [
        ...seasonRows.map((m) => m.cat || ""),
        ...(pairs || [])
          .filter((p) => String(p?.temp || "").toUpperCase() === season && !isAbandonedPair(p))
          .map((p) => p.cat || ""),
      ].filter(Boolean)
    ),
  ];
  let waiting = 0;
  const weeksByCat = new Map();

  for (const cat of cats) {
    const catRows = seasonRows.filter((m) => (m.cat || "") === cat);
    const playedWeeks = [
      ...new Set(
        catRows
          .filter((m) => isWeekMatch(m) && weekNumber(m.week) > 0 && weekNumber(m.week) < here)
          .map((m) => m.week)
      ),
    ].sort((a, b) => weekNumber(a) - weekNumber(b));
    if (!playedWeeks.length) continue;
    weeksByCat.set(cat, playedWeeks);

    const people = [];
    const pushPerson = (label, extra = {}) => {
      const raw = String(label || "").trim();
      if (!raw || isPlaceholderPair(raw) || isAbandonedName(raw)) return;
      const name = namesOf(raw)[0];
      if (people.some((p) => pairsMatch(p.name, name))) return;
      people.push({ name, days: extra.days, avail: extra.avail || "", note: extra.note || "" });
    };
    for (const p of pairs || []) {
      if (isAbandonedPair(p)) continue;
      if (String(p?.temp || "").toUpperCase() !== season || (p.cat || "") !== cat || !p.p1 || !p.p2) continue;
      pushPerson(pairLabel(p), { days: p.days });
    }
    for (const m of catRows) {
      pushPerson(m.home, { days: m.days, avail: m.avail, note: m.note });
      if (!isPendingMatch(m)) pushPerson(m.away);
    }

    for (const person of people) {
      const names = uniquePairNames(namesOf(person.name));
      // Cambió el integrante y el total de partidos ya cierra: no se arma recupero.
      if (totalOk(names, cat, playedWeeks)) continue;
      const missed = playedWeeks.filter((from) => {
        const inWeek = seasonRows.filter((m) => (m.week || "") === from);
        const covered = inWeek.some(
          (m) => !m.dupHold && names.some((n) => weekCreditForPair(m, n) === from)
        );
        return !covered && !previousPartnerCovers(person.name, from);
      });
      if (!missed.length) continue;
      for (const from of missed) {
        waiting += 1;
        if (names.some((n) => recoverySettled(list, n, from, season) || recoverySettled(pool, n, from, season))) continue;
        const parked = list.some(
          (m) =>
            sameSeason(m, season) &&
            (m.week || "") === from &&
            (m.cat || "") === cat &&
            isRecoverLater(m) &&
            names.some((n) => pairsMatch(m.home, n))
        );
        if (parked) continue;
        const src = list.find(
          (m) =>
            sameSeason(m, season) &&
            (m.week || "") === from &&
            (m.cat || "") === cat &&
            isPendingMatch(m) &&
            !m.recoverFrom &&
            !m.recoverLater &&
            !m.notPlaying &&
            names.some((n) => pairsMatch(m.home, n))
        );
        const remembered = catRows.find((m) => (m.week || "") === from && isPendingMatch(m) && pairsMatch(m.home, person.name));
        const days =
          (src?.days && typeof src.days === "object" && src.days) ||
          (remembered?.days && typeof remembered.days === "object" && remembered.days) ||
          (person.days && typeof person.days === "object" && person.days) ||
          null;
        if (src) {
          src.home = person.name;
          src.recoverFrom = from;
          src.recoveredIn = week;
          src.pending = true;
          src.reason = src.reason || `Tiene 0 partidos en ${from}. Recupera esa fecha.`;
          added += 1;
          continue;
        }
        list.push({
          pending: true,
          recoverFrom: from,
          recoveredIn: week,
          week: from,
          day: "",
          date: "",
          temp: season,
          cat,
          time: "",
          venue: "",
          court: "",
          home: src?.home || person.name,
          away: PENDING_AWAY,
          result: "",
          appliedResult: "",
          reason: `Tiene 0 partidos en ${from}. Recupera esa fecha.`,
          ...(days ? { days } : {}),
          ...(src?.avail || person.avail ? { avail: String(src?.avail || person.avail) } : {}),
          ...(src?.note || person.note ? { note: String(src?.note || person.note) } : {}),
        });
        added += 1;
      }
    }
  }

  // Reemplazo que ya completó las fechas: el recupero viejo (armado con el nombre nuevo
  // o antes de enlazar al compañero anterior) no se queda.
  const beforeQuota = list.length;
  list = list.filter((m) => {
    if (!sameSeason(m, season) || !isMakeupPending(m) || keepsExplicitDebt(m)) return true;
    const names = uniquePairNames(namesOf(m.home));
    const from = String(m.recoverFrom || m.week || "").trim();
    if (from && weekCoveredForNames(names, from)) return false;
    if (totalOk(names, m.cat || "", weeksByCat.get(m.cat || "") || [])) return false;
    return true;
  });
  added += beforeQuota - list.length;

  // «No juegan Fecha N» recupera en la siguiente aunque esa fecha todavía no tenga otros partidos.
  for (const m of list) {
    if (!sameSeason(m, season) || !isNotPlaying(m)) continue;
    const from = String(m.week || "").trim();
    if (weekNumber(from) <= 0 || weekNumber(from) >= here) continue;
    if (recoverySettled(list, m.home, from, season)) continue;
    list.push({
      pending: true,
      recoverFrom: from,
      recoveredIn: week,
      week: from,
      day: "",
      date: "",
      temp: season,
      cat: m.cat || "",
      time: "",
      venue: "",
      court: "",
      home: m.home,
      away: PENDING_AWAY,
      result: "",
      appliedResult: "",
      reason: `No jugó ${from}. Recupera esa fecha.`,
      ...(m.days && typeof m.days === "object" ? { days: m.days } : {}),
    });
    added += 1;
  }

  // Lo que quedó sin jugar en una fecha anterior se ve en esta, no se queda atrás.
  // Pendientes de Fecha 2 y recuperan de Fecha 2 pasan a Recuperan de Fecha 3.
  for (const m of list) {
    if (!sameSeason(m, season) || !isMakeupPending(m)) continue;
    const debtWeek = String(m.recoverFrom || m.week || "").trim();
    // La fecha ya tiene PJ o partido armado (también con el compañero anterior): no se arrastra.
    if (weekCoveredForNames(uniquePairNames(namesOf(m.home)), debtWeek)) continue;
    const shown = weekNumber(m.recoveredIn || "");
    if (shown > 0 && shown < here) {
      m.recoveredIn = week;
      added += 1;
      continue;
    }
    if (!shown && weekNumber(m.week) > 0 && weekNumber(m.week) < here) {
      m.recoveredIn = week;
      added += 1;
    }
  }
  return { matches: list, added, waiting };
}

/**
 * Pareja con integrante cambiado que ya tiene el total de partidos de las fechas jugadas.
 * Esas no se listan en Recuperan ni se pegan en Drive. Si el total no cierra, la fecha
 * que de verdad falta sigue. Un W.O. o un «no juega» no se toca.
 */
export function renamedPairAlreadyPlayed(match, { week = "", aliases = [], pools = [], pairs = [] } = {}) {
  if (!isMakeupPending(match) || keepsExplicitDebt(match)) return false;
  const season = String(match.temp || "").toUpperCase();
  const cat = match.cat || "";
  const home = String(match.home || "").trim();
  if (!home) return false;
  const names = [home];
  let ranked = 0;
  for (const r of aliases || []) {
    if (!r?.name || !Array.isArray(r.aka) || !r.aka.length) continue;
    if (String(r.temp || season).toUpperCase() !== season) continue;
    if (cat && r.cat && r.cat !== cat) continue;
    const labels = [r.name, ...r.aka];
    if (!labels.some((label) => pairsMatch(label, home))) continue;
    for (const label of labels) {
      if (!names.some((name) => pairsMatch(name, label))) names.push(label);
    }
    ranked = Math.max(ranked, Number(r.pj) || 0);
  }
  const active = (pairs || []).filter(
    (p) => !isAbandonedPair(p) && String(p?.temp || "").toUpperCase() === season && p?.p1 && p?.p2 && (!cat || p.cat === cat)
  );
  // El recupero puede haber quedado con el nombre anterior. Si esa ficha siguió
  // con un solo compañero nuevo, cuenta lo que ya jugó la pareja actual.
  if (!active.some((p) => pairsMatch(pairLabel(p), home))) {
    const continued = soleContinuingPair(
      home,
      active.map((p) => pairLabel(p))
    );
    if (continued && !names.some((name) => pairsMatch(name, continued))) names.push(continued);
  }
  for (const pool of pools || []) {
    for (const row of Array.isArray(pool) ? pool : []) {
      if (String(row?.temp || "").toUpperCase() !== season) continue;
      if (cat && row.cat && row.cat !== cat) continue;
      const sides = [row.home];
      if (!isPendingMatch(row)) sides.push(row.away);
      for (const label of sides) {
        const name = String(label || "").trim();
        if (!name || isPlaceholderPair(name) || names.some((known) => pairsMatch(known, name))) continue;
        if (!onePlayerContinues(name, home)) continue;
        if (active.some((p) => pairsMatch(pairLabel(p), name))) continue;
        names.push(name);
      }
    }
  }
  if (names.length < 2) return false;
  const here = weekNumber(week || match.recoveredIn || "");
  const played = new Set();
  let got = 0;
  const seen = new Set();
  for (const pool of pools || []) {
    for (const row of Array.isArray(pool) ? pool : []) {
      if (String(row?.temp || "").toUpperCase() !== season || (row.cat || "") !== cat) continue;
      if (!isWeekMatch(row)) continue;
      const n = weekNumber(row.week);
      if (!(n > 0 && here && n < here)) continue;
      played.add(row.week);
      if (!names.some((name) => involvesPair(row, name))) continue;
      const result = String(row.appliedResult || row.result || "").trim();
      if (result) {
        const wo = parseWalkover(result);
        if (wo) {
          const homeSide = names.some((name) => pairsMatch(row.home, name));
          if (wo.homeWin ? !homeSide : homeSide) continue;
        }
      }
      const key = `${row.week || ""}|${fold(row.home)}|${fold(row.away)}`;
      if (seen.has(key)) continue;
      seen.add(key);
      got += 1;
    }
  }
  if (played.size && Math.max(got, ranked) >= played.size) return true;
  const from = String(match.recoverFrom || match.week || "").trim();
  if (from && names.some((name) => (pools || []).some((pool) => weekCoveredForPair(pool, name, from, season)))) return true;
  return false;
}

/** Si se quita el pendiente de recupero, la deuda vuelve a estar libre para otra fecha. */
export function releaseRecoveryDebt(matches = [], makeup) {
  if (!makeup || !isMakeupPending(makeup)) return;
  const from = String(makeup.recoverFrom || "").trim();
  const week = makeup.week || "";
  const temp = String(makeup.temp || "").toUpperCase();
  for (const m of matches) {
    if (!isRecoverLater(m)) continue;
    if (String(m.temp || "").toUpperCase() !== temp) continue;
    if ((m.recoveredIn || "") !== week) continue;
    if (from && String(m.recoverFrom || m.week || "") !== from) continue;
    if (!pairsMatch(m.home, makeup.home)) continue;
    delete m.recoveredIn;
  }
}

/** Candidatas de la misma categoría para cubrir un pendiente (doble jornada ok; tope 12 PJ). */
export function coverCandidates({ match, pairs = [], pools = [], temp = "", pjIndex = null } = {}) {
  if (!match || !String(match.home || "").trim()) return [];
  const season = String(temp || match.temp || "").toUpperCase();
  const cat = match.cat || "";
  const out = [];
  const seen = new Set();
  for (const p of pairs) {
    if (!p?.p1 || !p?.p2 || !p?.cat || isAbandonedPair(p)) continue;
    if (cat && p.cat !== cat) continue;
    if (String(p.temp || "").toUpperCase() !== season) continue;
    const label = pairLabel(p);
    if (isPlaceholderPair(label) || pairsMatch(label, match.home)) continue;
    const key = fold(label);
    if (seen.has(key)) continue;
    const cached = pjIndex?.get(`${key}|${cat}|${season}`);
    const pj = cached == null ? countPairMatches(label, cat, season, pools) : cached;
    if (pj >= MAX_PAIR_MATCHES) continue;
    seen.add(key);
    out.push({ label, pj, cat: p.cat });
  }
  return out.sort((a, b) => a.label.localeCompare(b.label, "es"));
}

function clock(min) {
  const h = Math.floor(min / 60);
  const m = min % 60;
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
}

export function slotLabel(start) {
  return `${clock(start)} - ${clock(start + MATCH_MINUTES)}`;
}

// "19:00 - 22:00", "19 a 22", "19hs", "desde las 20", "hasta 21" → minutos [desde, hasta].
export function parseWindow(text) {
  const raw = String(text || "").toLowerCase();
  const times = [...raw.matchAll(/(\d{1,2})(?:\s*[:.]\s*(\d{2}))?/g)]
    .map((m) => Number(m[1]) * 60 + Number(m[2] || 0))
    .filter((t) => t >= 0 && t <= DAY_END);
  if (times.length >= 2) {
    const [from, to] = times;
    return to > from ? [from, to] : [from, DAY_END];
  }
  if (times.length === 1) return /hasta|antes/.test(raw) ? [DAY_START, times[0]] : [times[0], DAY_END];
  return [DAY_START, DAY_END];
}

function roundUp(min) {
  return Math.ceil(min / 30) * 30;
}

function sharedSlots(a, b) {
  const slots = [];
  for (const day of DAYS) {
    if (!(day in a.days) || !(day in b.days)) continue;
    const [fa, ta] = parseWindow(a.days[day]);
    const [fb, tb] = parseWindow(b.days[day]);
    const end = Math.min(ta, tb);
    for (let start = roundUp(Math.max(fa, fb)); start + MATCH_MINUTES <= end; start += 30) slots.push({ day, start });
  }
  return slots;
}

function overlaps(x, y) {
  return x.day === y.day && x.start < y.start + MATCH_MINUTES && y.start < x.start + MATCH_MINUTES;
}

function rng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function playedBefore(history, a, b) {
  return history.some(
    (m) => (pairsMatch(m.home, a) && pairsMatch(m.away, b)) || (pairsMatch(m.home, b) && pairsMatch(m.away, a))
  );
}

function solveCategory(pairs, edges, seed) {
  const random = rng(seed);
  let best = null;
  for (let attempt = 0; attempt < TRIES; attempt++) {
    const left = new Map(pairs.map((p) => [p.key, p.capacity]));
    const busy = new Map(pairs.map((p) => [p.key, []]));
    const chosen = [];
    const order = pairs
      .map((p) => ({ p, r: random() }))
      .sort((x, y) => (attempt === 0 ? x.p.options - y.p.options || x.r - y.r : x.r - y.r))
      .map((x) => x.p);
    for (const p of order) {
      while (left.get(p.key) > 0) {
        const options = edges
          .filter((e) => (e.a === p.key || e.b === p.key) && left.get(e.a) > 0 && left.get(e.b) > 0)
          .filter((e) => !chosen.some((c) => c.edge === e))
          .map((e) => {
            const slot = e.slots.find(
              (s) => !busy.get(e.a).some((x) => overlaps(x, s)) && !busy.get(e.b).some((x) => overlaps(x, s))
            );
            return slot ? { edge: e, slot, cost: e.cost + random() * 0.5 } : null;
          })
          .filter(Boolean)
          .sort((x, y) => x.cost - y.cost);
        const pick = options[0];
        if (!pick) break;
        chosen.push(pick);
        for (const k of [pick.edge.a, pick.edge.b]) {
          left.set(k, left.get(k) - 1);
          busy.get(k).push(pick.slot);
        }
      }
    }
    const playing = new Set(chosen.flatMap((c) => [c.edge.a, c.edge.b]));
    const score = [playing.size, chosen.length, -chosen.reduce((n, c) => n + c.edge.cost, 0)];
    const better =
      !best ||
      score[0] > best.score[0] ||
      (score[0] === best.score[0] && (score[1] > best.score[1] || (score[1] === best.score[1] && score[2] > best.score[2])));
    if (better) best = { chosen, playing, score };
  }
  return best;
}

/**
 * Arma los partidos de una fecha a partir de las inscripciones.
 * Una pareja juega un partido (dos si pidió recuperar) contra otra de su categoría con la que
 * comparta al menos 1:30 en el mismo día. Se prioriza no repetir rival y cruzar posiciones cercanas.
 *
 * `filterSharedSlots(slots, entryA, entryB)` (opcional): deja solo huecos que existan en el Drive.
 * Así no se arman cruces “en papel” que después caen a pendientes por falta de cancha.
 */
export function buildFixture({
  entries = [],
  ranking = [],
  history = [],
  week = "",
  temp = "",
  seed = 1,
  filterSharedSlots = null,
} = {}) {
  const matches = [];
  const pending = [];
  const active = entries.filter((e) => !e.bye && e.p1 && e.p2 && e.cat);
  const cats = [...new Set(active.map((e) => e.cat))].sort((a, b) => a.localeCompare(b, "es"));

  for (const cat of cats) {
    const pairs = active
      .filter((e) => e.cat === cat)
      .map((e, i) => {
        const label = pairLabel(e);
        const idx = findPairIndex(ranking, label, cat, temp);
        const row = idx >= 0 ? ranking[idx] : null;
        return {
          key: `${cat}#${i}`,
          entry: e,
          name: row?.name || label,
          pos: Number(row?.pos) || 0,
          capacity: e.recover ? 2 : 1,
          options: 0,
        };
      });
    const maxPos = Math.max(1, ...pairs.map((p) => p.pos));
    const catHistory = history.filter((m) => m.cat === cat && String(m.temp || "").toUpperCase() === String(temp).toUpperCase());
    const edges = [];
    for (let i = 0; i < pairs.length; i++) {
      for (let j = i + 1; j < pairs.length; j++) {
        const a = pairs[i];
        const b = pairs[j];
        let slots = sharedSlots(a.entry, b.entry);
        if (typeof filterSharedSlots === "function") {
          slots = filterSharedSlots(slots, a.entry, b.entry) || [];
        }
        if (!slots.length) continue;
        const pa = a.pos || maxPos + 1;
        const pb = b.pos || maxPos + 1;
        const cost = Math.abs(pa - pb) + (playedBefore(catHistory, a.name, b.name) ? REMATCH_COST : 0);
        edges.push({ a: a.key, b: b.key, slots, cost });
        a.options += 1;
        b.options += 1;
      }
    }

    const best = solveCategory(pairs, edges, seed + cats.indexOf(cat));
    const byKey = new Map(pairs.map((p) => [p.key, p]));
    for (const { edge, slot } of best.chosen) {
      const [home, away] = [byKey.get(edge.a), byKey.get(edge.b)].sort((x, y) => (x.pos || 999) - (y.pos || 999));
      matches.push({
        week,
        temp,
        cat,
        day: slot.day,
        time: slotLabel(slot.start),
        venue: "",
        court: "",
        home: home.name,
        away: away.name,
        result: "",
        rematch: edge.cost >= REMATCH_COST,
        // Para assignCourtSlots: no mover a un turno fuera de la inscripción.
        homeDays: home.entry?.days && typeof home.entry.days === "object" ? home.entry.days : undefined,
        awayDays: away.entry?.days && typeof away.entry.days === "object" ? away.entry.days : undefined,
      });
    }
    for (const p of pairs) {
      if (best.playing.has(p.key)) continue;
      const reason =
        pairs.length === 1
          ? "Es la única pareja anotada en su categoría."
          : p.options === 0
            ? filterSharedSlots
              ? "Sin turno exacto en el Drive con otra pareja de su categoría (cercanos/estimables se cubren a mano)."
              : "No coincide en día y horario con ninguna pareja de su categoría."
            : "Las parejas con las que coincide en exacto ya tienen partido.";
      const slot = {
        week,
        temp,
        cat,
        day: "",
        time: "",
        venue: "",
        court: "",
        home: p.name,
        away: PENDING_AWAY,
        result: "",
        pending: true,
        reason,
        days: p.entry.days,
        note: p.entry.note || "",
      };
      matches.push(slot);
      pending.push(slot);
    }
  }

  matches.sort(
    (x, y) =>
      Number(!!x.pending) - Number(!!y.pending) ||
      DAYS.indexOf(x.day) - DAYS.indexOf(y.day) ||
      x.time.localeCompare(y.time) ||
      x.cat.localeCompare(y.cat, "es")
  );
  return { matches, pending, byes: entries.filter((e) => e.bye) };
}
