/** Mail de la tienda por SMTP de Gmail (puerto 465). La clave vive en STORE_MAIL_PASS. */
import { connect } from "cloudflare:sockets";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function bytes(text) {
  return encoder.encode(text);
}

function b64(text) {
  const raw = encoder.encode(text);
  let bin = "";
  for (const byte of raw) bin += String.fromCharCode(byte);
  return btoa(bin);
}

async function readReply(reader, state) {
  while (true) {
    const lines = state.buf.split(/\r?\n/);
    const filled = lines.filter((line) => line.length);
    const last = filled[filled.length - 1] || "";
    if (/^\d{3} /.test(last)) {
      const code = Number(last.slice(0, 3));
      const text = state.buf;
      state.buf = "";
      return { code, text };
    }
    const { value, done } = await reader.read();
    if (done) return { code: 0, text: state.buf };
    state.buf += decoder.decode(value, { stream: true });
  }
}

async function sendLine(writer, reader, state, line) {
  await writer.write(bytes(`${line}\r\n`));
  return readReply(reader, state);
}

function expect(reply, codes, step) {
  if (!codes.includes(reply.code)) {
    const detail = String(reply.text || "").replace(/\s+/g, " ").slice(0, 180);
    throw new Error(`No se pudo enviar el mail (${step} ${reply.code || "sin respuesta"}). ${detail}`);
  }
}

export async function sendStoreMail(env, { to, subject, html }) {
  const user = String(env.STORE_MAIL_USER || "padelfbtienda@gmail.com").trim();
  const pass = String(env.STORE_MAIL_PASS || "");
  if (!pass) throw new Error("Falta configurar el correo de la tienda.");
  const socket = connect({ hostname: "smtp.gmail.com", port: 465 }, { secureTransport: "on" });
  const reader = socket.readable.getReader();
  const writer = socket.writable.getWriter();
  const state = { buf: "" };
  try {
    expect(await readReply(reader, state), [220], "conexión");
    expect(await sendLine(writer, reader, state, "EHLO padelfb"), [250], "saludo");
    expect(await sendLine(writer, reader, state, "AUTH LOGIN"), [334], "auth");
    expect(await sendLine(writer, reader, state, b64(user)), [334], "usuario");
    expect(await sendLine(writer, reader, state, b64(pass)), [235], "clave");
    expect(await sendLine(writer, reader, state, `MAIL FROM:<${user}>`), [250], "remitente");
    expect(await sendLine(writer, reader, state, `RCPT TO:<${to}>`), [250, 251], "destinatario");
    expect(await sendLine(writer, reader, state, "DATA"), [354], "datos");
    const body = [
      `From: Padel FB Tienda <${user}>`,
      `To: ${to}`,
      `Subject: =?UTF-8?B?${b64(subject)}?=`,
      "MIME-Version: 1.0",
      "Content-Type: text/html; charset=UTF-8",
      "Content-Transfer-Encoding: 8bit",
      "",
      html.replace(/^\./gm, ".."),
      ".",
    ].join("\r\n");
    await writer.write(bytes(body + "\r\n"));
    expect(await readReply(reader, state), [250], "envío");
    await sendLine(writer, reader, state, "QUIT").catch(() => {});
  } finally {
    try {
      await writer.close();
    } catch {
      /* el socket ya cerró */
    }
    reader.releaseLock();
  }
}
