/** Inscripción de parejas, comprobantes de pago, contactos y academia. */
import { closeStatus, deadlinePassed, validDeadline } from "../../src/lib/cierre.js";
import { buildMail, cleanDays, validateDays, validateMail } from "../../src/lib/disponibilidad.js";
import { addPairsToRanking } from "../../src/lib/scoring.js";
import {
  CATS,
  DISP_PATH,
  PAIRS_CACHE,
  PAIRS_CONFIG_PATH,
  PAIRS_PATH,
  RANK_PATH,
  clip,
  fold,
  kvList,
  meterBump,
  pairKey,
  rememberKvCount,
} from "./core.js";
import { readData, readPublicData, writeFiles } from "./github.js";

function receiptLooksValid(mime, b64) {
  try {
    const head = atob(String(b64 || "").slice(0, 48));
    const bytes = [...head].slice(0, 16).map((c) => c.charCodeAt(0));
    const kind = String(mime || "").toLowerCase();
    if (kind.includes("pdf")) return head.startsWith("%PDF");
    if (kind.includes("jpeg") || kind.includes("jpg")) return bytes[0] === 0xff && bytes[1] === 0xd8;
    if (kind.includes("png")) return bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47;
    if (kind.includes("gif")) return head.startsWith("GIF8");
    if (kind.includes("webp")) return head.startsWith("RIFF") && head.slice(8, 12) === "WEBP";
  } catch {
    return false;
  }
  return false;
}

export async function readAvailability(env) {
  return readData(env, DISP_PATH);
}

export async function readPairs(env) {
  const file = await readData(env, PAIRS_PATH, []);
  return { ...file, json: Array.isArray(file.json) ? file.json : [] };
}

function cleanName(value) {
  return String(value || "").replace(/\s+/g, " ").trim().slice(0, 80);
}

function cleanPhone(value) {
  return String(value || "").replace(/\D/g, "").slice(0, 15);
}

function copyFields(json) {
  const clip = (value, max) => String(value || "").replace(/\s+/g, " ").trim().slice(0, max);
  const alias = String(json.alias || "")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, "")
    .replace(/[^a-z0-9._-]/g, "")
    .slice(0, 60);
  const fee = (value, fallback) =>
    String(value || "")
      .trim()
      .replace(/\s+/g, "")
      .replace(/[^\d.,]/g, "")
      .slice(0, 20) || fallback;
  return {
    title: clip(json.title, 80),
    intro: clip(json.intro, 400),
    hint: clip(json.hint, 300),
    cta: clip(json.cta, 40),
    alias: alias || "ligafbpadel",
    feeReturning: fee(json.feeReturning, "10.000"),
    feeNew: fee(json.feeNew, "20.000"),
  };
}

export async function registrationState(env) {
  const [{ json }, siteFile] = await Promise.all([
    readPublicData(env, PAIRS_CONFIG_PATH, {}),
    readPublicData(env, "src/data/site.json", {}),
  ]);
  const deadline = validDeadline(json.deadline);
  const copy = copyFields(json);
  const phase = String(siteFile.json?.seasonPhase || "").toLowerCase();
  const closedBySeason = (phase === "live" || phase === "done") && json.manualOpen !== true;
  if (closedBySeason || json.open === false || deadlinePassed(deadline)) {
    return {
      open: false,
      deadline,
      ...copy,
      message: closedBySeason ? "Inscripción cerrada." : `${closeStatus(false, deadline)}.`,
    };
  }
  return { open: true, deadline, ...copy };
}

