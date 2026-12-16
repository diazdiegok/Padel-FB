import assert from "node:assert/strict";
import {
  mergeDriveFixtureRows,
  parseDriveSheetValues,
  pendingDriveRows,
  recoverDriveRows,
  sameDriveMatch,
  sortDriveFixtureRows,
} from "./drive-sheet.js";
import { pairsMatch } from "./scoring.js";

const header = ["Fecha", "Dia", "Horario", "Categoria", "Complejo", "Cancha", "Pareja 1", "Pareja 2", "Resultado"];

const played = [
  "Fecha 1",
  "Lunes",
  "17:00 - 18:30",
  "B Masculina",
  "Complejo Padel",
  "Cancha 1",
  "Jeronimo Acuña / Lucio Acuña",
  "José Luis López / Martín Leguizamón",
  "2/6 5/7",
];
const open = [
  "Fecha 1",
  "Martes",
  "16:30 - 18:00",
  "A Masculina",
  "Americas Padel",
  "Cancha 1",
  "Julián Gea Sánchez / Joaquín Gea Sánchez",
  "Mariano Carrere / Tomas Castillo",
  "",
];

const existing = parseDriveSheetValues([header, played, open]);
assert.equal(existing.length, 2);
assert.equal(existing[0].resultado, "2/6 5/7");

const incoming = [
  {
    fecha: "Fecha 1",
    dia: "Lunes",
    horario: "20:00 - 21:30",
    categoria: "B Masculina",
    complejo: "Otro",
    cancha: "Cancha 9",
    pareja1: "Lucio Acuña / Jerónimo Acuña",
    pareja2: "Martín Leguizamón / José Luis López",
    resultado: "",
  },
  {
    fecha: "Fecha 1",
    dia: "Martes",
    horario: "19:00 - 20:30",
    categoria: "A Masculina",
    complejo: "Americas Padel",
    cancha: "Cancha 2",
    pareja1: "Julián Gea Sánchez / Joaquín Gea Sánchez",
    pareja2: "Mariano Carrere / Tomas Castillo",
    resultado: "",
  },
  {
    fecha: "Fecha 1",
    dia: "Miércoles",
    horario: "18:00 - 19:30",
    categoria: "C Masculina",
    complejo: "Open Padel",
    cancha: "Cancha 1",
    pareja1: "Nueva Uno / Nueva Dos",
    pareja2: "Otra Uno / Otra Dos",
    resultado: "",
  },
];

const merged = mergeDriveFixtureRows(existing, incoming);
assert.equal(merged.kept, 1);
assert.equal(merged.rows.length, 3);
assert.equal(merged.rows[0].horario, "17:00 - 18:30", "el partido con resultado no cambia de horario");
assert.equal(merged.rows[0].cancha, "Cancha 1");
assert.equal(merged.rows[0].resultado, "2/6 5/7");
assert.equal(merged.rows[1].horario, "19:00 - 20:30", "sin resultado se actualiza");
assert.equal(merged.rows[1].cancha, "Cancha 2");
assert.equal(merged.rows[2].pareja1, "Nueva Uno / Nueva Dos");
assert.equal(merged.rows[2].resultado, "", "un partido nuevo no lleva resultado");

const parked = mergeDriveFixtureRows(existing, [incoming[2], incoming[0], incoming[1]]);
assert.equal(parked.rows[0].resultado, "2/6 5/7");
assert.equal(parked.rows[0].horario, "17:00 - 18:30", "aunque el partido nuevo venga primero, no ocupa la fila con score");
assert.equal(parked.rows[2].pareja1, "Nueva Uno / Nueva Dos");

const invented = mergeDriveFixtureRows(existing, [
  { ...incoming[1], resultado: "6/1 6/2" },
  { ...incoming[2], resultado: "6/0 6/0" },
]);
assert.equal(invented.rows[0].resultado, "2/6 5/7", "la fila con score queda primera y intacta");
assert.equal(invented.rows[1].resultado, "", "si la celda estaba vacía, no se le carga un score");
assert.equal(invented.rows[2].resultado, "", "un partido agregado no hereda un score del fixture");
assert.equal(invented.rows[2].pareja1, "Nueva Uno / Nueva Dos", "el partido nuevo ocupa otra fila");

const orphan = mergeDriveFixtureRows(existing, [incoming[1]]);
assert.equal(orphan.rows.length, 2);
assert.equal(orphan.rows[0].resultado, "2/6 5/7", "si el pegado no lo trae, el resultado igual queda");
assert.equal(orphan.rows[0].pareja1, "Jeronimo Acuña / Lucio Acuña");
assert.equal(orphan.keptExtra, 1);

