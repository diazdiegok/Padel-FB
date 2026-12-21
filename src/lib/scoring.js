/** Ganador siempre 3 pts. 2-0 = 3-0. 2-1 = 3-1. */

import { isAbandonedPair } from "./disponibilidad.js";

export function fold(s) {
  return String(s || "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function playerTokens(name) {
  return fold(name).split(" ").filter((w) => w.length > 1);
}

/** Cada palabra del buscador alcanza con el comienzo de un nombre o apellido, en cualquier orden. */
export function queryMatchesText(text, query) {
  const words = fold(query).split(" ").filter((w) => w.length > 1);
  if (!words.length) return true;
  const tokens = fold(text).split(" ").filter(Boolean);
  return words.every((w) => tokens.some((t) => t.startsWith(w)));
}

export function splitPair(name) {
  return String(name || "")
    .split(/\s*(?:\/|\s+vs\.?\s+|\s+-\s+)\s*/i)
    .map((s) => s.trim())
    .filter(Boolean);
}

export function playersMatch(a, b) {
  const ta = playerTokens(a);
  const tb = playerTokens(b);
  if (!ta.length || !tb.length) return false;
  const setA = new Set(ta);
  const setB = new Set(tb);
  // Nombre más corto contenido en el más largo (typos / segundo nombre de más).
  const [short, longSet] = ta.length <= tb.length ? [ta, setB] : [tb, setA];
  if (short.every((t) => longSet.has(t))) return true;
  const overlap = ta.filter((t) => setB.has(t));
  const strong = overlap.filter((t) => t.length >= 4);
  // Un solo nombre de pila compartido ("Martin", "Diego") NO alcanza: hace falta
  // otro token fuerte o que coincida el apellido (último token).
  if (strong.length >= 2) return true;
  const lastA = ta[ta.length - 1];
  const lastB = tb[tb.length - 1];
  if (lastA.length >= 4 && lastA === lastB && overlap.length >= 1) return true;
  return false;
}

/**
 * Misma persona al seguir una ficha que cambió de compañero.
 * Tienen que coincidir los nombres: el apellido solo no alcanza
 * (Sebastian Rodriguez y Joaquin Rodriguez son personas distintas).
 */
export function sameContinuingPlayer(a, b) {
  const ta = playerTokens(a);
  const tb = playerTokens(b);
  if (!ta.length || !tb.length) return false;
  const [short, longSet] = ta.length <= tb.length ? [ta, new Set(tb)] : [tb, new Set(ta)];
  return short.every((t) => longSet.has(t));
}

function oneSharedPlayer(oldLabel, newLabel, samePlayer) {
  if (!oldLabel || !newLabel || pairsMatch(oldLabel, newLabel)) return false;
  const oldP = splitPair(oldLabel);
  const newP = splitPair(newLabel);
  if (oldP.length < 2 || newP.length < 2) return false;
  return newP.filter((player) => oldP.some((other) => samePlayer(player, other))).length === 1;
}

/**
 * De varias fichas, la única que sigue con un compañero cambiado.
 * Si el apellido alcanza para más de una, se queda con la que comparte el nombre completo.
 */
export function soleContinuingPair(oldLabel, labels = []) {
  const list = (labels || []).map((label) => String(label || "").trim()).filter(Boolean);
  const loose = list.filter((label) => oneSharedPlayer(oldLabel, label, playersMatch));
  if (loose.length === 1) return loose[0];
  const strict = list.filter((label) => oneSharedPlayer(oldLabel, label, sameContinuingPlayer));
  return strict.length === 1 ? strict[0] : "";
}

const pairMatchCache = new Map();

export function pairsMatch(a, b) {
  const left = String(a || "");
  const right = String(b || "");
  const key = left <= right ? `${left}\0${right}` : `${right}\0${left}`;
  const cached = pairMatchCache.get(key);
  if (cached !== undefined) return cached;
  const pa = splitPair(left);
  const pb = splitPair(right);
  const matched =
    pa.length >= 2 && pb.length >= 2
      ? (playersMatch(pa[0], pb[0]) && playersMatch(pa[1], pb[1])) ||
        (playersMatch(pa[0], pb[1]) && playersMatch(pa[1], pb[0]))
      : playersMatch(left, right);
  if (pairMatchCache.size > 20000) pairMatchCache.clear();
  pairMatchCache.set(key, matched);
  return matched;
}

export function parseResult(raw) {
  const s = String(raw || "")
    .trim()
    .toLowerCase()
    .replace(/[–—]/g, "-")
    .replace(/,/g, " ")
    .replace(/\s+/g, " ");
  if (!s) return null;

  const sets = [...s.matchAll(/(\d+)\s*[-\/]\s*(\d+)/g)].map((m) => [Number(m[1]), Number(m[2])]);
  if (!sets.length) return null;

  if (sets.length === 1) {
    const [home, away] = sets[0];
    if ((home === 2 || away === 2) && home !== away && home <= 2 && away <= 2 && home + away <= 3) {
      return { homeSets: home, awaySets: away, sets };
    }
    return null;
  }

  let homeSets = 0;
  let awaySets = 0;
  for (const [home, away] of sets) {
    if (home === away) return null;
    if (home > away) homeSets += 1;
    else awaySets += 1;
  }
  if (!((homeSets === 2 && awaySets <= 1) || (awaySets === 2 && homeSets <= 1))) return null;
  return { homeSets, awaySets, sets };
}

export function pointsFor(homeSets, awaySets) {
  if (homeSets === 2 && awaySets === 0) return { homePts: 3, awayPts: 0, homeDif: 2, awayDif: -2 };
  if (homeSets === 2 && awaySets === 1) return { homePts: 3, awayPts: 1, homeDif: 1, awayDif: -1 };
  if (homeSets === 0 && awaySets === 2) return { homePts: 0, awayPts: 3, homeDif: -2, awayDif: 2 };
  if (homeSets === 1 && awaySets === 2) return { homePts: 1, awayPts: 3, homeDif: -1, awayDif: 1 };
  return null;
}

/**
 * Walkover / no se presentó.
 * Canónico: "W.O. 1" (gana pareja 1 / home) o "W.O. 2" (gana pareja 2 / away).
 */
export function parseWalkover(raw) {
  const s = String(raw || "")
    .trim()
    .toUpperCase()
    .replace(/\s+/g, " ")
    .replace(/WO\b/g, "W.O.");
  if (s === "W.O. 1" || s === "W.O.1") return { homeWin: true };
  if (s === "W.O. 2" || s === "W.O.2") return { homeWin: false };
  return null;
}

/** Score canónico: 6/4 6/2 o W.O. 1 / W.O. 2. Acepta también el guión viejo. */
export function formatResult(raw) {
  const wo = parseWalkover(raw);
  if (wo) return wo.homeWin ? "W.O. 1" : "W.O. 2";
  const parsed = parseResult(raw);
  if (!parsed?.sets?.length) return "";
  return parsed.sets.map(([a, b]) => `${a}/${b}`).join(" ");
}

export function describeResult(raw) {
  const wo = parseWalkover(raw);
  if (wo) {
    return {
      homeSets: wo.homeWin ? 2 : 0,
      awaySets: wo.homeWin ? 0 : 2,
      sets: [],
      homePts: wo.homeWin ? 3 : 0,
      awayPts: wo.homeWin ? 0 : 3,
      // Dif solo al que jugó; el ausente no suma ni resta sets.
      homeDif: wo.homeWin ? 2 : 0,
      awayDif: wo.homeWin ? 0 : 2,
      homePj: wo.homeWin ? 1 : 0,
      awayPj: wo.homeWin ? 0 : 1,
      homeWin: wo.homeWin,
      label: "W.O.",
      score: wo.homeWin ? "W.O. 1" : "W.O. 2",
      walkover: true,
    };
  }
  const parsed = parseResult(raw);
  if (!parsed) return null;
  const pts = pointsFor(parsed.homeSets, parsed.awaySets);
  if (!pts) return null;
  const score = formatResult(raw);
  return {
    ...parsed,
    ...pts,
    homePj: 1,
    awayPj: 1,
    homeWin: parsed.homeSets > parsed.awaySets,
    label: `(${parsed.homeSets}-${parsed.awaySets})`,
    score,
    walkover: false,
  };
}

/** Nombres con los que se conoce la fila: el actual y los anteriores (`aka`, por cambio de integrante). */
function rowNames(row) {
  return [row.name, ...(Array.isArray(row.aka) ? row.aka : [])].filter(Boolean);
}

export function findPairIndex(rows, name, cat, temp) {
  let best = -1;
  let bestScore = 0;
  const tokens = new Set(splitPair(name).flatMap(playerTokens));
  rows.forEach((row, i) => {
    if (row.cat !== cat || String(row.temp).toUpperCase() !== String(temp).toUpperCase()) return;
    for (const label of rowNames(row)) {
      if (!pairsMatch(label, name)) continue;
      const score = splitPair(label).flatMap(playerTokens).filter((t) => tokens.has(t)).length;
      if (score > bestScore) {
        bestScore = score;
        best = i;
      }
    }
  });
  return best;
}

/**
 * Cambios de una inscripción (mismo id) aplicados al ranking: si cambió un integrante, la fila
 * se renombra y conserva pts/PJ/dif (el nombre viejo queda en `aka` para los resultados ya
 * jugados); si cambió la categoría, la fila se mueve con sus números, o con `stats` si el
 * admin los cargó a mano.
 * @param {{ from: string, to: string, fromCat: string, toCat: string, temp: string, stats?: { pts: number, pj: number, dif: number } }[]} edits
 */
export function applyPairEdits(rows, edits = []) {
  const changed = [];
  for (const e of edits) {
    const temp = String(e.temp || "").toUpperCase();
    if (!e.from || !e.to || !e.fromCat || !temp) continue;
    let i = findPairIndex(rows, e.from, e.fromCat, temp);
    if (i < 0) continue;
    if (!pairsMatch(e.from, e.to) && !pairsMatch(rows[i].name, e.to)) {
      const row = rows[i];
      const dup = rows.findIndex(
        (r, j) => j !== i && r.cat === e.fromCat && String(r.temp).toUpperCase() === temp && pairsMatch(r.name, e.to)
      );
      if (dup >= 0) {
        applySide(row, Number(rows[dup].pts) || 0, Number(rows[dup].dif) || 0, 1, Number(rows[dup].pj) || 0);
        rows.splice(dup, 1);
        i = rows.indexOf(row);
      }
      row.aka = [...new Set([...(Array.isArray(row.aka) ? row.aka : []), row.name])].filter((n) => n !== e.to);
      row.name = e.to;
      changed.push({ type: "rename", from: e.from, to: e.to, cat: e.fromCat });
    }
    if (e.toCat && e.toCat !== e.fromCat) {
      const [p1, p2] = splitPair(e.to);
      if (movePairCategory(rows, { p1, p2, cat: e.toCat, temp }, e.fromCat)) {
        if (e.stats) setPairStats(rows, e.to, e.toCat, temp, e.stats);
        changed.push({ type: "cat", name: e.to, from: e.fromCat, to: e.toCat });
      }
    }
  }
  if (changed.length) recomputePositions(rows);
  return changed;
}

/** Pisa pts/PJ/dif de la fila de la pareja en `cat` (cambio de categoría con puntaje a mano). */
export function setPairStats(rows, name, cat, temp, stats) {
  const i = findPairIndex(rows, name, cat, temp);
  if (i < 0 || !stats) return false;
  const n = (v) => (Number.isFinite(Number(v)) ? Math.trunc(Number(v)) : 0);
  rows[i].pts = Math.max(0, n(stats.pts));
  rows[i].pj = Math.max(0, n(stats.pj));
  rows[i].dif = n(stats.dif);
  recomputePositions(rows);
  return true;
}

/** Suma al ranking, con 0 puntos y al final de su categoría, las parejas inscriptas que todavía no están. */
export function addPairsToRanking(rows, pairs) {
  const added = [];
  for (const pair of pairs) {
    if (isAbandonedPair(pair)) continue;
    const temp = String(pair.temp || "").toUpperCase();
    if (!pair.p1 || !pair.p2 || !pair.cat || !temp) continue;
    const name = `${pair.p1} / ${pair.p2}`;
    if (findPairIndex(rows, name, pair.cat, temp) >= 0) continue;
    const last = rows
      .filter((r) => r.cat === pair.cat && String(r.temp).toUpperCase() === temp)
      .reduce((max, r) => Math.max(max, Number(r.pos) || 0), 0);
    rows.push({ name, cat: pair.cat, pts: 0, pj: 0, dif: 0, pos: last + 1, temp });
    added.push(name);
  }
  return added;
}

/** Quita del ranking las parejas indicadas (misma cat/temp y nombre coincidente). */
export function removePairsFromRanking(rows, pairs) {
  const removed = [];
  for (const pair of pairs || []) {
    const temp = String(pair.temp || "").toUpperCase();
    if (!pair.p1 || !pair.p2 || !pair.cat || !temp) continue;
    const name = `${pair.p1} / ${pair.p2}`;
    const i = findPairIndex(rows, name, pair.cat, temp);
    if (i < 0) continue;
    removed.push(rows[i]);
    rows.splice(i, 1);
  }
  if (removed.length) recomputePositions(rows);
  return removed;
}

/**
 * Cambio de categoría: la fila pasa a `nextCat` con sus pts, PJ y dif. Si no tenía fila,
 * se crea con 0. Devuelve "moved", "added" o "" (sin cambios).
 */
export function movePairCategory(rows, pair, prevCat) {
  const temp = String(pair?.temp || "").toUpperCase();
  const nextCat = pair?.cat;
  if (!pair?.p1 || !pair?.p2 || !nextCat || !temp || !prevCat || prevCat === nextCat) return "";
  const name = `${pair.p1} / ${pair.p2}`;
  const from = findPairIndex(rows, name, prevCat, temp);
  if (from < 0) return addPairsToRanking(rows, [pair]).length ? "added" : "";
  const already = findPairIndex(rows, name, nextCat, temp);
  if (already >= 0) {
    const row = rows[already];
    applySide(row, Number(rows[from].pts) || 0, Number(rows[from].dif) || 0, 1, Number(rows[from].pj) || 0);
    rows.splice(from, 1);
  } else {
    rows[from].cat = nextCat;
  }
  recomputePositions(rows);
  return "moved";
}

/** Fila de la pareja en `cat`; si cambió de categoría en la temporada, la de su categoría actual. */
function pairRowIndex(rows, name, cat, temp) {
  const i = findPairIndex(rows, name, cat, temp);
  if (i >= 0) return i;
  const season = String(temp || "").toUpperCase();
  const others = [...new Set(rows.filter((r) => String(r.temp).toUpperCase() === season && r.cat !== cat).map((r) => r.cat))];
  const hits = others.map((c) => findPairIndex(rows, name, c, temp)).filter((idx) => idx >= 0);
  return hits.length === 1 ? hits[0] : -1;
}

/** Mejor inscripción vigente que matchee una fila del ranking (misma cat). */
function bestSeasonPairForRow(row, seasonPairs) {
  let best = null;
  let bestScore = 0;
  for (const p of seasonPairs) {
    if (p.cat !== row.cat) continue;
    const name = `${p.p1} / ${p.p2}`;
    if (!pairsMatch(row.name, name)) continue;
    const tokens = new Set(splitPair(name).flatMap(playerTokens));
    const score = splitPair(row.name).flatMap(playerTokens).filter((t) => tokens.has(t)).length;
    if (score > bestScore) {
      bestScore = score;
      best = p;
    }
  }
  return best;
}

/**
 * Deja en `temp` las filas que siguen inscriptas, las que ya jugaron y las que abandonaron.
 * Abandonaron se queda aunque tenga 0 PJ y 0 pts. Una fila sin inscripción y sin partidos sale.
 * Si matchean, el nombre del ranking pasa a ser el de la inscripción (p1 / p2).
 * Otras temporadas no se tocan.
 * @returns {{ removed: object[], renamed: { from: string, to: string, cat: string }[], added: string[] }}
 */
function rowHasHistory(row, matches, season) {
  if (Number(row?.pj) > 0 || Number(row?.pts) > 0) return true;
  const name = row?.name || "";
  return (matches || []).some(
    (m) =>
      String(m?.temp || "").toUpperCase() === season &&
      String(m?.result || "").trim() &&
      (!row?.cat || !m.cat || m.cat === row.cat) &&
      (pairsMatch(m.home, name) || pairsMatch(m.away, name))
  );
}

function pairKey(pair) {
  return `${pair.cat}|${fold(pair.p1)}|${fold(pair.p2)}`;
}

export function syncRankingToSeasonPairs(rows, pairs, temp, matches = []) {
  const empty = { removed: [], renamed: [], added: [] };
  const season = String(temp || "").toUpperCase();
  if (!season || !Array.isArray(rows)) return empty;
  const inSeason = (pairs || []).filter(
    (p) => String(p.temp || "").toUpperCase() === season && p.p1 && p.p2 && p.cat
  );
  const seasonPairs = inSeason.filter((p) => !isAbandonedPair(p));
  const abandonedPairs = inSeason.filter((p) => isAbandonedPair(p));
  const removed = [];
  const renamed = [];
  const added = [];
  const keep = [];
  const claimed = new Set();
  const claimedAbandoned = new Set();
  for (const row of rows) {
    if (String(row.temp || "").toUpperCase() !== season) {
      keep.push(row);
      continue;
    }
    const matched = bestSeasonPairForRow(row, seasonPairs);
    if (!matched) {
      const left = bestSeasonPairForRow(row, abandonedPairs);
      if (left) {
        const key = pairKey(left);
        if (claimedAbandoned.has(key)) {
          removed.push(row);
          continue;
        }
        claimedAbandoned.add(key);
        const nextName = `${left.p1} / ${left.p2}`;
        if (String(row.name || "").trim() !== nextName) {
          renamed.push({ from: row.name, to: nextName, cat: row.cat });
          row.name = nextName;
        }
        keep.push(row);
        continue;
      }
      if (rowHasHistory(row, matches, season)) {
        keep.push(row);
        continue;
      }
      removed.push(row);
      continue;
    }
    const key = pairKey(matched);
    // Una inscripción no puede sostener dos filas: la segunda sobra.
    if (claimed.has(key)) {
      removed.push(row);
      continue;
    }
    claimed.add(key);
    const nextName = `${matched.p1} / ${matched.p2}`;
    if (String(row.name || "").trim() !== nextName) {
      renamed.push({ from: row.name, to: nextName, cat: row.cat });
      row.name = nextName;
    }
    keep.push(row);
  }
  if (removed.length) {
    rows.length = 0;
    rows.push(...keep);
  }
  for (const pair of abandonedPairs) {
    const key = pairKey(pair);
    if (claimedAbandoned.has(key)) continue;
    if (findPairIndex(rows, `${pair.p1} / ${pair.p2}`, pair.cat, season) >= 0) continue;
    const name = `${pair.p1} / ${pair.p2}`;
    rows.push({ name, cat: pair.cat, pts: 0, pj: 0, dif: 0, pos: 99, temp: season });
    added.push(name);
  }
  if (removed.length || renamed.length || added.length) recomputePositions(rows);
  return { removed, renamed, added };
}

function ensurePair(rows, name, cat, temp) {
  const i = pairRowIndex(rows, name, cat, temp);
  if (i >= 0) return i;
  rows.push({
    name,
    cat,
    pts: 0,
    pj: 0,
    dif: 0,
    pos: 99,
    temp: String(temp || "T4").toUpperCase(),
  });
  return rows.length - 1;
}

function applySide(row, pts, dif, sign, pj = 1) {
  row.pts = Number(row.pts || 0) + sign * pts;
  row.pj = Number(row.pj || 0) + sign * (Number(pj) || 0);
  row.dif = Number(row.dif || 0) + sign * dif;
}

export function recomputePositions(rows) {
  const groups = new Map();
  for (const row of rows) {
    const key = `${row.temp}|${row.cat}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(row);
  }
  for (const list of groups.values()) {
    list.sort(
      (a, b) =>
        Number(b.pts) - Number(a.pts) ||
        Number(b.dif) - Number(a.dif) ||
        Number(a.pj) - Number(b.pj) ||
        String(a.name).localeCompare(String(b.name), "es")
    );
    list.forEach((row, i) => {
      row.pos = i + 1;
    });
  }
  return rows;
}

function sameMatchup(a, b) {
  if (!a || !b) return false;
  if (String(a.week || "") !== String(b.week || "")) return false;
  if (String(a.temp || "").toUpperCase() !== String(b.temp || "").toUpperCase()) return false;
  if (String(a.cat || "") && String(b.cat || "") && String(a.cat) !== String(b.cat)) return false;
  const direct = pairsMatch(a.home, b.home) && pairsMatch(a.away, b.away);
  const swap = pairsMatch(a.home, b.away) && pairsMatch(a.away, b.home);
  return direct || swap;
}

/**
 * Al republicar el fixture, no pisar scores ya cargados en remoto
 * si el borrador local todavía los tiene vacíos.
 */
export function preserveRemoteMatchScores(localMatches = [], remoteMatches = []) {
  const remote = Array.isArray(remoteMatches) ? remoteMatches : [];
  return (localMatches || []).map((local) => {
    const localResult = String(local?.result || "").trim();
    const localApplied = String(local?.appliedResult || "").trim();
    if (localResult || localApplied) return local;
    const hit = remote.find((r) => sameMatchup(local, r));
    if (!hit) return local;
    const result = String(hit.result || "").trim();
    const appliedResult = String(hit.appliedResult || "").trim();
    if (!result && !appliedResult) return local;
    const observation = String(local.observation || hit.observation || "").trim();
    return {
      ...local,
      result: result || appliedResult,
      appliedResult: appliedResult || result,
      ...(observation ? { observation } : {}),
    };
  });
}

export function applyFixtureResults(ranking, matches) {
  const unmatched = [];
  const created = [];
  let applied = 0;
  let reverted = 0;

  for (const match of matches) {
    const nextRaw = String(match.result || "").trim();
    const prevRaw = String(match.appliedResult || "").trim();
    const next = nextRaw ? formatResult(nextRaw) || nextRaw : "";
    const prev = prevRaw ? formatResult(prevRaw) || prevRaw : "";
    if (next === prev) {
      // Misma marca con otro formato (6-3 vs 6/3): no volver a sumar PJ.
      if (nextRaw && nextRaw !== prevRaw) match.appliedResult = next;
      continue;
    }
    const homeName = String(match.home || "").trim();
    const awayName = String(match.away || "").trim();
    const placeholder = (name) => !name || fold(name) === fold("Pendiente / Pendiente");
    if (!homeName || !awayName || placeholder(homeName) || placeholder(awayName)) {
      if (next) unmatched.push(`Falta una de las parejas en ${match.cat || "un partido"} (${homeName || awayName || "sin nombre"}).`);
      continue;
    }

    const nextScore = next ? describeResult(next) : null;
    const prevScore = prev ? describeResult(prev) : null;

    if (next && !nextScore) {
      unmatched.push(
        `Resultado inválido (${match.home} vs ${match.away}): "${nextRaw}". Usá 6/4 6/2, 2/1 o W.O. 1 / W.O. 2.`
      );
      continue;
    }

    const cat = match.cat;
    const temp = match.temp;
    const homeBefore = pairRowIndex(ranking, match.home, cat, temp);
    const awayBefore = pairRowIndex(ranking, match.away, cat, temp);
    const homeIdx = ensurePair(ranking, match.home, cat, temp);
    const awayIdx = ensurePair(ranking, match.away, cat, temp);
    if (homeBefore < 0) created.push(match.home);
    if (awayBefore < 0) created.push(match.away);

    if (prevScore) {
      applySide(ranking[homeIdx], prevScore.homePts, prevScore.homeDif, -1, prevScore.homePj ?? 1);
      applySide(ranking[awayIdx], prevScore.awayPts, prevScore.awayDif, -1, prevScore.awayPj ?? 1);
      reverted += 1;
    }
    if (nextScore) {
      applySide(ranking[homeIdx], nextScore.homePts, nextScore.homeDif, 1, nextScore.homePj ?? 1);
      applySide(ranking[awayIdx], nextScore.awayPts, nextScore.awayDif, 1, nextScore.awayPj ?? 1);
      applied += 1;
    }
    match.appliedResult = next;
    if (next && nextRaw !== next) match.result = next;
  }

  recomputePositions(ranking);
  return { applied, reverted, unmatched, created };
}
