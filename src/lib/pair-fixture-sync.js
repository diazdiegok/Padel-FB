import { DAYS, isAbandonedPair, pairLabel } from "./disponibilidad.js";
import { PENDING_AWAY, isPendingMatch, isPlaceholderPair, isRealPairMatch } from "./fixturer.js";
import { weekNumber } from "./liga.js";
import { describeResult, fold, pairsMatch, playersMatch, soleContinuingPair, splitPair } from "./scoring.js";

export const WALKOVER_PENDING_REASON = "No se presentó (W.O.).";

export function walkoverPendingKey(temp, loser, week) {
  return `${String(temp || "").toUpperCase()}|${fold(loser)}|${week || ""}|wo`;
}

/**
 * Deja un pendiente de recupero por cada W.O. (solo el que no se presentó).
 * Sale de Pendientes de esa fecha y va a Recuperan (recoverFrom = la fecha del W.O.).
 * Si se saca el W.O., borra ese pendiente generado.
 */
export function syncWalkoverPendings(matches = [], pendingList = [], pairs = []) {
  const wanted = new Map();
  for (const m of matches || []) {
    const info = describeResult(m?.result);
    if (!info?.walkover) continue;
    const loser = String(info.homeWin ? m.away : m.home || "").trim();
    const winner = String(info.homeWin ? m.home : m.away || "").trim();
    if (!loser || isPlaceholderPair(loser)) continue;
    const temp = m.temp || "";
    const week = m.week || "";
    const cat = m.cat || "";
    const key = walkoverPendingKey(temp, loser, week);
    const entry = pairEntry(pairs, loser, temp, cat);
    const row = asPending({
      week,
      temp,
      cat: entry?.cat || cat,
      home: entry ? pairLabel(entry) : loser,
      reason: WALKOVER_PENDING_REASON,
      days: entry?.days,
    });
    row.recoverFrom = week;
    delete row.recoveredIn;
    delete row.recoverLater;
    row.woKey = key;
    if (winner) row.woWinner = winner;
    wanted.set(key, row);
  }

  const kept = [];
  for (const p of pendingList || []) {
    const isWo = Boolean(p?.woKey) || p?.reason === WALKOVER_PENDING_REASON;
    if (!isWo) {
      kept.push(p);
      continue;
    }
    const key = p.woKey || walkoverPendingKey(p.temp, p.home, p.recoverFrom || p.week);
    if (!wanted.has(key)) continue;
  }
  for (const row of wanted.values()) kept.push(row);
  return kept;
}

function availText(days) {
  if (!days || typeof days !== "object") return "";
  return Object.entries(days)
    .map(([d, h]) => `${d} ${h}`)
    .join(" · ");
}

function seasonPairs(pairs = [], temp = "") {
  const season = String(temp || "").toUpperCase();
  return (pairs || []).filter(
    (p) => p?.p1 && p?.p2 && p?.cat && !isAbandonedPair(p) && String(p.temp || "").toUpperCase() === season
  );
}

function pairEntry(pairs, name, temp, catHint = "") {
  const season = String(temp || "").toUpperCase();
  const list = (pairs || []).filter(
    (p) => !isAbandonedPair(p) && String(p.temp || "").toUpperCase() === season && p?.p1 && p?.p2
  );
  const hit =
    list.find((p) => (!catHint || p.cat === catHint) && pairsMatch(pairLabel(p), name)) ||
    list.find((p) => pairsMatch(pairLabel(p), name));
  return hit || null;
}

function asPending({ week, temp, cat, home, reason, days }) {
  const dayMap = days && typeof days === "object" ? days : undefined;
  return {
    week: week || "",
    day: "",
    date: "",
    temp: String(temp || "").toUpperCase(),
    cat: cat || "",
    time: "",
    venue: "",
    court: "",
    home: home || "",
    away: PENDING_AWAY,
    result: "",
    appliedResult: "",
    pending: true,
    reason: reason || "",
    avail: availText(dayMap),
    ...(dayMap ? { days: dayMap } : {}),
  };
}

function pairKey(name, temp) {
  return `${String(temp || "").toUpperCase()}|${fold(name)}`;
}

function isMakeup(m) {
  return !!(m && m.recoverFrom && !m.recoverLater);
}

function pendingSlotKey(row) {
  const kind = row?.notPlaying ? "sitout" : isMakeup(row) ? `makeup:${row.recoverFrom || ""}` : "normal";
  return `${pairKey(row.home, row.temp)}|${row.week || ""}|${kind}`;
}

