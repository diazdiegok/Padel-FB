import { PAIRS_CONFIG_PATH, SITE_PATH } from "./constants.js";
import { closeStatus } from "../lib/cierre.js";
import { DISP_PATH, isAbandonedPair } from "../lib/disponibilidad.js";
import { listSeasons, nextSeason, normalizeSeason, seasonLabel } from "../lib/liga.js";
import { $, confirmModal, escAttr, setBusy, setMsg, toast } from "./ui.js";

function normalizePhase(value) {
  const phase = String(value || "").toLowerCase();
  if (phase === "live" || phase === "done") return phase;
  return "soon";
}

export function createSeasons(ctx, api, shell, { onSeasonChanged } = {}) {
  let published = null;

  function seasons() {
    return listSeasons(ctx.siteData, ctx.rows.map((row) => row.temp));
  }

  function fallbackVenues() {
    return (ctx.siteData.venues || []).filter((venue) => venue.liga !== false).length;
  }

  function venuesFor(temp) {
    const saved = Number(ctx.siteData.seasonVenues?.[temp]);
    return Number.isFinite(saved) ? saved : fallbackVenues();
  }

  function ensureVenues() {
    if (!ctx.siteData.seasonVenues || typeof ctx.siteData.seasonVenues !== "object") {
      ctx.siteData.seasonVenues = {};
    }
    return ctx.siteData.seasonVenues;
  }

  function readVenuesFromDom() {
    const next = { ...ensureVenues() };
    document.querySelectorAll("[data-season-venues]").forEach((input) => {
      const temp = input.dataset.seasonVenues;
      if (!temp) return;
      next[temp] = Math.max(0, Math.round(Number(input.value) || 0));
    });
    ctx.siteData.seasonVenues = next;
    return next;
  }

  function setVenueCount(temp, count) {
    const venues = ensureVenues();
    venues[temp] = Math.max(0, Math.round(Number(count) || 0));
    shell.markDirty("temporadas");
  }

  function currentPhase() {
    return normalizePhase(ctx.siteData.seasonPhase);
  }

  function snapshot() {
    published = {
      currentSeason: ctx.siteData.currentSeason || "",
      upcomingSeason: ctx.siteData.upcomingSeason || "",
      seasonPhase: currentPhase(),
      seasons: Array.isArray(ctx.siteData.seasons) ? [...ctx.siteData.seasons] : [],
      seasonVenues: { ...(ctx.siteData.seasonVenues || {}) },
    };
  }

  function restore() {
    if (!published) return;
    ctx.siteData.currentSeason = published.currentSeason;
    ctx.siteData.upcomingSeason = published.upcomingSeason;
    ctx.siteData.seasonPhase = published.seasonPhase;
    ctx.siteData.seasons = [...published.seasons];
    ctx.siteData.seasonVenues = { ...published.seasonVenues };
  }

  function nextTeaser() {
    const value = normalizeSeason(ctx.siteData.upcomingSeason);
    const current = normalizeSeason(ctx.siteData.currentSeason);
    return value && value !== current ? value : "";
  }

  async function load() {
    const remote = await api.readRemoteJson(SITE_PATH, null);
    if (!remote || typeof remote !== "object") return;
    if (remote.currentSeason) ctx.siteData.currentSeason = remote.currentSeason;
    if (Array.isArray(remote.seasons)) ctx.siteData.seasons = remote.seasons;
    if ("upcomingSeason" in remote) ctx.siteData.upcomingSeason = remote.upcomingSeason || "";
    if ("seasonPhase" in remote) ctx.siteData.seasonPhase = normalizePhase(remote.seasonPhase);
    if ("showPlayoff" in remote) ctx.siteData.showPlayoff = Boolean(remote.showPlayoff);
    if (remote.seasonVenues && typeof remote.seasonVenues === "object") {
      ctx.siteData.seasonVenues = { ...remote.seasonVenues };
    }
    snapshot();
  }

  async function reload() {
    if (!ctx.token || ctx.dirty.has("temporadas")) {
      render();
      return;
    }
    try {
      await load();
      render();
    } catch (err) {
      setMsg($("season-msg"), err.message, "err");
    }
  }

  function discard() {
    restore();
    shell.clearDirty("temporadas");
    render();
  }

  function render() {
    const current = ctx.siteData.currentSeason || "";
    const phase = currentPhase();
    const list = seasons();
    const focused = document.activeElement?.dataset?.seasonVenues || "";
    $("season-list").innerHTML = list
      .map((temp) => {
        const season = String(temp || "").toUpperCase();
        const hasInscriptions = (ctx.pairs || []).some((p) => String(p.temp || "").toUpperCase() === season);
        const count = hasInscriptions
          ? (ctx.pairs || []).filter(
              (p) => String(p.temp || "").toUpperCase() === season && !isAbandonedPair(p) && p.p1 && p.p2
            ).length
          : ctx.rows.filter((row) => row.temp === temp).length;
        const active = temp === current;
        const badge = active
          ? `<div class="admin-season-actions">
            <button class="btn btn-ghost${phase === "soon" ? " on" : ""}" type="button" data-season-phase="soon">Próximamente</button>
            <button class="btn btn-ghost${phase === "live" ? " on" : ""}" type="button" data-season-phase="live">En juego</button>
            <button class="btn btn-ghost${phase === "done" ? " on" : ""}" type="button" data-season-phase="done">Finalizar</button>
          </div>`
          : `<span class="admin-chip-done">Finalizada</span>`;
        const phaseHint = active
          ? phase === "done"
            ? `<p class="muted">Finalizada. La inscripción de parejas y la modificación de horarios están cerradas. Si fue sin querer, volvé a En juego y publicá.</p>`
            : phase === "live"
              ? `<p class="muted">En juego: la inscripción de parejas queda cerrada y se puede modificar el horario de la próxima fecha.</p>`
              : `<p class="muted">Próximamente = Inscribite YA en el inicio. Pasá a En juego a mano o al cerrar la inscripción.</p>`
          : "";
        return `<article class="admin-result-card">
          <div class="admin-season-head">
            <div>
              <div class="admin-result-meta"><span>${escAttr(temp)}</span></div>
              <strong>${escAttr(seasonLabel(temp))}</strong>
            </div>
            ${badge}
          </div>
          <div class="admin-season-row">
            <p>${count} pareja${count === 1 ? "" : "s"}${hasInscriptions ? " activas" : " en el ranking"}.</p>
            <div class="admin-season-venues">
              <div class="admin-season-field">
                <span>Sedes de la liga:</span>
                <span class="admin-stepper">
                  <button type="button" data-season-step="${escAttr(temp)}" data-dir="-1" aria-label="Una sede menos">−</button>
                  <input type="number" min="0" step="1" inputmode="numeric" aria-label="Sedes de la liga" data-season-venues="${escAttr(temp)}" value="${venuesFor(temp)}" />
                  <button type="button" data-season-step="${escAttr(temp)}" data-dir="1" aria-label="Una sede más">+</button>
                </span>
              </div>
            </div>
          </div>
          ${phaseHint}
        </article>`;
      })
      .join("");
    if (focused) document.querySelector(`[data-season-venues="${focused}"]`)?.focus();
  }

  function applyLocal(fields, note) {
    Object.assign(ctx.siteData, fields);
    shell.markDirty("temporadas");
    render();
    if (note) {
      setMsg($("season-msg"), note, "ok");
      toast(note, "ok");
    }
  }

  async function publishSection() {
    const gate = api.usePublishToken();
    if (!gate.ok) {
      toast(gate.message, "err");
      return;
    }
    const btn = $("season-publish");
    setBusy(btn, true, "Publicando…");
    setMsg($("season-msg"), "Publicando temporadas…");
    try {
      const remote = await api.readRemoteJson(SITE_PATH, ctx.siteData);
      const seasonVenues = readVenuesFromDom();
      const currentSeason = ctx.siteData.currentSeason || remote.currentSeason;
      const nextSite = {
        ...remote,
        seasons: Array.isArray(ctx.siteData.seasons) ? ctx.siteData.seasons : remote.seasons,
        currentSeason,
        upcomingSeason: ctx.siteData.upcomingSeason || "",
        seasonPhase: currentPhase(),
        seasonVenues: { ...(remote.seasonVenues || {}), ...seasonVenues },
      };
      const phaseChanged = String(remote.seasonPhase || "").toLowerCase() !== nextSite.seasonPhase;
      if (phaseChanged) {
        nextSite.scheduleOpen = nextSite.seasonPhase === "live";
      }
      const files = [{ path: SITE_PATH, content: JSON.stringify(nextSite, null, 2) + "\n" }];
      // Solo al pasar a En juego/Finalizada: si después se abrió a mano, republicar no la cierra.
      if (phaseChanged && (nextSite.seasonPhase === "live" || nextSite.seasonPhase === "done")) {
        const remoteConfig = await api.readRemoteJson(PAIRS_CONFIG_PATH, ctx.pairsConfig || {});
        const nextConfig = {
          ...(remoteConfig && typeof remoteConfig === "object" ? remoteConfig : {}),
          open: false,
          manualOpen: false,
        };
        files.push({ path: PAIRS_CONFIG_PATH, content: JSON.stringify(nextConfig, null, 2) + "\n" });
        ctx.pairsConfig = { ...(ctx.pairsConfig || {}), ...nextConfig, open: false };
        closePairsLocal();
      }
      if (currentSeason && currentSeason !== remote.currentSeason) {
        ctx.disp.temp = currentSeason;
        files.push({ path: DISP_PATH, content: JSON.stringify(ctx.disp, null, 2) + "\n" });
      }
      await api.publishFiles(files, "Actualiza temporadas desde el admin.");
      Object.assign(ctx.siteData, nextSite);
      snapshot();
      shell.clearDirty("temporadas");
      onSeasonChanged?.();
      render();
      setMsg($("season-msg"), "Temporadas publicadas. El sitio se actualiza en ~1 minuto.", "ok");
      toast("Temporadas publicadas", "ok");
    } catch (err) {
      const text = api.publishError(err);
      setMsg($("season-msg"), text, "err");
      toast(text, "err");
    } finally {
      setBusy(btn, false);
    }
  }

  function activateLocal(temp, { created = false } = {}) {
    const list = seasons();
    const nextList = list.includes(temp) ? list : [...list, temp];
    const teaser = nextTeaser() === temp ? "" : nextTeaser();
    applyLocal(
      { seasons: nextList, currentSeason: temp, upcomingSeason: teaser, seasonPhase: "soon" },
      created
        ? `${seasonLabel(temp)} creada en Próximamente. Tocá Publicar temporadas.`
        : `${seasonLabel(temp)} queda como temporada del sistema en Próximamente. Tocá Publicar temporadas.`
    );
  }

  function closePairsLocal() {
    ctx.pairsConfig = { ...(ctx.pairsConfig || {}), open: false, manualOpen: false };
    const box = $("pairs-open");
    if (box) box.checked = false;
    const status = $("pairs-status");
    if (status) {
      status.textContent = closeStatus(false, ctx.pairsConfig.deadline);
      status.className = "admin-status-pill closed";
    }
  }

  async function finishSeason() {
    const temp = normalizeSeason(ctx.siteData.currentSeason);
    if (!temp || currentPhase() === "done") return;
    const ok = await confirmModal({
      title: `Finalizar ${seasonLabel(temp)}`,
      body: "Se cierra la inscripción de parejas y la modificación de horarios. El inicio deja de decir En juego. Se publica ahora.",
      confirmLabel: "Finalizar",
    });
    if (!ok) return;
    const gate = api.usePublishToken();
    if (!gate.ok) {
      toast(gate.message, "err");
      return;
    }
    const btn = document.querySelector('[data-season-phase="done"]');
    setBusy(btn, true, "Finalizando…");
    setMsg($("season-msg"), "Finalizando la temporada…");
    try {
      const [remoteSite, remoteConfig] = await Promise.all([
        api.readRemoteJson(SITE_PATH, ctx.siteData),
        api.readRemoteJson(PAIRS_CONFIG_PATH, ctx.pairsConfig || {}),
      ]);
      const nextSite = {
        ...remoteSite,
        seasons: Array.isArray(ctx.siteData.seasons) ? ctx.siteData.seasons : remoteSite.seasons,
        currentSeason: ctx.siteData.currentSeason || remoteSite.currentSeason,
        upcomingSeason: ctx.siteData.upcomingSeason || "",
        seasonPhase: "done",
        scheduleOpen: false,
        seasonVenues: { ...(remoteSite.seasonVenues || {}), ...readVenuesFromDom() },
      };
      const nextConfig = {
        ...(remoteConfig && typeof remoteConfig === "object" ? remoteConfig : {}),
        open: false,
        manualOpen: false,
      };
      await api.publishFiles(
        [
          { path: SITE_PATH, content: JSON.stringify(nextSite, null, 2) + "\n" },
          { path: PAIRS_CONFIG_PATH, content: JSON.stringify(nextConfig, null, 2) + "\n" },
        ],
        "Finaliza la temporada: cierra inscripción y modificación de horarios."
      );
      Object.assign(ctx.siteData, nextSite);
      ctx.pairsConfig = { ...(ctx.pairsConfig || {}), ...nextConfig, open: false };
      closePairsLocal();
      snapshot();
      shell.clearDirty("temporadas");
      onSeasonChanged?.();
      render();
      setMsg(
        $("season-msg"),
        `${seasonLabel(temp)} finalizada. Inscripción y modificación de horarios cerradas.`,
        "ok"
      );
      toast("Temporada finalizada", "ok");
    } catch (err) {
      const text = api.publishError(err);
      setMsg($("season-msg"), text, "err");
      toast(text, "err");
    } finally {
      setBusy(btn, false);
    }
  }

  function setPhaseLocal(phase) {
    const next = normalizePhase(phase);
    if (next === "live") closePairsLocal();
    applyLocal(
      { seasonPhase: next },
      next === "live"
        ? `${seasonLabel(ctx.siteData.currentSeason)} marcada En juego. Al publicar se cierra la inscripción. La modificación de horarios queda abierta.`
        : `${seasonLabel(ctx.siteData.currentSeason)} marcada Próximamente. Tocá Publicar temporadas.`
    );
  }

  function bind() {
    $("season-create")?.addEventListener("click", async () => {
      const created = nextSeason(seasons());
      const ok = await confirmModal({
        title: `Crear ${seasonLabel(created)}`,
        body: `Pasa a ser la temporada del sistema en Próximamente (Inscribite YA). Las anteriores quedan Finalizadas. Después publicá temporadas.`,
        confirmLabel: "Crear temporada",
      });
      if (!ok) return;
      activateLocal(created, { created: true });
    });
    $("season-publish")?.addEventListener("click", () => publishSection());
    $("season-list")?.addEventListener("input", (e) => {
      const input = e.target.closest("[data-season-venues]");
      if (!input) return;
      setVenueCount(input.dataset.seasonVenues, input.value);
    });
    $("season-list")?.addEventListener("change", (e) => {
      const input = e.target.closest("[data-season-venues]");
      if (!input) return;
      const value = Math.max(0, Math.round(Number(input.value) || 0));
      input.value = String(value);
      setVenueCount(input.dataset.seasonVenues, value);
    });
    $("season-list")?.addEventListener("click", async (e) => {
      const phaseBtn = e.target.closest("[data-season-phase]");
      if (phaseBtn) {
        const phase = phaseBtn.dataset.seasonPhase;
        if (phase === "done") {
          await finishSeason();
          return;
        }
        if (phase === currentPhase()) return;
        const ok = await confirmModal({
          title: phase === "live" ? "Pasar a En juego" : "Volver a Próximamente",
          body:
            phase === "live"
              ? "El inicio muestra En juego. La inscripción de parejas se cierra al publicar. La modificación de horarios queda abierta."
              : "El inicio vuelve a Inscribite YA / Próximamente.",
          confirmLabel: phase === "live" ? "En juego" : "Próximamente",
        });
        if (!ok) return;
        setPhaseLocal(phase);
        return;
      }
      const step = e.target.closest("[data-season-step]");
      if (!step) return;
      const input = document.querySelector(`[data-season-venues="${step.dataset.seasonStep}"]`);
      if (!input) return;
      const value = Math.max(0, (Math.round(Number(input.value)) || 0) + Number(step.dataset.dir));
      input.value = String(value);
      setVenueCount(step.dataset.seasonStep, value);
    });
  }

  return { bind, render, load, reload, discard, noteRemote: snapshot };
}
