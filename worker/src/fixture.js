/** Disponibilidad y cruces pendientes por cubrir. */
import { closeStatus, deadlinePassed } from "../../src/lib/cierre.js";
import { pairLabel } from "../../src/lib/disponibilidad.js";
import { MAX_PAIR_MATCHES, PENDING_AWAY, countPairMatches, isPendingMatch } from "../../src/lib/fixturer.js";
import { findPairIndex, pairsMatch } from "../../src/lib/scoring.js";
import { CATS, DAYS, DISP_PATH, FIXTURE_CACHE, FIXTURE_PATH, RANK_PATH, RESULTS_PATH, pairKey } from "./core.js";
import { readData, writeData } from "./github.js";
import { readAvailability, readPairs } from "./pairs.js";

function cleanAvailability(raw) {
  const days = {};
  for (const day of DAYS) {
    if (raw.days && Object.prototype.hasOwnProperty.call(raw.days, day)) {
      days[day] = String(raw.days[day] || "").trim().slice(0, 40);
    }
  }
  const bye = Boolean(raw.bye);
  return {
    id: `${Date.now()}-${crypto.randomUUID().slice(0, 6)}`,
    createdAt: new Date().toISOString(),
    p1: String(raw.p1 || "").trim().slice(0, 80),
    p2: String(raw.p2 || "").trim().slice(0, 80),
    cat: String(raw.cat || "").trim().slice(0, 40),
    recover: Boolean(raw.recover),
    bye,
    days: bye ? {} : days,
    note: String(raw.note || "").trim().slice(0, 500),
  };
}

function validateAvailability(entry) {
  if (!entry.p1 || !entry.p2) return "Completá los dos integrantes de la pareja.";
  if (!entry.cat) return "Elegí la categoría.";
  if (!entry.bye && !Object.keys(entry.days).length) return "Marcá al menos un día.";
  if (!entry.bye && Object.values(entry.days).some((hours) => !hours)) return "Completá todos los horarios.";
  return "";
}

export async function appendAvailability(env, raw) {
  const pairId = String(raw.pairId || "").trim();
  if (!pairId) throw new Error("Elegí tu pareja. Si no aparece, inscribila primero en Inscripción de parejas.");
  const pairs = await readPairs(env);
  const pair = pairs.json.find((p) => p.id === pairId);
  if (!pair) throw new Error("No encontramos esa pareja. Inscribila primero en Inscripción de parejas.");
  const entry = { ...cleanAvailability({ ...raw, p1: pair.p1, p2: pair.p2, cat: pair.cat }), pairId };
  const error = validateAvailability(entry);
  if (error) throw new Error(error);
  for (let attempt = 0; attempt < 4; attempt++) {
    const file = await readAvailability(env);
    if (!file.json.open || deadlinePassed(file.json.deadline)) {
      throw new Error(`${closeStatus(false, file.json.deadline, "Fecha")}.`);
    }
    if (file.json.temp && pair.temp && file.json.temp !== pair.temp) {
      throw new Error(`Esa pareja está inscripta en ${pair.temp} y la fecha es de ${file.json.temp}. Inscribila para esta temporada.`);
    }
    if ((file.json.entries || []).some((row) => row.pairId === pairId || pairKey(row) === pairKey(entry))) {
      throw new Error(`Esta pareja ya está anotada en ${file.json.week || "la fecha"}.`);
    }
    const next = { ...file.json, entries: [...(file.json.entries || []), entry] };
    const saved = await writeData(env, DISP_PATH, next, file.sha, `Carga disponibilidad de ${entry.p1} / ${entry.p2} en ${file.json.week}.`);
    if (saved) return { ok: true, week: file.json.week, pair: `${entry.p1} / ${entry.p2}` };
    await new Promise((r) => setTimeout(r, 300 * (attempt + 1)));
  }
  throw new Error("Hubo muchos envíos juntos. Probá de nuevo en unos segundos.");
}

async function readFixture(env) {
  return readData(env, FIXTURE_PATH, []);
}

async function readResults(env) {
  return readData(env, RESULTS_PATH, []);
}

function coverDisplayName(pair, rankingRows) {
  const label = pairLabel(pair);
  const idx = findPairIndex(Array.isArray(rankingRows) ? rankingRows : [], label, pair.cat, pair.temp);
  return idx >= 0 ? rankingRows[idx].name || label : label;
}

