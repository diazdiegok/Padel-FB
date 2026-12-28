import {
  CATS,
  FIXTURE_PATH,
  FIXTURE_PENDING_PATH,
  HIDDEN_CATS,
  PAIRS_CONFIG_PATH,
  PAIRS_PATH,
  RANK_PATH,
  SITE_PATH,
} from "./constants.js";
import {
  DAYS,
  MAIL_DOMAINS,
  buildMail,
  cleanDays,
  fold,
  isAbandonedPair,
  splitMail,
  validateDays,
} from "../lib/disponibilidad.js";
import { isPendingMatch } from "../lib/fixturer.js";
import { pairEdits, relabelPairsInMatches } from "../lib/pair-fixture-sync.js";
import {
  addPairsToRanking,
  applyPairEdits,
  findPairIndex,
  movePairCategory,
  pairsMatch,
  recomputePositions,
  setPairStats,
  syncRankingToSeasonPairs,
} from "../lib/scoring.js";
import { listSeasons, normalizeSeason, seasonLabel } from "../lib/liga.js";
import { downloadCsv } from "./csv.js";
import { $, choiceModal, confirmModal, escAttr as esc, numbersModal, setBusy, setMsg, toast } from "./ui.js";
import { waIconHtml } from "./whatsapp.js";
import { closeStatus, deadlinePassed, validDeadline } from "../lib/cierre.js";

const personKey = (name) => fold(name).split(" ").filter(Boolean).sort().join(" ");
const pairKey = (p) => [personKey(p.p1), personKey(p.p2)].sort().join("|");
const newId = () => `p${Date.now().toString(36)}${Math.random().toString(16).slice(2, 6)}`;
const cleanPhone = (v) => String(v || "").replace(/\D/g, "").slice(0, 15);

const pad = (n) => String(n).padStart(2, "0");
const EXTRAS_REUSE_MS = 5 * 60 * 1000;
const HOURS = [];
for (let m = 8 * 60; m <= 24 * 60; m += 30) HOURS.push(`${pad(Math.floor(m / 60) % 24)}:${pad(m % 60)}`);
const FROM_HOURS = HOURS.slice(0, -3);
const TO_HOURS = HOURS.slice(3);

const COPY = {
  title: "Inscribí tu pareja",
  intro:
    "Se hace una sola vez por temporada. Completá contactos, categoría y los días en los que pueden jugar; con eso se arman las fechas del fixture.",
  hint: "Escriban los nombres completos y bien: así aparecen en el fixture, los resultados y el ranking. WhatsApp y mails solo los ve la organización.",
  cta: "Inscribir pareja",
  alias: "ligafbpadel",
  feeReturning: "10.000",
  feeNew: "20.000",
};

function cleanAlias(value) {
  return String(value || "")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, "")
    .replace(/[^a-z0-9._-]/g, "")
    .slice(0, 60);
}

function cleanFee(value, fallback) {
  const raw = String(value || "")
    .trim()
    .replace(/\s+/g, "")
    .replace(/[^\d.,]/g, "")
    .slice(0, 20);
  return raw || fallback;
}

function hoursSelect(name, value, options, label) {
  const [from = "", to = ""] = String(value || "")
    .split(/\s*-\s*/)
    .map((s) => s.trim());
  const current = name === "from" ? from : to;
  return `<select data-day-hours="${esc(label)}" data-hours="${name}" aria-label="${esc(label)} ${name === "from" ? "desde" : "hasta"}">
    <option value="">${name === "from" ? "Desde" : "Hasta"}</option>
    ${options.map((h) => `<option value="${esc(h)}"${h === current ? " selected" : ""}>${esc(h)}</option>`).join("")}
  </select>`;
}

function mailField(prefix, value, label) {
  const { local, domain } = splitMail(value);
  const selected = domain || MAIL_DOMAINS[0];
  const titled = /:$/.test(label) ? label : `${label}:`;
  return `<label class="pairs-mail">${esc(titled)}
    <span class="mail-split">
      <input data-k="${prefix}local" value="${esc(local)}" placeholder="usuario" aria-label="${esc(titled)} usuario" />
      <select data-k="${prefix}domain" aria-label="${esc(titled)} dominio">
        ${MAIL_DOMAINS.map((d) => `<option value="${esc(d)}"${d === selected ? " selected" : ""}>@${esc(d)}</option>`).join("")}
      </select>
    </span>
  </label>`;
}

function dayBox(card, day) {
  return [...card.querySelectorAll("[data-day]")].find((el) => el.dataset.day === day);
}

function dayHourSelects(card, day) {
  return [...card.querySelectorAll("[data-day-hours]")].filter((el) => el.dataset.dayHours === day);
}

function readDayHours(card, day) {
  const on = dayBox(card, day)?.checked;
  if (!on) return null;
  const from = dayHourSelects(card, day).find((el) => el.dataset.hours === "from")?.value || "";
  const to = dayHourSelects(card, day).find((el) => el.dataset.hours === "to")?.value || "";
  return from && to ? `${from} - ${to}` : "";
}

function syncCardDays(card) {
  card.querySelectorAll("[data-day]").forEach((box) => {
    const on = box.checked;
    dayHourSelects(card, box.dataset.day).forEach((sel) => {
      sel.disabled = !on;
      if (!on) sel.value = "";
    });
  });
}

const ORIGINS = [
  { id: "web", label: "Web", hint: "Se anotaron desde /inscribir-pareja/" },
  { id: "admin", label: "Admin", hint: "Las cargaste vos desde el panel" },
  { id: "ranking", label: "Del ranking", hint: "Vinieron del ranking" },
  { id: "dup", label: "Repetida", hint: "Misma pareja cargada más de una vez" },
];
/** Filtro especial: ranking sin inscripción vigente (con o sin PJ). */
const ABANDONED = "abandonaron";

function pairOrigin(p, dupKeys) {
  if (dupKeys.get(pairKey(p)) > 1) return "dup";
  if (p.source === "ranking") return "ranking";
  if (p.source === "admin") return "admin";
  return "web";
}

function originLabel(id) {
  if (id === ABANDONED) return "Abandonaron";
  return ORIGINS.find((o) => o.id === id)?.label || id;
}

