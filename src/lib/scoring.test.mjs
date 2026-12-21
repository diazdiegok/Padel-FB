import assert from "node:assert/strict";
import { addPairsToRanking, applyFixtureResults, applyPairEdits, movePairCategory, syncRankingToSeasonPairs } from "./scoring.js";
import { pairEdits } from "./pair-fixture-sync.js";

{
  const rows = [
    { name: "Juan / Pedro", cat: "7ma", pts: 6, pj: 2, dif: 2, pos: 1, temp: "T5" },
    { name: "Carolina / Lucia", cat: "7ma", pts: 3, pj: 1, dif: 1, pos: 2, temp: "T5" },
    { name: "Otra / Temp", cat: "7ma", pts: 9, pj: 3, dif: 3, pos: 1, temp: "T4" },
  ];
  const pairs = [
    { p1: "Juan Perez", p2: "Pedro Gomez", cat: "7ma", temp: "T5" },
    { p1: "Carolina", p2: "Lucia", cat: "7ma", temp: "T5" },
  ];
  const { removed, renamed } = syncRankingToSeasonPairs(rows, pairs, "T5");
  assert.equal(removed.length, 0);
  assert.equal(renamed.length, 1);
  assert.equal(renamed[0].from, "Juan / Pedro");
  assert.equal(renamed[0].to, "Juan Perez / Pedro Gomez");
  assert.equal(rows.find((r) => r.temp === "T5" && r.pts === 6).name, "Juan Perez / Pedro Gomez");
  assert.equal(rows.find((r) => r.temp === "T4").name, "Otra / Temp");
  // No duplica la fila al agregar: sigue matcheando por fuzzy match.
  const added = addPairsToRanking(rows, pairs);
  assert.equal(added.length, 0);
  assert.equal(rows.filter((r) => r.temp === "T5").length, 2);
  console.log("ok: rename keeps points and does not duplicate");
}

{
  const rows = [
    { name: "Vieja / Pareja", cat: "6ta", pts: 3, pj: 1, dif: 0, pos: 1, temp: "T5" },
    { name: "Nunca / Jugo", cat: "6ta", pts: 0, pj: 0, dif: 0, pos: 2, temp: "T5" },
  ];
  const pairs = [{ p1: "Nueva", p2: "Completa", cat: "6ta", temp: "T5" }];
  const { removed, renamed } = syncRankingToSeasonPairs(rows, pairs, "T5");
  assert.equal(renamed.length, 0);
  assert.equal(removed.length, 1);
  assert.equal(removed[0].name, "Nunca / Jugo");
  assert.equal(rows.length, 1);
  assert.equal(rows[0].name, "Vieja / Pareja");
  assert.equal(rows[0].pts, 3);
  const added = addPairsToRanking(rows, pairs);
  assert.deepEqual(added, ["Nueva / Completa"]);
  assert.equal(rows.find((r) => r.name === "Nueva / Completa").pts, 0);
  console.log("ok: la baja con partidos queda en el ranking; sin partidos, sale");
}

{
  const rows = [
    { name: "Sigue / Jugando", cat: "B Femenino", pts: 3, pj: 1, dif: 1, pos: 1, temp: "T5" },
  ];
  const pairs = [
    { p1: "Sigue", p2: "Jugando", cat: "B Femenino", temp: "T5" },
    { p1: "Milagros Luna", p2: "Gisela Corona", cat: "B Femenino", temp: "T5", abandoned: true },
    { p1: "Otra", p2: "Baja", cat: "B Femenino", temp: "T5", abandoned: true, abandonedAt: "2026-12-12T00:00:00.000Z" },
  ];
  rows.push({ name: "Otra / Baja", cat: "B Femenino", pts: 0, pj: 0, dif: 0, pos: 2, temp: "T5" });
  const { removed, added } = syncRankingToSeasonPairs(rows, pairs, "T5");
  assert.equal(removed.length, 0);
  assert.deepEqual(added, ["Milagros Luna / Gisela Corona"]);
  assert.equal(rows.filter((r) => r.temp === "T5").length, 3);
  const luna = rows.find((r) => r.name === "Milagros Luna / Gisela Corona");
  assert.equal(luna.pts, 0);
  assert.equal(luna.pj, 0);
  assert.ok(rows.some((r) => r.name === "Otra / Baja" && r.pj === 0));
  console.log("ok: abandonaron queda en el ranking con 0 PJ");
}