const withOtherScore = mergeDriveFixtureRows(existing, [{ ...incoming[0], resultado: "6/0 6/0" }]);
assert.equal(withOtherScore.rows[0].resultado, "2/6 5/7", "un score ya cargado no se pisa");
assert.equal(withOtherScore.rows[0].horario, "17:00 - 18:30");

const gasparriniViejo = {
  fecha: "Fecha 3",
  dia: "Lunes",
  horario: "16:30 - 18:00",
  categoria: "C Masculina",
  complejo: "Open Padel",
  cancha: "Cancha 2",
  pareja1: "Andrés Gasparrini / Tomas Zabala",
  pareja2: "Luis Roberto Herrera / Carlos Cantagallo",
  resultado: "2/6 0/6",
};
const gasparriniNuevo = {
  ...gasparriniViejo,
  pareja1: "Andrés Gasparrini / Luca Del Porto Lacorazza",
  resultado: "",
};
const renamed = mergeDriveFixtureRows([gasparriniViejo], [gasparriniNuevo]);
assert.equal(renamed.rows.length, 1, "el cambio de integrante no se mete en la fila que ya tiene score ni se duplica");
assert.equal(renamed.rows[0].pareja1, "Andrés Gasparrini / Tomas Zabala");
assert.equal(renamed.rows[0].horario, "16:30 - 18:00");
assert.equal(renamed.rows[0].resultado, "2/6 0/6");
assert.equal(renamed.keptExtra, 0);
const bothNames = mergeDriveFixtureRows(
  [gasparriniViejo, { ...gasparriniNuevo, resultado: "2/6 0/6" }],
  [gasparriniNuevo]
);
assert.equal(bothNames.rows.length, 2, "las dos filas con score quedan como están");
assert.equal(bothNames.rows[0].pareja1, "Andrés Gasparrini / Tomas Zabala");
assert.equal(bothNames.rows[0].resultado, "2/6 0/6");
assert.equal(bothNames.rows[1].pareja1, "Andrés Gasparrini / Luca Del Porto Lacorazza");
assert.equal(bothNames.rows[1].resultado, "2/6 0/6");

const distinctScores = mergeDriveFixtureRows(
  [gasparriniViejo, { ...gasparriniNuevo, resultado: "6/4 6/3 y nota" }],
  [{ ...gasparriniNuevo, resultado: "6/0 6/0" }]
);
assert.ok(
  distinctScores.rows.some((row) => row.resultado === "2/6 0/6"),
  "el score de la fila vieja no se pierde"
);
assert.ok(
  distinctScores.rows.some((row) => row.resultado === "6/4 6/3 y nota"),
  "el score distinto de la fila nueva tampoco se pisa"
);

const pending = pendingDriveRows(
  [
    {
      week: "Fecha 5",
      cat: "C Femenino",
      home: "Marien Robledo / Valeria Joubert",
      away: "Pendiente / Pendiente",
      pending: true,
      reason: "Su rival ya no está inscripto.",
      days: { Lunes: "19:00 - 21:00" },
    },
    {
      week: "Fecha 5",
      cat: "B Masculina",
      home: "Diego Diaz / Emiliano Fontanetto",
      away: "Alguien / Otro",
      result: "6/4 6/3",
    },
    {
      week: "Fecha 2",
      cat: "C Masculina",
      home: "Ausente / W.O.",
      away: "Pendiente / Pendiente",
      pending: true,
      recoverFrom: "Fecha 2",
      reason: "No se presentó (W.O.).",
    },
  ],
  (m) => Object.entries(m.days || {}).map(([d, h]) => `${d} ${h}`).join(" · "),
  (m) =>
    pairsMatch(m.home, "Marien Robledo / Valeria Joubert")
      ? { tel1: "5493411111111", tel2: "5493412222222" }
      : {}
);
assert.equal(pending.length, 1, "el partido con resultado y el W.O./recupero no van a pendientes");
assert.equal(pending[0].puede, "Lunes 19:00 - 21:00");
assert.equal(pending[0].nota, "Su rival ya no está inscripto.");
assert.equal(pending[0].pareja, "Marien Robledo / Valeria Joubert");
assert.equal(pending[0].whatsapp1, "5493411111111");
assert.equal(pending[0].whatsapp2, "5493412222222");

const recover = recoverDriveRows([
  {
    week: "Fecha 2",
    cat: "C Masculina",
    home: "Ausente / W.O.",
    away: "Pendiente / Pendiente",
    pending: true,
    recoverFrom: "Fecha 2",
    reason: "No se presentó (W.O.).",
  },
  {
    week: "Fecha 2",
    cat: "C Femenino",
    home: "Sin rival / Solo",
    away: "Pendiente / Pendiente",
    pending: true,
    reason: "Su rival ya no está inscripto.",
  },
]);
assert.equal(recover.length, 1, "solo recuperos / W.O. van a Recuperan");
assert.equal(recover[0].pareja, "Ausente / W.O.");
assert.equal(recover[0].fecha, "Fecha 2");
assert.equal(recover[0].nota, "Le falta 1 partido en Fecha 2. No se presentó (W.O.).");