function playsInWeek(matches, name, week, temp) {
  return (matches || []).some((m) => {
    if ((m.week || "") !== week) return false;
    if (String(m.temp || "").toUpperCase() !== String(temp || "").toUpperCase()) return false;
    if (isPendingMatch(m)) {
      if (m.notPlaying) return pairsMatch(m.home, name);
      if (isMakeup(m)) return false;
      return pairsMatch(m.home, name);
    }
    if (!isRealPairMatch(m)) return false;
    return pairsMatch(m.home, name) || pairsMatch(m.away, name);
  });
}

function hasResult(m) {
  return String(m?.result || "").trim().length > 0;
}

/** Un solo jugador en común y el compañero distinto: la misma ficha, con el integrante nuevo. */
function continuingPartner(oldLabel, newLabel) {
  if (!oldLabel || !newLabel || pairsMatch(oldLabel, newLabel)) return false;
  const oldP = splitPair(oldLabel);
  const newP = splitPair(newLabel);
  if (oldP.length < 2 || newP.length < 2) return false;
  const shared = newP.filter((player) => oldP.some((other) => playersMatch(player, other))).length;
  return shared === 1;
}

function claimRenamedSide(sideName, cat, inscribed) {
  if (!sideName || isPlaceholderPair(sideName)) return null;
  const pool = inscribed.filter((p) => !cat || !p.cat || p.cat === cat);
  const chosen = soleContinuingPair(
    sideName,
    pool.map((p) => pairLabel(p))
  );
  return chosen ? pool.find((p) => pairLabel(p) === chosen) || null : null;
}

/** Fecha en curso o futura: el lado que ya no coincide con la ficha pasa al nombre nuevo. */
function withRenamedPartners(m, { homeOk, awayOk, inscribed }) {
  if (homeOk && awayOk) return null;
  let home = m.home;
  let away = m.away;
  if (!homeOk) {
    const claim = claimRenamedSide(home, m.cat, inscribed);
    if (!claim) return null;
    home = pairLabel(claim);
  }
  if (!awayOk) {
    const claim = claimRenamedSide(away, m.cat, inscribed);
    if (!claim) return null;
    away = pairLabel(claim);
  }
  return { ...m, home, away };
}

function hasRealMatch(list, name, week, season) {
  return list.some((row) => {
    if (isPendingMatch(row) || !isRealPairMatch(row)) return false;
    if ((row.week || "") !== week) return false;
    if (String(row.temp || "").toUpperCase() !== season) return false;
    return pairsMatch(row.home, name) || pairsMatch(row.away, name);
  });
}

/** Partido ya armado con el compañero anterior, que ya no está inscripto. */
function previousPartnerFixture(list, name, week, season, inscribed) {
  return (list || []).some((row) => {
    if (isPendingMatch(row) || !isRealPairMatch(row)) return false;
    if ((row.week || "") !== week) return false;
    if (String(row.temp || "").toUpperCase() !== season) return false;
    return [row.home, row.away].some((side) => {
      if (!continuingPartner(side, name)) return false;
      return !(inscribed || []).some((p) => pairsMatch(pairLabel(p), side));
    });
  });
}

/** Fechas anteriores a la que se está armando: el partido ya es historial. */
function isPastWeek(week, liveWeek) {
  const live = weekNumber(liveWeek);
  const n = weekNumber(week);
  if (!live || !n) return false;
  return n < live;
}

/**
 * Alinea el fixture (y pendientes) con las inscripciones de la temporada.
 *
 * - Pareja que nunca jugó: sale de todos los partidos. Si tenía partido armado, el rival
 *   queda pendiente en esa fecha. Si ella estaba en pendientes, esa fila se borra.
 * - Pareja con partidos jugados: la fecha en curso y las siguientes, sin resultado, se
 *   desarman y el rival queda pendiente. Ella no queda pendiente ni vuelve a entrar.
 * - Fechas anteriores de una pareja que ya jugó, y cualquier partido con resultado, se conservan.
 * - Cambio de integrante (mismo id): las fechas anteriores quedan con quien jugó. La fecha en
 *   curso y las siguientes toman el nombre nuevo, aunque el partido ya tenga resultado.
 *   No se crea otra pareja pendiente. Si el partido de esa fecha sigue con el compañero
 *   anterior, tampoco vuelve a pendiente ni a recuperar: esa fecha ya está fixtureada.
 * - Cambio de categoría: un partido con resultado queda como está; sin resultado, ambas puntas
 *   pasan a pendiente en su cat actual.
 * - Pareja nueva: entra como pendiente en `liveWeek` (si se indica).
 */
