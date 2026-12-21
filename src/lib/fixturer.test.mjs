import assert from "node:assert/strict";
import { cleanMatch } from "../admin/csv.js";
import {
  PENDING_AWAY,
  MAX_PAIR_MATCHES,
  absorbCoveredPending,
  rematchWeeks,
  buildFixture,
  parseWindow,
  countPairMatches,
  coverCandidates,
  pairPjIndex,
  draftAwarePools,
  fileOwedRecoveries,
  groupRecoverRows,
  importRecoveryDebts,
  isMakeupPending,
  renamedPairAlreadyPlayed,
  isNotPlaying,
  adminFixtureRows,
  isPendingMatch,
  isRealPairMatch,
  normalizeRecoveryWeeks,
  opponentRecoveryDebts,
  recoveryFixtureNote,
  takeOpponentRecovery,
} from "./fixturer.js";
import { fixtureExportRows } from "../admin/csv.js";

const published = [{ week: "Fecha 3", home: "A / B", away: "C / D" }];
const pendingFile = [
  { week: "Fecha 3", pending: true, home: "E / F", away: "Pendiente / Pendiente" },
  { week: "Fecha 3", pending: true, notPlaying: true, home: "G / H", away: "Pendiente / Pendiente" },
];
assert.equal(adminFixtureRows(published, pendingFile).length, 3);
assert.equal(adminFixtureRows([{ pending: true, home: "X / Y", away: "Pendiente / Pendiente" }], pendingFile).length, 2);

assert.deepEqual(parseWindow("19:00 - 22:00"), [1140, 1320]);
assert.deepEqual(parseWindow("19 a 22"), [1140, 1320]);
assert.deepEqual(parseWindow("desde las 20hs"), [1200, 1440]);
assert.deepEqual(parseWindow("hasta 21"), [480, 1260]);
assert.deepEqual(parseWindow(""), [480, 1440]);

const ranking = [
  { name: "Gea Sánchez, Julián / Gea Sánchez, Joaquín", cat: "A Masculina", pos: 1, temp: "T5" },
  { name: "Fusse, Bruno / Rodríguez, Marcos", cat: "A Masculina", pos: 2, temp: "T5" },
  { name: "Enrique, Ariel / Enrique, Marcelo", cat: "A Masculina", pos: 3, temp: "T5" },
  { name: "Agnoli, Imanol / Rodriguez, Roman", cat: "A Masculina", pos: 4, temp: "T5" },
];
const e = (p1, p2, cat, days, extra = {}) => ({ p1, p2, cat, days, bye: false, recover: false, ...extra });
const entries = [
  e("Julián Gea Sánchez", "Joaquín Gea Sánchez", "A Masculina", { Lunes: "19:00 - 22:00", Jueves: "20 a 23" }),
  e("Bruno Fusse", "Marcos Rodríguez", "A Masculina", { Lunes: "20:00 - 23:00" }),
  e("Ariel Enrique", "Marcelo Enrique", "A Masculina", { Jueves: "21 a 23" }),
  e("Imanol Agnoli", "Roman Rodriguez", "A Masculina", { Martes: "18 a 20" }),
  e("Ana", "Bea", "B Femenino", { Lunes: "19 a 21" }),
  e("Caro", "Dani", "B Femenino", {}, { bye: true }),
];
const history = [{ temp: "T5", cat: "A Masculina", home: "Gea Sánchez, Julián / Gea Sánchez, Joaquín", away: "Fusse, Bruno / Rodríguez, Marcos" }];

const out = buildFixture({ entries, ranking, history, week: "Fecha 3", temp: "T5" });
console.log(out.matches.map((m) => `${m.cat} | ${m.day || "—"} ${m.time || "—"} | ${m.home} vs ${m.away}${m.rematch ? " (revancha)" : ""}${m.pending ? " [pendiente]" : ""}`).join("\n"));
console.log("--- pendientes");
console.log(out.pending.map((p) => `${p.cat} | ${p.home} vs ${p.away} | ${p.reason}`).join("\n"));

assert.equal(out.matches.filter((m) => !m.pending).length, 1);
assert.ok(!out.matches.find((m) => !m.pending)?.rematch, "evita repetir rival cuando hay otra opción");
assert.equal(out.pending.length, 3);
assert.ok(out.pending.every((p) => p.away === PENDING_AWAY && p.pending), "pendientes salen como vs Pendiente / Pendiente");
assert.ok(out.matches.filter((m) => m.pending).every(isPendingMatch));
assert.ok(out.matches.filter((m) => !m.pending).every(isRealPairMatch));
assert.ok(out.matches.some((m) => !m.pending && m.home.includes(",") && m.away.includes(",")), "usa los nombres del ranking");
assert.ok(!out.pending.some((p) => p.home.includes("Caro")), "los que no juegan no quedan pendientes");

const rec = buildFixture({
  entries: [
    e("A", "B", "C Masculina", { Lunes: "18 a 23" }, { recover: true }),
    e("C", "D", "C Masculina", { Lunes: "18 a 20" }),
    e("E", "F", "C Masculina", { Lunes: "18 a 23" }),
  ],
  temp: "T5",
});
assert.equal(rec.matches.filter((m) => !m.pending).length, 2, "la que recupera juega dos");
const [m1, m2] = rec.matches.filter((m) => !m.pending);
assert.notEqual(m1.time, m2.time, "no le superpone horarios");
console.log("--- recupera");
console.log(rec.matches.filter((m) => !m.pending).map((m) => `${m.day} ${m.time} | ${m.home} vs ${m.away}`).join("\n"));

const days = ["Lunes", "Martes", "Miércoles", "Jueves", "Viernes", "Sábado"];
const big = [];
for (const cat of ["A Masculina", "B Masculina", "C Masculina", "B Femenino", "C Femenino"]) {
  for (let i = 0; i < 30; i++) {
    const pick = days.filter((_, d) => (i * 7 + d * 3) % 4 === 0);
    big.push(e(`J${i}a ${cat}`, `J${i}b ${cat}`, cat, Object.fromEntries(pick.map((d) => [d, `${18 + (i % 3)} a 23`]))));
  }
}
const t0 = Date.now();
const res = buildFixture({ entries: big, temp: "T5" });
console.log(`--- 150 parejas: ${res.matches.filter((m) => !m.pending).length} partidos, ${res.pending.length} pendientes, ${Date.now() - t0} ms`);
assert.ok(Date.now() - t0 < 5000, "arma rápido");

// Tope 12 PJ + cover candidates
const played = Array.from({ length: MAX_PAIR_MATCHES }, (_, i) => ({
  temp: "T5",
  cat: "A Masculina",
  week: `Fecha ${i + 1}`,
  home: "Gea Sánchez, Julián / Gea Sánchez, Joaquín",
  away: `Rival ${i}a / Rival ${i}b`,
}));
assert.equal(countPairMatches("Gea Sánchez, Julián / Gea Sánchez, Joaquín", "A Masculina", "T5", [played]), MAX_PAIR_MATCHES);
assert.equal(
  countPairMatches("Gea Sánchez, Julián / Gea Sánchez, Joaquín", "A Masculina", "T5", [
    [...played, { temp: "T5", cat: "A Masculina", week: "Fecha X", home: "X", away: PENDING_AWAY, pending: true }],
  ]),
  MAX_PAIR_MATCHES,
  "pendientes no suman PJ"
);

