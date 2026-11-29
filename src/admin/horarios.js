import { DAYS, validateDays } from "../lib/disponibilidad.js";
import { daysEqual, effectiveDays } from "../lib/horarios.js";
import { weekNumber } from "../lib/liga.js";
import { $, escAttr as esc, setMsg, toast } from "./ui.js";

const pad = (n) => String(n).padStart(2, "0");
const HOURS = [];
for (let m = 8 * 60; m <= 24 * 60; m += 30) HOURS.push(`${pad(Math.floor(m / 60) % 24)}:${pad(m % 60)}`);
const FROM_HOURS = HOURS.slice(0, -3);
const TO_HOURS = HOURS.slice(3);

function dayLine(days) {
  const line = DAYS.filter((d) => days?.[d])
    .map((d) => `${d} ${days[d]}`)
    .join(" · ");
  return line || "Sin días cargados";
}

function hoursSelect(kind, day, value) {
  const [from = "", to = ""] = String(value || "")
    .split(/\s*-\s*/)
    .map((s) => s.trim());
  const current = kind === "from" ? from : to;
  const options = kind === "from" ? FROM_HOURS : TO_HOURS;
  return `<select data-${kind}="${esc(day)}" aria-label="${esc(day)} ${kind === "from" ? "desde" : "hasta"}">
    <option value="">${kind === "from" ? "Desde" : "Hasta"}</option>
    ${options.map((h) => `<option value="${esc(h)}"${h === current ? " selected" : ""}>${esc(h)}</option>`).join("")}
  </select>`;
}

function editorHtml(days) {
  return `<div class="day-list pairs-day-list">
    ${DAYS.map((day) => {
      const on = Boolean(days?.[day]);
      return `<div class="day-row">
        <label class="day-check">
          <input type="checkbox" data-day="${esc(day)}"${on ? " checked" : ""} />
          <span>${esc(day)}</span>
        </label>
        <span class="day-hours">
          ${hoursSelect("from", day, days?.[day] || "")}
          ${hoursSelect("to", day, days?.[day] || "")}
        </span>
      </div>`;
    }).join("")}
  </div>`;
}

function syncEditor(root) {
  root.querySelectorAll("[data-day]").forEach((box) => {
    const day = box.dataset.day;
    const on = box.checked;
    root.querySelectorAll(`[data-from="${CSS.escape(day)}"], [data-to="${CSS.escape(day)}"]`).forEach((sel) => {
      sel.disabled = !on;
      if (!on) sel.value = "";
    });
  });
}

function readDays(root) {
  const days = {};
  for (const day of DAYS) {
    const box = root.querySelector(`[data-day="${CSS.escape(day)}"]`);
    if (!box?.checked) continue;
    const from = root.querySelector(`[data-from="${CSS.escape(day)}"]`)?.value || "";
    const to = root.querySelector(`[data-to="${CSS.escape(day)}"]`)?.value || "";
    days[day] = from && to ? `${from} - ${to}` : "";
  }
  return days;
}