export async function registerPair(env, raw) {
  const days = cleanDays(raw.days);
  const note = clip(raw.note, 500);
  const pair = {
    id: `p${Date.now().toString(36)}${crypto.randomUUID().slice(0, 4)}`,
    createdAt: new Date().toISOString(),
    temp: String(raw.temp || "").trim().toUpperCase(),
    cat: String(raw.cat || "").trim(),
    p1: cleanName(raw.p1),
    p2: cleanName(raw.p2),
    days,
    note,
  };
  const mail1 = buildMail(raw.mail1local ?? String(raw.mail1 || "").split("@")[0], raw.mail1domain ?? String(raw.mail1 || "").split("@")[1]);
  const mail2 = buildMail(raw.mail2local ?? String(raw.mail2 || "").split("@")[0], raw.mail2domain ?? String(raw.mail2 || "").split("@")[1]);
  const contact = {
    tel1: cleanPhone(raw.tel1),
    tel2: cleanPhone(raw.tel2),
    mail1,
    mail2,
  };
  if (!pair.p1 || !pair.p2) throw new Error("Completá los dos integrantes de la pareja.");
  if (fold(pair.p1) === fold(pair.p2)) throw new Error("Los dos integrantes no pueden ser la misma persona.");
  if (contact.tel1.length < 8 || contact.tel2.length < 8) {
    throw new Error("Dejá el WhatsApp de cada integrante, con característica (ej. 343 555 0000).");
  }
  if (!mail1 || !mail2) throw new Error("Completá el mail de cada integrante.");
  const mail1Error = validateMail(mail1);
  if (mail1Error) throw new Error(`Mail del primer integrante: ${mail1Error}`);
  const mail2Error = validateMail(mail2);
  if (mail2Error) throw new Error(`Mail del segundo integrante: ${mail2Error}`);
  if (!CATS.includes(pair.cat)) throw new Error("Elegí la categoría.");
  if (!/^T\d{1,3}$/.test(pair.temp)) throw new Error("Temporada inválida.");
  const dayError = validateDays(days);
  if (dayError) throw new Error(dayError);
  const state = await registrationState(env);
  if (!state.open) throw new Error(state.message);
  if (!env.AUTH_KV) throw new Error("Falta configurar el guardado de contactos y comprobantes.");
  // Validar comprobante antes de grabar la pareja.
  const receiptMime = String(raw.receiptMime || raw.mime || "").toLowerCase();
  const receiptData = cleanReceiptData(raw.receiptData || raw.receipt || "");
  if (!PAY_MIME.test(receiptMime)) throw new Error("El comprobante tiene que ser una imagen (JPG/PNG) o un PDF.");
  if (!receiptData) throw new Error("Adjuntá el comprobante de pago o abono de la inscripción.");
  if (receiptData.length > MAX_RECEIPT_B64) {
    throw new Error("El comprobante es muy pesado. Sacá una foto más liviana (menos de 1,5 MB).");
  }
  if (!receiptLooksValid(receiptMime, receiptData)) {
    throw new Error("El archivo no parece una imagen o PDF válido. Probá con otra foto del comprobante.");
  }
  const duplicateOf = (rows) => rows.find((row) => row.temp === pair.temp && pairKey(row) === pairKey(pair));
  const first = duplicateOf((await readPairs(env)).json);
  if (first) throw new Error(`Esta pareja ya está inscrita en ${first.cat}: no hace falta inscribirla de nuevo.`);
  // Contacto y comprobante van antes que la pareja: si KV falla (cuota), no queda
  // una pareja publicada sin WhatsApp ni pago. Si el commit no sale, se borran.
  await env.AUTH_KV.put(`contact:${pair.id}`, "", { metadata: contact });
  await savePayment(env, pair.id, { receiptMime, receiptData });
  await meterBump(env, { writes: 2 });
  const undoKv = async () => {
    await Promise.allSettled([env.AUTH_KV.delete(`contact:${pair.id}`), deletePayment(env, pair.id)]);
  };
  for (let attempt = 0; attempt < 6; attempt++) {
    let file;
    try {
      file = await readPairs(env);
    } catch (err) {
      await undoKv();
      throw err;
    }
    const same = duplicateOf(file.json);
    if (same) {
      await undoKv();
      throw new Error(`Esta pareja ya está inscrita en ${same.cat}: no hace falta inscribirla de nuevo.`);
    }
    let saved;
    try {
      const nextPairs = [...file.json, pair];
      const rankFile = await readData(env, RANK_PATH, []);
      const rankRows = Array.isArray(rankFile.json) ? structuredClone(rankFile.json) : [];
      const added = addPairsToRanking(rankRows, [pair]);
      // Parejas + ranking en el MISMO commit: no puede quedar una sin la otra.
      const files = [{ path: PAIRS_PATH, content: nextPairs }];
      if (added.length) files.push({ path: RANK_PATH, content: rankRows });
      saved = await writeFiles(
        env,
        files,
        added.length
          ? `Inscribe a ${pair.p1} / ${pair.p2} en ${pair.cat} y lo suma al ranking.`
          : `Inscribe a ${pair.p1} / ${pair.p2} en ${pair.cat}.`
      );
    } catch (err) {
      await undoKv();
      throw err;
    }
    if (saved) {
      await caches.default.delete(PAIRS_CACHE);
      // La clave de horarios la genera el admin al abrir Modificación de horarios: un solo escritor.
      return { ok: true, pair: { id: pair.id, p1: pair.p1, p2: pair.p2, cat: pair.cat } };
    }
    await new Promise((r) => setTimeout(r, 400 * (attempt + 1)));
  }
  await undoKv();
  throw new Error("Hubo muchos envíos juntos. Probá de nuevo en unos segundos.");
}