{
  const woMatch = {
    temp: "T5",
    cat: "C Femenino",
    week: "Fecha 2",
    home: "Soraya Campostrini Labour / Catalina Otamendi",
    away: "Milagros Solaro / Ana Paula Croce",
    result: "W.O. 2",
    appliedResult: "W.O. 2",
  };
  assert.equal(
    countPairMatches("Soraya Campostrini Labour / Catalina Otamendi", "C Femenino", "T5", [[woMatch]]),
    0,
    "W.O. ausente no suma PJ en Cubrir con"
  );
  assert.equal(
    countPairMatches("Milagros Solaro / Ana Paula Croce", "C Femenino", "T5", [[woMatch]]),
    1,
    "W.O. ganador sí suma 1 PJ"
  );
}

{
  const published = [
    {
      temp: "T5",
      cat: "A Masculina",
      week: "Fecha 1",
      day: "Lunes",
      time: "17:00 - 18:30",
      home: "Diego Diaz / Emiliano Fontanetto",
      away: "Otra Pareja / Rival",
    },
  ];
  const draft = [
    {
      temp: "T5",
      cat: "A Masculina",
      week: "Fecha 1",
      home: "Diego Diaz / Emiliano Fontanetto",
      away: PENDING_AWAY,
      pending: true,
    },
    {
      temp: "T5",
      cat: "A Masculina",
      week: "Fecha 1",
      home: "Otra Pareja / Rival",
      away: PENDING_AWAY,
      pending: true,
    },
  ];
  const pools = draftAwarePools([], published, draft);
  assert.equal(
    countPairMatches("Diego Diaz / Emiliano Fontanetto", "A Masculina", "T5", pools),
    0,
    "sacar el partido a pendientes baja el PJ del borrador"
  );
  assert.equal(
    countPairMatches("Diego Diaz / Emiliano Fontanetto", "A Masculina", "T5", draftAwarePools([], published, [])),
    1,
    "sin guardar el borrador sigue el PJ publicado"
  );
}

// Al armar Fecha 2 hay que conservar Fecha 1 en el borrador para que el PJ de «Cubrir con» no baje a 0.
{
  const fecha1 = {
    temp: "T5",
    cat: "B Masculina",
    week: "Fecha 1",
    home: "Valentin Beltzer / Ariel Jaureguiberry",
    away: "Valentino Sánchez / Thiago Rivera",
    result: "7/6 6/1",
  };
  const draftAfterBuild = [
    fecha1,
    {
      temp: "T5",
      cat: "B Masculina",
      week: "Fecha 2",
      home: "Milton Reatto / Joaquín Lucero",
      away: PENDING_AWAY,
      pending: true,
    },
  ];
  const pools = draftAwarePools([], [fecha1], draftAfterBuild, "T5");
  assert.equal(
    countPairMatches("Valentino Sánchez / Thiago Rivera", "B Masculina", "T5", pools),
    1,
    "Fecha 1 sigue contando PJ al armar Fecha 2"
  );
  // Bug viejo: al armar Fecha 2 solo quedaban pendientes de Fecha 1 → se tapaba la publicada.
  const brokenDraft = [
    {
      temp: "T5",
      cat: "B Masculina",
      week: "Fecha 1",
      home: "Otra / Pendiente",
      away: PENDING_AWAY,
      pending: true,
    },
    draftAfterBuild[1],
  ];
  assert.equal(
    countPairMatches("Valentino Sánchez / Thiago Rivera", "B Masculina", "T5", draftAwarePools([], [fecha1], brokenDraft, "T5")),
    0,
    "si el borrador tapa Fecha 1 sin traer el partido jugado, el PJ se pierde"
  );
}

const pendingSlot = {
  temp: "T5",
  cat: "A Masculina",
  week: "Fecha 3",
  home: "Enrique, Ariel / Enrique, Marcelo",
  away: PENDING_AWAY,
  pending: true,
};
const pairs = [
  { temp: "T5", cat: "A Masculina", p1: "Bruno Fusse", p2: "Marcos Rodríguez" },
  { temp: "T5", cat: "A Masculina", p1: "Julián Gea Sánchez", p2: "Joaquín Gea Sánchez" },
  { temp: "T5", cat: "A Masculina", p1: "Imanol Agnoli", p2: "Roman Rodriguez" },
  { temp: "T5", cat: "B Masculina", p1: "Otro", p2: "Masculino" },
  { temp: "T5", cat: "A Masculina", p1: "Ariel Enrique", p2: "Marcelo Enrique" },
];
const covers = coverCandidates({ match: pendingSlot, pairs, pools: [played], temp: "T5" });
assert.ok(covers.every((c) => c.cat === "A Masculina"), "solo misma categoría");
assert.ok(!covers.some((c) => c.label.includes("Gea")), "excluye quien ya tiene 12 PJ");
assert.ok(!covers.some((c) => c.label.includes("Enrique")), "excluye a la pareja home");
assert.ok(!covers.some((c) => c.label.includes("Otro")), "no mezcla B Masculina en A Masculina");
assert.ok(covers.some((c) => c.label.includes("Fusse")), "incluye rivales con PJ < 12");
console.log("--- cover", covers.map((c) => `${c.label} (${c.pj})`).join(" · "));
const pjIndex = pairPjIndex(pairs, [played], "T5");
const coversCached = coverCandidates({ match: pendingSlot, pairs, pools: [played], temp: "T5", pjIndex });
assert.deepEqual(
  coversCached.map((c) => `${c.label}:${c.pj}`),
  covers.map((c) => `${c.label}:${c.pj}`),
  "el índice de PJ arma la misma lista de cubrir"
);

// Cubrir pendiente con otra pendiente → ambas salen; queda el partido.
{
  const laura = {
    week: "Fecha 1",
    temp: "T5",
    cat: "C Femenino",
    home: "Laura Martínez / Dalila Sosa",
    away: PENDING_AWAY,
    pending: true,
  };
  const stefania = {
    week: "Fecha 1",
    temp: "T5",
    cat: "C Femenino",
    home: "Stefania Benedetich / Florencia Benedetich",
    away: PENDING_AWAY,
    pending: true,
  };
  const other = {
    week: "Fecha 1",
    temp: "T5",
    cat: "C Femenino",
    home: "Marien Robledo / Valeria Joubert",
    away: PENDING_AWAY,
    pending: true,
  };
  const covered = {
    week: "Fecha 1",
    temp: "T5",
    cat: "C Femenino",
    home: laura.home,
    away: stefania.home,
    day: "Viernes",
    time: "19:00 - 20:30",
    venue: "Open Padel",
    court: "Cancha 1",
  };
  const list = [laura, stefania, other, covered];
  const out = absorbCoveredPending(list, covered, stefania.home);
  assert.equal(out.length, 2, "quedan el partido y el otro pendiente");
  assert.ok(out.includes(covered), "queda el partido cubierto");
  assert.ok(out.includes(other), "el pendiente ajeno sigue");
  assert.ok(!out.some((m) => isPendingMatch(m) && m.home === laura.home), "laura ya no está pendiente");
  assert.ok(!out.some((m) => isPendingMatch(m) && m.home === stefania.home), "stefania ya no está pendiente");
}