{
  const rows = [{ name: "Milagros Solaro / Ana Paula Croce", cat: "C Femenino", pts: 0, pj: 0, dif: 0, pos: 1, temp: "T5" }];
  const pairs = [{ p1: "Marien Robledo", p2: "Valeria Joubert", cat: "C Femenino", temp: "T5" }];
  const matches = [
    {
      temp: "T5",
      cat: "C Femenino",
      week: "Fecha 1",
      result: "6/4 6/3",
      home: "Milagros Solaro / Ana Paula Croce",
      away: "Marien Robledo / Valeria Joubert",
    },
  ];
  const { removed } = syncRankingToSeasonPairs(rows, pairs, "T5", matches);
  assert.equal(removed.length, 0);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].name, "Milagros Solaro / Ana Paula Croce");
  console.log("ok: un resultado jugado alcanza para quedar en el ranking");
}

{
  const rows = [
    { name: "Juan / Pedro", cat: "7ma", pts: 6, pj: 2, dif: 2, pos: 1, temp: "T5" },
    { name: "Juanito / Pedrito", cat: "7ma", pts: 0, pj: 0, dif: 0, pos: 2, temp: "T5" },
  ];
  const pairs = [{ p1: "Juan", p2: "Pedro", cat: "7ma", temp: "T5" }];
  const { removed, renamed } = syncRankingToSeasonPairs(rows, pairs, "T5");
  assert.equal(removed.length, 1);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].name, "Juan / Pedro");
  assert.ok(renamed.length <= 1);
  console.log("ok: one pair cannot keep two ranking rows");
}

{
  const { playersMatch, pairsMatch, queryMatchesText } = await import("./scoring.js");
  const diego = "Diego Diaz / Emiliano Fontanetto";
  assert.equal(queryMatchesText(diego, "Diaz Die"), true, "apellido y arranque del nombre");
  assert.equal(queryMatchesText(diego, "diego diaz"), true);
  assert.equal(queryMatchesText(diego, "Diego"), true);
  assert.equal(queryMatchesText("Gonzalo Damian Diaz", "Diaz Die"), false);
  assert.equal(queryMatchesText("Martin Mendez / Diego Godoy", "Diego"), true);
  assert.equal(queryMatchesText("Martin Mendez / Diego Godoy", "diego diaz"), false);
  assert.equal(playersMatch("Juan Perez", "Juan Pérez"), true);
  assert.equal(playersMatch("Ana Paula Croce", "Ana Croce"), true);
  assert.equal(playersMatch("Martin Mendez", "Martin Rondan"), false, "mismo nombre ≠ misma persona");
  assert.equal(playersMatch("Diego Godoy", "Diego Ramirez"), false);
  assert.equal(playersMatch("Sebastian Rodriguez", "Joaquin Rodriguez"), true, "el buscador de parejas sigue mirando el apellido");
  const { sameContinuingPlayer, soleContinuingPair } = await import("./scoring.js");
  assert.equal(sameContinuingPlayer("Gonzalo Barbero", "Gonzalo Barbero"), true);
  assert.equal(sameContinuingPlayer("Ana Paula Croce", "Ana Croce"), true);
  assert.equal(
    sameContinuingPlayer("Sebastian Rodriguez", "Joaquin Rodriguez"),
    false,
    "cambiar de compañero no une a dos jugadores solo por el apellido"
  );
  assert.equal(
    soleContinuingPair("Sebastian Rodriguez / Gonzalo Barbero", [
      "Daian Maldonado / Gonzalo Barbero",
      "Francisco Espinoza / Joaquin Rodriguez",
    ]),
    "Daian Maldonado / Gonzalo Barbero"
  );
  assert.equal(
    pairsMatch("Martin Mendez / Diego Godoy", "Diego Ramirez / Martin Rondan"),
    false,
    "no cruzar A Masc con B Masc por nombre de pila"
  );
  assert.equal(pairsMatch("Laura  Martínez / Dalila Sosa", "Laura Martínez/Dalila Sosa"), true);
  console.log("ok: playersMatch no confunde solo por nombre de pila");
}