export async function listPairs(env) {
  const cached = await caches.default.match(PAIRS_CACHE);
  if (cached) return cached.json();
  const file = await readPairs(env);
  const list = file.json.map((p) => ({
    id: p.id,
    temp: p.temp,
    cat: p.cat,
    p1: p.p1,
    p2: p.p2,
    days: p.days && typeof p.days === "object" ? p.days : {},
  }));
  await caches.default.put(
    PAIRS_CACHE,
    new Response(JSON.stringify(list), { headers: { "Content-Type": "application/json", "Cache-Control": "max-age=30" } })
  );
  return list;
}

const PAY_MIME = /^(image\/(jpeg|jpg|png|webp|gif)|application\/pdf)$/i;
const MAX_RECEIPT_B64 = 1_900_000;

function cleanReceiptData(raw) {
  return String(raw || "")
    .replace(/^data:[^;]+;base64,/i, "")
    .replace(/\s+/g, "");
}

async function savePayment(env, pairId, raw) {
  if (!env.AUTH_KV) throw new Error("Falta configurar el guardado de comprobantes.");
  if (!/^p[a-z0-9]{4,30}$/i.test(String(pairId || ""))) throw new Error("Pareja inválida.");
  const mime = String(raw.receiptMime || raw.mime || "image/jpeg").toLowerCase();
  const data = cleanReceiptData(raw.receiptData || raw.receipt || "");
  if (!PAY_MIME.test(mime)) throw new Error("El comprobante tiene que ser una imagen (JPG/PNG) o un PDF.");
  if (!data) throw new Error("Adjuntá el comprobante de pago o abono de la inscripción.");
  if (data.length > MAX_RECEIPT_B64) throw new Error("El comprobante es muy pesado. Sacá una foto más liviana (menos de 1,5 MB).");
  if (!receiptLooksValid(mime, data)) {
    throw new Error("El archivo no parece una imagen o PDF válido. Probá con otra foto del comprobante.");
  }
  const entry = {
    mime: mime === "image/jpg" ? "image/jpeg" : mime,
    data,
    verified: true,
    at: new Date().toISOString(),
  };
  await env.AUTH_KV.put(`pay:${pairId}`, JSON.stringify(entry), {
    metadata: { verified: true, mime: entry.mime, at: entry.at, hasReceipt: true },
  });
  return { ok: true, verified: true, hasReceipt: true };
}

export async function listPayments(env) {
  if (!env.AUTH_KV) return {};
  const out = {};
  let cursor;
  do {
    const page = await kvList(env, { prefix: "pay:", cursor });
    for (const key of page.keys) {
      const id = key.name.slice("pay:".length);
      const meta = key.metadata || {};
      const hasReceipt =
        typeof meta.hasReceipt === "boolean" ? meta.hasReceipt : Boolean(meta.mime);
      out[id] = {
        hasReceipt,
        verified: meta.forcedUnverified ? false : Boolean(meta.verified) || hasReceipt,
        mime: meta.mime || "",
        at: meta.at || "",
      };
    }
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);
  await rememberKvCount(env, "payments", Object.keys(out).length);
  return out;
}

export async function readPayment(env, id) {
  if (!env.AUTH_KV) throw new Error("Falta configurar el guardado de comprobantes.");
  if (!/^p[a-z0-9]{4,30}$/i.test(String(id || ""))) throw new Error("Pareja inválida.");
  const raw = await env.AUTH_KV.get(`pay:${id}`, "json");
  if (!raw || !raw.data) throw new Error("No hay comprobante para esa pareja.");
  return {
    id,
    mime: raw.mime || "image/jpeg",
    data: raw.data,
    verified: Boolean(raw.verified),
    at: raw.at || "",
  };
}

export async function setPaymentVerified(env, id, verified) {
  if (!env.AUTH_KV) throw new Error("Falta configurar el guardado de comprobantes.");
  if (!/^p[a-z0-9]{4,30}$/i.test(String(id || ""))) throw new Error("Pareja inválida.");
  const raw = (await env.AUTH_KV.get(`pay:${id}`, "json")) || {};
  const next = {
    mime: raw.mime || "",
    data: raw.data || "",
    verified: Boolean(verified),
    at: raw.at || new Date().toISOString(),
    note: raw.note || (raw.data ? "" : "manual"),
  };
  await env.AUTH_KV.put(`pay:${id}`, JSON.stringify(next), {
    metadata: {
      verified: next.verified,
      forcedUnverified: !next.verified,
      mime: next.mime || "",
      at: next.at,
      hasReceipt: Boolean(next.data),
    },
  });
  return { ok: true, verified: next.verified, hasReceipt: Boolean(next.data) };
}