// Cubrir el partido normal no borra el que recupera, ni al revés.
{
  const normal = {
    week: "Fecha 2",
    temp: "T5",
    cat: "B Masculina",
    home: "Diego Ramirez / Martin Rondan",
    away: PENDING_AWAY,
    pending: true,
  };
  const makeup = {
    week: "Fecha 2",
    temp: "T5",
    cat: "B Masculina",
    home: "Diego Ramirez / Martin Rondan",
    away: PENDING_AWAY,
    pending: true,
    recoverFrom: "Fecha 1",
  };
  const covered = {
    week: "Fecha 2",
    temp: "T5",
    cat: "B Masculina",
    home: normal.home,
    away: "Otra Pareja / Rival",
  };
  const out = absorbCoveredPending([normal, makeup, covered], covered, covered.away);
  assert.ok(out.includes(covered));
  assert.ok(!out.includes(normal), "sale el pendiente normal");
  assert.ok(out.includes(makeup), "el recupero sigue");
  const coveredMakeup = { ...covered, recoverFrom: "Fecha 1" };
  const out2 = absorbCoveredPending([normal, makeup, coveredMakeup], coveredMakeup, coveredMakeup.away);
  assert.ok(out2.includes(normal), "cubrir el recupero no saca el partido normal");
  assert.ok(!out2.includes(makeup));
}

// Si quien cubre solo recupera una fecha anterior, su pendiente de esta fecha sigue.
{
  const screpisPending = {
    week: "Fecha 6",
    temp: "T5",
    cat: "B Masculina",
    home: "Miguel Darío Screpis / Facundo Roberto Capatto",
    away: PENDING_AWAY,
    pending: true,
  };
  const covered = {
    week: "Fecha 6",
    temp: "T5",
    cat: "B Masculina",
    home: "Diego Ramirez / Martin Rondan",
    away: screpisPending.home,
    recoverFromAway: "Fecha 4",
  };
  const out = absorbCoveredPending([screpisPending, covered], covered, screpisPending.home);
  assert.ok(out.includes(screpisPending), "recuperar Fecha 4 no saca el pendiente de Fecha 6");
  const live = { ...covered, recoverFromAway: "" };
  const gone = absorbCoveredPending([screpisPending, live], live, screpisPending.home);
  assert.ok(!gone.includes(screpisPending), "si el partido es fecha en juego, el pendiente de esa fecha sale");
}

// Cubrir pendiente / recupero con un rival ya enfrentado → rematchWeeks (Duplicados).
{
  const played = {
    week: "Fecha 1",
    temp: "T5",
    cat: "A Masculina",
    home: "Julián Gea / Joaquín Gea",
    away: "Martin Mendez / Diego Godoy",
    result: "6/3 7/5",
  };
  const covered = {
    week: "Fecha 2",
    temp: "T5",
    cat: "A Masculina",
    home: "Julián Gea / Joaquín Gea",
    away: "Martin Mendez / Diego Godoy",
    day: "Martes",
    time: "16:30 - 18:00",
  };
  assert.deepEqual(rematchWeeks(covered, [played]), ["Fecha 1"]);
  const makeup = { ...covered, week: "Fecha 1", recoverFrom: "Fecha 1", recoveredIn: "Fecha 2" };
  assert.deepEqual(
    rematchWeeks(makeup, [{ ...played, week: "Fecha 2" }]),
    ["Fecha 2"],
    "recupero de Fecha 1 vs rival ya jugado en Fecha 2"
  );
  assert.deepEqual(rematchWeeks({ ...covered, away: PENDING_AWAY, pending: true }, [played]), []);
  assert.deepEqual(rematchWeeks(covered, [{ ...played, week: "Fecha 2" }]), [], "misma fecha no cuenta");

  // Al cubrir un recupero, cleanMatch debe conservar recoveredIn para que Duplicados
  // lo liste en la fecha desde la que se cubrió (no solo en la adeudada).
  const cleaned = cleanMatch(
    {
      ...makeup,
      pending: false,
      dupHold: true,
      venue: "Open Padel",
      court: "Cancha 1",
    },
    {},
    "T5"
  );
  assert.equal(cleaned.recoverFrom, "Fecha 1");
  assert.equal(cleaned.recoveredIn, "Fecha 2", "recoveredIn sobrevive al dejar de ser pendiente");
  assert.equal(cleaned.dupHold, true);
  assert.ok(!cleaned.pending);
}

{
  const debt = {
    week: "Fecha 1",
    temp: "T5",
    cat: "B Masculina",
    home: "Diego Ramirez / Martin Rondan",
    away: PENDING_AWAY,
    pending: true,
    days: { Lunes: "16:00 - 00:00" },
  };
  const played = {
    week: "Fecha 1",
    temp: "T5",
    cat: "B Masculina",
    home: "Otra Pareja / Rival A",
    away: "Otra Pareja / Rival B",
    day: "Lunes",
    time: "19:00 - 20:30",
  };
  const history = [debt, played];
  const first = importRecoveryDebts(history, { temp: "T5", week: "Fecha 2", history });
  assert.equal(first.added, 1, "el que no jugó tiene un partido menos");
  assert.equal(debt.pending, true, "sigue siendo el partido de la fecha que no jugó");
  assert.equal(debt.week, "Fecha 1", "el recupero queda en la fecha que falta");
  assert.equal(debt.recoverFrom, "Fecha 1");
  assert.equal(debt.recoveredIn, "Fecha 2", "se agenda desde la fecha que se está armando");
  assert.equal(debt.recoverLater, undefined);
  assert.equal(first.matches.filter((m) => m.home === debt.home).length, 1, "no hay un segundo partido");
  assert.ok(!first.matches.some((m) => m.week === "Fecha 2" && m.home === debt.home), "no suma otro partido en Fecha 2");
  const again = importRecoveryDebts(first.matches, { temp: "T5", week: "Fecha 2", history: first.matches });
  assert.equal(again.added, 0, "no duplica");
  const sameWeek = importRecoveryDebts(history, { temp: "T5", week: "Fecha 1", history });
  assert.equal(sameWeek.added, 0, "en la misma fecha no arma recupero");
  const even = importRecoveryDebts(
    [
      played,
      {
        week: "Fecha 1",
        temp: "T5",
        cat: "B Masculina",
        home: debt.home,
        away: "Otra Pareja / Rival C",
      },
    ],
    { temp: "T5", week: "Fecha 2" }
  );
  assert.equal(even.added, 0, "si ya jugó, no recupera");
  const zero = { temp: "T5", cat: "B Masculina", p1: "Sin", p2: "Partidos", days: { Lunes: "18:00 - 21:00" } };
  const fromZero = importRecoveryDebts([played], {
    temp: "T5",
    week: "Fecha 2",
    history: [played],
    pairs: [zero],
  });
  assert.equal(fromZero.added, 1, "en Fecha 2, 0 partidos jugados recupera");
  const zeroRow = fromZero.matches.find((m) => m.home === "Sin / Partidos");
  assert.equal(zeroRow.week, "Fecha 1", "el partido nuevo también queda en la fecha que falta");
  assert.equal(zeroRow.recoverFrom, "Fecha 1");
  assert.equal(zeroRow.recoveredIn, "Fecha 2");
  assert.ok(!fromZero.matches.some((m) => m.week === "Fecha 2" && m.home === "Sin / Partidos"));
}

