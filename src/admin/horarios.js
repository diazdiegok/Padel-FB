import { DAYS } from "../lib/disponibilidad.js";
import { nextScheduleWeek } from "../lib/horarios.js";
import { weekNumber } from "../lib/liga.js";
import { $, escAttr as esc, setMsg, toast } from "./ui.js";

function dayLine(days) {
  return DAYS.filter((d) => days?.[d])
    .map((d) => `${d} ${days[d]}`)
    .join(" · ");
}

export function createHorarios(ctx, api) {
  let rows = [];
  let week = "";
  let term = "";
  let onlyChanged = false;

  function publishedWeek() {
    return nextScheduleWeek(
      [...(ctx.fixturePublished || []), ...(ctx.results || [])],
      ctx.siteData?.currentSeason || ""
    );
  }

  function paintNav() {
    const label = week || publishedWeek();
    const nav = document.querySelector('[data-nav="horarios"]');
    if (nav) nav.textContent = label ? `Modificación horarios · ${label}` : "Modificación horarios";
    if (ctx.currentSection === "horarios") {
      const title = $("admin-page-title");
      if (title && week) title.textContent = `Modificación horarios · ${week}`;
    }
  }

  async function load() {
    const data = await api.worker("/horarios");
    week = String(data.week || "");
    rows = Array.isArray(data.pairs) ? data.pairs : [];
    const map = {};
    for (const row of rows) {
      if (row?.id && row.changes && Object.keys(row.changes).length) map[row.id] = row.changes;
    }
    ctx.scheduleChanges = map;
    ctx.scheduleWeek = week;
    paintNav();
    render();
  }

  ctx.loadSchedule = async () => {
    try {
      await load();
    } catch {
      ctx.scheduleChanges = ctx.scheduleChanges || {};
    }
  };

  function visible() {
    const q = term.trim().toLowerCase();
    return rows.filter((row) => {
      const changed = Object.keys(row.changes || {}).length > 0;
      if (onlyChanged && !changed) return false;
      if (!q) return true;
      return `${row.p1} ${row.p2} ${row.cat} ${row.code}`.toLowerCase().includes(q);
    });
  }

  function render() {
    const list = $("hz-list");
    if (!list) return;
    const head = $("hz-week");
    if (head) head.textContent = week || "—";
    const changedN = rows.filter((r) => Object.keys(r.changes || {}).length).length;
    const count = $("hz-count");
    if (count) count.textContent = `${rows.length} parejas · ${changedN} cambiaron`;
    const shown = visible();
    if (!shown.length) {
      list.innerHTML = `<p class="admin-help">No hay parejas para mostrar.</p>`;
      return;
    }
    list.innerHTML = shown
      .map((row) => {
        const changes = Object.entries(row.changes || {}).sort((a, b) => weekNumber(b[0]) - weekNumber(a[0]));
        const mods = changes.length
          ? `<ul class="hz-changes">${changes
              .map(([w, days]) => `<li><strong>${esc(w)}.</strong> ${esc(dayLine(days))}</li>`)
              .join("")}</ul>`
          : "";
        return `<article class="hz-card">
          <div class="hz-top">
            <div>
              <p class="hz-cat">${esc(row.cat || "")}</p>
              <h3>${esc(row.p1)} / ${esc(row.p2)}</h3>
            </div>
            <div class="hz-key">
              <code>${esc(row.code || "")}</code>
              <button class="btn btn-ghost" type="button" data-hz-copy="${esc(row.code || "")}">Copiar clave</button>
            </div>
          </div>
          ${mods}
        </article>`;
      })
      .join("");
  }

  async function reload() {
    try {
      await load();
      setMsg($("hz-msg"), "", "");
    } catch (err) {
      setMsg($("hz-msg"), err.message || "No pude leer las claves.", "err");
    }
  }

  function bind() {
    if (!week) week = publishedWeek();
    paintNav();
    const head = $("hz-week");
    if (head && week) head.textContent = week;
    $("hz-search")?.addEventListener("input", (e) => {
      term = e.target.value || "";
      render();
    });
    $("hz-only")?.addEventListener("change", (e) => {
      onlyChanged = !!e.target.checked;
      render();
    });
    $("hz-reload")?.addEventListener("click", async () => {
      await reload();
      if (!$("hz-msg")?.textContent) toast("Claves y horarios actualizados", "ok");
    });
    $("hz-list")?.addEventListener("click", async (e) => {
      const btn = e.target.closest("[data-hz-copy]");
      if (!btn) return;
      const code = btn.dataset.hzCopy || "";
      try {
        await navigator.clipboard.writeText(code);
        toast("Clave copiada", "ok");
      } catch {
        toast("No se pudo copiar. La clave está en la tarjeta.", "err");
      }
    });
  }

  return { bind, reload, paintNav };
}