export function syncFixtureWithPairs({ matches = [], pairs = [], temp = "", liveWeek = "", historyWeek = "" } = {}) {
  const cutoff = historyWeek || liveWeek;
  const season = String(temp || "").toUpperCase();
  const inscribed = seasonPairs(pairs, season);
  const byName = new Map();
  for (const p of inscribed) byName.set(fold(pairLabel(p)), p);

  const out = [];
  let removedMatches = 0;
  let pendingFromRemoved = 0;
  let pendingFromCatChange = 0;
  let addedPending = 0;
  const seenPending = new Set();

  function pushPending(row) {
    const key = pendingSlotKey(row);
    if (seenPending.has(key)) return;
    if (out.some((m) => isPendingMatch(m) && pendingSlotKey(m) === key && pairsMatch(m.home, row.home))) {
      return;
    }
    seenPending.add(key);
    out.push(row);
  }

  function sidePlayed(name) {
    const label = String(name || "").trim();
    if (!label) return false;
    return (matches || []).some(
      (row) =>
        String(row?.temp || "").toUpperCase() === season &&
        hasResult(row) &&
        (pairsMatch(row.home, label) || pairsMatch(row.away, label))
    );
  }

  function keepRecoverFlags(row, source) {
    if (source?.recoverLater) row.recoverLater = true;
    if (source?.recoverFrom) row.recoverFrom = String(source.recoverFrom);
    if (source?.recoveredIn) row.recoveredIn = String(source.recoveredIn);
    if (source?.notPlaying) row.notPlaying = true;
    if (source?.dupReleased) row.dupReleased = true;
    return row;
  }

  for (const m of matches || []) {
    if (String(m.temp || "").toUpperCase() !== season) {
      out.push(m);
      continue;
    }

    if (isPendingMatch(m)) {
      const home = String(m.home || "").trim();
      if (!home || isPlaceholderPair(home)) continue;
      const entry = byName.get(fold(home)) || pairEntry(inscribed, home, season, m.cat);
      if (!entry) {
        // Pareja borrada: se elimina el pendiente.
        removedMatches += 1;
        continue;
      }
      const cat = entry.cat || m.cat || "";
      const days = entry.days && typeof entry.days === "object" ? entry.days : m.days;
      pushPending(
        keepRecoverFlags(
          asPending({
            week: m.week || liveWeek || "",
            temp: season,
            cat,
            home: pairLabel(entry),
            reason: m.reason || "Pendiente de rival.",
            days,
          }),
          m
        )
      );
      continue;
    }

    if (!isRealPairMatch(m)) {
      out.push(m);
      continue;
    }

    const homeEntry = byName.get(fold(m.home)) || pairEntry(inscribed, m.home, season, m.cat);
    const awayEntry = byName.get(fold(m.away)) || pairEntry(inscribed, m.away, season, m.cat);
    const homeOk = !!homeEntry;
    const awayOk = !!awayEntry;
    const homeCat = homeEntry?.cat || "";
    const awayCat = awayEntry?.cat || "";
    const catChanged =
      (homeOk && homeCat && m.cat && homeCat !== m.cat) || (awayOk && awayCat && m.cat && awayCat !== m.cat);

    if (homeOk && awayOk && !catChanged) {
      out.push({
        ...m,
        home: pairLabel(homeEntry),
        away: pairLabel(awayEntry),
        cat: homeCat || awayCat || m.cat,
      });
      continue;
    }

    // Cambio de categoría: lo que ya se jugó queda como está, en la categoría en que se jugó.
    if (catChanged && homeOk && awayOk && hasResult(m)) {
      out.push(m);
      continue;
    }

    // Misma ficha, compañero nuevo: la fecha en curso (y las siguientes) toma el nombre nuevo.
    // Las anteriores quedan con quien las jugó.
    if (!isPastWeek(m.week, cutoff)) {
      const renamed = withRenamedPartners(m, { homeOk, awayOk, inscribed });
      if (renamed) {
        out.push(renamed);
        continue;
      }
    }

    // Sin partidos jugados no queda historial: se desarma en cualquier fecha.
    // Con historial, se conservan las fechas anteriores y el partido que ya tiene resultado.
    const missingPlayed =
      (!homeOk ? sidePlayed(m.home) : true) && (!awayOk ? sidePlayed(m.away) : true);
    if ((!homeOk || !awayOk) && (hasResult(m) || (isPastWeek(m.week, cutoff) && missingPlayed))) {
      out.push(m);
      continue;
    }

    removedMatches += 1;

    if (catChanged && homeOk && awayOk) {
      pushPending(
        asPending({
          week: m.week || liveWeek || "",
          temp: season,
          cat: homeCat,
          home: pairLabel(homeEntry),
          reason: "Cambió de categoría: el partido anterior quedó sin efecto.",
          days: homeEntry.days,
        })
      );
      pushPending(
        asPending({
          week: m.week || liveWeek || "",
          temp: season,
          cat: awayCat,
          home: pairLabel(awayEntry),
          reason: "Cambió de categoría: el partido anterior quedó sin efecto.",
          days: awayEntry.days,
        })
      );
      pendingFromCatChange += 2;
      continue;
    }

    if (homeOk && !awayOk) {
      pushPending(
        asPending({
          week: m.week || liveWeek || "",
          temp: season,
          cat: homeCat || m.cat,
          home: pairLabel(homeEntry),
          reason: "Su rival ya no está inscripto.",
          days: homeEntry.days,
        })
      );
      pendingFromRemoved += 1;
      continue;
    }
    if (awayOk && !homeOk) {
      pushPending(
        asPending({
          week: m.week || liveWeek || "",
          temp: season,
          cat: awayCat || m.cat,
          home: pairLabel(awayEntry),
          reason: "Su rival ya no está inscripto.",
          days: awayEntry.days,
        })
      );
      pendingFromRemoved += 1;
    }
  }

  for (let i = out.length - 1; i >= 0; i -= 1) {
    const row = out[i];
    if (!isPendingMatch(row) || row.notPlaying || row.recoverFrom || isMakeup(row)) continue;
    if (hasRealMatch(out, row.home, row.week || "", season) || previousPartnerFixture(out, row.home, row.week || "", season, inscribed)) {
      out.splice(i, 1);
    }
  }

  const week = String(liveWeek || "").trim();
  if (week) {
    for (const p of inscribed) {
      const label = pairLabel(p);
      if (playsInWeek(out, label, week, season) || previousPartnerFixture(out, label, week, season, inscribed)) continue;
      pushPending(
        asPending({
          week,
          temp: season,
          cat: p.cat,
          home: label,
          reason: "Pareja inscripta: todavía no tiene rival en esta fecha.",
          days: p.days,
        })
      );
      addedPending += 1;
    }
  }

  return {
    matches: out,
    stats: { removedMatches, pendingFromRemoved, pendingFromCatChange, addedPending },
  };
}