{
  const fecha1 = {
    week: "Fecha 1",
    temp: "T5",
    cat: "B Masculina",
    home: "Otra Pareja / Rival A",
    away: "Otra Pareja / Rival B",
  };
  const recovery = {
    week: "Fecha 1",
    temp: "T5",
    cat: "B Masculina",
    home: "Diego Ramirez / Martin Rondan",
    away: "Cubierta / Pareja",
    recoverFrom: "Fecha 1",
    recoveredIn: "Fecha 2",
  };
  const fecha2 = {
    week: "Fecha 2",
    temp: "T5",
    cat: "B Masculina",
    home: "Diego Ramirez / Martin Rondan",
    away: "Rival De Fecha / Dos",
  };
  const kept = fileOwedRecoveries({
    published: [fecha1, fecha2],
    results: [],
    owed: [recovery],
  });
  assert.equal(kept.published.filter((m) => m.week === "Fecha 1").length, 2, "suma el recupero sin borrar la fecha");
  assert.ok(kept.published.includes(fecha2), "Fecha 2 sigue con su único partido");
  const archived = fileOwedRecoveries({
    published: [fecha2],
    results: [fecha1],
    owed: [recovery],
  });
  assert.equal(archived.published.length, 1, "no reabre la fecha archivada en el fixture");
  assert.ok(archived.results.some((m) => m.home === recovery.home && m.week === "Fecha 1"));
  assert.ok(archived.results.includes(fecha1), "el historial de Fecha 1 se conserva");
}

{
  const matches = [
    {
      week: "Fecha 1",
      temp: "T5",
      cat: "B Masculina",
      home: "Diego Ramirez / Martin Rondan",
      away: "Jeronimo Acuña / Lucio Acuña",
      result: "6/4 6/2",
      appliedResult: "6/4 6/2",
    },
    {
      week: "Fecha 1",
      temp: "T5",
      cat: "B Masculina",
      home: "Lucas Gobatto / Matias Roldan",
      away: "Pendiente / Pendiente",
      pending: true,
      recoverFrom: "Fecha 1",
      recoveredIn: "Fecha 2",
    },
  ];
  const pairs = [
    { temp: "T5", cat: "B Masculina", p1: "Diego Ramirez", p2: "Martin Rondan", days: { Lunes: "18:00 - 21:00" } },
    {
      temp: "T5",
      cat: "B Masculina",
      p1: "Lucas Gobatto",
      p2: "Matias Roldan",
      days: { Lunes: "18:00 - 21:00" },
      abandoned: true,
      abandonedAt: "2026-11-23T00:00:00.000Z",
    },
  ];
  const out = importRecoveryDebts(matches, { temp: "T5", week: "Fecha 2", history: matches, pairs });
  assert.equal(
    out.matches.filter((m) => /gobatto|roldan/i.test(m.home || "")).length,
    0,
    "abandonadas no recuperan ni quedan en pendientes"
  );
}

// Fecha 2: pendientes + recuperan pasan todos a Recuperan de Fecha 3.
// Si la pareja debe dos fechas, una sola tarjeta y el nombre lleva (2).
{
  const cat = "C Femenino";
  const played = (week, home, away) => ({
    week,
    temp: "T5",
    cat,
    home,
    away,
    day: "Lunes",
    time: "19:00 - 20:30",
  });
  const pending = (week, home) => ({
    week,
    temp: "T5",
    cat,
    home,
    away: PENDING_AWAY,
    pending: true,
  });
  const doble = "Doble Una / Doble Dos";
  const soloPend = "Solo Pendiente / Pareja";
  const soloRec = "Solo Recupera / Pareja";
  const matches = [
    played("Fecha 1", soloPend, "Rival A / Uno"),
    played("Fecha 1", "Rival B / Dos", "Rival E / Cinco"),
    { ...played("Fecha 2", soloRec, "Rival C / Tres"), result: "6/4 6/3" },
    played("Fecha 2", "Rival D / Cuatro", "Rival F / Seis"),
    pending("Fecha 2", soloPend),
    pending("Fecha 2", doble),
    {
      ...pending("Fecha 1", doble),
      recoverFrom: "Fecha 1",
      recoveredIn: "Fecha 2",
      reason: "Tiene 0 partidos en Fecha 1. Recupera esa fecha.",
    },
    {
      ...pending("Fecha 1", soloRec),
      recoverFrom: "Fecha 1",
      recoveredIn: "Fecha 2",
    },
    {
      ...pending("Fecha 2", "No Juega / Pareja"),
      notPlaying: true,
      reason: "No juega esta fecha.",
    },
  ];
  const out = importRecoveryDebts(matches, { temp: "T5", week: "Fecha 3", history: matches });
  const shown = out.matches.filter(
    (m) => m.pending && m.recoverFrom && m.recoveredIn === "Fecha 3" && !m.notPlaying
  );
  const names = shown.map((m) => m.home);
  assert.ok(names.includes(soloPend), "el pendiente de Fecha 2 recupera en Fecha 3");
  assert.ok(names.includes(soloRec), "quien ya recuperaba en Fecha 2 sigue en Fecha 3");
  assert.equal(shown.filter((m) => m.home === doble).length, 2, "dos deudas, no se pierden");
  assert.ok(out.matches.some((m) => m.notPlaying && m.home === "No Juega / Pareja" && m.week === "Fecha 2"));
  assert.ok(shown.some((m) => m.home === "No Juega / Pareja" && m.recoverFrom === "Fecha 2"));
  const groups = groupRecoverRows(shown.map((m, i) => ({ m, i })));
  const card = groups.find((g) => g.home === doble);
  assert.equal(card.label, `${doble} (2)`);
  assert.equal(groups.filter((g) => g.home === doble).length, 1, "no se duplica en la lista");
  assert.equal(groups.find((g) => g.home === soloPend).label, soloPend);
  assert.equal(isNotPlaying(out.matches.find((m) => m.home === "No Juega / Pareja" && m.notPlaying)), true);
}