{
  const { parseResult, describeResult, formatResult } = await import("./scoring.js");
  const slash = describeResult("2/6 5/7");
  assert.equal(slash.homeWin, false);
  assert.equal(slash.score, "2/6 5/7");
  assert.equal(slash.label, "(0-2)");
  assert.equal(slash.awayPts, 3);
  assert.equal(slash.homePts, 0);
  const old = describeResult("6-4 3-6 6-2");
  assert.equal(old.homeWin, true);
  assert.equal(old.score, "6/4 3/6 6/2");
  assert.equal(old.awayPts, 1);
  assert.equal(formatResult("6-4 6-2"), "6/4 6/2");
  assert.equal(parseResult("6/4"), null);
  console.log("ok: el score se lee con / y se muestra con /");
}

{
  const { applyFixtureResults, preserveRemoteMatchScores } = await import("./scoring.js");
  const remote = [
    {
      week: "Fecha 1",
      temp: "T5",
      cat: "A Masculina",
      home: "Julián Gea / Joaquín Gea",
      away: "Mariano Carrere / Tomas Castillo",
      result: "6/3 7/5",
      appliedResult: "6/3 7/5",
    },
  ];
  const local = [
    {
      week: "Fecha 1",
      temp: "T5",
      cat: "A Masculina",
      home: "Julián Gea / Joaquín Gea",
      away: "Mariano Carrere / Tomas Castillo",
      day: "Martes",
      time: "16:30 - 18:00",
      result: "",
      appliedResult: "",
    },
  ];
  const kept = preserveRemoteMatchScores(local, remote);
  assert.equal(kept[0].result, "6/3 7/5");
  assert.equal(kept[0].appliedResult, "6/3 7/5");

  const ranking = [
    { name: "Julián Gea / Joaquín Gea", cat: "A Masculina", pts: 3, pj: 1, dif: 2, pos: 1, temp: "T5" },
    { name: "Mariano Carrere / Tomas Castillo", cat: "A Masculina", pts: 0, pj: 1, dif: -2, pos: 2, temp: "T5" },
  ];
  const match = {
    week: "Fecha 1",
    temp: "T5",
    cat: "A Masculina",
    home: "Julián Gea / Joaquín Gea",
    away: "Mariano Carrere / Tomas Castillo",
    result: "6-3 7-5",
    appliedResult: "6/3 7/5",
  };
  const report = applyFixtureResults(ranking, [match]);
  assert.equal(report.applied, 0, "mismo score con otro formato no vuelve a sumar");
  assert.equal(ranking[0].pj, 1);
  assert.equal(ranking[0].pts, 3);
  assert.equal(match.appliedResult, "6/3 7/5");
  console.log("ok: no se pisan scores al republicar ni se dobla el PJ por formato");
}

