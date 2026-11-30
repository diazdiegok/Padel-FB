import { CATS, PLAYOFF_PATH } from "./constants.js";
import { describeResult, formatResult } from "../lib/scoring.js";
import { listSeasons, seasonLabel } from "../lib/liga.js";
import {
  BYE,
  MAX_PAIRS,
  MIN_PAIRS,
  bracketSize,
  invalidResults,
  normalizeCategory,
  normalizePlayoff,
  normalizePlayoffs,
  resolveCategory,
  roundName,
  seedCategory,
  serializePlayoffs,
  updateCategory,
} from "../lib/playoff.js";
import { $, confirmModal, escAttr, setBusy, setMsg, toast } from "./ui.js";

export function createPlayoff(ctx, api, shell) {
  let activeCat = "";
  let loaded = false;
  let editingPairs = false;
  let editing = "";

  function stored() {
    return ctx.playoffs.find((p) => p.temp === editing) || null;
  }

  function data() {
    return stored() || normalizePlayoff({ temp: editing, title: editing ? `Playoff ${seasonLabel(editing)}` : "" });
  }

  function ensure() {
    let item = stored();
    if (!item) {
      item = data();
      ctx.playoffs.push(item);
    }
    return item;
  }

  function temp() {
    return editing;
  }

  function category() {
    return data().categories.find((c) => c.cat === activeCat) || null;
  }

  function rankingPairs(cat) {
    return ctx.rows
      .filter((r) => r.temp === temp() && r.cat === cat && r.name)
      .sort((a, b) => Number(a.pos) - Number(b.pos))
      .map((r) => r.name);
  }

  function byeText(pairs) {
    const size = bracketSize(pairs);
    const byes = size - pairs;
    const next = roundName(size, 2).toLowerCase();
    return byes === 1 ? `la 1° pasa directo a ${next}` : `de la 1° a la ${byes}° pasan directo a ${next}`;
  }

  function pairsLabel(n) {
    const size = bracketSize(n);
    const start = roundName(size, 1);
    return n === size ? `${n} parejas (${start})` : `${n} parejas (${start}, ${byeText(n)})`;
  }

  function markDirty() {
    shell.markDirty("playoff");
  }

  function seasonList() {
    const armed = ctx.playoffs.map((p) => p.temp);
    return listSeasons(ctx.siteData, [...ctx.rows.map((r) => r.temp), ...armed]).slice().reverse();
  }

  function poSummary(code) {
    const item = ctx.playoffs.find((p) => p.temp === code);
    const cats = item?.categories || [];
    if (!cats.length) return "Sin cuadro";
    const champs = cats.filter((c) => resolveCategory(c).champion).length;
    const base = `${cats.length} categorí${cats.length === 1 ? "a" : "as"}`;
    if (champs && champs === cats.length) return `${base} · finalizado`;
    if (champs) return `${base} · ${champs} campeón${champs === 1 ? "" : "es"}`;
    return base;
  }

  function fillHeader() {
    const item = data();
    const title = $("po-title");
    const dates = $("po-dates");
    const note = $("po-note");
    if (title) title.value = item.title || "";
    if (dates) dates.value = item.dates || "";
    if (note) note.value = item.note || "";
  }

  function fillCats() {
    const list = data().categories;
    if (!list.some((c) => c.cat === activeCat)) activeCat = list[0]?.cat || "";
    $("po-cats").innerHTML = list
      .map((c) => {
        const champion = resolveCategory(c).champion;
        return `<button class="pill${c.cat === activeCat ? " on" : ""}" type="button" data-po-cat="${escAttr(c.cat)}">${escAttr(c.cat)}${champion ? " ✓" : ""}</button>`;
      })
      .join("");
    const missing = CATS.filter((cat) => !list.some((c) => c.cat === cat));
    const add = $("po-cat-add");
    add.innerHTML =
      `<option value="">+ Categoría</option>` + missing.map((cat) => `<option value="${escAttr(cat)}">${escAttr(cat)}</option>`).join("");
    add.hidden = missing.length === 0;
  }

  function fillLists() {
    const cat = category();
    $("po-pairs").innerHTML = [BYE, ...(cat ? rankingPairs(cat.cat) : [])]
      .map((name) => `<option value="${escAttr(name)}"></option>`)
      .join("");
  }

  function venueOptions(current) {
    const names = (ctx.siteData.venues || []).filter((v) => v.liga !== false).map((v) => v.name);
    const list = current && !names.includes(current) ? [...names, current] : names;
    return (
      `<option value="">Sede</option>` +
      list.map((name) => `<option value="${escAttr(name)}" ${name === current ? "selected" : ""}>${escAttr(name)}</option>`).join("")
    );
  }

  function scoreHint(m) {
    if (m.bye) return m.winnerName ? `Pasa directo ${m.winnerName}` : "Libre";
    if (!m.home || !m.away) return "Esperando parejas";
    if (m.wo) return `Gana ${m.winnerName} por W.O.`;
    if (!m.result) return "Sin resultado";
    if (!m.info) return "Resultado inválido";
    return `${m.info.score} · pasa ${m.winnerName}`;
  }

  function sideInput(m, side) {
    const name = m[side];
    const seed = m[`${side}Seed`];
    const from = m[`${side}From`];
    const win = m.winner === side;
    if (m.round === 1) {
      return `<div class="po-side${win ? " win" : ""}">
        <span class="po-seed-tag">${seed ?? "–"}</span>
        <span class="po-name-ro${name ? "" : " muted"}">${escAttr(name || "Sin pareja")}</span>
      </div>`;
    }
    return `<div class="po-side${win ? " win" : ""}">
      <span class="po-seed-tag">${seed ?? "–"}</span>
      <span class="po-name-ro${name ? "" : " muted"}">${escAttr(name || `Ganador ${from}`)}</span>
    </div>`;
  }

  function matchCard(m) {
    const ready = m.home && m.away && !m.bye;
    return `<article class="po-match${m.winner ? " done" : ""}" data-po-id="${m.id}">
      <header><span>${escAttr(m.label)}</span>${m.winner ? `<span class="admin-chip-live">Definido</span>` : ""}</header>
      ${sideInput(m, "home")}
      ${sideInput(m, "away")}
      <div class="po-grid">
        <input data-po-field="day" value="${escAttr(m.day)}" placeholder="Día" />
        <input data-po-field="time" value="${escAttr(m.time)}" placeholder="Horario" />
        <select data-po-field="venue" aria-label="Sede">${venueOptions(m.venue)}</select>
        <input data-po-field="court" value="${escAttr(m.court)}" placeholder="Cancha" />
      </div>
      <div class="po-score">
        <input data-po-field="result" value="${escAttr(formatResult(m.result) || m.result)}" placeholder="6/4 6/2" ${ready ? "" : "disabled"} aria-label="Resultado" />
        <select data-po-field="wo" ${ready ? "" : "disabled"} aria-label="W.O.">
          <option value="">Sin W.O.</option>
          <option value="home" ${m.wo === "home" ? "selected" : ""}>W.O. gana Pareja 1</option>
          <option value="away" ${m.wo === "away" ? "selected" : ""}>W.O. gana Pareja 2</option>
        </select>
      </div>
      <p class="admin-hint${m.result && !m.info && !m.wo ? " err" : ""}">${escAttr(scoreHint(m))}</p>
    </article>`;
  }

  function editSide(m, side) {
    const name = m[side];
    const seed = m[`${side}Seed`];
    return `<label class="po-edit-side">
      <input class="po-seed" data-po-edit="${escAttr(m.id)}" data-po-side="${side}" data-po-part="seed" type="number" min="1" inputmode="numeric" value="${seed ?? ""}" aria-label="Posición" />
      <input data-po-edit="${escAttr(m.id)}" data-po-side="${side}" data-po-part="name" list="po-pairs" value="${escAttr(name)}" placeholder="Pareja o ${BYE}" aria-label="Pareja" />
    </label>`;
  }

  function renderEditList() {
    const panel = $("po-edit-panel");
    const btn = $("po-edit");
    const cat = category();
    if (!cat) editingPairs = false;
    if (btn) btn.hidden = !cat;
    if (!panel || !btn) return;
    btn.classList.toggle("on", editingPairs);
    btn.setAttribute("aria-expanded", editingPairs ? "true" : "false");
    panel.hidden = !editingPairs;
    if (!editingPairs || !cat) return;
    const title = $("po-edit-title");
    if (title) title.textContent = `Editar parejas · ${cat.cat}`;
    const first = resolveCategory(cat).rounds[0];
    $("po-edit-list").innerHTML = (first?.matches || [])
      .map(
        (m) => `<article class="po-edit-match">
          <span class="po-edit-label">${escAttr(m.label)}</span>
          ${editSide(m, "home")}
          ${editSide(m, "away")}
        </article>`
      )
      .join("");
  }

  function renderBracket() {
    const cat = category();
    $("po-empty").hidden = Boolean(cat);
    $("po-cat-tools").hidden = !cat;
    if (!cat) {
      $("po-bracket").innerHTML = "";
      return;
    }
    $("po-size").innerHTML = Array.from({ length: MAX_PAIRS - MIN_PAIRS + 1 }, (_, i) => MIN_PAIRS + i)
      .map((n) => `<option value="${n}" ${n === cat.pairs ? "selected" : ""}>${escAttr(pairsLabel(n))}</option>`)
      .join("");
    const resolved = resolveCategory(cat);
    $("po-bracket").innerHTML =
      resolved.rounds
        .map(
          (r) => `<div class="po-round">
            <h3>${escAttr(r.name)}</h3>
            ${r.matches.map(matchCard).join("")}
          </div>`
        )
        .join("") +
      `<div class="po-round po-champ">
        <h3>Campeón</h3>
        <div class="po-match${resolved.champion ? " done" : ""}"><strong>${escAttr(resolved.champion || "A definir")}</strong></div>
      </div>`;
  }

  function renderHub() {
    const root = $("po-boxes");
    const detail = $("po-detail");
    if (detail) detail.hidden = true;
    const seasons = seasonList();
    const current = String(ctx.siteData.currentSeason || "").toUpperCase();
    if (!root) return;
    root.className = "res-boxes hub-like";
    root.innerHTML = seasons
      .map((code) => {
        const live = code === current;
        return `<button class="res-box hub-season" type="button" data-po-open="${escAttr(code)}">
          <span class="kicker">Temporada${live ? " · En juego" : ""}</span>
          <strong>${escAttr(seasonLabel(code))}</strong>
          <p>${escAttr(poSummary(code))}</p>
        </button>`;
      })
      .join("");
  }

  function render() {
    const seasons = seasonList();
    if (editing && !seasons.includes(editing)) editing = "";
    if (!editing) {
      renderHub();
      return;
    }
    const root = $("po-boxes");
    const detail = $("po-detail");
    if (detail) detail.hidden = false;
    const current = String(ctx.siteData.currentSeason || "").toUpperCase();
    const live = editing === current;
    if (root) {
      root.className = "res-boxes stack";
      root.innerHTML = `<article class="season-box open">
        <div class="season-box-head">
          <button class="season-back" type="button" data-po-back>← Temporadas</button>
          <span class="kicker">Temporada${live ? " · En juego" : ""}</span>
          <strong>${escAttr(seasonLabel(editing))}</strong>
          <p>${escAttr(poSummary(editing))}</p>
        </div>
      </article>`;
    }
    fillHeader();
    fillCats();
    fillLists();
    renderBracket();
    renderEditList();
  }

  function focusKey(el) {
    const card = el?.closest?.("[data-po-id]");
    return card && el.dataset.poField ? `${card.dataset.poId}|${el.dataset.poField}` : "";
  }

  function rerenderKeepingFocus() {
    setTimeout(() => {
      const active = document.activeElement;
      const key = focusKey(active);
      const editKey = active?.dataset?.poEdit
        ? `${active.dataset.poEdit}|${active.dataset.poSide}|${active.dataset.poPart}`
        : "";
      renderBracket();
      fillCats();
      renderEditList();
      if (editKey) {
        const [id, side, part] = editKey.split("|");
        document.querySelector(`[data-po-edit="${CSS.escape(id)}"][data-po-side="${side}"][data-po-part="${part}"]`)?.focus();
        return;
      }
      if (!key) return;
      const [id, field] = key.split("|");
      document.querySelector(`[data-po-id="${id}"] [data-po-field="${field}"]`)?.focus();
    }, 0);
  }

  function updateMatch(id, field, value) {
    const cat = category();
    const m = cat?.matches.find((x) => x.id === id);
    if (!m) return;
    updateCategory(cat, () => {
      if (field === "homeSeed" || field === "awaySeed") {
        const n = Number(value);
        m[field] = Number.isFinite(n) && n > 0 ? Math.round(n) : null;
      } else {
        m[field] = String(value || "").trim();
      }
    });
    markDirty();
  }

  async function reload({ force = false } = {}) {
    if (ctx.dirty.has("playoff") && !force) return;
    try {
      const remote = await api.readRemoteJson(PLAYOFF_PATH, null);
      if (remote) ctx.playoffs = normalizePlayoffs(remote);
      loaded = true;
      shell.clearDirty("playoff");
      render();
    } catch (err) {
      if (!loaded) render();
      toast(err.message, "err");
    }
  }

  function bind() {
    $("po-boxes")?.addEventListener("click", (e) => {
      if (e.target.closest("[data-po-back]")) {
        editing = "";
        activeCat = "";
        editingPairs = false;
        render();
        return;
      }
      const open = e.target.closest("[data-po-open]");
      if (!open) return;
      editing = open.dataset.poOpen || "";
      activeCat = "";
      editingPairs = false;
      render();
    });
    for (const [id, key] of [
      ["po-title", "title"],
      ["po-dates", "dates"],
      ["po-note", "note"],
    ]) {
      $(id)?.addEventListener("input", (e) => {
        ensure()[key] = e.target.value;
        markDirty();
      });
    }
    $("po-cats")?.addEventListener("click", (e) => {
      const btn = e.target.closest("[data-po-cat]");
      if (!btn) return;
      activeCat = btn.dataset.poCat;
      fillCats();
      fillLists();
      renderBracket();
      renderEditList();
    });

    $("po-edit")?.addEventListener("click", () => {
      if (!category()) return;
      editingPairs = !editingPairs;
      renderEditList();
    });

    $("po-edit-list")?.addEventListener("change", (e) => {
      const el = e.target.closest("[data-po-edit]");
      if (!el) return;
      const field = el.dataset.poPart === "seed" ? `${el.dataset.poSide}Seed` : el.dataset.poSide;
      updateMatch(el.dataset.poEdit, field, el.value);
      rerenderKeepingFocus();
    });

    $("po-cat-add")?.addEventListener("change", (e) => {
      const cat = e.target.value;
      if (!cat) return;
      const base = normalizeCategory({ cat, pairs: 8 });
      const item = ensure();
      item.categories.push(seedCategory(base, rankingPairs(cat)));
      item.categories.sort((a, b) => CATS.indexOf(a.cat) - CATS.indexOf(b.cat));
      activeCat = cat;
      markDirty();
      render();
    });

    $("po-size")?.addEventListener("change", async (e) => {
      const cat = category();
      if (!cat) return;
      const pairs = Number(e.target.value);
      const ok = await confirmModal({
        title: `Cuadro de ${pairs} parejas`,
        body: `Se rearma ${cat.cat} con las ${pairs} mejores del ranking de ${seasonLabel(temp())}${pairs === bracketSize(pairs) ? "" : `; ${byeText(pairs)}`}. Los resultados cargados en esta categoría se borran.`,
        confirmLabel: "Rearmar cuadro",
        danger: true,
      });
      if (!ok) {
        e.target.value = String(cat.pairs);
        return;
      }
      const next = seedCategory(normalizeCategory({ cat: cat.cat, pairs }), rankingPairs(cat.cat));
      Object.assign(cat, next);
      markDirty();
      render();
    });

    $("po-arm")?.addEventListener("click", async () => {
      const cat = category();
      if (!cat) return;
      const pairs = rankingPairs(cat.cat);
      if (!pairs.length) {
        toast(`No hay parejas de ${cat.cat} en el ranking de ${seasonLabel(temp())}.`, "err");
        return;
      }
      const ok = await confirmModal({
        title: `Armar ${cat.cat} desde el ranking`,
        body: `Se cargan las ${Math.min(cat.pairs, pairs.length)} mejores de ${seasonLabel(temp())}. Los días y horarios quedan; los resultados se borran.`,
        confirmLabel: "Armar cuadro",
      });
      if (!ok) return;
      Object.assign(cat, seedCategory(cat, pairs));
      markDirty();
      render();
      toast(`Cuadro de ${cat.cat} armado`, "ok");
    });

    $("po-cat-remove")?.addEventListener("click", async () => {
      const cat = category();
      if (!cat) return;
      const ok = await confirmModal({
        title: `Quitar ${cat.cat}`,
        body: "La categoría sale del playoff. Publicá para que impacte en la web.",
        confirmLabel: "Quitar",
        danger: true,
      });
      if (!ok) return;
      const item = ensure();
      item.categories = item.categories.filter((c) => c !== cat);
      markDirty();
      render();
    });

    $("po-bracket")?.addEventListener("input", (e) => {
      const el = e.target.closest("[data-po-field]");
      const card = e.target.closest("[data-po-id]");
      if (!el || !card) return;
      markDirty();
      if (el.dataset.poField === "result") {
        const hint = card.querySelector(".admin-hint");
        const parsed = describeResult(el.value);
        if (hint) hint.textContent = parsed ? parsed.score : el.value.trim() ? "Resultado inválido" : "Sin resultado";
      }
    });
    $("po-bracket")?.addEventListener("focusout", (e) => {
      const el = e.target.closest("[data-po-field='result']");
      if (!el) return;
      const nice = formatResult(el.value);
      if (nice && nice !== el.value) el.value = nice;
    });
    $("po-bracket")?.addEventListener("change", (e) => {
      const el = e.target.closest("[data-po-field]");
      const card = e.target.closest("[data-po-id]");
      if (!el || !card) return;
      if (el.dataset.poField === "result") {
        const nice = formatResult(el.value);
        if (nice) el.value = nice;
      }
      updateMatch(card.dataset.poId, el.dataset.poField, el.value);
      if (["home", "away", "result", "wo"].includes(el.dataset.poField)) rerenderKeepingFocus();
    });

    $("po-reload")?.addEventListener("click", async () => {
      if (ctx.dirty.has("playoff")) {
        const ok = await confirmModal({
          title: "Descartar cambios",
          body: "Se vuelve a lo último publicado y se pierden los cambios sin guardar del playoff.",
          confirmLabel: "Descartar",
          danger: true,
        });
        if (!ok) return;
      }
      await reload({ force: true });
    });

    $("po-publish")?.addEventListener("click", async () => {
      const gate = api.usePublishToken();
      if (!gate.ok) {
        toast(gate.message, "err");
        return;
      }
      const bad = ctx.playoffs.flatMap((p) => invalidResults(p).map((b) => ({ ...b, temp: p.temp })));
      if (bad.length) {
        const { cat, match, temp: badTemp } = bad[0];
        editing = badTemp;
        activeCat = cat;
        render();
        const message = `Resultado inválido en ${cat} (${match.home || "pareja"} vs ${match.away || "pareja"}). Usá 6/4 6/2 o 6/4 3/6 10/8.`;
        setMsg($("po-msg"), message, "err");
        toast(message, "err");
        return;
      }
      const ok = await confirmModal({
        title: "Publicar playoff",
        body: "Se publica el cuadro y los resultados en la página Playoff. El sitio se actualiza en ~1 minuto.",
        confirmLabel: "Publicar playoff",
      });
      if (!ok) return;
      const next = serializePlayoffs(ctx.playoffs);
      setBusy($("po-publish"), true, "Publicando…");
      setMsg($("po-msg"), "Publicando playoff…");
      try {
        await api.publishFile(
          PLAYOFF_PATH,
          JSON.stringify(next, null, 2) + "\n",
          `Actualiza el playoff de ${seasonLabel(editing)} desde el admin.`
        );
        ctx.playoffs = normalizePlayoffs(next);
        shell.clearDirty("playoff");
        render();
        setMsg($("po-msg"), "Playoff publicado. El sitio se actualiza en ~1 minuto.", "ok");
        toast("Playoff publicado", "ok");
      } catch (err) {
        const message = api.publishError(err);
        setMsg($("po-msg"), message, "err");
        toast(message, "err");
      } finally {
        setBusy($("po-publish"), false);
      }
    });
  }

  return { bind, render, reload };
}