{
  const solo = [
    {
      notPlaying: true,
      pending: true,
      week: "Fecha 3",
      temp: "T5",
      cat: "B Femenino",
      home: "Sola Fuera / Sin Partido",
      away: PENDING_AWAY,
    },
  ];
  const next = importRecoveryDebts(solo, { temp: "T5", week: "Fecha 4", history: solo, pairs: [] });
  const debt = next.matches.filter((m) => isMakeupPending(m) && m.home === "Sola Fuera / Sin Partido");
  assert.equal(debt.length, 1);
  assert.equal(debt[0].recoverFrom, "Fecha 3");
  assert.equal(debt[0].recoveredIn, "Fecha 4");
  assert.equal(next.matches.filter((m) => m.notPlaying && m.week === "Fecha 3").length, 1);
}

// PJ fecha a fecha. Un partido armado sin resultado cubre ESA fecha.
// Soraya: PJ 0, Fecha 2 fixtureada y un W.O. en la misma fecha → debe solo Fecha 1.
// Jorgelina: PJ 0 y el mismo partido armado → también debe Fecha 1, y pasa a Fecha 3.
{
  const soraya = "Soraya Campostrini Labour / Catalina Otamendi";
  const jorgelina = "Jorgelina Garbarino / Laura Ramírez Kunzi";
  const matches = [
    {
      week: "Fecha 2",
      temp: "T5",
      cat: "C Femenino",
      home: soraya,
      away: "Milagros Solaro / Ana Paula Croce",
      result: "W.O. 2",
    },
    {
      week: "Fecha 2",
      temp: "T5",
      cat: "C Femenino",
      home: jorgelina,
      away: soraya,
      result: "",
    },
    {
      pending: true,
      recoverFrom: "Fecha 1",
      recoveredIn: "Fecha 2",
      week: "Fecha 1",
      temp: "T5",
      cat: "C Femenino",
      home: soraya,
      away: PENDING_AWAY,
    },
    {
      pending: true,
      recoverFrom: "Fecha 1",
      recoveredIn: "Fecha 2",
      week: "Fecha 1",
      temp: "T5",
      cat: "C Femenino",
      home: jorgelina,
      away: PENDING_AWAY,
    },
    {
      pending: true,
      recoverFrom: "Fecha 2",
      week: "Fecha 2",
      temp: "T5",
      cat: "C Femenino",
      home: soraya,
      away: PENDING_AWAY,
      reason: "No se presentó (W.O.).",
    },
  ];
  const out = importRecoveryDebts(matches, { temp: "T5", week: "Fecha 3", history: matches, pairs: [] });
  const shownOf = (name) =>
    out.matches.filter((m) => isMakeupPending(m) && m.recoveredIn === "Fecha 3" && m.home === name);
  const sorayaShown = shownOf(soraya);
  assert.equal(sorayaShown.length, 1);
  assert.equal(sorayaShown[0].recoverFrom, "Fecha 1");
  const jorgelinaShown = shownOf(jorgelina);
  assert.equal(jorgelinaShown.length, 1);
  assert.equal(jorgelinaShown[0].recoverFrom, "Fecha 1");
  const groups = groupRecoverRows(sorayaShown.map((m, i) => ({ m, i })));
  assert.equal(groups[0].label, soraya);
}

// Ascenso y cambio de integrante: lo jugado en otra categoría o con el nombre anterior cuenta.
{
  const m = (week, cat, home, away, result = "6/3 6/3") => ({ week, temp: "T5", cat, day: "Lunes", time: "19:00 - 20:30", venue: "X", court: "1", home, away, result, appliedResult: result });
  const matches = [
    m("Fecha 1", "B Masculina", "Luciano Loizate / Carlos Dinamo", "B1 / B2"),
    m("Fecha 1", "A Masculina", "A1 / A2", "A3 / A4"),
    m("Fecha 1", "A Masculina", "Iván Perez / Fernando Munguia", "A5 / A6"),
  ];
  const pairs = [
    { id: "lz", temp: "T5", cat: "A Masculina", p1: "Luciano Loizate", p2: "Carlos Dinamo" },
    { id: "mg", temp: "T5", cat: "A Masculina", p1: "Juan Manuel Gonzalez", p2: "Fernando Munguia" },
  ];
  const aliases = [{ name: "Juan Manuel Gonzalez / Fernando Munguia", aka: ["Iván Perez / Fernando Munguia"], temp: "T5", cat: "A Masculina" }];
  const out = importRecoveryDebts(matches, { temp: "T5", week: "Fecha 2", history: matches, pairs, aliases });
  const debts = out.matches.filter((x) => x.recoverFrom);
  assert.deepEqual(debts.map((x) => x.home), [], "nadie debe Fecha 1");
}

// Reemplazo: si ya jugaron esas fechas con el compañero anterior, no van a recuperar
// aunque el recupero se haya armado con el nombre nuevo.
{
  const played = (week, home, away, result = "6/3 6/3") => ({
    week,
    temp: "T5",
    cat: "C Masculina",
    home,
    away,
    result,
    appliedResult: result,
  });
  const gasparrini = "Andrés Gasparrini / Luca Del Porto Lacorazza";
  const viejo = "Andrés Gasparrini / Tomas Zabala";
  const matches = [
    played("Fecha 1", viejo, "Choco Muñoz / Felipe Muñoz"),
    played("Fecha 2", viejo, "Tomás Rodríguez / Sergio Alem"),
    played("Fecha 3", gasparrini, "Luis Roberto Herrera / Carlos Cantagallo"),
    {
      pending: true,
      recoverFrom: "Fecha 1",
      recoveredIn: "Fecha 3",
      week: "Fecha 1",
      temp: "T5",
      cat: "C Masculina",
      home: gasparrini,
      away: PENDING_AWAY,
      reason: "Tiene 0 partidos en Fecha 1. Recupera esa fecha.",
    },
  ];
  const pairs = [
    { id: "ag", temp: "T5", cat: "C Masculina", p1: "Andrés Gasparrini", p2: "Luca Del Porto Lacorazza" },
    { id: "lh", temp: "T5", cat: "C Masculina", p1: "Luis Roberto Herrera", p2: "Carlos Cantagallo" },
  ];
  const aliases = [{ name: gasparrini, aka: [viejo], temp: "T5", cat: "C Masculina" }];
  const out = importRecoveryDebts(matches, { temp: "T5", week: "Fecha 4", history: matches, pairs, aliases });
  assert.equal(
    out.matches.some((m) => isMakeupPending(m) && m.home === gasparrini),
    false,
    "el reemplazo que ya tiene las fechas no recupera"
  );
}