const recoverMoved = recoverDriveRows([
  {
    week: "Fecha 1",
    recoveredIn: "Fecha 2",
    cat: "C Femenino",
    home: "Ana / Bea",
    away: "Pendiente / Pendiente",
    pending: true,
    recoverFrom: "Fecha 1",
    reason: "Tiene 0 partidos en Fecha 1. Recupera esa fecha.",
  },
]);
assert.equal(recoverMoved[0].fecha, "Fecha 2", "fecha = recoveredIn cuando recupera en otra fecha");
assert.match(recoverMoved[0].nota, /Le falta 1 partido en Fecha 1/);

const messy = [
  {
    fecha: "Fecha 4",
    dia: "Jueves",
    horario: "20:00 - 21:30",
    categoria: "A Masculina",
    complejo: "Open Padel",
    cancha: "Cancha 2",
    pareja1: "Imanol Agnoli / Hernan Masine",
    pareja2: "Pamela Velazques / Santino Sayes",
    resultado: "6/4 6/3",
  },
  {
    fecha: "Fecha 4",
    dia: "Martes",
    horario: "21:30 - 23:00",
    categoria: "C Femenino",
    complejo: "Palermo Padel",
    cancha: "Cancha 1",
    pareja1: "Jorgelina Garbarino / Lara Ramirez Kunzi",
    pareja2: "Brenda Cauvet / Valeria Santamaria",
    resultado: "",
  },
  {
    fecha: "Fecha 4",
    dia: "Viernes",
    horario: "22:30 - 00:00",
    categoria: "C Femenino",
    complejo: "Terrazas Padel",
    cancha: "Cancha 1",
    pareja1: "Araceli Ferreyra / Agostina Bonilla",
    pareja2: "Florencia Lell / Erica Aguilar",
    resultado: "",
  },
  {
    fecha: "Fecha 4",
    dia: "Martes",
    horario: "20:30 - 22:00",
    categoria: "A Masculina",
    complejo: "Open Padel",
    cancha: "Cancha 1",
    pareja1: "Martin Mendez / Diego Godoy",
    pareja2: "Matias Mingutti / Omar Izza",
    resultado: "",
  },
  {
    fecha: "Fecha 4",
    dia: "Miércoles",
    horario: "20:00 - 21:30",
    categoria: "C Femenino",
    complejo: "Open Padel",
    cancha: "Cancha 2",
    pareja1: "Yanina Pecker / Sandra Ripari",
    pareja2: "Lucia Rausch / Luciana Marconi",
    resultado: "",
  },
];
const byComplejo = sortDriveFixtureRows(messy, "complejo");
assert.deepEqual(
  byComplejo.map((row) => `${row.complejo}|${row.dia}|${row.pareja1}`),
  [
    "Open Padel|Martes|Martin Mendez / Diego Godoy",
    "Open Padel|Miércoles|Yanina Pecker / Sandra Ripari",
    "Open Padel|Jueves|Imanol Agnoli / Hernan Masine",
    "Palermo Padel|Martes|Jorgelina Garbarino / Lara Ramirez Kunzi",
    "Terrazas Padel|Viernes|Araceli Ferreyra / Agostina Bonilla",
  ],
  "por complejos no deja Open Padel al final"
);
assert.equal(byComplejo[2].resultado, "6/4 6/3", "al reordenar, el resultado sigue en su partido");
const byFecha = sortDriveFixtureRows(messy, "fecha");
assert.equal(byFecha[0].dia, "Martes");
assert.equal(byFecha[0].horario, "20:30 - 22:00", "por fecha, el martes más temprano va primero");
assert.equal(byFecha[1].complejo, "Palermo Padel");

const oldRecover = {
  fecha: "Fecha 5",
  categoria: "A Masculina · Recupera Fecha 2",
  pareja1: "Mariano Markowsky / Niki García",
  pareja2: "Pamela Velazques / Santino Sayes",
  resultado: "",
};
const nextRecover = {
  ...oldRecover,
  categoria: "A Masculina",
  pareja2: "Pamela Velazques / Santino Sayes (Recuperan Fecha 2)",
};
assert.equal(sameDriveMatch(oldRecover, nextRecover), true, "la leyenda de recupero no duplica el partido");
const mergedRecover = mergeDriveFixtureRows([oldRecover], [nextRecover]);
assert.equal(mergedRecover.rows.length, 1);
assert.match(mergedRecover.rows[0].pareja2, /Recuperan Fecha 2/);
assert.equal(mergedRecover.rows[0].categoria, "A Masculina");

console.log("drive-sheet.test.mjs passed");