/** Una pareja inscripta cubre un pendiente abierto de su misma categoría (doble jornada ok, tope 12 PJ). */
export async function coverPendingMatch(env, raw) {
  const pairId = String(raw.pairId || "").trim();
  const week = String(raw.week || "").trim();
  const temp = String(raw.temp || "").trim().toUpperCase();
  const cat = String(raw.cat || "").trim();
  const home = String(raw.home || "").trim();
  if (!pairId) throw new Error("Elegí tu pareja. Tiene que estar inscripta en la temporada.");
  if (!week || !temp || !cat || !home) throw new Error("Faltan datos del partido pendiente.");
  if (!CATS.includes(cat)) throw new Error("Categoría inválida.");

  const pairs = await readPairs(env);
  const pair = pairs.json.find((p) => p.id === pairId);
  if (!pair) throw new Error("No encontramos esa pareja. Inscribila primero en Inscripción de parejas.");
  if (String(pair.temp || "").toUpperCase() !== temp) {
    throw new Error(`Esa pareja está en ${pair.temp || "otra temporada"} y el partido es de ${temp}.`);
  }
  if (pair.cat !== cat) {
    throw new Error(`Solo puede cubrir una pareja de ${cat}. ${pair.p1} / ${pair.p2} está en ${pair.cat}.`);
  }

  const rankFile = await readData(env, RANK_PATH, []);
  const rankingRows = Array.isArray(rankFile.json) ? rankFile.json : [];
  const coverName = coverDisplayName(pair, rankingRows);
  const label = pairLabel(pair);
  if (pairsMatch(coverName, home) || pairsMatch(label, home)) {
    throw new Error("No podés cubrir el partido de tu propia pareja pendiente.");
  }

  const results = await readResults(env);
  const fixture = await readFixture(env);
  const pools = [Array.isArray(results.json) ? results.json : [], Array.isArray(fixture.json) ? fixture.json : []];
  const pj = Math.max(countPairMatches(coverName, cat, temp, pools), countPairMatches(label, cat, temp, pools));
  if (pj >= MAX_PAIR_MATCHES) {
    throw new Error(`Esta pareja ya llegó a ${MAX_PAIR_MATCHES} partidos y no puede cubrir más.`);
  }

  for (let attempt = 0; attempt < 6; attempt++) {
    const file = await readFixture(env);
    const list = Array.isArray(file.json) ? structuredClone(file.json) : [];
    const idx = list.findIndex(
      (m) =>
        isPendingMatch(m) &&
        String(m.week || "") === week &&
        String(m.temp || "").toUpperCase() === temp &&
        String(m.cat || "") === cat &&
        (pairsMatch(m.home, home) || String(m.home || "") === home)
    );
    if (idx < 0) {
      throw new Error("Ese partido ya no está pendiente. Puede que alguien lo haya cubierto hace un momento.");
    }
    const next = {
      ...list[idx],
      away: coverName,
      coveredBy: pairId,
      coveredAt: new Date().toISOString(),
    };
    delete next.pending;
    delete next.reason;
    delete next.avail;
    list[idx] = next;
    const saved = await writeData(
      env,
      FIXTURE_PATH,
      list,
      file.sha,
      `Cubre pendiente de ${week}: ${home} vs ${coverName} (${cat}).`
    );
    if (saved) {
      await caches.default.delete(FIXTURE_CACHE);
      return {
        ok: true,
        week,
        temp,
        cat,
        home,
        away: coverName,
        pair: label,
        message: `Listo: ${home} vs ${coverName}. El fixture se actualiza en ~1 minuto.`,
      };
    }
    await new Promise((r) => setTimeout(r, 400 * (attempt + 1)));
  }
  throw new Error("Hubo muchos envíos juntos. Probá de nuevo en unos segundos.");
}

export async function listPendingCovers(env, tempFilter = "") {
  const temp = String(tempFilter || "").toUpperCase();
  const [fixture, results, pairs, rankFile] = await Promise.all([
    readFixture(env),
    readResults(env),
    readPairs(env),
    readData(env, RANK_PATH, []),
  ]);
  const fx = Array.isArray(fixture.json) ? fixture.json : [];
  const res = Array.isArray(results.json) ? results.json : [];
  const rankingRows = Array.isArray(rankFile.json) ? rankFile.json : [];
  const pending = fx.filter((m) => isPendingMatch(m) && (!temp || String(m.temp || "").toUpperCase() === temp));
  return pending.map((m) => {
    const season = String(m.temp || "").toUpperCase();
    const cat = m.cat || "";
    const candidates = (pairs.json || [])
      .filter((p) => String(p.temp || "").toUpperCase() === season && p.cat === cat && p.p1 && p.p2)
      .map((p) => {
        const label = pairLabel(p);
        const name = coverDisplayName(p, rankingRows);
        const pj = Math.max(countPairMatches(name, cat, season, [res, fx]), countPairMatches(label, cat, season, [res, fx]));
        return { id: p.id, label: name, pj };
      })
      .filter((c) => c.pj < MAX_PAIR_MATCHES && !pairsMatch(c.label, m.home))
      .sort((a, b) => a.label.localeCompare(b.label, "es"));
    return {
      week: m.week || "",
      temp: season,
      cat,
      home: m.home || "",
      away: PENDING_AWAY,
      reason: m.reason || "",
      avail: m.avail || "",
      candidates,
    };
  });
}