// Sin aka en el ranking: el compañero reemplazado igual cuenta, y si falta una fecha sí recupera.
{
  const cat = "A Masculina";
  const nuevo = "Juan Manuel Gonzalez / Fernando Munguia";
  const viejo = "Iván Perez / Fernando Munguia";
  const rival = "Ariel Enrique / Marcelo Enrique";
  const otro = "Agustin Grippo / Franco Sanchez";
  const row = (week, home, away, result = "6/1 6/3") => ({
    week,
    temp: "T5",
    cat,
    home,
    away,
    result,
    appliedResult: result,
  });
  const pairs = [
    { id: "pm", temp: "T5", cat, p1: "Juan Manuel Gonzalez", p2: "Fernando Munguia" },
    { id: "ae", temp: "T5", cat, p1: "Ariel Enrique", p2: "Marcelo Enrique" },
    { id: "ag", temp: "T5", cat, p1: "Agustin Grippo", p2: "Franco Sanchez" },
  ];
  const alDia = [
    row("Fecha 1", rival, viejo),
    row("Fecha 1", otro, "Imanol Agnoli / Hernan Masine"),
    row("Fecha 2", otro, viejo),
    row("Fecha 2", rival, "Imanol Agnoli / Hernan Masine"),
  ];
  const completo = importRecoveryDebts(alDia, { temp: "T5", week: "Fecha 3", history: alDia, pairs });
  assert.equal(
    completo.matches.some((m) => isMakeupPending(m) && m.home === nuevo),
    false,
    "con los dos partidos del compañero anterior no recupera"
  );
  const corto = [
    row("Fecha 1", rival, viejo),
    row("Fecha 1", otro, "Imanol Agnoli / Hernan Masine"),
    row("Fecha 2", otro, "Imanol Agnoli / Hernan Masine"),
    {
      pending: true,
      recoverFrom: "Fecha 2",
      recoveredIn: "Fecha 3",
      week: "Fecha 2",
      temp: "T5",
      cat,
      home: nuevo,
      away: PENDING_AWAY,
      reason: "Tiene 0 partidos en Fecha 2. Recupera esa fecha.",
    },
  ];
  const debe = importRecoveryDebts(corto, { temp: "T5", week: "Fecha 3", history: corto, pairs });
  const deuda = debe.matches.filter((m) => isMakeupPending(m) && m.home === nuevo);
  assert.equal(deuda.length, 1, "si el total no cierra, recupera la fecha que falta");
  assert.equal(deuda[0].recoverFrom, "Fecha 2");
}

// El pegado a Drive usa el PJ del ranking: sin el partido viejo en el fixture, igual no recupera.
{
  const nuevo = "Juan Manuel Gonzalez / Fernando Munguia";
  const cat = "A Masculina";
  const played = (week, home, away) => ({
    week,
    temp: "T5",
    cat,
    home,
    away,
    result: "6/3 6/3",
    appliedResult: "6/3 6/3",
  });
  const debt = {
    pending: true,
    recoverFrom: "Fecha 2",
    recoveredIn: "Fecha 3",
    week: "Fecha 2",
    temp: "T5",
    cat,
    home: nuevo,
    away: PENDING_AWAY,
    reason: "Tiene 0 partidos en Fecha 3. Recupera esa fecha.",
  };
  const matches = [
    played("Fecha 1", "Ariel Enrique / Marcelo Enrique", "Agustin Grippo / Franco Sanchez"),
    played("Fecha 2", "Ariel Enrique / Marcelo Enrique", "Imanol Agnoli / Hernan Masine"),
    debt,
  ];
  const aliases = [{ name: nuevo, aka: ["Iván Perez / Fernando Munguia"], pj: 2, cat, temp: "T5" }];
  const pairs = [{ temp: "T5", cat, p1: "Juan Manuel Gonzalez", p2: "Fernando Munguia" }];
  const out = importRecoveryDebts(matches, { temp: "T5", week: "Fecha 3", history: matches, pairs, aliases });
  assert.equal(out.matches.includes(debt), false, "el total de PJ ya está, no recupera");
  assert.equal(
    renamedPairAlreadyPlayed(debt, { week: "Fecha 3", aliases, pools: [matches] }),
    true,
    "con el total completo no se muestra en Recuperan"
  );
  const short = { ...aliases[0], pj: 1 };
  const missing = importRecoveryDebts(matches, { temp: "T5", week: "Fecha 3", history: matches, pairs, aliases: [short] });
  assert.equal(
    missing.matches.some((m) => isMakeupPending(m) && m.home === nuevo && m.recoverFrom === "Fecha 2"),
    true,
    "con el total corto sí recupera la fecha que falta"
  );
  assert.equal(
    renamedPairAlreadyPlayed(debt, { week: "Fecha 3", aliases: [], pools: [matches], pairs }),
    false,
    "sin nombre anterior no se esconde una deuda real"
  );
}

{
  const alem = "Sergio Hernán Alem / Alejandro Ríos";
  const abrego = "Alejandro Abrego / Valentín Vukonich";
  const scheduled = {
    week: "Fecha 2",
    recoveredIn: "Fecha 4",
    recoverFrom: "Fecha 2",
    temp: "T5",
    cat: "C Masculina",
    home: alem,
    away: abrego,
    day: "Viernes",
    time: "21:30 - 23:00",
    venue: "Open Padel",
    court: "Cancha 1",
  };
  const norm = normalizeRecoveryWeeks([{ ...scheduled }]);
  assert.equal(norm.matches[0].week, "Fecha 4", "el recupero armado se ve en la fecha en que se juega");
  assert.equal(recoveryFixtureNote(scheduled), "Recuperan Fecha 2");
  const awayDebt = {
    pending: true,
    recoverFrom: "Fecha 1",
    recoveredIn: "Fecha 4",
    week: "Fecha 1",
    temp: "T5",
    cat: "C Masculina",
    home: abrego,
    away: PENDING_AWAY,
  };
  const covered = { ...scheduled, week: "Fecha 4" };
  const taken = takeOpponentRecovery([awayDebt, covered], covered, abrego);
  assert.equal(taken.debt, "Fecha 1");
  assert.equal(taken.matches.includes(awayDebt), false, "la otra pareja sale de Recuperan");
  const both = { ...covered, recoverFromAway: "Fecha 1" };
  assert.equal(recoveryFixtureNote(both), "Recuperan Fecha 2 y Fecha 1");
  assert.equal(recoveryFixtureNote({ ...covered, recoverFromAway: "Fecha 2" }), "Recuperan Fecha 2");
  const row = fixtureExportRows([{ ...both, week: "Fecha 4" }])[0];
  assert.equal(row.fecha, "Fecha 4");
  assert.equal(row.categoria, "C Masculina");
  assert.match(row.pareja1, /\(Recuperan Fecha 2\)/);
  assert.match(row.pareja2, /\(Recuperan Fecha 1\)/);
  const onlyAway = fixtureExportRows([{ ...covered, week: "Fecha 4", recoverFrom: "", recoverFromAway: "Fecha 2" }])[0];
  assert.equal(onlyAway.categoria, "C Masculina");
  assert.doesNotMatch(onlyAway.pareja1, /Recupera/);
  assert.match(onlyAway.pareja2, /\(Recuperan Fecha 2\)/);

  const f1 = { week: "Fecha 1", temp: "T5", cat: "C Masculina", home: alem, away: "Otra / Pareja" };
  const f2 = { week: "Fecha 2", temp: "T5", cat: "C Masculina", home: "Otra / A", away: "Otra / B" };
  const f4 = { week: "Fecha 4", temp: "T5", cat: "C Masculina", home: "Otra / C", away: "Otra / D" };
  const history = [f1, f2, f4, { ...both, week: "Fecha 4" }];
  const later = importRecoveryDebts(history, { temp: "T5", week: "Fecha 5", history });
  assert.equal(
    later.matches.some((m) => isMakeupPending(m) && m.home === alem && m.recoverFrom === "Fecha 2"),
    false,
    "la fecha recuperada no vuelve a Recuperan"
  );
  assert.equal(
    later.matches.some((m) => isMakeupPending(m) && m.home === abrego && m.recoverFrom === "Fecha 1"),
    false,
    "la fecha de la otra pareja tampoco vuelve"
  );
  assert.equal(
    later.matches.some((m) => isMakeupPending(m) && pairsMatchSafe(m.home, alem) && m.recoverFrom === "Fecha 4"),
    true,
    "jugar el recupero en Fecha 4 no les cuenta el partido de Fecha 4"
  );
}

