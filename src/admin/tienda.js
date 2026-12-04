import { TIENDA_PATH } from "./constants.js";
import { $, confirmModal, escAttr, setBusy, setMsg, toast } from "./ui.js";

const EMPTY = { pickup: { place: "", address: "", hours: "" }, products: [] };

export function createTienda(ctx, api, shell) {
  const BASE = ctx.BASE;

  function data() {
    if (!ctx.tienda || typeof ctx.tienda !== "object") ctx.tienda = structuredClone(EMPTY);
    if (!ctx.tienda.pickup) ctx.tienda.pickup = { place: "", address: "", hours: "" };
    if (!Array.isArray(ctx.tienda.products)) ctx.tienda.products = [];
    return ctx.tienda;
  }

  function slugify(value) {
    return (
      String(value || "producto")
        .normalize("NFD")
        .replace(/[\u0300-\u036f]/g, "")
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-|-$/g, "") || "producto"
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

  function photo(item) {
    const src = item._preview || (item.image ? `${BASE}${String(item.image).replace(/^\//, "")}` : "");
    const face = src
      ? `<img src="${escAttr(src)}" alt="" /><span class="shop-edit-cap">Cambiar foto</span>`
      : `<span class="shop-edit-empty">Subí una foto</span>`;
    return `<label class="shop-edit-media"><span class="shop-edit-frame">${face}</span><input data-shop-photo type="file" accept="image/*" hidden /></label>`;
  }

  function readFromDom() {
    const shop = data();
    shop.pickup = {
      place: $("shop-place")?.value.trim() || "",
      address: $("shop-address")?.value.trim() || "",
      hours: $("shop-hours")?.value.trim() || "",
    };
    document.querySelectorAll("#shop-list [data-shop]").forEach((card) => {
      const item = shop.products[Number(card.dataset.shop)];
      if (!item) return;
      item.kind = card.querySelector("[data-k=kind]")?.value === "indumentaria" ? "indumentaria" : "accesorio";
      item.title = card.querySelector("[data-k=title]")?.value.trim() || "";
      item.description = card.querySelector("[data-k=description]")?.value.trim() || "";
      item.price = Math.max(0, Math.round(Number(card.querySelector("[data-k=price]")?.value) || 0));
      item.active = Boolean(card.querySelector("[data-k=active]")?.checked);
    });
  }

  function render() {
    const shop = data();
    const place = $("shop-place");
    if (place) place.value = shop.pickup.place || "";
    const address = $("shop-address");
    if (address) address.value = shop.pickup.address || "";
    const hours = $("shop-hours");
    if (hours) hours.value = shop.pickup.hours || "";
    const list = $("shop-list");
    const empty = $("shop-empty");
    if (!list) return;
    if (empty) empty.hidden = shop.products.length > 0;
    list.innerHTML = shop.products
      .map(
        (item, i) => `<article class="shop-edit" data-shop="${i}">
          ${photo(item)}
          <div class="shop-edit-fields">
            <div class="shop-edit-top">
              <label>Tipo
                <select data-k="kind">
                  <option value="indumentaria"${item.kind === "indumentaria" ? " selected" : ""}>Indumentaria</option>
                  <option value="accesorio"${item.kind !== "indumentaria" ? " selected" : ""}>Accesorio</option>
                </select>
              </label>
              <label>Título
                <input data-k="title" value="${escAttr(item.title || "")}" maxlength="120" placeholder="Remera negra" />
              </label>
              <button class="shop-edit-remove" type="button" data-shop-del="${i}">Quitar</button>
            </div>
            <label>Descripción
              <textarea data-k="description" rows="2" maxlength="500" placeholder="Talle, color o qué incluye">${escAttr(item.description || "")}</textarea>
            </label>
            <div class="shop-edit-foot">
              <label>Precio
                <input data-k="price" type="number" min="0" step="1" value="${Number(item.price) || 0}" />
              </label>
              <label class="shop-edit-visible"><input data-k="active" type="checkbox"${item.active === false ? "" : " checked"} /> Visible en la tienda</label>
            </div>
          </div>
        </article>`
      )
      .join("");
  }

  async function stagePhotos() {
    const staged = new Map();
    const stamp = Date.now();
    let n = 0;
    for (const item of data().products) {
      if (!item?._file) continue;
      const name = `${slugify(item.title)}-${stamp}${n++ ? `-${n}` : ""}.${fileExt(item._file)}`;
      staged.set(item, {
        image: "images/" + name,
        file: { path: "public/images/" + name, base64: await fileToB64(item._file) },
      });
    }
    return staged;
  }

  function publishPayload(staged) {
    const shop = data();
    return {
      pickup: {
        place: String(shop.pickup.place || "").trim().slice(0, 80),
        address: String(shop.pickup.address || "").trim().slice(0, 140),
        hours: String(shop.pickup.hours || "").trim().slice(0, 80),
      },
      products: shop.products
        .map((item) => ({
          id: String(item.id || `t${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`),
          kind: item.kind === "indumentaria" ? "indumentaria" : "accesorio",
          title: String(item.title || "").trim().slice(0, 120),
          description: String(item.description || "").trim().slice(0, 500),
          price: Math.max(0, Math.round(Number(item.price) || 0)),
          image: String(staged.get(item)?.image || item.image || "").replace(/^\//, ""),
          active: item.active !== false,
        }))
        .filter((item) => item.title),
    };
  }

  function bind() {
    const touch = () => {
      readFromDom();
      shell.markDirty("tienda");
    };
    $("shop-form")?.addEventListener("input", touch);
    $("shop-list")?.addEventListener("input", touch);
    $("shop-add")?.addEventListener("click", () => {
      readFromDom();
      data().products.push({
        id: `t${Date.now().toString(36)}`,
        kind: "indumentaria",
        title: "",
        description: "",
        price: 0,
        image: "",
        active: true,
      });
      shell.markDirty("tienda");
      render();
    });
    $("shop-list")?.addEventListener("change", (event) => {
      const input = event.target.closest("[data-shop-photo]");
      const card = event.target.closest("[data-shop]");
      if (!input?.files?.[0] || !card) return;
      const item = data().products[Number(card.dataset.shop)];
      if (!item) return;
      item._file = input.files[0];
      const reader = new FileReader();
      reader.onload = () => {
        item._preview = String(reader.result);
        render();
      };
      reader.readAsDataURL(item._file);
      shell.markDirty("tienda");
    });
    $("shop-list")?.addEventListener("click", (event) => {
      const del = event.target.closest("[data-shop-del]");
      if (!del) return;
      readFromDom();
      data().products.splice(Number(del.dataset.shopDel), 1);
      shell.markDirty("tienda");
      render();
    });
    $("shop-save")?.addEventListener("click", async () => {
      readFromDom();
      const missing = data().products.find((item) => item.title && !(item.image || item._file));
      if (missing) {
        toast("Cada producto visible necesita una foto.", "err");
        return;
      }
      const ok = await confirmModal({
        title: "Publicar tienda",
        body: "Se publican los productos y el punto de retiro en la página Tienda.",
        confirmLabel: "Publicar",
      });
      if (!ok) return;
      const btn = $("shop-save");
      setBusy(btn, true, "Publicando…");
      setMsg($("shop-msg"), "Publicando tienda…");
      try {
        const staged = await stagePhotos();
        const payload = publishPayload(staged);
        const files = [{ path: TIENDA_PATH, content: JSON.stringify(payload, null, 2) + "\n" }];
        for (const { file } of staged.values()) files.push(file);
        await api.publishFiles(files, "Actualiza la tienda desde el admin.");
        for (const [item, next] of staged) {
          item.image = next.image;
          delete item._file;
          delete item._preview;
        }
        ctx.tienda = payload;
        shell.clearDirty("tienda");
        render();
        setMsg($("shop-msg"), "Tienda publicada.", "ok");
        toast("Tienda publicada");
      } catch (err) {
        setMsg($("shop-msg"), err.message || "No se pudo publicar.", "err");
        toast(err.message || "No se pudo publicar", "err");
      } finally {
        setBusy(btn, false);
      }
    });
  }

  return { bind, render, readFromDom };
}