{
  const { applyFixtureResults, describeResult, formatResult } = await import("./scoring.js");
  const { syncWalkoverPendings } = await import("./pair-fixture-sync.js");
  const info = describeResult("W.O. 1");
  assert.equal(info.walkover, true);
  assert.equal(info.homePts, 3);
  assert.equal(info.homePj, 1);
  assert.equal(info.awayPj, 0);
  assert.equal(formatResult("wo 2"), "W.O. 2");

  const ranking = [
    { name: "Diego Ramirez / Martin Rondan", cat: "B Masculina", pts: 0, pj: 0, dif: 0, pos: 1, temp: "T5" },
    { name: "Jeronimo Acuña / Lucio Acuña", cat: "B Masculina", pts: 0, pj: 0, dif: 0, pos: 2, temp: "T5" },
  ];
  const match = {
    week: "Fecha 1",
    temp: "T5",
    cat: "B Masculina",
    home: "Diego Ramirez / Martin Rondan",
    away: "Jeronimo Acuña / Lucio Acuña",
    result: "W.O. 1",
    appliedResult: "",
  };
  const report = applyFixtureResults(ranking, [match]);
  assert.equal(report.applied, 1);
  assert.equal(ranking[0].pts, 3);
  assert.equal(ranking[0].pj, 1);
  assert.equal(ranking[1].pts, 0);
  assert.equal(ranking[1].pj, 0);

  const pending = syncWalkoverPendings([match], [], []);
  assert.equal(pending.length, 1);
  assert.equal(pending[0].home, "Jeronimo Acuña / Lucio Acuña");
  assert.equal(pending[0].week, "Fecha 1");
  assert.equal(pending[0].recoverFrom, "Fecha 1", "W.O. va a Recuperan, no a Pendientes");
  assert.equal(pending[0].reason, "No se presentó (W.O.).");
  console.log("ok: W.O. suma 3 pts y PJ solo al ganador; ausente a Recuperan");
}

{
  // Baja de categoría: se lleva pts, PJ y dif; un resultado viejo editado ajusta esa fila.
  const rows = [
    { name: "Ana Uno / Bea Dos", cat: "A Femenino", pts: 6, pj: 2, dif: 3, pos: 1, temp: "T5" },
    { name: "Caro Tres / Dani Cuatro", cat: "A Femenino", pts: 0, pj: 2, dif: -3, pos: 2, temp: "T5" },
    { name: "Eva Cinco / Flor Seis", cat: "B Femenino", pts: 3, pj: 1, dif: 1, pos: 1, temp: "T5" },
  ];
  const pair = { p1: "Ana Uno", p2: "Bea Dos", cat: "B Femenino", temp: "T5" };
  assert.equal(movePairCategory(rows, pair, "A Femenino"), "moved");
  assert.equal(rows.length, 3);
  const ana = rows.find((r) => r.name === "Ana Uno / Bea Dos");
  assert.deepEqual([ana.cat, ana.pts, ana.pj, ana.dif, ana.pos], ["B Femenino", 6, 2, 3, 1]);
  assert.equal(rows.find((r) => r.name === "Eva Cinco / Flor Seis").pos, 2);
  assert.equal(rows.find((r) => r.name === "Caro Tres / Dani Cuatro").pos, 1);

  const old = {
    week: "Fecha 1", temp: "T5", cat: "A Femenino",
    home: "Ana Uno / Bea Dos", away: "Caro Tres / Dani Cuatro",
    result: "", appliedResult: "6/3 6/4",
  };
  const report = applyFixtureResults(rows, [old]);
  assert.deepEqual(report.created, []);
  assert.equal(rows.length, 3, "no crea una fila nueva en la categoría vieja");
  assert.equal(ana.pts, 3);
  assert.equal(ana.pj, 1);
  assert.equal(movePairCategory(rows, { ...pair, cat: "B Femenino" }, "B Femenino"), "");
  console.log("ok: cambio de categoría lleva pts/PJ/dif y respeta resultados viejos");
}