{
  const nuevo = "Daian Maldonado / Gonzalo Barbero";
  const viejo = "Sebastian Rodriguez / Gonzalo Barbero";
  const rival = "Ramiro Romero / Angelica Alcaraz";
  const fixtureado = {
    week: "Fecha 4",
    temp: "T5",
    cat: "B Masculina",
    home: viejo,
    away: rival,
  };
  const pendiente = {
    pending: true,
    week: "Fecha 4",
    temp: "T5",
    cat: "B Masculina",
    home: nuevo,
    away: PENDING_AWAY,
    reason: "Pareja inscripta: todavía no tiene rival en esta fecha.",
  };
  const recupera = {
    pending: true,
    recoverFrom: "Fecha 4",
    recoveredIn: "Fecha 5",
    week: "Fecha 4",
    temp: "T5",
    cat: "B Masculina",
    home: nuevo,
    away: PENDING_AWAY,
    reason: "Tiene 0 partidos en Fecha 4. Recupera esa fecha.",
  };
  const pairs = [
    { id: "g", temp: "T5", cat: "B Masculina", p1: "Daian Maldonado", p2: "Gonzalo Barbero" },
    { id: "r", temp: "T5", cat: "B Masculina", p1: "Ramiro Romero", p2: "Angelica Alcaraz" },
  ];
  const out = importRecoveryDebts([fixtureado, pendiente, recupera], {
    temp: "T5",
    week: "Fecha 5",
    history: [fixtureado, pendiente, recupera],
    pairs,
  });
  assert.equal(
    out.matches.some((m) => isPendingMatch(m) && m.home === nuevo),
    false,
    "ya fixtureado con el compañero anterior: no queda pendiente ni recupera Fecha 4"
  );
  assert.ok(out.matches.some((m) => m.home === viejo && m.away === rival));
}

// Cambio de compañero: la ficha sigue. El nombre viejo no queda debiendo una fecha
// que la pareja nueva ya jugó, aunque otro jugador comparta el apellido.
{
  const viejo = "Sebastian Rodriguez / Gonzalo Barbero";
  const nuevo = "Daian Maldonado / Gonzalo Barbero";
  const cat = "B Masculina";
  const row = (week, home, away, result = "") => ({
    week,
    temp: "T5",
    cat,
    home,
    away,
    result,
    appliedResult: result,
  });
  const debt = {
    pending: true,
    recoverFrom: "Fecha 5",
    recoveredIn: "Fecha 6",
    week: "Fecha 5",
    temp: "T5",
    cat,
    home: viejo,
    away: PENDING_AWAY,
    reason: "Tiene 0 partidos en Fecha 5. Recupera esa fecha.",
  };
  const matches = [
    row("Fecha 1", viejo, "Sebastian Diaz / Pablo Zarate", "2/6 2/6"),
    row("Fecha 2", viejo, "Ramiro Romero / Angelica Alcaraz", "6/1 6/3"),
    row("Fecha 3", viejo, "Sebastian Bregant / Luis Valla", "6/1 6/0"),
    row("Fecha 4", viejo, "Gustavo Zappala / Gonzalo Pérez", "6/2 6/2"),
    row("Fecha 5", nuevo, "Claudio Roldán / Joaquin Roldán", "7/6 7/5"),
    row("Fecha 6", nuevo, "Francisco Martinez / Lucas Lanzi"),
    debt,
  ];
  const pairs = [
    { id: "g", temp: "T5", cat, p1: "Daian Maldonado", p2: "Gonzalo Barbero" },
    { id: "e", temp: "T5", cat, p1: "Francisco Espinoza", p2: "Joaquin Rodriguez" },
    { id: "r", temp: "T5", cat, p1: "Ramiro Romero", p2: "Angelica Alcaraz" },
  ];
  const out = importRecoveryDebts(matches, { temp: "T5", week: "Fecha 6", history: matches, pairs });
  assert.equal(
    out.matches.some((m) => isMakeupPending(m) && (m.home === viejo || m.home === nuevo)),
    false,
    "la pareja que siguió con otro compañero no debe Fecha 5"
  );
  assert.equal(
    renamedPairAlreadyPlayed(debt, { week: "Fecha 6", aliases: [], pools: [matches], pairs }),
    true,
    "el nombre viejo no se muestra en Recuperan si la pareja nueva ya jugó esa fecha"
  );
  const next = importRecoveryDebts(matches, { temp: "T5", week: "Fecha 7", history: matches, pairs });
  assert.equal(
    next.matches.some((m) => isMakeupPending(m) && m.home === viejo),
    false,
    "al pasar de fecha no se arma otra deuda con el nombre anterior"
  );
}

function pairsMatchSafe(a, b) {
  return String(a || "") === String(b || "");
}