export function createParejas(ctx, api, shell, { onRankingChanged, onPairsChanged } = {}) {
  let term = "";
  let filterCat = "";
  let filterOrigin = "";
  let filterPay = "";
  let knownIds = new Set((ctx.pairs || []).map((p) => p.id));
  const deleted = new Set();
  const contactsDirty = new Set();
  let loaded = false;
  let extrasAt = 0;
  let closeTimer = 0;
  let viewTemp = "";
  ctx.payments = ctx.payments || {};

  const systemSeason = () => normalizeSeason(ctx.siteData.currentSeason) || "T4";
  const season = () => viewTemp || systemSeason();
  const contact = (id) => ctx.contacts[id] || {};
  const payment = (id) => ctx.payments[id] || {};

  function temps() {
    const extra = [...(ctx.pairs || []).map((p) => p.temp), ...(ctx.rows || []).map((r) => r.temp)];
    return listSeasons(ctx.siteData, extra).slice().reverse();
  }

  function activeCount(temp) {
    const seasonCode = normalizeSeason(temp);
    return (ctx.pairs || []).filter(
      (p) => normalizeSeason(p.temp) === seasonCode && !isAbandonedPair(p) && p.p1 && p.p2
    ).length;
  }

  function seasonPairs() {
    const temp = season();
    return ctx.pairs
      .map((p, i) => ({ p, i }))
      .filter(({ p }) => normalizeSeason(p.temp) === temp && !isAbandonedPair(p));
  }

  function dupMap(list) {
    const map = new Map();
    list.forEach(({ p }) => map.set(pairKey(p), (map.get(pairKey(p)) || 0) + 1));
    return map;
  }

  function matchesFilters(p, dupKeys) {
    if (filterCat && p.cat !== filterCat) return false;
    if (filterOrigin && pairOrigin(p, dupKeys) !== filterOrigin) return false;
    if (filterPay === "verified" && !payment(p.id).verified) return false;
    if (filterPay === "unverified" && payment(p.id).verified) return false;
    return true;
  }

  function renderCats(list, dupKeys) {
    const box = $("pairs-cats");
    if (!box) return;
    if (filterOrigin === ABANDONED) {
      const abandoned = abandonedRankRows();
      const used = [...new Set([...CATS, ...abandoned.map((r) => r.cat)].filter(Boolean))];
      if (filterCat && !used.includes(filterCat)) filterCat = "";
      box.innerHTML = [
        `<button class="pill${filterCat === "" ? " on" : ""}" type="button" data-pairs-cat="">Todas <small>${abandoned.length}</small></button>`,
        ...used.map((c) => {
          const n = abandoned.filter((r) => r.cat === c).length;
          return `<button class="pill${filterCat === c ? " on" : ""}" type="button" data-pairs-cat="${esc(c)}">${esc(c)} <small>${n}</small></button>`;
        }),
      ].join("");
      return;
    }
    const base = filterOrigin ? list.filter(({ p }) => pairOrigin(p, dupKeys) === filterOrigin) : list;
    const used = [...new Set([...CATS, ...base.map(({ p }) => p.cat)].filter(Boolean))];
    if (filterCat && !used.includes(filterCat)) filterCat = "";
    box.innerHTML = [
      `<button class="pill${filterCat === "" ? " on" : ""}" type="button" data-pairs-cat="">Todas <small>${base.length}</small></button>`,
      ...used.map((c) => {
        const n = base.filter(({ p }) => p.cat === c).length;
        return `<button class="pill${filterCat === c ? " on" : ""}" type="button" data-pairs-cat="${esc(c)}">${esc(c)} <small>${n}</small></button>`;
      }),
    ].join("");
  }

  function renderOrigins(list, dupKeys) {
    const box = $("pairs-origins");
    if (!box) return;
    const base = filterCat ? list.filter(({ p }) => p.cat === filterCat) : list;
    const counts = Object.fromEntries(ORIGINS.map((o) => [o.id, 0]));
    base.forEach(({ p }) => {
      counts[pairOrigin(p, dupKeys)] += 1;
    });
    const abandonedAll = abandonedRankRows();
    const abandonedN = filterCat
      ? abandonedAll.filter((r) => r.cat === filterCat).length
      : abandonedAll.length;
    if (filterOrigin === ABANDONED) {
      if (!abandonedAll.length) filterOrigin = "";
    } else if (filterOrigin && !(filterOrigin in counts)) {
      filterOrigin = "";
    }
    box.innerHTML = [
      `<button class="pill${filterOrigin === "" ? " on" : ""}" type="button" data-pairs-origin="">Todos <small>${base.length}</small></button>`,
      ...ORIGINS.map(
        (o) =>
          `<button class="pill${filterOrigin === o.id ? " on" : ""}" type="button" data-pairs-origin="${o.id}" title="${esc(o.hint)}">${esc(o.label)} <small>${counts[o.id] || 0}</small></button>`
      ),
      `<button class="pill${filterOrigin === ABANDONED ? " on" : ""}" type="button" data-pairs-origin="${ABANDONED}" title="Se quitaron de la inscripción (con o sin PJ)">Abandonaron <small>${abandonedN}</small></button>`,
    ].join("");
  }

  function renderPayFilters(list, dupKeys) {
    const box = $("pairs-pays");
    if (!box) return;
    if (filterOrigin === ABANDONED) {
      filterPay = "";
      box.innerHTML = "";
      return;
    }
    const base = list.filter(({ p }) => {
      if (filterCat && p.cat !== filterCat) return false;
      if (filterOrigin && pairOrigin(p, dupKeys) !== filterOrigin) return false;
      return true;
    });
    const verified = base.filter(({ p }) => payment(p.id).verified).length;
    const unverified = base.length - verified;
    if (filterPay && filterPay !== "verified" && filterPay !== "unverified") filterPay = "";
    box.innerHTML = [
      `<button class="pill${filterPay === "" ? " on" : ""}" type="button" data-pairs-pay="">Todos <small>${base.length}</small></button>`,
      `<button class="pill${filterPay === "verified" ? " on" : ""}" type="button" data-pairs-pay="verified">Pago verificado <small>${verified}</small></button>`,
      `<button class="pill${filterPay === "unverified" ? " on" : ""}" type="button" data-pairs-pay="unverified">Pago no verificado <small>${unverified}</small></button>`,
    ].join("");
  }

  /** Con la temporada En juego o Finalizada, la inscripción solo queda abierta si se abrió a mano. */
  function inscriptionLocked() {
    const phase = String(ctx.siteData.seasonPhase || "").toLowerCase();
    return phase === "live" || phase === "done";
  }

  function fillConfig() {
    const cfg = ctx.pairsConfig;
    $("pairs-open").checked = cfg.open !== false && (!inscriptionLocked() || cfg.manualOpen === true);
    $("pairs-deadline").value = validDeadline(cfg.deadline);
    $("pairs-title").value = cfg.title || COPY.title;
    $("pairs-intro").value = cfg.intro || COPY.intro;
    $("pairs-hint").value = cfg.hint || COPY.hint;
    $("pairs-cta").value = cfg.cta || COPY.cta;
    $("pairs-alias").value = cleanAlias(cfg.alias) || COPY.alias;
    $("pairs-fee-returning").value = cleanFee(cfg.feeReturning, COPY.feeReturning);
    $("pairs-fee-new").value = cleanFee(cfg.feeNew, COPY.feeNew);
    renderStatus();
  }

  function readConfig() {
    const text = (id, max, fallback) => $(id).value.trim().slice(0, max) || fallback;
    return {
      open: $("pairs-open").checked,
      manualOpen: inscriptionLocked() && $("pairs-open").checked,
      deadline: validDeadline($("pairs-deadline").value),
      title: text("pairs-title", 80, COPY.title),
      intro: text("pairs-intro", 400, COPY.intro),
      hint: text("pairs-hint", 300, COPY.hint),
      cta: text("pairs-cta", 40, COPY.cta),
      alias: cleanAlias($("pairs-alias")?.value) || COPY.alias,
      feeReturning: cleanFee($("pairs-fee-returning")?.value, COPY.feeReturning),
      feeNew: cleanFee($("pairs-fee-new")?.value, COPY.feeNew),
    };
  }

  /** Compara inscriptas de la temporada vs ranking: faltantes y sobrantes. */
  function rankingDiff() {
    const temp = season();
    const pairs = seasonPairs()
      .map(({ p }) => p)
      .filter((p) => p.p1 && p.p2 && p.cat);
    const rankRows = (ctx.rows || []).filter((r) => String(r.temp || "").toUpperCase() === temp);
    const missing = pairs.filter(
      (p) => findPairIndex(rankRows, `${p.p1} / ${p.p2}`, p.cat, temp) < 0
    );
    const left = (ctx.pairs || []).filter(
      (p) => normalizeSeason(p.temp) === temp && isAbandonedPair(p) && p.p1 && p.p2 && p.cat
    );
    const extra = rankRows.filter(
      (r) =>
        !pairs.some((p) => p.cat === r.cat && pairsMatch(r.name, `${p.p1} / ${p.p2}`)) &&
        !left.some((p) => p.cat === r.cat && pairsMatch(r.name, `${p.p1} / ${p.p2}`))
    );
    return { missing, extra, temp };
  }

  function pjLabel(row) {
    const pj = Number(row?.pj) || 0;
    if (pj <= 0) return "0 PJ";
    return `${pj} PJ`;
  }

  /**
   * Bajas: ranking sin inscripción (con PJ) + parejas marcadas abandoned (con o sin PJ).
   * Deduplica por cat+nombre.
   */
  function abandonedRankRows() {
    const temp = season();
    const out = [];
    const seen = new Set();
    const push = (row) => {
      const name = String(row?.name || "").trim();
      const cat = String(row?.cat || "").trim();
      if (!name || !cat) return;
      const key = `${cat}|${fold(name)}`;
      if (seen.has(key)) return;
      seen.add(key);
      out.push({
        name,
        cat,
        temp: row.temp || temp,
        pj: Number(row.pj) || 0,
        pts: Number(row.pts) || 0,
        abandonedAt: row.abandonedAt || "",
      });
    };
    rankingDiff().extra.forEach(push);
    ctx.pairs.forEach((p) => {
      if (normalizeSeason(p.temp) !== temp || !isAbandonedPair(p) || !p.p1 || !p.p2 || !p.cat) return;
      const name = `${p.p1} / ${p.p2}`;
      const idx = findPairIndex(ctx.rows || [], name, p.cat, temp);
      const rank = idx >= 0 ? ctx.rows[idx] : null;
      push({
        name,
        cat: p.cat,
        temp,
        pj: rank?.pj,
        pts: rank?.pts,
        abandonedAt: p.abandonedAt || "",
      });
    });
    return out.sort(
      (a, b) =>
        Number(b.pj || 0) - Number(a.pj || 0) ||
        String(a.cat || "").localeCompare(String(b.cat || ""), "es") ||
        String(a.name || "").localeCompare(String(b.name || ""), "es")
    );
  }

  function renderRankSync() {
    const box = $("pairs-rank-box");
    const tag = $("pairs-rank-tag");
    const btn = $("pairs-align-rank");
    if (!box || !tag || !btn) return;
    const { missing, extra } = rankingDiff();
    const canDrop = extra.some((r) => !(Number(r.pj) > 0 || Number(r.pts) > 0));
    btn.hidden = !missing.length && !canDrop;
    // El listado de bajas va en el filtro «Abandonaron»; acá solo el estado del ranking.
    box.hidden = true;
    box.innerHTML = "";
    if (missing.length) {
      tag.hidden = false;
      tag.textContent = `${missing.length} sin match en ranking`;
      tag.className = "tag warn";
    } else {
      tag.hidden = false;
      tag.textContent = "Ranking al día";
      tag.className = "tag ok";
    }
  }

  function renderStatus({ keepOpen = false } = {}) {
    const deadline = validDeadline($("pairs-deadline").value);
    if (!keepOpen && deadlinePassed(deadline)) $("pairs-open").checked = false;
    const open = $("pairs-open").checked;
    const status = $("pairs-status");
    status.textContent = closeStatus(open, deadline);
    status.className = "admin-status-pill" + (open ? " open" : " closed");
    clearTimeout(closeTimer);
    if (open && deadline) {
      const wait = Date.parse(`${deadline}:00-03:00`) - Date.now();
      if (wait > 0 && wait < 2147000000) closeTimer = setTimeout(renderStatus, wait + 250);
    }
  }

  function renderHub() {
    const root = $("pairs-boxes");
    const detail = $("pairs-detail");
    if (detail) detail.hidden = true;
    const tlist = temps();
    const current = systemSeason();
    if (!root) return;
    root.className = "res-boxes hub-like";
    root.innerHTML = tlist
      .map((temp) => {
        const n = activeCount(temp);
        const live = temp === current;
        const line = n ? `${n} pareja${n === 1 ? "" : "s"}` : "Sin inscripciones guardadas";
        return `<button class="res-box hub-season" type="button" data-pairs-open="${esc(temp)}">
          <span class="kicker">Temporada${live ? " · En juego" : ""}</span>
          <strong>${esc(seasonLabel(temp))}</strong>
          <p>${esc(line)}</p>
        </button>`;
      })
      .join("");
  }

  function renderSeasonHead() {
    const root = $("pairs-boxes");
    const detail = $("pairs-detail");
    if (detail) detail.hidden = false;
    const temp = season();
    const current = systemSeason();
    const live = temp === current;
    const n = seasonPairs().length;
    const config = $("pairs-config");
    if (config) config.hidden = !live;
    const note = $("pairs-archive-note");
    if (note) note.hidden = live;
    const syncBtn = $("pairs-sync-fx");
    if (syncBtn) syncBtn.hidden = !live;
    if (!root) return;
    root.className = "res-boxes stack";
    root.innerHTML = `<article class="season-box open">
      <div class="season-box-head">
        <button class="season-back" type="button" data-pairs-back>← Temporadas</button>
        <span class="kicker">Temporada${live ? " · En juego" : ""}</span>
        <strong>${esc(seasonLabel(temp))}</strong>
        <p>${n} pareja${n === 1 ? "" : "s"}</p>
      </div>
    </article>`;
  }

  function renderAbandonedList(q) {
    let rows = abandonedRankRows();
    const allN = rows.length;
    if (filterCat) rows = rows.filter((r) => r.cat === filterCat);
    const filterTotal = rows.length;
    if (q) rows = rows.filter((r) => fold(`${r.name || ""} ${r.cat || ""}`).includes(q));
    const parts = [filterCat, "Abandonaron"].filter(Boolean);
    const totalLabel = parts.join(" · ");
    $("pairs-count").textContent =
      q && rows.length !== filterTotal
        ? `${rows.length} de ${filterTotal} pareja${filterTotal === 1 ? "" : "s"} en ${totalLabel}`
        : `${filterTotal} pareja${filterTotal === 1 ? "" : "s"} en ${totalLabel}`;
    $("pairs-list").innerHTML = rows.length
      ? `<div class="pairs-rows">${rows
          .map((r) => {
            const names = String(r.name || "").split(/\s*\/\s*/);
            const p1 = (names[0] || "").trim() || "—";
            const p2 = (names[1] || "").trim() || "—";
            const pj = pjLabel(r);
            const pts = Number(r.pts) || 0;
            return `<article class="pairs-card is-abandoned" data-abandoned="1">
              <div class="pairs-row">
                <input value="${esc(p1)}" readonly tabindex="-1" aria-label="Integrante 1" />
                <input value="" readonly tabindex="-1" placeholder="—" aria-label="WhatsApp integrante 1" />
                <input value="${esc(p2)}" readonly tabindex="-1" aria-label="Integrante 2" />
                <input value="" readonly tabindex="-1" placeholder="—" aria-label="WhatsApp integrante 2" />
                <select disabled aria-label="Categoría">
                  <option selected>${esc(r.cat || "—")}</option>
                </select>
                <span class="pairs-origin" title="Quitada de la inscripción; sigue en ranking">${esc(pj)}${pts ? ` · ${pts} pts` : ""}</span>
              </div>
              <p class="pairs-abandoned-note">Quitada de la inscripción · ${esc(pj)}${pts ? ` · ${pts} pts` : ""} · solo lectura</p>
            </article>`;
          })
          .join("")}</div>`
      : `<div class="admin-empty"><p>${
          allN
            ? filterCat || q
              ? "Nadie coincide con el filtro o la búsqueda."
              : "Nadie coincide con la búsqueda."
            : "No hay parejas quitadas de la inscripción (todas las del ranking están anotadas)."
        }</p></div>`;
  }

  /**
   * Cambio de categoría: mantener pts/PJ/dif o cargarlos a mano.
   * Devuelve undefined (mantener), `{ pts, pj, dif }` (a mano) o null si se cancela.
   */
  async function askCategoryStats(pair, prevCat, nextCat) {
    const name = `${pair.p1} / ${pair.p2}`;
    const idx = findPairIndex(ctx.rows || [], name, prevCat, pair.temp || season());
    const row = idx >= 0 ? ctx.rows[idx] : null;
    const cur = { pts: Number(row?.pts) || 0, pj: Number(row?.pj) || 0, dif: Number(row?.dif) || 0 };
    const difTxt = cur.dif > 0 ? `+${cur.dif}` : String(cur.dif);
    const choice = await choiceModal({
      title: `${name} pasa a ${nextCat}`,
      body: `Lo que jugaron en ${prevCat} queda en Fixture y Resultados con esa categoría. Desde ahora figuran en ${nextCat}. ¿Con qué puntaje arrancan en el ranking de ${nextCat}?`,
      choices: [
        { id: "keep", label: `Mantener resultados y puntaje (${cur.pts} pts · ${cur.pj} PJ · dif. ${difTxt})` },
        { id: "manual", label: "Cargar puntaje a mano" },
      ],
    });
    if (!choice) return null;
    if (choice === "keep") return undefined;
    return numbersModal({
      title: `Puntaje en ${nextCat}`,
      body: `${name} arranca ${nextCat} con estos números. Se aplican al publicar parejas.`,
      fields: [
        { id: "pts", label: "Pts", value: cur.pts, min: 0 },
        { id: "pj", label: "PJ", value: cur.pj, min: 0 },
        { id: "dif", label: "Dif. sets", value: cur.dif },
      ],
      confirmLabel: "Usar este puntaje",
    });
  }

  function render() {
    const tlist = temps();
    if (viewTemp && !tlist.includes(viewTemp)) viewTemp = "";
    if (!viewTemp) {
      renderHub();
      return;
    }
    const temp = season();
    renderSeasonHead();
    renderRankSync();
    const list = seasonPairs();
    const dupKeys = dupMap(list);
    renderCats(list, dupKeys);
    renderOrigins(list, dupKeys);
    renderPayFilters(list, dupKeys);
    const q = fold(term);
    if (filterOrigin === ABANDONED) {
      renderAbandonedList(q);
      return;
    }
    let shown = list.filter(({ p }) => matchesFilters(p, dupKeys));
    if (q) {
      shown = shown.filter(({ p }) => {
        const c = contact(p.id);
        return fold(`${p.p1} ${p.p2} ${c.tel1 || ""} ${c.tel2 || ""} ${c.mail1 || ""} ${c.mail2 || ""} ${p.note || ""}`).includes(q);
      });
    }
    const filterTotal = list.filter(({ p }) => matchesFilters(p, dupKeys)).length;
    const payLabel = filterPay === "verified" ? "Pago verificado" : filterPay === "unverified" ? "Pago no verificado" : "";
    const parts = [filterCat, filterOrigin ? originLabel(filterOrigin) : "", payLabel].filter(Boolean);
    const totalLabel = parts.length ? parts.join(" · ") : seasonLabel(temp);
    $("pairs-count").textContent =
      q && shown.length !== filterTotal
        ? `${shown.length} de ${filterTotal} pareja${filterTotal === 1 ? "" : "s"} en ${totalLabel}`
        : `${filterTotal} pareja${filterTotal === 1 ? "" : "s"} en ${totalLabel}`;
    // Última inscripta arriba: por fecha de alta y, si falta, por orden de carga.
    const when = (p) => Date.parse(p.createdAt || "") || 0;
    const rows = shown.slice().sort((a, b) => when(b.p) - when(a.p) || b.i - a.i);
    $("pairs-list").innerHTML = rows.length
      ? `<div class="pairs-rows">${rows
          .map(({ p, i }) => {
            const c = contact(p.id);
            const pay = payment(p.id);
            const days = p.days && typeof p.days === "object" ? p.days : {};
            const dayCount = Object.keys(days).length;
            const stamp = when(p);
            const whenLabel = stamp
              ? new Date(stamp).toLocaleString("es-AR", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false, timeZone: "America/Argentina/Buenos_Aires" })
              : "";
            return `<article class="pairs-card${dupKeys.get(pairKey(p)) > 1 ? " is-dup" : ""}${pay.verified ? " is-paid" : ""}" data-i="${i}" data-pair-id="${esc(p.id)}">
              ${whenLabel ? `<span class="pairs-when" title="Fecha de inscripción">${esc(whenLabel)}</span>` : ""}
              <div class="pairs-row">
                <input data-k="p1" value="${esc(p.p1)}" placeholder="Integrante 1" aria-label="Integrante 1" />
                <span class="pairs-wa-cell">
                  <input data-k="tel1" value="${esc(c.tel1 || "")}" inputmode="tel" placeholder="WhatsApp" aria-label="WhatsApp integrante 1" />
                  ${waIconHtml(c.tel1, p.p1)}
                </span>
                <input data-k="p2" value="${esc(p.p2)}" placeholder="Integrante 2" aria-label="Integrante 2" />
                <span class="pairs-wa-cell">
                  <input data-k="tel2" value="${esc(c.tel2 || "")}" inputmode="tel" placeholder="WhatsApp" aria-label="WhatsApp integrante 2" />
                  ${waIconHtml(c.tel2, p.p2)}
                </span>
                <select data-k="cat" aria-label="Categoría">
                  ${CATS.map((opt) => `<option${opt === p.cat ? " selected" : ""}>${esc(opt)}</option>`).join("")}
                </select>
                <span class="pairs-origin">${esc(originLabel(pairOrigin(p, dupKeys)))}</span>
                <button class="admin-del" type="button" data-pair-del="${i}" aria-label="Eliminar">×</button>
              </div>
              <div class="pairs-mail-row">
                ${mailField("mail1", c.mail1 || "", "Mail 1")}
                ${mailField("mail2", c.mail2 || "", "Mail 2")}
              </div>
              <div class="pairs-foot">
                <div class="pairs-pay">
                  ${
                    pay.hasReceipt
                      ? `<button class="btn btn-ghost pairs-pay-view" type="button" data-pay-view="${esc(p.id)}">Ver comprobante</button>`
                      : `<span class="pairs-pay-miss">Sin comprobante</span>`
                  }
                  <label class="chk pairs-pay-check">
                    <input type="checkbox" data-pay-verified="${esc(p.id)}" ${pay.verified ? "checked" : ""} />
                    Pago verificado
                  </label>
                </div>
                <details class="pairs-avail">
                  <summary>Disponibilidad · ${dayCount ? `${dayCount} día${dayCount === 1 ? "" : "s"}` : "sin días"}</summary>
                  <div class="day-list pairs-day-list">
                    ${DAYS.map((day) => {
                      const on = Object.prototype.hasOwnProperty.call(days, day);
                      return `<div class="day-row">
                        <label class="day-check">
                          <input type="checkbox" data-day="${esc(day)}"${on ? " checked" : ""} />
                          <span>${esc(day)}</span>
                        </label>
                        <span class="day-hours">
                          ${hoursSelect("from", days[day] || "", FROM_HOURS, day)}
                          ${hoursSelect("to", days[day] || "", TO_HOURS, day)}
                        </span>
                      </div>`;
                    }).join("")}
                  </div>
                  <label class="pairs-note">Nota:
                    <textarea data-k="note" rows="2" maxlength="500">${esc(p.note || "")}</textarea>
                  </label>
                </details>
              </div>
            </article>`;
          })
          .join("")}</div>`
      : `<div class="admin-empty"><p>${
          list.length
            ? filterCat || filterOrigin || filterPay || q
              ? "Nadie coincide con el filtro o la búsqueda."
              : "Nadie coincide con la búsqueda."
            : `Todavía no hay parejas inscriptas en ${esc(seasonLabel(temp))}. Compartí el link /inscribir-pareja/.`
        }</p></div>`;
    document.querySelectorAll("#pairs-list .pairs-card").forEach(syncCardDays);
  }

  function touchContactMail(card, pair) {
    const local1 = card.querySelector("[data-k=mail1local]")?.value || "";
    const domain1 = card.querySelector("[data-k=mail1domain]")?.value || "";
    const local2 = card.querySelector("[data-k=mail2local]")?.value || "";
    const domain2 = card.querySelector("[data-k=mail2domain]")?.value || "";
    ctx.contacts[pair.id] = {
      ...contact(pair.id),
      mail1: buildMail(local1, domain1),
      mail2: buildMail(local2, domain2),
    };
    contactsDirty.add(pair.id);
  }

  function touchDays(card, pair) {
    const days = {};
    DAYS.forEach((day) => {
      const value = readDayHours(card, day);
      if (value !== null) days[day] = value;
    });
    pair.days = days;
    const summary = card.querySelector("summary");
    const n = Object.keys(days).length;
    if (summary) summary.textContent = `Disponibilidad · ${n ? `${n} día${n === 1 ? "" : "s"}` : "sin días"}`;
  }

  async function loadContacts() {
    const remote = await api.worker("/pairs/contacts");
    const local = Object.fromEntries([...contactsDirty].map((id) => [id, ctx.contacts[id]]));
    ctx.contacts = { ...(remote || {}), ...local };
  }

  async function loadPayments() {
    const remote = await api.worker("/pairs/payments");
    ctx.payments = remote && typeof remote === "object" ? remote : {};
  }

  async function openReceipt(id) {
    const box = $("pay-lightbox");
    const body = $("pay-lightbox-body");
    if (!box || !body) return;
    body.innerHTML = `<p class="muted">Cargando comprobante…</p>`;
    box.showModal();
    try {
      const pay = await api.worker(`/pairs/payment?id=${encodeURIComponent(id)}`);
      const src = `data:${pay.mime || "image/jpeg"};base64,${pay.data}`;
      if (String(pay.mime || "").includes("pdf")) {
        body.innerHTML = `<iframe class="pay-frame" src="${src}#view=FitH" title="Comprobante"></iframe>`;
      } else {
        body.innerHTML = `<img class="pay-img" src="${src}" alt="Comprobante de pago" />`;
      }
    } catch (err) {
      body.innerHTML = `<p class="admin-msg err">${esc(err?.message || "No se pudo abrir el comprobante.")}</p>`;
    }
  }

  async function reload({ quiet = true, force = !quiet } = {}) {
    if (!ctx.token || ctx.dirty.has("parejas")) {
      render();
      return;
    }
    try {
      const syncRank = !ctx.dirty.has("ranking");
      const [remote, config, remoteRank] = await Promise.all([
        api.readRemoteJson(PAIRS_PATH, []),
        api.readRemoteJson(PAIRS_CONFIG_PATH, { open: true, deadline: "" }),
        syncRank ? api.readRemoteJson(RANK_PATH, null) : Promise.resolve(null),
      ]);
      ctx.pairs = Array.isArray(remote) ? remote : [];
      ctx.pairsConfig = { open: true, deadline: "", ...config };
      knownIds = new Set(ctx.pairs.map((p) => p.id));
      deleted.clear();
      contactsDirty.clear();
      if (syncRank && Array.isArray(remoteRank)) {
        ctx.rows = remoteRank.filter((r) => r && !HIDDEN_CATS.has(r.cat));
        onRankingChanged?.();
      }
      // Cada lectura lista claves de KV (cupo diario): al reentrar se reusa la de hace poco.
      if (force || Date.now() - extrasAt >= EXTRAS_REUSE_MS) {
        const results = await Promise.allSettled([loadContacts(), loadPayments()]);
        if (results[0].status === "rejected") {
          setMsg($("pairs-msg"), `No pude leer los contactos: ${results[0].reason?.message || results[0].reason}`, "err");
        }
        if (results.every((r) => r.status === "fulfilled")) extrasAt = Date.now();
      }
      loaded = true;
      fillConfig();
      render();
      if (!quiet) toast("Parejas actualizadas", "ok");
    } catch (err) {
      render();
      if (!quiet || !loaded) setMsg($("pairs-msg"), err.message, "err");
    }
  }

  function exportCsv() {
    const temp = season();
    const list = ctx.pairs.filter((p) => normalizeSeason(p.temp) === temp && !isAbandonedPair(p));
    if (!list.length) {
      toast("No hay parejas para exportar", "err");
      return;
    }
    const cols = ["categoria", "jugador1", "whatsapp1", "mail1", "jugador2", "whatsapp2", "mail2", "disponibilidad", "nota", "origen"];
    const dups = dupMap(list.map((p) => ({ p })));
    downloadCsv(
      `parejas-${temp.toLowerCase()}.csv`,
      cols,
      list
        .slice()
        .sort((a, b) => a.cat.localeCompare(b.cat, "es") || a.p1.localeCompare(b.p1, "es"))
        .map((p) => ({
          categoria: p.cat,
          jugador1: p.p1,
          whatsapp1: contact(p.id).tel1 || "",
          mail1: contact(p.id).mail1 || "",
          jugador2: p.p2,
          whatsapp2: contact(p.id).tel2 || "",
          mail2: contact(p.id).mail2 || "",
          disponibilidad: Object.entries(p.days || {})
            .map(([d, h]) => `${d} ${h}`)
            .join(" | "),
          nota: p.note || "",
          origen: originLabel(pairOrigin(p, dups)),
        }))
    );
    toast("Parejas exportadas", "ok");
  }

  async function pasteDrive() {
    const gate = api.usePublishToken();
    if (!gate.ok) return toast(gate.message, "err");
    if (ctx.dirty.has("parejas")) {
      toast("Publicá las parejas antes de pegarlas en Drive.", "err");
      return;
    }
    const btn = $("pairs-drive");
    setBusy(btn, true, "Pegando…");
    setMsg($("pairs-msg"), "Pegando inscripciones en Drive…");
    try {
      const res = await api.worker("/pairs/drive", {});
      setMsg($("pairs-msg"), `Inscripciones pegadas en Drive: ${res.count} parejas. ${res.url || ""}`, "ok");
      toast("Inscripciones pegadas en Drive", "ok");
    } catch (err) {
      const message = err?.message || "No se pudieron pegar las inscripciones en Drive.";
      setMsg($("pairs-msg"), message, "err");
      toast(message, "err");
    } finally {
      setBusy(btn, false);
    }
  }

  function resetFilters() {
    filterCat = "";
    filterOrigin = "";
    filterPay = "";
    term = "";
    if ($("pairs-search")) $("pairs-search").value = "";
  }

  function bind() {
    $("pairs-boxes")?.addEventListener("click", (e) => {
      if (e.target.closest("[data-pairs-back]")) {
        viewTemp = "";
        resetFilters();
        render();
        return;
      }
      const open = e.target.closest("[data-pairs-open]");
      if (!open) return;
      viewTemp = open.dataset.pairsOpen || "";
      resetFilters();
      render();
    });
    [
      "pairs-open",
      "pairs-deadline",
      "pairs-title",
      "pairs-intro",
      "pairs-hint",
      "pairs-cta",
      "pairs-alias",
      "pairs-fee-returning",
      "pairs-fee-new",
    ].forEach((id) => {
      $(id)?.addEventListener("change", () => {
        if (id === "pairs-open" && $(id).checked && deadlinePassed($("pairs-deadline").value)) {
          $("pairs-deadline").value = "";
        }
        shell.markDirty("parejas");
        renderStatus({ keepOpen: id === "pairs-open" && $(id).checked });
      });
    });
    $("pairs-align-rank")?.addEventListener("click", () => {
      const temp = season();
      const pairs = (ctx.pairs || []).filter(
        (p) => normalizeSeason(p.temp) === temp && p.p1 && p.p2 && p.cat
      );
      const history = [...(ctx.results || []), ...(ctx.fixture || [])];
      const { removed: dropped, renamed, added: keptAbandoned } = syncRankingToSeasonPairs(
        ctx.rows || [],
        pairs,
        temp,
        history
      );
      const added = [...(keptAbandoned || []), ...addPairsToRanking(ctx.rows || [], pairs.filter((p) => !isAbandonedPair(p)))];
      if (!dropped.length && !added.length && !renamed.length) {
        toast("El ranking ya estaba alineado", "ok");
        renderRankSync();
        return;
      }
      shell.markDirty("ranking");
      shell.markDirty("parejas");
      onRankingChanged?.();
      render();
      const bits = [];
      if (added.length) bits.push(`+${added.length} al ranking`);
      if (dropped.length) bits.push(`−${dropped.length} del ranking`);
      if (renamed.length) bits.push(`${renamed.length} nombre${renamed.length === 1 ? "" : "s"} actualizado${renamed.length === 1 ? "" : "s"}`);
      toast(`Ranking alineado (${bits.join(", ")}). Publicá parejas para subirlo.`, "ok");
      setMsg(
        $("pairs-msg"),
        `Ranking alineado en local (${bits.join(", ")}). Tocá Publicar parejas para que se vea en la web.`,
        "ok"
      );
    });
    $("pairs-sync-fx")?.addEventListener("click", () => {
      const res = onPairsChanged?.({ reason: "manual-sync", toastResult: false }) || null;
      const s = res?.stats || {};
      const bits = [];
      if (s.addedPending) bits.push(`+${s.addedPending} pendiente${s.addedPending === 1 ? "" : "s"}`);
      if (s.pendingFromRemoved) bits.push(`${s.pendingFromRemoved} por baja`);
      if (s.pendingFromCatChange) bits.push(`${s.pendingFromCatChange} por categoría`);
      if (!res?.changed) {
        toast("Fixture/pendientes ya estaban al día", "ok");
        setMsg($("pairs-msg"), "Fixture/pendientes ya estaban alineados con las inscripciones.", "ok");
        return;
      }
      toast(
        bits.length
          ? `Pendientes sync · ${bits.join(" · ")}. Publicá parejas (o fixture) para guardar.`
          : "Pendientes sincronizados. Publicá parejas (o fixture) para guardar.",
        "ok"
      );
      setMsg(
        $("pairs-msg"),
        bits.length
          ? `Pendientes alineados (${bits.join(" · ")}). Tocá Publicar parejas para subir fixture/pendientes.`
          : "Pendientes alineados. Tocá Publicar parejas para subir fixture/pendientes.",
        "ok"
      );
    });
    $("pairs-deadline")?.addEventListener("input", renderStatus);
    $("pairs-search")?.addEventListener("input", (e) => {
      term = e.target.value;
      render();
    });
    $("pairs-cats")?.addEventListener("click", (e) => {
      const btn = e.target.closest("[data-pairs-cat]");
      if (!btn) return;
      filterCat = btn.dataset.pairsCat || "";
      render();
    });
    $("pairs-origins")?.addEventListener("click", (e) => {
      const btn = e.target.closest("[data-pairs-origin]");
      if (!btn) return;
      filterOrigin = btn.dataset.pairsOrigin || "";
      render();
    });
    $("pairs-pays")?.addEventListener("click", (e) => {
      const btn = e.target.closest("[data-pairs-pay]");
      if (!btn) return;
      filterPay = btn.dataset.pairsPay || "";
      render();
    });
    $("pairs-reload")?.addEventListener("click", () => reload({ quiet: false }));
    $("pairs-export")?.addEventListener("click", exportCsv);
    $("pairs-drive")?.addEventListener("click", pasteDrive);
    $("pairs-add")?.addEventListener("click", () => {
      const cat = filterCat || CATS[0];
      ctx.pairs.push({
        id: newId(),
        createdAt: new Date().toISOString(),
        temp: season(),
        cat,
        p1: "",
        p2: "",
        days: {},
        note: "",
        source: "admin",
      });
      term = "";
      if ($("pairs-search")) $("pairs-search").value = "";
      shell.markDirty("parejas");
      render();
      const rows = document.querySelectorAll("#pairs-list .pairs-row input[data-k=p1]");
      [...rows].find((el) => !el.value)?.focus();
    });
    $("pairs-list")?.addEventListener("change", async (e) => {
      const payBox = e.target.closest("[data-pay-verified]");
      if (payBox) {
        const id = payBox.dataset.payVerified;
        const verified = payBox.checked;
        try {
          const res = await api.worker("/pairs/payment/verify", { id, verified });
          ctx.payments[id] = {
            ...(ctx.payments[id] || {}),
            hasReceipt: Boolean(res?.hasReceipt ?? ctx.payments[id]?.hasReceipt),
            verified,
          };
          toast(verified ? "Pago verificado" : "Pago sin verificar", "ok");
          render();
        } catch (err) {
          payBox.checked = !verified;
          toast(err?.message || "No se pudo guardar la verificación.", "err");
        }
        return;
      }
      const card = e.target.closest(".pairs-card");
      if (!card) return;
      const pair = ctx.pairs[Number(card.dataset.i)];
      if (!pair) return;
      const k = e.target.dataset.k;
      if (e.target.matches("[data-day], [data-day-hours]")) {
        syncCardDays(card);
        touchDays(card, pair);
        shell.markDirty("parejas");
        return;
      }
      if (k === "tel1" || k === "tel2") {
        ctx.contacts[pair.id] = { ...contact(pair.id), [k]: cleanPhone(e.target.value) };
        e.target.value = ctx.contacts[pair.id][k];
        contactsDirty.add(pair.id);
        const cell = e.target.closest(".pairs-wa-cell");
        if (cell) {
          const who = k === "tel1" ? pair.p1 : pair.p2;
          cell.querySelector(".wa-ico")?.remove();
          const ico = waIconHtml(ctx.contacts[pair.id][k], who);
          if (ico) cell.insertAdjacentHTML("beforeend", ico);
        }
      } else if (k === "mail1local" || k === "mail1domain" || k === "mail2local" || k === "mail2domain") {
        touchContactMail(card, pair);
      } else if (k === "note") {
        pair.note = e.target.value.replace(/\s+/g, " ").trim().slice(0, 500);
      } else if (k === "cat") {
        const prevCat = pair.cat;
        const nextCat = e.target.value.replace(/\s+/g, " ").trim();
        if (prevCat && nextCat && prevCat !== nextCat && pair.p1 && pair.p2) {
          const stats = await askCategoryStats(pair, prevCat, nextCat);
          if (stats === null) {
            e.target.value = prevCat;
            return;
          }
          pair.cat = nextCat;
          if (stats) pair.catStats = stats;
          else delete pair.catStats;
          // Lo jugado en `prevCat` queda en Resultados/Fixture; el ranking pasa a la nueva.
          const temp = pair.temp || season();
          if (movePairCategory(ctx.rows || [], { ...pair, temp }, prevCat)) shell.markDirty("ranking");
          if (stats && setPairStats(ctx.rows || [], `${pair.p1} / ${pair.p2}`, nextCat, temp, stats)) {
            shell.markDirty("ranking");
          }
          onRankingChanged?.();
        } else {
          pair.cat = nextCat;
        }
        shell.markDirty("parejas");
        onPairsChanged?.({ reason: "cat", pair: `${pair.p1 || ""} / ${pair.p2 || ""}`, cat: pair.cat });
        render();
        return;
      } else if (k) {
        pair[k] = e.target.value.replace(/\s+/g, " ").trim();
      }
      shell.markDirty("parejas");
    });
    $("pay-lightbox-close")?.addEventListener("click", () => $("pay-lightbox")?.close());
    $("pay-lightbox")?.addEventListener("click", (e) => {
      if (e.target === $("pay-lightbox")) $("pay-lightbox")?.close();
    });

    $("pairs-list")?.addEventListener("click", async (e) => {
      const view = e.target.closest("[data-pay-view]");
      if (view) {
        await openReceipt(view.dataset.payView);
        return;
      }
      const btn = e.target.closest("[data-pair-del]");
      if (!btn) return;
      const pair = ctx.pairs[Number(btn.dataset.pairDel)];
      if (!pair) return;
      const label = `${pair.p1 || "?"} / ${pair.p2 || "?"}`;
      const ok = await confirmModal({
        title: "Quitar pareja",
        body: `${label} se quita de las inscripciones y queda en Abandonaron. Sigue en el ranking, aunque tenga 0 PJ y 0 pts, con la marca Abandonaron. En esta fecha el partido se desarma y el rival queda pendiente. Ranking, fechas ya jugadas y resultados quedan. Publicá parejas para confirmarlo.`,
        confirmLabel: "Quitar",
        danger: true,
      });
      if (!ok) return;
      // Soft-delete: queda en el archivo para el filtro Abandonaron y en el ranking.
      pair.abandoned = true;
      pair.abandonedAt = new Date().toISOString();
      delete ctx.payments[pair.id];
      api.worker("/pairs/payment/delete", { id: pair.id }).catch(() => {});
      const rankName = pair.p1 && pair.p2 ? `${pair.p1} / ${pair.p2}` : "";
      if (rankName && pair.cat && findPairIndex(ctx.rows || [], rankName, pair.cat, pair.temp || season()) < 0) {
        ctx.rows.push({
          name: rankName,
          cat: pair.cat,
          pts: 0,
          pj: 0,
          dif: 0,
          pos: 99,
          temp: String(pair.temp || season()).toUpperCase(),
        });
        recomputePositions(ctx.rows);
        shell.markDirty("ranking");
        onRankingChanged?.();
      }
      shell.markDirty("parejas");
      onPairsChanged?.({ reason: "delete", pair: label });
      render();
    });

    $("pairs-publish")?.addEventListener("click", async () => {
      const gate = api.usePublishToken();
      if (!gate.ok) {
        toast(gate.message, "err");
        return;
      }
      const incomplete = ctx.pairs.find((p) => !isAbandonedPair(p) && (!p.p1 || !p.p2));
      if (incomplete) {
        setMsg($("pairs-msg"), "Hay una pareja sin los dos integrantes. Completala o quitala.", "err");
        return;
      }
      for (const p of ctx.pairs.filter((row) => !isAbandonedPair(row) && row.p1 && row.p2)) {
        const days = cleanDays(p.days || {});
        p.days = days;
        if (Object.keys(days).length) {
          const dayErr = validateDays(days);
          if (dayErr) {
            setMsg($("pairs-msg"), `${p.p1} / ${p.p2}: ${dayErr}`, "err");
            return;
          }
        }
      }
      const config = readConfig();
      if (ctx.dirty.has("fixture")) {
        const ok = await confirmModal({
          title: "Hay un borrador de Fixture",
          body: "Publicar parejas parte del fixture ya publicado y descarta el borrador de Fixture de este navegador. Si lo querés conservar, publicá Fixture primero.",
          confirmLabel: "Publicar parejas igual",
          danger: true,
        });
        if (!ok) return;
      }
      const before = {
        pairs: ctx.pairs,
        fixture: structuredClone(ctx.fixture || []),
        fixturePublished: structuredClone(ctx.fixturePublished || []),
        fixtureDirty: ctx.dirty.has("fixture"),
        siteData: structuredClone(ctx.siteData || {}),
      };
      setBusy($("pairs-publish"), true, "Publicando…");
      let published = false;
      try {
        const remote = await api.readRemoteJson(PAIRS_PATH, []);
        const fresh = (Array.isArray(remote) ? remote : []).filter((p) => !knownIds.has(p.id) && !deleted.has(p.id));
        const next = [...ctx.pairs, ...fresh].map((p) => ({
          ...p,
          days: cleanDays(p.days || {}),
          note: String(p.note || "").trim().slice(0, 500),
        }));
        const ranking = await api.readRemoteJson(RANK_PATH, []);
        const rankRows = Array.isArray(ranking) ? ranking : [];
        const history = [...(ctx.results || []), ...(ctx.fixture || [])];
        const syncTemps = new Set([systemSeason()]);
        for (const p of next) {
          const code = normalizeSeason(p.temp);
          if (code && code !== systemSeason() && !isAbandonedPair(p) && p.p1 && p.p2) syncTemps.add(code);
        }
        // Cambio de integrante o de categoría (mismo id): la fila conserva pts/PJ/dif.
        const edited = applyPairEdits(rankRows, pairEdits(Array.isArray(remote) ? remote : [], next));
        for (const p of next) delete p.catStats;
        const dropped = [];
        const renamed = edited.filter((e) => e.type === "rename").map((e) => ({ from: e.from, to: e.to, cat: e.cat }));
        const toRanking = [];
        for (const code of syncTemps) {
          const seasonAll = next.filter(
            (p) => normalizeSeason(p.temp) === code && p.p1 && p.p2 && p.cat
          );
          const seasonActive = seasonAll.filter((p) => !isAbandonedPair(p));
          const synced = syncRankingToSeasonPairs(rankRows, seasonAll, code, history);
          dropped.push(...synced.removed);
          renamed.push(...synced.renamed);
          toRanking.push(...(synced.added || []), ...addPairsToRanking(rankRows, seasonActive));
        }
        const rankingChanged = dropped.length > 0 || toRanking.length > 0 || edited.length > 0 || renamed.length > 0;
        const closing = config.open === false;
        const goLive = closing && String(ctx.siteData.seasonPhase || "").toLowerCase() === "soon";
        const files = [
          { path: PAIRS_PATH, content: JSON.stringify(next, null, 2) + "\n" },
          { path: PAIRS_CONFIG_PATH, content: JSON.stringify(config, null, 2) + "\n" },
          ...(rankingChanged ? [{ path: RANK_PATH, content: JSON.stringify(rankRows, null, 2) + "\n" }] : []),
        ];
        if (goLive) {
          const siteRemote = await api.readRemoteJson(SITE_PATH, ctx.siteData);
          const nextSite = { ...siteRemote, ...ctx.siteData, seasonPhase: "live" };
          files.push({ path: SITE_PATH, content: JSON.stringify(nextSite, null, 2) + "\n" });
          Object.assign(ctx.siteData, nextSite);
        }
        // Sync fixture con altas/bajas/categoría antes de publicar (pendientes + rivales).
        // Siempre partimos del fixture YA PUBLICADO en GitHub. Si usáramos el borrador
        // local de este navegador, un "Publicar parejas" desde la PC pisaría el fixture
        // que se armó desde el celu (u otro dispositivo) y lo dejaría sin guardar.
        const hadLocalFixtureDraft = ctx.dirty.has("fixture");
        const [remoteFixture, remotePendingRaw] = await Promise.all([
          api.readRemoteJson(FIXTURE_PATH, []),
          api.readRemoteJson(FIXTURE_PENDING_PATH, []),
        ]);
        const remoteClean = (Array.isArray(remoteFixture) ? remoteFixture : []).filter(
          (m) => m && (m.home || m.away)
        );
        const remoteLive = remoteClean.filter((m) => !isPendingMatch(m));
        const remotePending = [
          ...(Array.isArray(remotePendingRaw) ? remotePendingRaw : []),
          ...remoteClean.filter(isPendingMatch),
        ].filter((m) => m && (m.home || m.away));
        ctx.fixture = [...remoteLive, ...remotePending];
        ctx.fixturePublished = structuredClone(ctx.fixture);
        if (hadLocalFixtureDraft) shell.clearDirty("fixture");

        // Mismo id, otro nombre/integrante: solo reetiqueta el fixture. No desarma partidos.
        const remotePairs = Array.isArray(remote) ? remote : [];
        const relabeled = relabelPairsInMatches(ctx.fixture, remotePairs, next);
        ctx.fixture = relabeled.matches;
        const renamedPairs = relabeled.renamed || [];

        ctx.pairs = next;
        const fxSync = onPairsChanged?.({ reason: "publish", toastResult: false }) || null;
        // Republicar fixture si hubo alta/baja/cat O si solo se actualizaron nombres.
        const fixtureNeedsPublish = Boolean(fxSync?.changed) || renamedPairs.length > 0;
        if (fixtureNeedsPublish) {
          const adminFixture = (ctx.fixture || []).map((m) => ({ ...m }));
          const draftLive = adminFixture.filter((m) => !isPendingMatch(m));
          const draftPending = adminFixture.filter((m) => isPendingMatch(m));
          files.push(
            { path: FIXTURE_PATH, content: JSON.stringify(draftLive, null, 2) + "\n" },
            { path: FIXTURE_PENDING_PATH, content: JSON.stringify(draftPending, null, 2) + "\n" }
          );
        }
        await api.publishFiles(
          files,
          closing
            ? goLive
              ? "Cierra la inscripción de parejas y pone la temporada en juego."
              : "Cierra la inscripción de parejas."
            : fixtureNeedsPublish
              ? "Actualiza parejas y alinea fixture/pendientes."
              : "Actualiza parejas inscriptas desde el admin."
        );
        published = true;
        // El admin a veces tiene ranking viejo del build; alineamos al JSON remoto publicado.
        ctx.rows = rankRows.filter((r) => r && !HIDDEN_CATS.has(r.cat));
        if (rankingChanged) onRankingChanged?.();
        ctx.pairsConfig = config;
        knownIds = new Set(next.map((p) => p.id));
        deleted.clear();
        if (contactsDirty.size) {
          await api.worker("/pairs/contacts", {
            contacts: Object.fromEntries([...contactsDirty].map((id) => [id, ctx.contacts[id] || null])),
          });
          contactsDirty.clear();
        }
        if (fresh.length) await loadContacts().catch(() => {});
        shell.clearDirty("parejas");
        shell.clearDirty("ranking");
        if (fixtureNeedsPublish) {
          ctx.fixturePublished = structuredClone(ctx.fixture || []);
          shell.clearDirty("fixture");
        }
        if (goLive) shell.clearDirty("temporadas");
        render();
        const extra = fresh.length
          ? ` Se ${fresh.length === 1 ? "sumó 1 pareja que se inscribió" : `sumaron ${fresh.length} parejas que se inscribieron`} mientras editabas.`
          : "";
        const ranked = toRanking.length
          ? ` ${toRanking.length === 1 ? "1 pareja nueva quedó" : `${toRanking.length} parejas nuevas quedaron`} en el ranking con 0 puntos.`
          : "";
        const unranked = dropped.length
          ? ` Se ${dropped.length === 1 ? "quitó 1 pareja" : `quitaron ${dropped.length} parejas`} del ranking.`
          : "";
        const renamedNote = renamed.length
          ? ` Se actualiz${renamed.length === 1 ? "ó 1 nombre" : `aron ${renamed.length} nombres`} en el ranking.`
          : "";
        const liveNote = goLive ? " La temporada pasó a En juego." : "";
        const fxNote = renamedPairs.length && !fxSync?.changed
          ? ` Se actualiz${renamedPairs.length === 1 ? "ó 1 nombre" : `aron ${renamedPairs.length} nombres`} en el fixture.`
          : fixtureNeedsPublish
            ? " Fixture/pendientes alineados."
            : "";
        const draftNote = hadLocalFixtureDraft
          ? " El borrador de Fixture de este navegador se descartó; quedó el fixture publicado."
          : "";
        setMsg(
          $("pairs-msg"),
          "Parejas publicadas." + extra + ranked + unranked + renamedNote + liveNote + fxNote + draftNote,
          "ok"
        );
        toast(goLive ? "Inscripción cerrada · En juego" : "Parejas publicadas", "ok");
      } catch (err) {
        if (!published) {
          ctx.pairs = before.pairs;
          ctx.fixture = before.fixture;
          ctx.fixturePublished = before.fixturePublished;
          ctx.siteData = before.siteData;
          if (before.fixtureDirty) shell.markDirty("fixture");
        }
        const m = api.publishError(err);
        setMsg($("pairs-msg"), m, "err");
        toast(m, "err");
      } finally {
        setBusy($("pairs-publish"), false);
      }
    });
  }

  function adoptRemote(pairs, config) {
    if (ctx.dirty.has("parejas")) return false;
    const nextPairs = Array.isArray(pairs) ? pairs : [];
    const nextConfig = { open: true, deadline: "", ...(config || {}) };
    if (JSON.stringify(ctx.pairs) === JSON.stringify(nextPairs) && JSON.stringify(ctx.pairsConfig) === JSON.stringify(nextConfig)) {
      return false;
    }
    ctx.pairs = structuredClone(nextPairs);
    ctx.pairsConfig = structuredClone(nextConfig);
    knownIds = new Set(ctx.pairs.map((p) => p.id));
    deleted.clear();
    contactsDirty.clear();
    loaded = true;
    return true;
  }

  return { bind, render: () => (fillConfig(), render()), reload, adoptRemote };
}
