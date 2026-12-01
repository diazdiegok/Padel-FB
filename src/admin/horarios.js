import { SITE_PATH } from "./constants.js";
import { DAYS, isAbandonedPair, validateDays } from "../lib/disponibilidad.js";
import { daysEqual, effectiveDays, isNoPlay } from "../lib/horarios.js";
import { listSeasons, normalizeSeason, seasonLabel, weekNumber } from "../lib/liga.js";
import { $, confirmModal, escAttr as esc, setBusy, setMsg, toast } from "./ui.js";

const pad = (n) => String(n).padStart(2, "0");
const HOURS = [];
for (let m = 8 * 60; m <= 24 * 60; m += 30) HOURS.push(`${pad(Math.floor(m / 60) % 24)}:${pad(m % 60)}`);
const FROM_HOURS = HOURS.slice(0, -3);
const TO_HOURS = HOURS.slice(3);

function dayLine(days) {
  if (isNoPlay(days)) return "No pueden jugar esta fecha";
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
  let scheduleOpen = false;
  let closedNote = "";
  let seasonLabelText = "";
  let painting = false;
  let selected = "usuarios";
  let term = "";
  let openId = "";
  let viewTemp = "";
  let archiveView = false;

  function temps() {
    const extra = (ctx.pairs || []).map((p) => p.temp);
    return listSeasons(ctx.siteData, extra).slice().reverse();
  }

  function activeCount(temp) {
    const seasonCode = normalizeSeason(temp);
    return (ctx.pairs || []).filter(
      (p) => normalizeSeason(p.temp) === seasonCode && !isAbandonedPair(p) && p.p1 && p.p2
    ).length;
  }

  function isArchiveTemp(temp) {
    return normalizeSeason(temp) !== normalizeSeason(ctx.siteData.currentSeason);
  }

  function rememberLive(data) {
    if (!data || data.archive) return;
    const map = {};
    for (const row of data.pairs || []) {
      if (row?.id && row.changes && Object.keys(row.changes).length) map[row.id] = row.changes;
    }
    ctx.scheduleChanges = map;
    ctx.scheduleWeek = data.open ? String(data.week || "") : "";
  }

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
    return [...set].sort((a, b) => weekNumber(a) - weekNumber(b));
  }

  function editWeek() {
    return selected === "usuarios" ? week : selected;
  }

  function changedOn(row, name) {
    return Boolean(row?.changes && row.changes[name]);
  }

  async function load() {
    if (!viewTemp) {
      render();
      return;
    }
    const archive = isArchiveTemp(viewTemp);
    const data = await api.worker(archive ? `/horarios?temp=${encodeURIComponent(viewTemp)}` : "/horarios");
    archiveView = Boolean(data.archive);
    scheduleOpen = Boolean(data.open);
    closedNote = scheduleOpen ? "" : String(data.message || "");
    seasonLabelText = String(data.label || seasonLabel(viewTemp));
    week = scheduleOpen ? String(data.week || "") : "";
    rows = Array.isArray(data.pairs) ? data.pairs : [];
    if (!archiveView) rememberLive(data);
    const names = ["usuarios", ...weekList()];
    if (!names.includes(selected)) selected = "usuarios";
    paintNav();
    render();
  }

  ctx.loadSchedule = async () => {
    try {
      const data = await api.worker("/horarios");
      rememberLive(data);
      if (viewTemp && !isArchiveTemp(viewTemp)) await load();
    } catch {
      ctx.scheduleChanges = ctx.scheduleChanges || {};
    }
  };

  function visible() {
    const q = term.trim().toLowerCase();
    return rows.filter((row) => {
      if (selected !== "usuarios" && !changedOn(row, selected) && row.id !== openId) return false;
      if (!q) return true;
      return `${row.p1} ${row.p2} ${row.cat} ${row.code}`.toLowerCase().includes(q);
    });
  }

  function renderWeeks() {
    const box = $("hz-weeks");
    if (!box) return;
    const users = `<button class="pill${selected === "usuarios" ? " on" : ""}" type="button" data-hz-week="usuarios">Usuarios</button>`;
    const fechas = weekList()
      .map((name) => {
        const n = rows.filter((row) => changedOn(row, name)).length;
        return `<button class="pill${name === selected ? " on" : ""}" type="button" data-hz-week="${esc(name)}">${esc(name)} (${n})</button>`;
      })
      .join("");
    box.innerHTML = users + fechas;
  }

  function renderHub() {
    const root = $("hz-boxes");
    const detail = $("hz-detail");
    if (detail) detail.hidden = true;
    const tlist = temps();
    const current = normalizeSeason(ctx.siteData.currentSeason);
    if (!root) return;
    root.className = "res-boxes hub-like";
    root.innerHTML = tlist
      .map((temp) => {
        const n = activeCount(temp);
        const live = temp === current;
        const line = n ? `${n} pareja${n === 1 ? "" : "s"}` : "Sin parejas inscriptas";
        return `<button class="res-box hub-season" type="button" data-hz-open="${esc(temp)}">
          <span class="kicker">Temporada${live ? " · En juego" : ""}</span>
          <strong>${esc(seasonLabel(temp))}</strong>
          <p>${esc(line)}</p>
        </button>`;
      })
      .join("");
  }

  function renderAdd(onUsers, target) {
    const add = $("hz-add");
    if (!add) return;
    const show = !onUsers && scheduleOpen && !archiveView && Boolean(target);
    add.hidden = !show;
    if (!show) {
      add.innerHTML = "";
      return;
    }
    const free = rows
      .filter((row) => !changedOn(row, target) && row.id !== openId)
      .sort((a, b) => `${a.p1} ${a.p2}`.localeCompare(`${b.p1} ${b.p2}`, "es"));
    add.innerHTML =
      `<option value="">+ Agregar pareja a ${esc(target)} (avisó por WhatsApp)…</option>` +
      free
        .map((row) => `<option value="${esc(row.id)}">${esc(row.p1)} / ${esc(row.p2)} · ${esc(row.cat || "")}</option>`)
        .join("");
    add.value = "";
  }

  function render() {
    const tlist = temps();
    if (viewTemp && !tlist.includes(viewTemp)) viewTemp = "";
    if (!viewTemp) {
      renderHub();
      return;
    }
    const root = $("hz-boxes");
    const detail = $("hz-detail");
    if (detail) detail.hidden = false;
    const current = normalizeSeason(ctx.siteData.currentSeason);
    const live = viewTemp === current;
    const n = activeCount(viewTemp);
    if (root) {
      root.className = "res-boxes stack";
      root.innerHTML = `<article class="season-box open">
        <div class="season-box-head">
          <button class="season-back" type="button" data-hz-back>← Temporadas</button>
          <span class="kicker">Temporada${live ? " · En juego" : ""}</span>
          <strong>${esc(seasonLabel(viewTemp))}</strong>
          <p>${n} pareja${n === 1 ? "" : "s"}${archiveView ? " · archivo" : ""}</p>
        </div>
      </article>`;
    }
    const list = $("hz-list");
    const seasonTag = $("hz-season");
    const tools = document.querySelector(".hz-tools");
    const weeks = $("hz-weeks");
    const openLabel = $("hz-open-label");
    if (openLabel) openLabel.hidden = archiveView;
    if (seasonTag) seasonTag.hidden = true;
    const openBox = $("hz-open");
    if (openBox) {
      painting = true;
      openBox.checked = scheduleOpen;
      painting = false;
    }
    if (!scheduleOpen && !archiveView) {
      if (weeks) weeks.innerHTML = "";
      if (tools) tools.hidden = true;
      const count = $("hz-count");
      if (count) count.textContent = "";
      const focus = $("hz-focus");
      if (focus) {
        focus.textContent = closedNote || "No hay temporada en juego. Cuando la marques En juego y publiques, acá vuelven las claves y los cambios.";
      }
      if (list) list.innerHTML = "";
      paintNav();
      return;
    }
    if (tools) tools.hidden = false;
    renderWeeks();
    if (!list) return;
    const onUsers = selected === "usuarios";
    const target = editWeek();
    renderAdd(onUsers, target);
    const changedN = rows.filter((row) => changedOn(row, target)).length;
    const count = $("hz-count");
    if (count) count.textContent = onUsers ? `${rows.length} parejas` : "";
    const focus = $("hz-focus");
    if (focus) {
      focus.textContent = archiveView
        ? onUsers
          ? "Claves de esta temporada. La modificación abierta es la de la temporada en juego."
          : changedN
            ? `Parejas que cambiaron el horario de ${selected}.`
            : `Nadie cambió el horario de ${selected}.`
        : onUsers
          ? "Clave de cada pareja. Se la pasás por WhatsApp."
          : changedN
            ? `Parejas que cambiaron el horario de ${selected}.`
            : `Nadie cambió el horario de ${selected}. Si una pareja te avisó por WhatsApp, agregala con el selector.`;
    }
    const shown = visible();
    if (!shown.length) {
      list.innerHTML = `<p class="admin-help">${
        onUsers ? "No hay parejas para mostrar." : `Nadie cambió el horario de ${esc(selected)}.`
      }</p>`;
      return;
    }
    list.innerHTML = shown
      .map((row) => {
        const base = row.baseDays || {};
        const changed = changedOn(row, target);
        const used = onUsers ? base : row.changes?.[selected] || base;
        const editing = !onUsers && openId === row.id;
        const editor = editing
          ? `<div class="hz-edit" data-hz-editor="${esc(row.id)}">
              <p class="admin-help">Si lo dejás igual a la inscripción y guardás, ${esc(target)} no queda como modificación.</p>
              <label class="day-check hz-noplay">
                <input type="checkbox" data-hz-noplay${isNoPlay(row.changes?.[target]) ? " checked" : ""} />
                <span>No pueden jugar ${esc(target)}</span>
              </label>
              ${editorHtml(isNoPlay(row.changes?.[target]) ? base : effectiveDays(base, row.changes, target))}
              <div class="hz-actions">
                <button class="btn btn-lime" type="button" data-hz-save="${esc(row.id)}">Guardar ${esc(target)}</button>
                ${changed ? `<button class="btn btn-ghost" type="button" data-hz-revert="${esc(row.id)}">Volver a la inscripción</button>` : ""}
                <button class="btn btn-ghost" type="button" data-hz-cancel>Cancelar</button>
              </div>
            </div>`
          : "";
        const schedule = onUsers
          ? ""
          : `<p class="hz-line changed${isNoPlay(used) ? " noplay" : ""}">${esc(dayLine(used))}</p>`;
        const actions =
          onUsers || editing || !scheduleOpen
            ? ""
            : `<div class="hz-actions">
              <button class="btn btn-ghost" type="button" data-hz-edit="${esc(row.id)}">Modificar ${esc(target)}</button>
              ${changed ? `<button class="btn btn-ghost" type="button" data-hz-revert="${esc(row.id)}">Volver a la inscripción</button>` : ""}
            </div>`;
        const key = onUsers
          ? `<div class="hz-key">
              <code>${esc(row.code || "Sin clave")}</code>
              ${row.code ? `<button class="btn btn-ghost" type="button" data-hz-copy="${esc(row.code)}">Copiar clave</button>` : ""}
            </div>`
          : "";
        return `<article class="hz-card" data-hz-id="${esc(row.id)}">
          <div class="hz-top">
            <div>
              <p class="hz-cat">${esc(row.cat || "")}</p>
              <h3>${esc(row.p1)} / ${esc(row.p2)}</h3>
            </div>
            ${key}
          </div>
          ${schedule}
          ${actions}
          ${editor}
        </article>`;
      })
      .join("");
    list.querySelectorAll("[data-hz-editor]").forEach((editor) => {
      syncEditor(editor);
      if (editor.querySelector("[data-hz-noplay]")?.checked) editor.querySelector(".day-list")?.setAttribute("hidden", "");
    });
  }

  async function reload() {
    try {
      if (!viewTemp) {
        render();
        rememberLive(await api.worker("/horarios"));
        setMsg($("hz-msg"), "", "");
        return;
      }
      await load();
      setMsg($("hz-msg"), "", "");
    } catch (err) {
      setMsg($("hz-msg"), err.message || "No pude leer los horarios.", "err");
    }
  }

  async function save(id, days, { revert = false, noPlay = false } = {}) {
    if (!scheduleOpen) return;
    const row = rows.find((item) => item.id === id);
    const target = editWeek();
    if (!row || !target) return;
    if (noPlay) {
      setMsg($("hz-msg"), "Guardando…", "");
      await api.worker("/horarios", { id, week: target, noPlay: true });
      openId = "";
      await load();
      setMsg($("hz-msg"), "", "");
      toast(`${row.p1} / ${row.p2} no juegan ${target}`, "ok");
      return;
    }
    if (!revert) {
      const err = validateDays(days);
      if (err) {
        setMsg($("hz-msg"), err, "err");
        return;
      }
    }
    const same = revert || daysEqual(row.baseDays, days);
    setMsg($("hz-msg"), "Guardando…", "");
    await api.worker("/horarios", { id, week: target, days: same ? row.baseDays || {} : days });
    openId = "";
    await load();
    setMsg($("hz-msg"), "", "");
    toast(same ? `${target} volvió a la inscripción` : `Horario de ${target} guardado`, "ok");
  }

  async function setManualOpen(open) {
    const box = $("hz-open");
    const ok = await confirmModal({
      title: open ? "Abrir modificación de horarios" : "Cerrar modificación de horarios",
      body: open
        ? "Las parejas van a poder cambiar el horario de la próxima fecha."
        : "Las parejas no van a poder entrar a cambiar el horario. La temporada no cambia.",
      confirmLabel: open ? "Abrir" : "Cerrar",
    });
    if (!ok) {
      painting = true;
      if (box) box.checked = scheduleOpen;
      painting = false;
      return;
    }
    const gate = api.usePublishToken();
    if (!gate.ok) {
      painting = true;
      if (box) box.checked = scheduleOpen;
      painting = false;
      toast(gate.message, "err");
      return;
    }
    setBusy(box, true);
    setMsg($("hz-msg"), open ? "Abriendo…" : "Cerrando…", "");
    try {
      const remote = await api.readRemoteJson(SITE_PATH, ctx.siteData || {});
      const nextSite = { ...(remote && typeof remote === "object" ? remote : {}), scheduleOpen: open };
      await api.publishFiles(
        [{ path: SITE_PATH, content: JSON.stringify(nextSite, null, 2) + "\n" }],
        open ? "Abre la modificación de horarios." : "Cierra la modificación de horarios."
      );
      if (ctx.siteData) ctx.siteData.scheduleOpen = open;
      await load();
      setMsg($("hz-msg"), "", "");
      toast(open ? "Modificación abierta" : "Modificación cerrada", "ok");
    } catch (err) {
      painting = true;
      if (box) box.checked = scheduleOpen;
      painting = false;
      setMsg($("hz-msg"), err.message || "No pude guardar el check.", "err");
    } finally {
      setBusy(box, false);
    }
  }

  function bind() {
    paintNav();
    $("hz-boxes")?.addEventListener("click", async (e) => {
      if (e.target.closest("[data-hz-back]")) {
        viewTemp = "";
        archiveView = false;
        openId = "";
        render();
        return;
      }
      const open = e.target.closest("[data-hz-open]");
      if (!open) return;
      viewTemp = open.dataset.hzOpen || "";
      selected = "usuarios";
      openId = "";
      term = "";
      if ($("hz-search")) $("hz-search").value = "";
      try {
        await load();
        setMsg($("hz-msg"), "", "");
      } catch (err) {
        viewTemp = "";
        archiveView = false;
        render();
        setMsg($("hz-msg"), err.message || "No pude leer los horarios.", "err");
      }
    });
    $("hz-open")?.addEventListener("change", () => {
      if (painting) return;
      const want = Boolean($("hz-open")?.checked);
      setManualOpen(want);
    });
    $("hz-add")?.addEventListener("change", (e) => {
      const id = e.target.value;
      if (!id) return;
      openId = id;
      setMsg($("hz-msg"), "", "");
      render();
      document.querySelector(`[data-hz-editor="${CSS.escape(id)}"]`)?.scrollIntoView({ block: "center", behavior: "smooth" });
    });
    $("hz-search")?.addEventListener("input", (e) => {
      term = e.target.value || "";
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
      if (!editor) return;
      if (e.target.closest("[data-hz-noplay]")) {
        const off = e.target.checked;
        editor.querySelector(".day-list")?.toggleAttribute("hidden", off);
        return;
      }
      if (!box) return;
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
        const noPlay = Boolean(editor.querySelector("[data-hz-noplay]")?.checked);
        await save(saveBtn.dataset.hzSave || "", readDays(editor), { noPlay });
      } catch (err) {
        setMsg($("hz-msg"), err.message || "No pude guardar el horario.", "err");
      }
    });
  }

  return { bind, reload, paintNav };
}