// Cubrir un pendiente normal con alguien de Recuperan baja una sola deuda.
// Si era la única, sale de Recuperan. La fecha vieja no se vuelve a armar.
{
  const mariano = "Mariano Markowsky / Niki García";
  const pamela = "Pamela Velazques / Santino Sayes";
  const cat = "C Femenino";
  const other = (week, home, away) => ({
    week,
    temp: "T5",
    cat,
    home,
    away,
    result: "6/3 6/3",
    appliedResult: "6/3 6/3",
  });
  const debt = (from) => ({
    pending: true,
    recoverFrom: from,
    recoveredIn: "Fecha 5",
    week: from,
    temp: "T5",
    cat,
    home: pamela,
    away: PENDING_AWAY,
  });
  const pending = {
    pending: true,
    week: "Fecha 5",
    temp: "T5",
    cat,
    home: mariano,
    away: PENDING_AWAY,
  };
  const covered = {
    week: "Fecha 5",
    temp: "T5",
    cat,
    home: mariano,
    away: pamela,
    day: "Viernes",
    time: "21:00 - 22:30",
    venue: "Open Padel",
    court: "Cancha 1",
  };
  const pairs = [
    { temp: "T5", cat, p1: "Mariano Markowsky", p2: "Niki García" },
    { temp: "T5", cat, p1: "Pamela Velazques", p2: "Santino Sayes" },
    { temp: "T5", cat, p1: "Otra", p2: "Local" },
    { temp: "T5", cat, p1: "Otra", p2: "Visita" },
  ];
  const base = [
    other("Fecha 3", "Otra Local / Uno", "Otra Visita / Dos"),
    other("Fecha 3", mariano, "Otra Visita / Dos"),
    other("Fecha 4", "Otra Local / Uno", "Otra Visita / Dos"),
    other("Fecha 4", mariano, "Otra Visita / Dos"),
    other("Fecha 5", "Otra Local / Uno", "Otra Visita / Dos"),
  ];
  const taken = takeOpponentRecovery([pending, debt("Fecha 3"), debt("Fecha 4"), covered, ...base], covered, pamela);
  assert.equal(taken.debt, "Fecha 3", "se consume la deuda más vieja");
  covered.recoverFromAway = taken.debt;
  const still = taken.matches.filter((m) => isMakeupPending(m) && m.home === pamela);
  assert.equal(still.length, 1, "queda un partido por recuperar");
  assert.equal(still[0].recoverFrom, "Fecha 4");
  const groups = groupRecoverRows(still.map((m, i) => ({ m, i })));
  assert.equal(groups.length, 1);
  assert.equal(groups[0].count, 1);
  assert.equal(groups[0].label, pamela, "con uno solo el nombre no lleva (2)");
  const absorbed = absorbCoveredPending(taken.matches, covered, pamela);
  assert.ok(!absorbed.some((m) => isPendingMatch(m) && m.home === mariano), "el pendiente cubierto sale");
  const again = importRecoveryDebts(absorbed, { temp: "T5", week: "Fecha 5", history: absorbed, pairs });
  const left = again.matches.filter((m) => isMakeupPending(m) && m.home === pamela);
  assert.equal(left.length, 1, "no se rearma la fecha ya recuperada");
  assert.equal(left[0].recoverFrom, "Fecha 4");
  assert.equal(recoveryFixtureNote(covered), "Recuperan Fecha 3");

  const soloCovered = { ...covered, recoverFromAway: "" };
  const only = takeOpponentRecovery(
    [debt("Fecha 4"), soloCovered, other("Fecha 3", pamela, "Otra Local / Uno"), ...base],
    soloCovered,
    pamela
  );
  assert.equal(only.debt, "Fecha 4");
  soloCovered.recoverFromAway = only.debt;
  const afterOne = importRecoveryDebts(only.matches, {
    temp: "T5",
    week: "Fecha 5",
    history: only.matches,
    pairs,
  });
  assert.equal(
    afterOne.matches.some((m) => isMakeupPending(m) && m.home === pamela),
    false,
    "con una sola deuda sale de Recuperan fecha"
  );
  const nextWeek = importRecoveryDebts(afterOne.matches, {
    temp: "T5",
    week: "Fecha 6",
    history: afterOne.matches,
    pairs,
  });
  assert.equal(
    nextWeek.matches.some((m) => isMakeupPending(m) && m.home === pamela && m.recoverFrom === "Fecha 4"),
    false,
    "la fecha recuperada no vuelve en la fecha siguiente"
  );
  assert.equal(
    nextWeek.matches.some((m) => isMakeupPending(m) && m.home === pamela && m.recoverFrom === "Fecha 5"),
    true,
    "ese partido no le cuenta como el de esta fecha"
  );
  assert.equal(
    nextWeek.matches.some((m) => isMakeupPending(m) && m.home === mariano),
    false,
    "al local sí le cuenta el partido de esta fecha"
  );
}

// Al fixturear un pendiente, la deuda de quien cubre no se consume sola:
// el admin elige fecha en juego o la fecha a recuperar.
{
  const local = "Diego Ramirez / Martin Rondan";
  const visita = "Miguel Darío Screpis / Facundo Roberto Capatto";
  const cat = "B Masculina";
  const debt = (from) => ({
    pending: true,
    recoverFrom: from,
    recoveredIn: "Fecha 6",
    week: from,
    temp: "T5",
    cat,
    home: visita,
    away: PENDING_AWAY,
  });
  const pending = {
    pending: true,
    week: "Fecha 6",
    temp: "T5",
    cat,
    home: local,
    away: PENDING_AWAY,
  };
  const covered = {
    week: "Fecha 6",
    temp: "T5",
    cat,
    home: local,
    away: visita,
    day: "Lunes",
    time: "17:00 - 18:30",
    venue: "Americas Padel",
    court: "Cancha 1",
  };
  const rows = [pending, debt("Fecha 4"), debt("Fecha 2"), covered];
  assert.deepEqual(opponentRecoveryDebts(rows, covered, visita), ["Fecha 2", "Fecha 4"]);
  const chosen = takeOpponentRecovery(rows, covered, visita, "Fecha 4");
  assert.equal(chosen.debt, "Fecha 4");
  assert.equal(
    chosen.matches.some((m) => isMakeupPending(m) && m.recoverFrom === "Fecha 4"),
    false,
    "recupera la fecha elegida"
  );
  assert.equal(
    chosen.matches.some((m) => isMakeupPending(m) && m.recoverFrom === "Fecha 2"),
    true,
    "la otra deuda sigue en Recuperan"
  );
  const missing = takeOpponentRecovery(rows, covered, visita, "Fecha 5");
  assert.equal(missing.debt, "");
  assert.equal(missing.matches.length, rows.length, "una fecha que no debe no consume otra deuda");
  const live = { ...covered };
  assert.equal(recoveryFixtureNote(live), "", "fecha en juego no dice Recuperan");
  const stillOwes = importRecoveryDebts([live, debt("Fecha 4")], {
    temp: "T5",
    week: "Fecha 6",
    history: [
      { week: "Fecha 4", temp: "T5", cat, home: "Otra / A", away: "Otra / B", result: "6/3 6/3" },
      { week: "Fecha 6", temp: "T5", cat, home: "Otra / A", away: "Otra / B", result: "6/3 6/3" },
      live,
      debt("Fecha 4"),
    ],
    pairs: [
      { temp: "T5", cat, p1: "Diego Ramirez", p2: "Martin Rondan" },
      { temp: "T5", cat, p1: "Miguel Darío Screpis", p2: "Facundo Roberto Capatto" },
      { temp: "T5", cat, p1: "Otra", p2: "A" },
      { temp: "T5", cat, p1: "Otra", p2: "B" },
    ],
  });
  assert.equal(
    stillOwes.matches.some((m) => isMakeupPending(m) && m.home === visita && m.recoverFrom === "Fecha 4"),
    true,
    "si el partido es fecha en juego, Fecha 4 sigue para recuperar"
  );
  assert.equal(weekCreditCheck(live, visita), "Fecha 6");
}

function weekCreditCheck(match, name) {
  if (match.away === name) return match.recoverFromAway || match.week;
  return match.recoverFrom || match.week;
}

console.log("ok");