{
  // Cambio de integrante: la fila se renombra con sus números; los resultados viejos la siguen encontrando.
  const rows = [
    { name: "Iván Perez / Fernando Munguia", cat: "A Masculina", pts: 1, pj: 2, dif: -3, pos: 11, temp: "T5" },
    { name: "Juan Manuel Gonzalez / Fernando Munguia", cat: "A Masculina", pts: 0, pj: 0, dif: 0, pos: 13, temp: "T5" },
    { name: "Agustin Grippo / Franco Sanchez", cat: "A Masculina", pts: 3, pj: 1, dif: 2, pos: 1, temp: "T5" },
  ];
  const edits = [{ from: "Iván Perez / Fernando Munguia", to: "Juan Manuel Gonzalez / Fernando Munguia", fromCat: "A Masculina", toCat: "A Masculina", temp: "T5" }];
  const changed = applyPairEdits(rows, edits);
  assert.equal(changed.length, 1);
  assert.equal(rows.length, 2, "la fila en 0 se absorbe");
  const row = rows.find((r) => r.name === "Juan Manuel Gonzalez / Fernando Munguia");
  assert.deepEqual([row.pts, row.pj, row.dif], [1, 2, -3]);
  assert.deepEqual(row.aka, ["Iván Perez / Fernando Munguia"]);
  const old = { week: "Fecha 2", temp: "T5", cat: "A Masculina", home: "Agustin Grippo / Franco Sanchez", away: "Iván Perez / Fernando Munguia", result: "", appliedResult: "6/1 6/3" };
  const report = applyFixtureResults(rows, [old]);
  assert.deepEqual(report.created, []);
  assert.equal(rows.length, 2, "no crea la pareja vieja de nuevo");
  assert.equal(row.pj, 1);
  assert.equal(applyPairEdits(rows, edits).length, 0, "aplicarlo dos veces no cambia nada");

  // Integrante y categoría juntos.
  const both = applyPairEdits(rows, [{ from: row.name, to: "Juan Manuel Gonzalez / Luis Nuevo", fromCat: "A Masculina", toCat: "B Masculina", temp: "T5" }]);
  assert.deepEqual(both.map((c) => c.type), ["rename", "cat"]);
  assert.equal(row.cat, "B Masculina");
  assert.equal(row.name, "Juan Manuel Gonzalez / Luis Nuevo");
  console.log("ok: cambio de integrante conserva pts/PJ/dif y respeta resultados viejos");
}

{
  // Asciende con puntaje a mano: Loizate / Dinamo pasa a A con 4 pts.
  const rows = [
    { name: "Luciano Loizate / Carlos Dinamo", cat: "B Masculina", pts: 9, pj: 3, dif: 5, pos: 1, temp: "T5" },
    { name: "Gustavo Zappala / Gonzalo Pérez", cat: "B Masculina", pts: 4, pj: 3, dif: 0, pos: 2, temp: "T5" },
    { name: "Agustin Grippo / Franco Sanchez", cat: "A Masculina", pts: 6, pj: 3, dif: 3, pos: 1, temp: "T5" },
    { name: "Diego Diaz / Emiliano Fontanetto", cat: "A Masculina", pts: 3, pj: 3, dif: -1, pos: 2, temp: "T5" },
  ];
  const from = [{ id: "x", temp: "T5", cat: "B Masculina", p1: "Luciano Loizate", p2: "Carlos Dinamo" }];
  const to = [{ ...from[0], cat: "A Masculina", catStats: { pts: 4, pj: 0, dif: 0 } }];
  const edits = pairEdits(from, to);
  assert.deepEqual(edits[0].stats, { pts: 4, pj: 0, dif: 0 });
  applyPairEdits(rows, edits);
  const row = rows.find((r) => r.name.startsWith("Luciano"));
  assert.deepEqual([row.cat, row.pts, row.pj, row.dif, row.pos], ["A Masculina", 4, 0, 0, 2]);
  assert.equal(rows.find((r) => r.name.startsWith("Gustavo")).pos, 1, "B se reordena sin ellos");

  // Sin puntaje a mano se lleva el que tenía.
  const keep = [{ name: "Luciano Loizate / Carlos Dinamo", cat: "B Masculina", pts: 9, pj: 3, dif: 5, pos: 1, temp: "T5" }];
  applyPairEdits(keep, pairEdits(from, [{ ...from[0], cat: "A Masculina" }]));
  assert.deepEqual([keep[0].cat, keep[0].pts, keep[0].pj, keep[0].dif], ["A Masculina", 9, 3, 5]);
  console.log("ok: cambio de categoría con puntaje a mano");
}

console.log("scoring.test.mjs passed");
