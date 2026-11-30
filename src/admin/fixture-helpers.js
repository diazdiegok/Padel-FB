/** Helpers del Fixture que no dependen del estado de la pantalla. */
import { groupRecoverRows } from "../lib/fixturer.js";
import { findCourtConflicts } from "../lib/slots.js";
import { $, escAttr } from "./ui.js";

/** Una tarjeta por pareja. Si debe dos fechas, el nombre lleva (2) y no se repite. */
export function groupedRecover(rows) {
  return groupRecoverRows(rows);
}

export function gridPillSet(label, items, current, attr, total) {
  const allLabel = attr === "cat" ? "Todas" : "Todos";
  return `<div class="res-filter">
    <span>${label}</span>
    <div class="pills">
      <button class="pill${current === "" ? " on" : ""}" type="button" data-fx-grid-${attr}="">${allLabel} <small>${total}</small></button>
      ${items
        .map(
          (item) =>
            `<button class="pill${current === item.value ? " on" : ""}" type="button" data-fx-grid-${attr}="${escAttr(item.value)}">${escAttr(item.label || item.value)} <small>${item.n}</small></button>`
        )
        .join("")}
    </div>
  </div>`;
}

export function needsCourt(m) {
  return !String(m?.venue || "").trim() || !String(m?.court || "").trim();
}

export function availHint(days) {
  if (!days || typeof days !== "object") return "";
  return Object.entries(days)
    .map(([d, h]) => `${d} ${h}`)
    .join(" · ");
}

export function courtOptionText(option) {
  const court = String(option.court || "").trim();
  const courtTxt = /^cancha\b/i.test(court) ? court : court ? `Cancha ${court}` : "";
  const near = option?.near && option.nearLabel ? option.nearLabel : "";
  return [option.day, option.time, option.venue, courtTxt, near].filter(Boolean).join(" · ");
}

export function renderWarnings(games) {
  const box = $("fx-warnings");
  if (!box) return { rematch: new Set(), conflict: new Set() };
  const weekMatches = games.map(({ m }) => m);
  const conflicts = findCourtConflicts(weekMatches);
  const conflictIdx = new Set();
  for (const g of conflicts) {
    for (const m of g.matches) {
      const hit = games.find((row) => row.m === m);
      if (hit) conflictIdx.add(hit.i);
    }
  }
  const parts = [];
  if (conflicts.length) {
    parts.push(`<h3>Cancha doble · ${conflicts.length} horario${conflicts.length === 1 ? "" : "s"}</h3>
      <p class="admin-help">Hay más de un partido en la misma cancha, día y horario. Cambiá complejo/cancha o horario antes de publicar.</p>
      <ul>${conflicts
        .map((g) => {
          const pairs = g.matches
            .map((m) => `<strong>${escAttr(m.home)}</strong> vs <strong>${escAttr(m.away)}</strong>`)
            .join(" · ");
          return `<li><span>${escAttr(g.day)} ${escAttr(g.time)} · ${escAttr(g.venue)} · ${escAttr(g.court)}</span> — ${pairs}</li>`;
        })
        .join("")}</ul>`);
  }
  box.hidden = !parts.length;
  box.innerHTML = parts.join("");
  return { rematch: new Set(), conflict: conflictIdx };
}

export function readVenuePlanFromDom() {
  const list = $("fx-advanced-list");
  if (!list) return [];
  return [...list.querySelectorAll("[data-fx-venue]")].map((row) => {
    const venue = row.dataset.fxVenue || "";
    const count = Number(row.querySelector("[data-fx-count]")?.value || 0);
    const days = [...row.querySelectorAll("[data-fx-day]:checked")].map((el) => el.value);
    return { venue, count, days };
  });
}

export function effectiveChosen(plan, summary) {
  const byVenue = new Map(summary.map((s) => [s.venue, s]));
  let chosen = 0;
  for (const p of plan) {
    const row = byVenue.get(p.venue);
    if (!row) continue;
    const days = new Set(p.days || []);
    const availOnDays = row.days.filter((d) => days.has(d.day)).reduce((n, d) => n + d.count, 0);
    chosen += Math.max(0, Math.min(Number(p.count) || 0, availOnDays || row.total));
  }
  return chosen;
}

/** Suma de «Partidos a usar» ≤ need; cada complejo ≤ capacidad del Sheet. Orden = orden del summary. */
export function clampCountsToNeed(counts, venues, need) {
  const out = {};
  let left = Math.max(0, Number(need) || 0);
  for (const row of venues) {
    const sheetCap = Math.max(0, Number(row.total) || 0);
    const want = Math.max(0, Number(counts[row.venue]) || 0);
    const next = Math.min(want, sheetCap, left);
    out[row.venue] = next;
    left -= next;
  }
  return out;
}

export function rawVenueCounts(list) {
  const raw = {};
  for (const card of list.querySelectorAll("[data-fx-venue]")) {
    const venue = card.dataset.fxVenue || "";
    raw[venue] = Math.max(0, Math.floor(Number(card.querySelector("[data-fx-count]")?.value || 0)));
  }
  return raw;
}

export function venueCountCap(venue, summary, need, counts) {
  const row = summary.find((s) => s.venue === venue);
  if (!row) return 0;
  const sumOthers = summary
    .filter((s) => s.venue !== venue)
    .reduce((n, s) => n + Math.max(0, Number(counts[s.venue]) || 0), 0);
  return Math.max(0, Math.min(Number(row.total) || 0, Math.max(0, need) - sumOthers));
}

export function selectField(k, value, options, { allowEmpty = false, emptyLabel = "—" } = {}) {
  const opts = [...options];
  if (value && !opts.some((o) => String(o) === String(value))) opts.unshift(value);
  return `<select data-k="${k}" aria-label="${escAttr(k)}">
    ${allowEmpty ? `<option value="">${escAttr(emptyLabel)}</option>` : ""}
    ${opts.map((o) => `<option value="${escAttr(o)}"${String(o) === String(value) ? " selected" : ""}>${escAttr(o)}</option>`).join("")}
  </select>`;
}

export function setBuildProgress(pct, label) {
  const wrap = $("fx-build-progress");
  const fill = $("fx-build-progress-fill");
  const pctEl = $("fx-build-progress-pct");
  const labelEl = $("fx-build-progress-label");
  const bar = wrap?.querySelector(".fx-build-progress-bar");
  if (!wrap) return;
  const n = Math.max(0, Math.min(100, Math.round(Number(pct) || 0)));
  wrap.hidden = false;
  if (fill) fill.style.width = `${n}%`;
  if (pctEl) pctEl.textContent = `${n}%`;
  if (labelEl && label) labelEl.textContent = label;
  if (bar) bar.setAttribute("aria-valuenow", String(n));
}

export function clearBuildProgress() {
  const wrap = $("fx-build-progress");
  const fill = $("fx-build-progress-fill");
  const pctEl = $("fx-build-progress-pct");
  const labelEl = $("fx-build-progress-label");
  const bar = wrap?.querySelector(".fx-build-progress-bar");
  if (!wrap) return;
  wrap.hidden = true;
  if (fill) fill.style.width = "0%";
  if (pctEl) pctEl.textContent = "0%";
  if (labelEl) labelEl.textContent = "Armando fixture…";
  if (bar) bar.setAttribute("aria-valuenow", "0");
}

export async function tickBuildProgress(pct, label) {
  setBuildProgress(pct, label);
  // 16ms: alcanza a pintar la barra; setTimeout(0) a veces no refresca y parece trabado.
  await new Promise((r) => setTimeout(r, 16));
}
