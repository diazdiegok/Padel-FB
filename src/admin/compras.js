import { $, escAttr, setMsg } from "./ui.js";

function money(n) {
  return `$ ${Number(n || 0).toLocaleString("es-AR")}`;
}

function when(iso) {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  return date.toLocaleString("es-AR", { dateStyle: "short", timeStyle: "short" });
}

export function createCompras(ctx, api) {
  async function reload() {
    const box = $("orders-list");
    if (!box) return;
    setMsg($("orders-msg"), "Leyendo compras…");
    try {
      const data = await api.worker("/shop/orders");
      const orders = Array.isArray(data?.orders) ? data.orders : [];
      box.innerHTML = orders.length
        ? orders
            .map((order) => {
              const items = (order.items || []).map((item) => `${item.qty} × ${escAttr(item.title)}`).join(" · ");
              const delivery =
                order.delivery === "retiro"
                  ? `Retiro${order.pickup?.place ? ` · ${escAttr(order.pickup.place)}` : ""}`
                  : "Envío a cargo del comprador";
              return `<article class="cms-card">
                <div class="cms-card-main">
                  <div class="cms-fields">
                    <p class="kicker">${escAttr(when(order.at))} · ${escAttr(order.id || "")}</p>
                    <h3>${escAttr(order.apellido || "")}, ${escAttr(order.nombre || "")}</h3>
                    <p>${escAttr(order.email || "")}</p>
                    <p>${items}</p>
                    <p>${delivery}</p>
                    <p><b>${escAttr(money(order.total))}</b> · ${order.mailed ? "Mail enviado" : "Mail no enviado"}</p>
                  </div>
                </div>
              </article>`;
            })
            .join("")
        : `<div class="admin-empty"><p>Todavía no hay compras.</p></div>`;
      setMsg($("orders-msg"), orders.length ? `${orders.length} compra${orders.length === 1 ? "" : "s"}.` : "", orders.length ? "ok" : "");
    } catch (err) {
      setMsg($("orders-msg"), err.message || "No se pudieron leer las compras.", "err");
    }
  }

  function bind() {
    $("orders-reload")?.addEventListener("click", () => reload());
  }

  return { bind, reload };
}
