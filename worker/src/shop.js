/** Pedidos de la tienda: se guardan en KV y se confirman por mail. */
import { kvList } from "./core.js";
import { readData } from "./github.js";
import { sendStoreMail } from "./mail.js";

const TIENDA_PATH = "src/data/tienda.json";
const PAIRS_CONFIG_PATH = "src/data/inscripcion-parejas.json";
const LOGO = "https://padel-fb.vercel.app/images/Logo-FB-blanco-sin-fondo-02.png";
const EMPTY = { pickup: { place: "", address: "", hours: "" }, products: [] };

function clip(value, max) {
  return String(value || "").replace(/\s+/g, " ").trim().slice(0, max);
}

function money(n) {
  return `$ ${Number(n || 0).toLocaleString("es-AR")}`;
}

function escapeHtml(value) {
  return String(value || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

async function catalog(env) {
  const [shop, config] = await Promise.all([
    readData(env, TIENDA_PATH, EMPTY).catch(() => ({ json: EMPTY })),
    readData(env, PAIRS_CONFIG_PATH, {}).catch(() => ({ json: {} })),
  ]);
  const data = shop.json && typeof shop.json === "object" ? shop.json : EMPTY;
  const products = (Array.isArray(data.products) ? data.products : []).filter((item) => item && item.id && item.active !== false);
  return {
    products,
    pickup: data.pickup || {},
    alias: clip(config.json?.alias || "ligafbpadel", 40) || "ligafbpadel",
  };
}

function receiptHtml(order) {
  const rows = order.items
    .map(
      (item) =>
        `<tr><td style="padding:8px 0;border-bottom:1px solid #2a3328">${escapeHtml(item.title)} × ${item.qty}</td><td style="padding:8px 0;border-bottom:1px solid #2a3328;text-align:right">${escapeHtml(money(item.price * item.qty))}</td></tr>`
    )
    .join("");
  const delivery =
    order.delivery === "retiro"
      ? `Retiro en ${escapeHtml(order.pickup?.place || "el punto de retiro")}${order.pickup?.address ? ` · ${escapeHtml(order.pickup.address)}` : ""}${order.pickup?.hours ? ` · ${escapeHtml(order.pickup.hours)}` : ""}`
      : "Envío a cargo del comprador";
  return `<!DOCTYPE html><html><body style="margin:0;background:#070907;color:#f3f0e6;font-family:Arial,sans-serif">
  <div style="max-width:560px;margin:0 auto;padding:32px 20px">
    <img src="${LOGO}" alt="Padel FB" width="88" style="display:block;margin:0 0 20px" />
    <p style="letter-spacing:.16em;text-transform:uppercase;color:#d6ff2f;font-size:12px;margin:0 0 8px">Tienda</p>
    <h1 style="font-size:28px;margin:0 0 12px">Gracias por tu compra</h1>
    <p style="margin:0 0 20px;line-height:1.5">Hola ${escapeHtml(order.nombre)}. Recibimos el pedido ${escapeHtml(order.id)}. Si todavía no mandaste el comprobante, envialo por WhatsApp al 3434767996.</p>
    <table style="width:100%;border-collapse:collapse;font-size:15px">${rows}
      <tr><td style="padding:12px 0;font-weight:700">Total</td><td style="padding:12px 0;text-align:right;font-weight:700;color:#d6ff2f">${escapeHtml(money(order.total))}</td></tr>
    </table>
    <p style="margin:18px 0 0;line-height:1.5"><b>Entrega:</b> ${delivery}</p>
    <p style="margin:8px 0 0"><b>Alias:</b> ${escapeHtml(order.alias)}</p>
    <p style="margin:28px 0 0;color:#9aa394;font-size:13px">Padel FB · Paraná</p>
  </div></body></html>`;
}

export async function placeOrder(env, raw) {
  const apellido = clip(raw?.apellido, 60);
  const nombre = clip(raw?.nombre, 60);
  const email = clip(raw?.email, 120).toLowerCase();
  const delivery = raw?.delivery === "retiro" ? "retiro" : raw?.delivery === "envio" ? "envio" : "";
  if (!apellido || !nombre) throw Object.assign(new Error("Completá apellido y nombre."), { status: 400 });
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw Object.assign(new Error("El correo no es válido."), { status: 400 });
  if (!delivery) throw Object.assign(new Error("Elegí envío o punto de retiro."), { status: 400 });
  const wanted = Array.isArray(raw?.items) ? raw.items.slice(0, 20) : [];
  const { products, pickup, alias } = await catalog(env);
  const byId = new Map(products.map((item) => [String(item.id), item]));
  const items = [];
  for (const row of wanted) {
    const product = byId.get(String(row?.id || ""));
    const qty = Math.min(10, Math.max(0, Math.floor(Number(row?.qty) || 0)));
    if (!product || qty < 1) continue;
    const price = Math.max(0, Math.round(Number(product.price) || 0));
    if (!price) continue;
    items.push({
      id: String(product.id),
      title: clip(product.title, 120),
      qty,
      price,
    });
  }
  if (!items.length) throw Object.assign(new Error("Elegí al menos un producto."), { status: 400 });
  const total = items.reduce((sum, item) => sum + item.price * item.qty, 0);
  const order = {
    id: `s${Date.now().toString(36)}`,
    at: new Date().toISOString(),
    apellido,
    nombre,
    email,
    delivery,
    pickup: {
      place: clip(pickup.place, 80),
      address: clip(pickup.address, 140),
      hours: clip(pickup.hours, 80),
    },
    alias,
    items,
    total,
    mailed: false,
  };
  if (!env.AUTH_KV) throw Object.assign(new Error("Ahora no se pueden guardar compras."), { status: 500 });
  let mailError = "";
  try {
    await sendStoreMail(env, {
      to: email,
      subject: `Tu compra en Padel FB · ${order.id}`,
      html: receiptHtml(order),
    });
    order.mailed = true;
  } catch (err) {
    mailError = clip(err?.message || "No se pudo enviar el mail.", 180);
  }
  await env.AUTH_KV.put(`shop:${order.id}`, JSON.stringify(order));
  return {
    ok: true,
    id: order.id,
    total,
    alias,
    mailed: order.mailed,
    mailError,
    delivery: order.delivery,
    pickup: order.pickup,
  };
}

export async function listOrders(env) {
  if (!env.AUTH_KV) return [];
  const out = [];
  let cursor;
  do {
    const page = await kvList(env, { prefix: "shop:", cursor });
    const values = await Promise.all(page.keys.map((key) => env.AUTH_KV.get(key.name, "json")));
    for (const value of values) {
      if (value && value.id) out.push(value);
    }
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);
  out.sort((a, b) => String(b.at).localeCompare(String(a.at)));
  return out.slice(0, 200);
}
