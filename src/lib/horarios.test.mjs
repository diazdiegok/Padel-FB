import assert from "node:assert/strict";
import {
  changedWeeks,
  daysEqual,
  effectiveDays,
  isNoPlay,
  isScheduleCode,
  noPlayOn,
  nextScheduleWeek,
  normalizeScheduleCode,
  scheduleCodeFromBytes,
  scheduleSeason,
} from "./horarios.js";

const base = { Lunes: "19:00 - 22:00", Jueves: "19:00 - 22:00" };
const other = { Martes: "20:00 - 22:00", Viernes: "19:00 - 22:00" };

assert.equal(
  nextScheduleWeek(
    [
      { temp: "T5", week: "Fecha 1" },
      { temp: "T5", week: "Fecha 3" },
      { temp: "T4", week: "Fecha 9" },
    ],
    "T5"
  ),
  "Fecha 4"
);
assert.equal(nextScheduleWeek([{ temp: "T5", week: "Fecha 4" }], "T5"), "Fecha 5");
assert.equal(nextScheduleWeek([], "T5"), "Fecha 1");

assert.deepEqual(scheduleSeason({ currentSeason: "T5", seasonPhase: "live" }), {
  open: true,
  temp: "T5",
  label: "Temporada 5",
  manual: null,
});
assert.deepEqual(scheduleSeason({ currentSeason: "t4", seasonPhase: "live" }), {
  open: true,
  temp: "T4",
  label: "Temporada 4",
  manual: null,
});
assert.deepEqual(scheduleSeason({ currentSeason: "T5", seasonPhase: "soon" }), {
  open: false,
  temp: "T5",
  label: "Temporada 5",
  manual: null,
});
assert.deepEqual(scheduleSeason({ currentSeason: "T5", seasonPhase: "done" }), {
  open: false,
  temp: "T5",
  label: "Temporada 5",
  manual: null,
});
assert.equal(scheduleSeason({ currentSeason: "T5", seasonPhase: "live", scheduleOpen: false }).open, false);
assert.equal(scheduleSeason({ currentSeason: "T5", seasonPhase: "soon", scheduleOpen: true }).open, true);
assert.deepEqual(scheduleSeason({ currentSeason: "", seasonPhase: "live" }), {
  open: false,
  temp: "",
  label: "",
  manual: null,
});

assert.equal(daysEqual(base, { Jueves: "19:00 - 22:00", Lunes: "19:00 - 22:00" }), true);
assert.equal(daysEqual(base, other), false);

assert.deepEqual(effectiveDays(base, { "Fecha 4": other }, "Fecha 4"), other);
assert.deepEqual(effectiveDays(base, { "Fecha 4": base }, "Fecha 4"), base);
assert.deepEqual(effectiveDays(base, { "Fecha 3": other }, "Fecha 4"), base);

assert.deepEqual(changedWeeks(base, { "Fecha 4": other, "Fecha 3": { ...base } }), { "Fecha 4": other });

// «No podemos jugar»: esa fecha sin días; las demás siguen con la inscripción.
const noPlay = { "Fecha 4": { noPlay: true } };
assert.equal(isNoPlay(noPlay["Fecha 4"]), true);
assert.equal(noPlayOn(noPlay, "Fecha 4"), true);
assert.equal(noPlayOn(noPlay, "Fecha 5"), false);
assert.deepEqual(effectiveDays(base, noPlay, "Fecha 4"), {});
assert.deepEqual(effectiveDays(base, noPlay, "Fecha 5"), base);
assert.deepEqual(changedWeeks(base, { ...noPlay, "Fecha 3": { ...base } }), noPlay);

assert.equal(normalizeScheduleCode(" ab-12 cd34 "), "AB12CD34");
assert.equal(isScheduleCode("K7MP2X9Q"), true);
assert.equal(isScheduleCode("K7MP2X9"), false);
assert.equal(isScheduleCode("O0I1ABCD"), false);
assert.equal(scheduleCodeFromBytes([0, 1, 2, 3, 4, 5, 6, 7]).length, 8);

console.log("horarios.test.mjs ok");