export function createHorarios(ctx, api) {
  let rows = [];
  let week = "";
  let selected = "";
  let term = "";
  let onlyChanged = false;
  let openId = "";

  function paintNav() {
    const nav = document.querySelector('[data-nav="horarios"]');
    if (nav) nav.textContent = "Modificación horarios";
  }

  function weekList() {
    const set = new Set();
    if (week) set.add(week);
    for (const row of rows) {
      for (const name of Object.keys(row.changes || {})) {
        if (weekNumber(name)) set.add(name);
      }
    }
    return [...set].sort((a, b) => weekNumber(b) - weekNumber(a));
  }

  function changedOn(row, name) {
    return Boolean(row?.changes && row.changes[name]);
  }

  async function load() {
    const data = await api.worker("/horarios");
    week = String(data.week || "");
    rows = Array.isArray(data.pairs) ? data.pairs : [];
    const names = weekList();
    if (!selected || !names.includes(selected)) selected = week || names[0] || "";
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
    return rows
      .filter((row) => {
        if (onlyChanged && !changedOn(row, selected)) return false;
        if (!q) return true;
        return `${row.p1} ${row.p2} ${row.cat} ${row.code}`.toLowerCase().includes(q);
      })
      .sort((a, b) => Number(changedOn(b, selected)) - Number(changedOn(a, selected)));
  }

  function renderWeeks() {
    const box = $("hz-weeks");
    if (!box) return;
    const names = weekList();
    box.innerHTML = names
      .map((name) => {
        const n = rows.filter((row) => changedOn(row, name)).length;
        const label = name === week ? `${name} · próxima` : name;
        return `<button class="pill${name === selected ? " on" : ""}" type="button" data-hz-week="${esc(name)}">${esc(label)} <small>${n}</small></button>`;
      })
      .join("");
  }

  function render() {
    renderWeeks();
    const list = $("hz-list");
    if (!list) return;
    const changedN = rows.filter((row) => changedOn(row, selected)).length;
    const count = $("hz-count");
    if (count) {
      count.textContent = selected
        ? `${changedN} cambiaron ${selected}`
        : `${rows.length} parejas`;
    }
    const focus = $("hz-focus");
    if (focus && selected) {
      const next = selected === week ? " Es la próxima fecha, la que se puede modificar ahora." : "";
      const nLabel = changedN === 1 ? "1 pareja cambió" : `${changedN} parejas cambiaron`;
      focus.textContent = `Viendo ${selected}.${next} ${nLabel} el horario de ${selected}. Si no aparece en verde, esa fecha sigue con la inscripción.`;
    }
    const shown = visible();
    if (!shown.length) {
      list.innerHTML = `<p class="admin-help">${
        onlyChanged && selected ? `Nadie cambió el horario de ${esc(selected)}.` : "No hay parejas para mostrar."
      }</p>`;
      return;
    }
    list.innerHTML = shown
      .map((row) => {
        const base = row.baseDays || {};
        const used = effectiveDays(base, row.changes, selected);
        const changed = changedOn(row, selected);
        const others = Object.entries(row.changes || {})
          .filter(([name]) => name !== selected)
          .sort((a, b) => weekNumber(b[0]) - weekNumber(a[0]));
        const history = others.length
          ? `<div class="hz-block">
              <p class="hz-label">Otras fechas</p>
              <ul class="hz-history">${others
                .map(([name, days]) => `<li><strong>${esc(name)}.</strong> ${esc(dayLine(days))}</li>`)
                .join("")}</ul>
            </div>`
          : "";
        const editing = openId === row.id;
        const editor = editing
          ? `<div class="hz-edit" data-hz-editor="${esc(row.id)}">
              <p class="admin-help">Si lo dejás igual a la inscripción y guardás, ${esc(selected)} no queda como modificación.</p>
              ${editorHtml(used)}
              <div class="hz-actions">
                <button class="btn btn-lime" type="button" data-hz-save="${esc(row.id)}">Guardar ${esc(selected)}</button>
                ${changed ? `<button class="btn btn-ghost" type="button" data-hz-revert="${esc(row.id)}">Volver a la inscripción</button>` : ""}
                <button class="btn btn-ghost" type="button" data-hz-cancel>Cancelar</button>
              </div>
            </div>`
          : `<div class="hz-actions">
              <button class="btn btn-ghost" type="button" data-hz-edit="${esc(row.id)}">${changed ? "Modificar" : "Cargar otro horario"} ${esc(selected)}</button>
            </div>`;
        return `<article class="hz-card" data-hz-id="${esc(row.id)}">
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
          <div class="hz-block">
            <p class="hz-label">Inscripción</p>
            <p class="hz-line">${esc(dayLine(base))}</p>
          </div>
          <div class="hz-block">
            <p class="hz-label">${changed ? `Cambió ${esc(selected)}` : `${esc(selected || "Fecha")} · sin cambio`}</p>
            <p class="hz-line${changed ? " changed" : ""}">${esc(dayLine(used))}${changed ? "" : " · igual a la inscripción"}</p>
          </div>
          ${history}
          ${editor}
        </article>`;
      })
      .join("");
    list.querySelectorAll("[data-hz-editor]").forEach(syncEditor);
  }

  async function reload() {
    try {
      await load();
      setMsg($("hz-msg"), "", "");
    } catch (err) {
      setMsg($("hz-msg"), err.message || "No pude leer los horarios.", "err");
    }
  }

  async function save(id, days, { revert = false } = {}) {
    const row = rows.find((item) => item.id === id);
    if (!row || !selected) return;
    if (!revert) {
      const err = validateDays(days);
      if (err) {
        setMsg($("hz-msg"), err, "err");
        return;
      }
    }
    const same = revert || daysEqual(row.baseDays, days);
    setMsg($("hz-msg"), "Guardando…", "");
    await api.worker("/horarios", { id, week: selected, days: same ? row.baseDays || {} : days });
    openId = "";
    await load();
    setMsg($("hz-msg"), "", "");
    toast(same ? `${selected} volvió a la inscripción` : `Horario de ${selected} guardado`, "ok");
  }

  function bind() {
    paintNav();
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
      if (!$("hz-msg")?.textContent) toast("Horarios actualizados", "ok");
    });
    $("hz-weeks")?.addEventListener("click", (e) => {
      const btn = e.target.closest("[data-hz-week]");
      if (!btn) return;
      selected = btn.dataset.hzWeek || selected;
      openId = "";
      render();
    });
    $("hz-list")?.addEventListener("change", (e) => {
      const box = e.target.closest("[data-day]");
      const editor = e.target.closest("[data-hz-editor]");
      if (!box || !editor) return;
      syncEditor(editor);
    });
    $("hz-list")?.addEventListener("click", async (e) => {
      const copy = e.target.closest("[data-hz-copy]");
      if (copy) {
        const code = copy.dataset.hzCopy || "";
        try {
          await navigator.clipboard.writeText(code);
          toast("Clave copiada", "ok");
        } catch {
          toast("No se pudo copiar. La clave está en la tarjeta.", "err");
        }
        return;
      }
      const edit = e.target.closest("[data-hz-edit]");
      if (edit) {
        openId = edit.dataset.hzEdit || "";
        render();
        return;
      }
      if (e.target.closest("[data-hz-cancel]")) {
        openId = "";
        setMsg($("hz-msg"), "", "");
        render();
        return;
      }
      const revert = e.target.closest("[data-hz-revert]");
      if (revert) {
        const row = rows.find((item) => item.id === revert.dataset.hzRevert);
        if (!row) return;
        try {
          await save(row.id, row.baseDays || {}, { revert: true });
        } catch (err) {
          setMsg($("hz-msg"), err.message || "No pude guardar el horario.", "err");
        }
        return;
      }
      const saveBtn = e.target.closest("[data-hz-save]");
      if (!saveBtn) return;
      const editor = saveBtn.closest("[data-hz-editor]");
      if (!editor) return;
      try {
        await save(saveBtn.dataset.hzSave || "", readDays(editor));
      } catch (err) {
        setMsg($("hz-msg"), err.message || "No pude guardar el horario.", "err");
      }
    });
  }

  return { bind, reload, paintNav };
}