export async function deletePayment(env, id) {
  if (!env.AUTH_KV) return;
  if (!/^p[a-z0-9]{4,30}$/i.test(String(id || ""))) return;
  await env.AUTH_KV.delete(`pay:${id}`);
}

export async function saveAcademy(env, raw) {
  if (!env.AUTH_KV) throw new Error("Falta configurar el guardado de inscripciones.");
  const entry = {
    id: `a${Date.now().toString(36)}${crypto.randomUUID().slice(0, 4)}`,
    createdAt: new Date().toISOString(),
    para: raw.para === "Infantiles" ? "Infantiles" : "Adultos",
    nombre: cleanName(raw.nombre),
    tel: cleanPhone(raw.tel),
    edad: clip(raw.edad, 3).replace(/\D/g, ""),
    nivel: clip(raw.nivel, 40),
    sede: clip(raw.sede, 60),
    horario: clip(raw.horario, 120),
    nota: clip(raw.nota, 500),
  };
  if (!entry.nombre) throw new Error("Completá el nombre.");
  if (entry.tel.length < 8) throw new Error("Dejá un WhatsApp con característica (ej. 343 555 0000).");
  if (entry.para === "Infantiles" && !entry.edad) throw new Error("Para infantiles, completá la edad.");
  await env.AUTH_KV.put(`acad:${entry.id}`, JSON.stringify(entry));
  return { ok: true };
}

export async function listAcademy(env) {
  if (!env.AUTH_KV) return [];
  const out = [];
  let cursor;
  do {
    const page = await kvList(env, { prefix: "acad:", cursor });
    const values = await Promise.all(page.keys.map((key) => env.AUTH_KV.get(key.name)));
    for (const value of values) {
      try {
        if (value) out.push(JSON.parse(value));
      } catch {
        /* una entrada vieja mal grabada no frena el listado */
      }
    }
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);
  out.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
  await rememberKvCount(env, "academia", out.length);
  return out;
}

export async function deleteAcademy(env, id) {
  if (!env.AUTH_KV) throw new Error("Falta configurar el guardado de inscripciones.");
  if (!/^a[a-z0-9]{6,40}$/.test(String(id || ""))) throw new Error("Inscripción inválida.");
  await env.AUTH_KV.delete(`acad:${id}`);
  return { ok: true };
}

export async function listContacts(env) {
  if (!env.AUTH_KV) return {};
  const out = {};
  let cursor;
  do {
    const page = await kvList(env, { prefix: "contact:", cursor });
    for (const key of page.keys) out[key.name.slice("contact:".length)] = key.metadata || {};
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);
  await rememberKvCount(env, "contacts", Object.keys(out).length);
  return out;
}

export async function saveContacts(env, raw) {
  if (!env.AUTH_KV) throw new Error("Falta configurar el guardado de contactos.");
  const entries = Object.entries(raw && typeof raw === "object" ? raw : {});
  if (entries.length > 500) throw new Error("Demasiados contactos juntos.");
  let writes = 0;
  for (const [id, value] of entries) {
    if (!/^p[a-z0-9]{4,30}$/.test(id)) continue;
    writes += 1;
    const mail1 = buildMail(
      value?.mail1local ?? String(value?.mail1 || "").split("@")[0],
      value?.mail1domain ?? String(value?.mail1 || "").split("@")[1]
    );
    const mail2 = buildMail(
      value?.mail2local ?? String(value?.mail2 || "").split("@")[0],
      value?.mail2domain ?? String(value?.mail2 || "").split("@")[1]
    );
    const contact = {
      tel1: cleanPhone(value?.tel1),
      tel2: cleanPhone(value?.tel2),
      mail1,
      mail2,
    };
    if (!value || (!contact.tel1 && !contact.tel2 && !contact.mail1 && !contact.mail2)) {
      await env.AUTH_KV.delete(`contact:${id}`);
    } else {
      await env.AUTH_KV.put(`contact:${id}`, "", { metadata: contact });
    }
  }
  if (writes) await meterBump(env, { writes });
  return { ok: true };
}
