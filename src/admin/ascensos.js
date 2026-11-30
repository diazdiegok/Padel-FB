import { ASCENSOS_PATH } from "./constants.js";
import { ascensoSeason, listSeasons, seasonLabel } from "../lib/liga.js";
import { $, confirmModal, escAttr, setBusy, setMsg, toast } from "./ui.js";

export function createAscensos(ctx, api, shell) {
  const BASE = ctx.BASE;
  const uploadedPreviews = new Map();
  let view = "";

  function list() {
    if (!Array.isArray(ctx.ascensos)) ctx.ascensos = [];
    return ctx.ascensos;
  }

  function seasonOf(item) {
    return ascensoSeason(item);
  }

  function temps() {
    return listSeasons(ctx.siteData, list().map(seasonOf)).slice().reverse();
  }

  function matchesView(item) {
    const temp = seasonOf(item);
    if (view === "*") return !temp;
    return temp === view;
  }

  function visibleItems() {
    return list()
      .map((item, i) => ({ item, i }))
      .filter(({ item }) => matchesView(item));
  }

  function looseCount() {
    return list().filter((item) => !seasonOf(item)).length;
  }

  function assetUrl(path) {
    if (!path) return "";
    if (String(path).startsWith("data:")) return path;
    return BASE + String(path).replace(/^\//, "");
  }

  function slugify(s) {
    return (
      String(s || "ascensos")
        .normalize("NFD")
        .replace(/[\u0300-\u036f]/g, "")
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-|-$/g, "") || "ascensos"
    );
  }

  function fileExt(file) {
    const n = String(file?.name || "").split(".").pop().toLowerCase();
    if (["png", "jpg", "jpeg", "webp", "gif"].includes(n)) return n === "jpeg" ? "jpg" : n;
    return "jpg";
  }

  function fileToB64(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result).split(",")[1] || "");
      reader.onerror = reject;
      reader.readAsDataURL(file);
    });
  }

  function photoBox(item) {
    const src = item._preview || uploadedPreviews.get(item.image) || item.image;
    if (src) {
      const url = escAttr(assetUrl(src));
      const alt = escAttr(item.title || "Ascensos");
      return `<button class="cms-photo-btn" type="button" data-asc-view="${url}" data-title="${alt}" aria-label="Ver ${alt}" title="Ver grande">
        <img class="cms-photo" src="${url}" alt="${alt}" />
      </button>`;
    }
    return `<div class="cms-photo cms-photo-empty">Sin foto · Ctrl+V</div>`;
  }

  function openPhoto(src, title) {
    const box = $("pay-lightbox");
    const body = $("pay-lightbox-body");
    if (!box || !body) return;
    body.innerHTML = `${title ? `<p class="pay-lightbox-title">${escAttr(title)}</p>` : ""}<img class="pay-img" src="${escAttr(src)}" alt="${escAttr(title || "Ascensos")}" />`;
    box.showModal();
  }

  function attachPhoto(item, file) {
    if (!item || !file || !String(file.type || "").startsWith("image/")) return false;
    item._file = file;
    const reader = new FileReader();
    reader.onload = () => {
      item._preview = String(reader.result);
      shell.markDirty("ascensos");
      render();
    };
    reader.readAsDataURL(file);
    return true;
  }

  function imageFromClipboard(e) {
    const items = [...(e.clipboardData?.items || [])];
    const image = items.find((item) => item.kind === "file" && String(item.type || "").startsWith("image/"));
    return image?.getAsFile() || null;
  }

  function targetForPaste() {
    const focused = document.activeElement?.closest?.("[data-asc]");
    if (focused) {
      const item = list()[Number(focused.dataset.asc)];
      if (item && matchesView(item)) return item;
    }
    return visibleItems().find(({ item }) => !(item.image || item._file || item._preview))?.item || null;
  }

  function readFromDom() {
    $("asc-list")
      ?.querySelectorAll("[data-asc]")
      .forEach((card) => {
        const i = Number(card.dataset.asc);
        const item = list()[i];
        if (!item) return;
        const title = card.querySelector('[data-k="title"]');
        if (title) item.title = String(title.value || "").trim().slice(0, 120);
      });
  }

  function moveInList(index, dir) {
    const rows = list();
    const from = Number(index);
    const item = rows[from];
    if (!item) return;
    const group = rows.map((it, i) => ({ it, i })).filter(({ it }) => seasonOf(it) === seasonOf(item));
    const pos = group.findIndex(({ i }) => i === from);
    const dest = group[pos + Number(dir)];
    if (!dest) return;
    [rows[from], rows[dest.i]] = [rows[dest.i], rows[from]];
  }

  function renderHub() {
    const root = $("asc-boxes");
    const detail = $("asc-detail");
    if (detail) detail.hidden = true;
    const current = String(ctx.siteData.currentSeason || "").toUpperCase();
    const cards = temps().map((temp) => {
      const n = list().filter((item) => seasonOf(item) === temp).length;
      const live = temp === current;
      const line = n ? `${n} foto${n === 1 ? "" : "s"}` : "Sin foto";
      return `<button class="res-box hub-season" type="button" data-asc-open="${escAttr(temp)}">
        <span class="kicker">Temporada${live ? " · En juego" : ""}</span>
        <strong>${escAttr(seasonLabel(temp))}</strong>
        <p>${escAttr(line)}</p>
      </button>`;
    });
    const loose = looseCount();
    if (loose) {
      cards.push(`<button class="res-box hub-season" type="button" data-asc-open="*">
        <span class="kicker">Sin temporada</span>
        <strong>Otras</strong>
        <p>${loose} foto${loose === 1 ? "" : "s"}</p>
      </button>`);
    }
    if (!root) return;
    root.className = "res-boxes hub-like";
    root.innerHTML = cards.join("");
  }

  function render() {
    const seasons = temps();
    if (view && view !== "*" && !seasons.includes(view)) view = "";
    if (!view) {
      renderHub();
      return;
    }
    const root = $("asc-boxes");
    const detail = $("asc-detail");
    if (detail) detail.hidden = false;
    const current = String(ctx.siteData.currentSeason || "").toUpperCase();
    const rows = visibleItems();
    if (root) {
      const live = view !== "*" && view === current;
      const title = view === "*" ? "Otras" : seasonLabel(view);
      const kicker = view === "*" ? "Sin temporada" : `Temporada${live ? " · En juego" : ""}`;
      root.className = "res-boxes stack";
      root.innerHTML = `<article class="season-box open">
        <div class="season-box-head">
          <button class="season-back" type="button" data-asc-back>← Temporadas</button>
          <span class="kicker">${escAttr(kicker)}</span>
          <strong>${escAttr(title)}</strong>
          <p>${rows.length} foto${rows.length === 1 ? "" : "s"}</p>
        </div>
      </article>`;
    }
    const empty = $("asc-empty");
    if (empty) empty.hidden = rows.length > 0;
    const listRoot = $("asc-list");
    if (!listRoot) return;
    listRoot.innerHTML = rows
      .map(
        ({ item, i }, pos) => `<article class="cms-card" data-asc="${i}">
          <div class="cms-card-actions">
            <div class="cms-order">
              <button class="btn cms-btn cms-btn-move" type="button" data-asc-move="${i}" data-dir="-1" aria-label="Subir" ${pos === 0 ? "disabled" : ""}>↑ Subir</button>
              <button class="btn cms-btn cms-btn-move" type="button" data-asc-move="${i}" data-dir="1" aria-label="Bajar" ${pos >= rows.length - 1 ? "disabled" : ""}>↓ Bajar</button>
            </div>
            <label class="btn btn-ghost cms-btn" style="cursor:pointer">Foto / Ctrl+V
              <input data-asc-photo type="file" accept="image/*" hidden />
            </label>
            <button class="btn cms-btn cms-btn-del" type="button" data-asc-del="${i}">Quitar</button>
          </div>
          <div class="cms-card-main">
            <div class="cms-media">${photoBox(item)}</div>
            <div class="cms-fields">
              <label class="cms-span">Nombre
                <input data-k="title" value="${escAttr(item.title || "")}" placeholder="Ascensos Temporada 4" maxlength="120" />
              </label>
            </div>
          </div>
        </article>`
      )
      .join("");
  }

  /** Fotos nuevas para el mismo commit que el JSON. No toca la lista hasta que publique. */
  async function stagePhotos() {
    const staged = new Map();
    const stamp = Date.now();
    let n = 0;
    for (const item of list()) {
      if (!item?._file) continue;
      const name = `${slugify(item.title || "ascensos")}-${stamp}${n++ ? `-${n}` : ""}.${fileExt(item._file)}`;
      staged.set(item, {
        image: "images/" + name,
        file: { path: "public/images/" + name, base64: await fileToB64(item._file) },
      });
    }
    return staged;
  }

  function adoptPhotos(staged) {
    for (const [item, { image }] of staged) {
      item.image = image;
      if (item._preview) uploadedPreviews.set(image, item._preview);
      delete item._file;
      delete item._preview;
    }
  }

  function cleanForPublish(staged = new Map()) {
    return list()
      .map((item) => ({
        id: String(item.id || `a${Date.now().toString(36)}`),
        title: String(item.title || "").trim().slice(0, 120),
        image: String(staged.get(item)?.image || item.image || "").replace(/^\//, "").trim(),
        ...(seasonOf(item) ? { temp: seasonOf(item) } : {}),
      }))
      .filter((item) => item.title && item.image);
  }

  function bind() {
    $("asc-boxes")?.addEventListener("click", (e) => {
      if (e.target.closest("[data-asc-back]")) {
        readFromDom();
        view = "";
        render();
        return;
      }
      const open = e.target.closest("[data-asc-open]");
      if (!open) return;
      view = open.dataset.ascOpen || "";
      render();
      if (!visibleItems().length) $("asc-add")?.focus();
    });

    $("asc-add")?.addEventListener("click", () => {
      if (!view) return;
      readFromDom();
      const temp = view === "*" ? "" : view;
      list().unshift({
        id: `a${Date.now().toString(36)}`,
        title: temp ? `Ascensos ${seasonLabel(temp)}` : "",
        image: "",
        ...(temp ? { temp } : {}),
      });
      shell.markDirty("ascensos");
      render();
      $("asc-list")?.querySelector('[data-k="title"]')?.focus();
    });

    $("asc-list")?.addEventListener("input", (e) => {
      if (!e.target.closest("[data-asc]")) return;
      readFromDom();
      shell.markDirty("ascensos");
    });

    $("asc-list")?.addEventListener("change", (e) => {
      const input = e.target.closest("[data-asc-photo]");
      if (!input?.files?.[0]) return;
      const card = e.target.closest("[data-asc]");
      const item = list()[Number(card?.dataset.asc)];
      attachPhoto(item, input.files[0]);
    });

    document.addEventListener("paste", (e) => {
      if (ctx.currentSection !== "ascensos" || !view) return;
      const file = imageFromClipboard(e);
      if (!file) return;
      e.preventDefault();
      readFromDom();
      let item = targetForPaste();
      if (!item) {
        const temp = view === "*" ? "" : view;
        item = {
          id: `a${Date.now().toString(36)}`,
          title: temp ? `Ascensos ${seasonLabel(temp)}` : "",
          image: "",
          ...(temp ? { temp } : {}),
        };
        list().unshift(item);
      }
      if (attachPhoto(item, file)) {
        setMsg($("asc-msg"), "Foto pegada. Revisá el nombre y publicá.", "ok");
        toast("Foto pegada", "ok");
      }
    });

    $("asc-list")?.addEventListener("click", async (e) => {
      const view = e.target.closest("[data-asc-view]");
      if (view) {
        openPhoto(view.dataset.ascView, view.dataset.title);
        return;
      }
      const move = e.target.closest("[data-asc-move]");
      if (move) {
        readFromDom();
        moveInList(move.dataset.ascMove, move.dataset.dir);
        shell.markDirty("ascensos");
        render();
        return;
      }
      const del = e.target.closest("[data-asc-del]");
      if (!del) return;
      const ok = await confirmModal({
        title: "Quitar ascensos",
        body: "Se saca de la lista. Publicá para confirmarlo en la web.",
        confirmLabel: "Quitar",
        danger: true,
      });
      if (!ok) return;
      readFromDom();
      list().splice(Number(del.dataset.ascDel), 1);
      shell.markDirty("ascensos");
      render();
    });

    $("asc-publish")?.addEventListener("click", async () => {
      readFromDom();
      const missing = list().find((item) => !String(item.title || "").trim() || !(item.image || item._file));
      if (missing) {
        setMsg($("asc-msg"), "Cada ítem necesita nombre y foto.", "err");
        return;
      }
      const gate = api.usePublishToken();
      if (!gate.ok) {
        setMsg($("asc-msg"), gate.message, "err");
        return;
      }
      setBusy($("asc-publish"), true, "Publicando…");
      setMsg($("asc-msg"), "Subiendo fotos y publicando…");
      try {
        const staged = await stagePhotos();
        const next = cleanForPublish(staged);
        await api.publishFiles(
          [
            ...[...staged.values()].map((s) => s.file),
            { path: ASCENSOS_PATH, content: JSON.stringify(next, null, 2) + "\n" },
          ],
          "Actualiza ascensos desde el admin."
        );
        adoptPhotos(staged);
        ctx.ascensos = next;
        shell.clearDirty("ascensos");
        render();
        setMsg($("asc-msg"), "Listo. En ~1 minuto se ve en la web.", "ok");
        toast("Ascensos publicados", "ok");
      } catch (err) {
        setMsg($("asc-msg"), api.publishError(err), "err");
        toast(api.publishError(err), "err");
      } finally {
        setBusy($("asc-publish"), false);
      }
    });
  }

  return { bind, render };
}