/** Cambios por id entre dos listas de inscripciones: integrante y/o categoría. */
export function pairEdits(fromPairs = [], toPairs = []) {
  const prev = new Map((fromPairs || []).filter((p) => p?.id).map((p) => [p.id, p]));
  const out = [];
  for (const p of toPairs || []) {
    if (!p?.id) continue;
    const old = prev.get(p.id);
    if (!old?.p1 || !old?.p2 || !p.p1 || !p.p2) continue;
    const from = pairLabel(old);
    const to = pairLabel(p);
    if (!from || !to) continue;
    const fromCat = old.cat || "";
    const toCat = p.cat || fromCat;
    if (from === to && fromCat === toCat) continue;
    const edit = { id: p.id, from, to, fromCat, toCat, temp: String(p.temp || old.temp || "").toUpperCase() };
    if (toCat !== fromCat && p.catStats && typeof p.catStats === "object") edit.stats = p.catStats;
    out.push(edit);
  }
  return out;
}

/**
 * Misma inscripción (mismo id): si cambió un integrante, reescribe home/away en los
 * partidos sin resultado y en pendientes. Los jugados quedan con la pareja que los jugó.
 * @returns {{ matches: object[], renamed: { from: string, to: string, id: string }[] }}
 */
export function relabelPairsInMatches(matches = [], fromPairs = [], toPairs = []) {
  const renames = pairEdits(fromPairs, toPairs).filter((e) => !pairsMatch(e.from, e.to));
  if (!renames.length) return { matches: matches || [], renamed: [] };

  const next = (matches || []).map((m) => {
    if (!m || typeof m !== "object") return m;
    // Lo ya jugado queda con la pareja que lo jugó.
    if (hasResult(m)) return m;
    let home = m.home;
    let away = m.away;
    let hit = false;
    for (const { from, to } of renames) {
      if (home && pairsMatch(home, from)) {
        home = to;
        hit = true;
      }
      if (away && pairsMatch(away, from)) {
        away = to;
        hit = true;
      }
    }
    return hit ? { ...m, home, away } : m;
  });
  return { matches: next, renamed: renames };
}

/**
 * Parte un partido real en dos filas pendientes (home y away).
 * Usado por “Marcar como pendiente” en el admin de fixture.
 */
export function splitMatchToPending(match, pairs = []) {
  if (!match || isPendingMatch(match) || !isRealPairMatch(match)) return [];
  const temp = String(match.temp || "").toUpperCase();
  const playing = String(match.recoveredIn || match.week || "").trim();
  const cat = match.cat || "";
  const out = [];
  for (const side of ["home", "away"]) {
    const name = String(match[side] || "").trim();
    if (!name || isPlaceholderPair(name)) continue;
    const entry = pairEntry(pairs, name, temp, cat);
    const home = entry ? pairLabel(entry) : name;
    const debt = String((side === "away" ? match.recoverFromAway : match.recoverFrom) || "").trim();
    if (debt) {
      const row = asPending({
        week: debt,
        temp,
        cat: entry?.cat || cat,
        home,
        reason: `Tiene 0 partidos en ${debt}. Recupera esa fecha.`,
        days: entry?.days,
      });
      row.recoverFrom = debt;
      row.recoveredIn = playing;
      out.push(row);
      // Recuperar una fecha anterior no juega la fecha en curso: esa sigue pendiente.
      if (playing && playing !== debt) {
        out.push(
          asPending({
            week: playing,
            temp,
            cat: entry?.cat || cat,
            home,
            reason: "Partido marcado como pendiente desde el fixture.",
            days: entry?.days,
          })
        );
      }
      continue;
    }
    out.push(
      asPending({
        week: playing,
        temp,
        cat: entry?.cat || cat,
        home,
        reason: "Partido marcado como pendiente desde el fixture.",
        days: entry?.days,
      })
    );
  }
  return out;
}

/** Opciones de rival desde inscripciones de la misma categoría (más Pendiente). */
export function rivalOptionsFromPairs({ pairs = [], temp = "", cat = "", exclude = "" } = {}) {
  const season = String(temp || "").toUpperCase();
  const out = [];
  const seen = new Set();
  for (const p of seasonPairs(pairs, season)) {
    if (cat && p.cat !== cat) continue;
    const label = pairLabel(p);
    if (!label || pairsMatch(label, exclude)) continue;
    const key = fold(label);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(label);
  }
  out.sort((a, b) => a.localeCompare(b, "es"));
  return out;
}

export function scheduleOptionsFromSlots(slots = [], matches = []) {
  const days = new Set(DAYS);
  const times = new Set();
  const venues = new Set();
  const courtsByVenue = new Map();

  const addCourt = (venue, court) => {
    const v = String(venue || "").trim();
    const c = String(court || "").trim();
    if (!v || !c) return;
    if (!courtsByVenue.has(v)) courtsByVenue.set(v, new Set());
    courtsByVenue.get(v).add(c);
  };

  for (const s of slots || []) {
    if (s.day) days.add(s.day);
    if (s.time) times.add(s.time);
    if (s.venue) venues.add(s.venue);
    addCourt(s.venue, s.court);
  }
  for (const m of matches || []) {
    if (m.day) days.add(m.day);
    if (m.time) times.add(m.time);
    if (m.venue) venues.add(m.venue);
    addCourt(m.venue, m.court);
  }

  return {
    days: DAYS.filter((d) => days.has(d)).concat([...days].filter((d) => !DAYS.includes(d))),
    times: [...times].sort((a, b) => a.localeCompare(b, "es")),
    venues: [...venues].sort((a, b) => a.localeCompare(b, "es")),
    courtsByVenue: Object.fromEntries(
      [...courtsByVenue.entries()].map(([v, set]) => [v, [...set].sort((a, b) => a.localeCompare(b, "es", { numeric: true }))])
    ),
  };
}

export { availText };
