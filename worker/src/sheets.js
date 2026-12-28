/** Google Sheets: lectura de canchas y escritura de pestañas (fixture, pendientes, canchas libres). */
import { mergeDriveFixtureRows, parseDriveSheetValues, sortDriveFixtureRows } from "../../src/lib/drive-sheet.js";
import { encodeBase64Url } from "./core.js";

function pemToArrayBuffer(pem) {
  const b64 = String(pem || "")
    .replace(/-----BEGIN [^-]+-----/g, "")
    .replace(/-----END [^-]+-----/g, "")
    .replace(/\s+/g, "");
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes.buffer;
}

function csvEscape(cell) {
  const s = String(cell ?? "");
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function sheetValuesToCsv(values = []) {
  return values.map((row) => (row || []).map(csvEscape).join(",")).join("\n");
}

async function googleServiceAccount(env) {
  const raw = String(env.GOOGLE_SERVICE_ACCOUNT || "").trim();
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    const err = new Error("El secret GOOGLE_SERVICE_ACCOUNT no es un JSON válido.");
    err.status = 500;
    throw err;
  }
}

async function googleAccessToken(sa, scope = "https://www.googleapis.com/auth/spreadsheets.readonly") {
  const now = Math.floor(Date.now() / 1000);
  const header = encodeBase64Url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const claim = encodeBase64Url(
    JSON.stringify({
      iss: sa.client_email,
      scope,
      aud: "https://oauth2.googleapis.com/token",
      iat: now,
      exp: now + 3600,
    })
  );
  const unsigned = `${header}.${claim}`;
  const key = await crypto.subtle.importKey(
    "pkcs8",
    pemToArrayBuffer(sa.private_key),
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, new TextEncoder().encode(unsigned));
  const jwt = `${unsigned}.${encodeBase64Url(new Uint8Array(sig))}`;
  const tokenRes = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion: jwt,
    }),
  });
  const tokenJson = await tokenRes.json().catch(() => ({}));
  if (!tokenRes.ok || !tokenJson.access_token) {
    const err = new Error(tokenJson.error_description || tokenJson.error || "No se pudo autenticar con Google.");
    err.status = 502;
    throw err;
  }
  return tokenJson.access_token;
}

/** Google a veces guarda horas como Date(1899,11,30,14,30,0); usamos f o parseamos v. */
function gvizCellText(cell) {
  if (!cell) return "";
  if (cell.f != null && String(cell.f).trim() !== "") return String(cell.f).trim();
  const v = cell.v;
  if (v == null || v === "") return "";
  if (typeof v === "string") {
    const m = v.match(/^Date\((\d+),(\d+),(\d+),(\d+),(\d+),(\d+)\)$/);
    if (m) {
      const hh = String(Number(m[4])).padStart(2, "0");
      const mm = String(Number(m[5])).padStart(2, "0");
      return `${hh}:${mm}`;
    }
    return v.trim();
  }
  if (typeof v === "number" && v > 0 && v < 1) {
    // fracción de día
    const mins = Math.round(v * 24 * 60);
    return `${String(Math.floor(mins / 60)).padStart(2, "0")}:${String(mins % 60).padStart(2, "0")}`;
  }
  return String(v).trim();
}

function gvizTableToCsv(table) {
  const cols = (table?.cols || []).map((c) => c.label || c.id || "");
  const rows = (table?.rows || []).map((r) => (r.c || []).map(gvizCellText));
  const header = cols.length ? cols : ["Complejo", "Cancha", "Dia", "Horario"];
  return sheetValuesToCsv([header, ...rows]);
}

/** Mapa nombre de pestaña → gid desde la vista pública (export CSV necesita gid, no el título). */
async function resolvePublicSheetGid(sheetId, week) {
  const want = String(week || "")
    .trim()
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "");
  if (!want) return null;
  const url = `https://docs.google.com/spreadsheets/d/${encodeURIComponent(sheetId)}/htmlview`;
  const res = await fetch(url, {
    redirect: "follow",
    headers: { "User-Agent": "padel-fb-api/1.0", Accept: "text/html,*/*" },
  });
  const html = await res.text();
  if (!res.ok || /accounts\.google\.com/i.test(html) || /Sign in/i.test(html)) return null;
  const re = /items\.push\(\{name:\s*"([^"]+)"[\s\S]*?gid:\s*"(\d+)"/g;
  let m;
  while ((m = re.exec(html))) {
    const name = String(m[1] || "")
      .trim()
      .toLowerCase()
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "");
    if (name === want) return m[2];
  }
  return null;
}

/**
 * Lee pestaña Fecha N.
 * Preferimos export?format=csv&gid=… (respeta rangos tipo 16:30 - 18:00).
 * gviz pierde Horario cuando la columna es datetime; queda de respaldo con SA.
 */
export async function readCourtsSheetCsv(env, sheetId, week) {
  let exportFailed = false;
  try {
    const gid = await resolvePublicSheetGid(sheetId, week);
    if (gid != null) {
      const exportUrl =
        `https://docs.google.com/spreadsheets/d/${encodeURIComponent(sheetId)}/export` +
        `?format=csv&gid=${encodeURIComponent(gid)}`;
      const exportRes = await fetch(exportUrl, {
        redirect: "follow",
        headers: { "User-Agent": "padel-fb-api/1.0", Accept: "text/csv,text/plain,*/*" },
      });
      const exportCsv = await exportRes.text();
      const exportHtml =
        /<!DOCTYPE html>/i.test(exportCsv) ||
        /accounts\.google\.com/i.test(exportCsv) ||
        /Sign in/i.test(exportCsv);
      if (exportRes.ok && !exportHtml && String(exportCsv || "").trim()) return exportCsv;
      exportFailed = true;
    } else {
      exportFailed = true;
    }
  } catch {
    exportFailed = true;
  }

  const jsonUrl =
    `https://docs.google.com/spreadsheets/d/${encodeURIComponent(sheetId)}/gviz/tq` +
    `?tqx=out:json&sheet=${encodeURIComponent(week)}`;
  const jsonRes = await fetch(jsonUrl, {
    redirect: "follow",
    headers: { "User-Agent": "padel-fb-api/1.0", Accept: "application/json,text/plain,*/*" },
  });
  const raw = await jsonRes.text();
  const looksHtml = /<!DOCTYPE html>/i.test(raw) || /accounts\.google\.com/i.test(raw) || /Sign in/i.test(raw);
  if (jsonRes.ok && !looksHtml) {
    const m = raw.match(/setResponse\((\{[\s\S]*\})\);?\s*$/);
    if (m) {
      try {
        const payload = JSON.parse(m[1]);
        if (payload?.table) return gvizTableToCsv(payload.table);
      } catch {
        /* sigue con CSV gviz */
      }
    }
  }

  const csvUrl =
    `https://docs.google.com/spreadsheets/d/${encodeURIComponent(sheetId)}/gviz/tq` +
    `?tqx=out:csv&sheet=${encodeURIComponent(week)}`;
  const upstream = await fetch(csvUrl, {
    redirect: "follow",
    headers: { "User-Agent": "padel-fb-api/1.0", Accept: "text/csv,text/plain,*/*" },
  });
  const csv = await upstream.text();
  const csvHtml = /<!DOCTYPE html>/i.test(csv) || /accounts\.google\.com/i.test(csv) || /Sign in/i.test(csv);
  if (upstream.ok && !csvHtml && String(csv || "").trim()) return csv;

  const sa = await googleServiceAccount(env);
  if (!sa?.client_email || !sa?.private_key) {
    const err = new Error(
      looksHtml || csvHtml || exportFailed || !upstream.ok
        ? `No se pudo leer «${week}». Compartí el Sheet como «Cualquiera con el enlace» (Lector) y que la pestaña se llame exactamente «${week}».`
        : `La hoja «${week}» está vacía o no existe.`
    );
    err.status = looksHtml || csvHtml || exportFailed ? 403 : upstream.ok ? 404 : 502;
    throw err;
  }
  const accessToken = await googleAccessToken(sa);
  const range = `'${String(week).replace(/'/g, "''")}'!A:D`;
  const apiUrl =
    `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(sheetId)}/values/` +
    `${encodeURIComponent(range)}?majorDimension=ROWS&valueRenderOption=FORMATTED_VALUE`;
  const res = await fetch(apiUrl, {
    headers: { Authorization: `Bearer ${accessToken}`, Accept: "application/json" },
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const msg = data.error?.message || `Google Sheets ${res.status}`;
    const err = new Error(msg);
    err.status = res.status === 404 ? 404 : 502;
    throw err;
  }
  return sheetValuesToCsv(data.values || []);
}

const FIXTURE_DRIVE_HEADERS = [
  "Fecha",
  "Dia",
  "Horario",
  "Categoria",
  "Complejo",
  "Cancha",
  "Pareja 1",
  "Pareja 2",
  "Resultado",
];

export const FIXED_FIXTURE_DRIVE_SHEET = "1OI6ogfmdOAQ5mz3JqP482cDPT_xp-PjWdE07k54AAiQ";

const FIXTURE_DRIVE_HEADER_KEY = {
  Fecha: "fecha",
  Dia: "dia",
  Horario: "horario",
  Categoria: "categoria",
  Complejo: "complejo",
  Cancha: "cancha",
  "Pareja 1": "pareja1",
  "Pareja 2": "pareja2",
  Resultado: "resultado",
};

function sheetsAuthError(msg, sa, status) {
  const err = new Error(
    /permission|forbidden|403/i.test(String(msg || ""))
      ? `Sin permiso de edición. Compartí el Sheet con ${sa.client_email} como Editor.`
      : msg || "Error de Google Sheets."
  );
  err.status = status === 403 ? 403 : status && status >= 400 ? status : 502;
  return err;
}

async function sheetsFetch(accessToken, url, { method = "GET", body } = {}) {
  const res = await fetch(url, {
    method,
    headers: {
      Authorization: `Bearer ${accessToken}`,
      Accept: "application/json",
      ...(body != null ? { "Content-Type": "application/json" } : {}),
    },
    ...(body != null ? { body: typeof body === "string" ? body : JSON.stringify(body) } : {}),
  });
  const json = await res.json().catch(() => ({}));
  return { res, json };
}

/** Nombre de pestaña seguro (máx 100 chars; sin : \\ / ? * [ ]). */
function fixtureSheetTitle(week) {
  const raw = String(week || "Fixture")
    .trim()
    .replace(/[:\\/?*[\]]+/g, " ")
    .replace(/\s+/g, " ")
    .slice(0, 100);
  return raw || "Fixture";
}

function isDefaultSheetTitle(title) {
  const t = String(title || "").trim().toLowerCase();
  return !t || t === "hoja 1" || t === "sheet1" || t === "sheet 1";
}

/** Encabezado + datos centrados, filtro, y columnas autoajustadas (con anchos mínimos). */
function driveSheetFormatRequests({ tabId, cols, endRow, minWidths = [], headerBackground, headerForeground }) {
  const dataEnd = Math.max(endRow, 2);
  const requests = [
    {
      repeatCell: {
        range: { sheetId: tabId, startRowIndex: 0, endRowIndex: 1, startColumnIndex: 0, endColumnIndex: cols },
        cell: {
          userEnteredFormat: {
            textFormat: {
              bold: true,
              fontSize: 11,
              ...(headerForeground ? { foregroundColor: headerForeground } : {}),
            },
            backgroundColor: headerBackground || { red: 0.93, green: 0.95, blue: 0.9 },
            horizontalAlignment: "CENTER",
            verticalAlignment: "MIDDLE",
          },
        },
        fields: "userEnteredFormat(textFormat,backgroundColor,horizontalAlignment,verticalAlignment)",
      },
    },
    {
      updateSheetProperties: {
        properties: { sheetId: tabId, gridProperties: { frozenRowCount: 1 } },
        fields: "gridProperties.frozenRowCount",
      },
    },
    {
      setBasicFilter: {
        filter: {
          range: {
            sheetId: tabId,
            startRowIndex: 0,
            endRowIndex: dataEnd,
            startColumnIndex: 0,
            endColumnIndex: cols,
          },
        },
      },
    },
    {
      repeatCell: {
        range: {
          sheetId: tabId,
          startRowIndex: 1,
          endRowIndex: dataEnd,
          startColumnIndex: 0,
          endColumnIndex: cols,
        },
        cell: {
          userEnteredFormat: {
            textFormat: { bold: false, fontSize: 10 },
            horizontalAlignment: "CENTER",
            verticalAlignment: "MIDDLE",
            wrapStrategy: "WRAP",
          },
        },
        fields: "userEnteredFormat(textFormat,horizontalAlignment,verticalAlignment,wrapStrategy)",
      },
    },
    {
      autoResizeDimensions: {
        dimensions: { sheetId: tabId, dimension: "COLUMNS", startIndex: 0, endIndex: cols },
      },
    },
  ];
  for (let i = 0; i < cols; i++) {
    const px = Number(minWidths[i]) || 120;
    requests.push({
      updateDimensionProperties: {
        range: { sheetId: tabId, dimension: "COLUMNS", startIndex: i, endIndex: i + 1 },
        properties: { pixelSize: px },
        fields: "pixelSize",
      },
    });
  }
  return requests;
}

/**
 * Escribe el fixture (sin pendientes) en una pestaña = nombre de la fecha.
 * Crea la hoja si no existe y la deja primera (izq); las fechas viejas quedan a la derecha.
 * Encabezado en negrita, fila congelada, columnas autoajustadas.
 * Las filas que ya tienen resultado no se modifican ni se borran.
 */
export async function writeFixtureDriveSheet(env, { sheetId, week = "", rows = [], mode = "complejo" } = {}) {
  if (!Array.isArray(rows) || !rows.length) {
    const err = new Error("No hay partidos con rival para pegar. La hoja de resultados no se tocó.");
    err.status = 400;
    throw err;
  }
  const id = String(sheetId || env.FIXTURE_DRIVE_SHEET_ID || FIXED_FIXTURE_DRIVE_SHEET)
    .trim()
    .replace(/^.*\/spreadsheets\/d\//i, "")
    .replace(/\/.*$/, "");
  if (!/^[a-zA-Z0-9-_]{20,}$/.test(id)) {
    const err = new Error("ID de Google Sheet inválido.");
    err.status = 400;
    throw err;
  }
  const sa = await googleServiceAccount(env);
  if (!sa?.client_email || !sa?.private_key) {
    const err = new Error(
      "Falta el secret GOOGLE_SERVICE_ACCOUNT en el Worker para escribir el Sheet."
    );
    err.status = 500;
    throw err;
  }
  const accessToken = await googleAccessToken(sa, "https://www.googleapis.com/auth/spreadsheets");
  const title = fixtureSheetTitle(week);
  const quoted = `'${title.replace(/'/g, "''")}'`;
  const cols = FIXTURE_DRIVE_HEADERS.length;
  const lastCol = String.fromCharCode("A".charCodeAt(0) + cols - 1); // I

  const meta = await sheetsFetch(
    accessToken,
    `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(id)}?fields=sheets.properties(sheetId,title,index)`
  );
  if (!meta.res.ok) {
    throw sheetsAuthError(meta.json.error?.message || `Google Sheets ${meta.res.status}`, sa, meta.res.status);
  }

  let tabId = null;
  let tabIndex = null;
  const want = title.toLowerCase();
  for (const s of meta.json.sheets || []) {
    const t = String(s?.properties?.title || "");
    if (t.toLowerCase() === want) {
      tabId = s.properties.sheetId;
      tabIndex = s.properties.index;
      break;
    }
  }

  if (tabId == null) {
    // index: 0 → la fecha nueva queda primera; las anteriores se corren a la derecha.
    const created = await sheetsFetch(
      accessToken,
      `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(id)}:batchUpdate`,
      {
        method: "POST",
        body: {
          requests: [
            {
              addSheet: {
                properties: {
                  title,
                  index: 0,
                  gridProperties: { frozenRowCount: 1, columnCount: cols, rowCount: Math.max(50, (rows?.length || 0) + 20) },
                },
              },
            },
          ],
        },
      }
    );
    if (!created.res.ok) {
      throw sheetsAuthError(created.json.error?.message || `No se pudo crear la hoja «${title}».`, sa, created.res.status);
    }
    tabId = created.json.replies?.[0]?.addSheet?.properties?.sheetId;
    tabIndex = 0;
    if (tabId == null) {
      const err = new Error(`No se pudo crear la hoja «${title}».`);
      err.status = 502;
      throw err;
    }
  } else if (tabIndex !== 0) {
    // Re-pegar una fecha ya existente: también la trae al frente.
    const moved = await sheetsFetch(
      accessToken,
      `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(id)}:batchUpdate`,
      {
        method: "POST",
        body: {
          requests: [
            {
              updateSheetProperties: {
                properties: { sheetId: tabId, index: 0 },
                fields: "index",
              },
            },
          ],
        },
      }
    );
    if (!moved.res.ok) {
      console.warn("fixture drive tab order", moved.json.error?.message || moved.res.status);
    } else {
      tabIndex = 0;
    }
  }

  let existingValues = [];
  if (tabId != null) {
    const read = await sheetsFetch(
      accessToken,
      `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(id)}/values/${encodeURIComponent(`${quoted}!A:${lastCol}`)}` +
        `?majorDimension=ROWS&valueRenderOption=FORMATTED_VALUE`
    );
    if (!read.res.ok) {
      throw sheetsAuthError(
        read.json.error?.message || `No se pudo leer «${title}» antes de pegar.`,
        sa,
        read.res.status
      );
    }
    existingValues = read.json.values || [];
  }

  const incoming = (rows || []).map((r) => {
    const obj = {};
    for (const h of FIXTURE_DRIVE_HEADERS) {
      const key = FIXTURE_DRIVE_HEADER_KEY[h];
      obj[key] = String(r?.[key] ?? r?.[h] ?? "");
    }
    return obj;
  });
  const merged = mergeDriveFixtureRows(parseDriveSheetValues(existingValues), incoming);
  // El merge deja los partidos nuevos al final para no pisar un resultado. Después se reordenan.
  const ordered = sortDriveFixtureRows(merged.rows, mode || "complejo");
  const values = [
    FIXTURE_DRIVE_HEADERS,
    ...ordered.map((r) => FIXTURE_DRIVE_HEADERS.map((h) => String(r?.[FIXTURE_DRIVE_HEADER_KEY[h]] ?? ""))),
  ];
  const previousDataRows = existingValues.length > 0 ? Math.max(0, existingValues.length - 1) : 0;
  const pad = Math.max(0, previousDataRows - merged.rows.length);
  const writeValues = values.concat(Array.from({ length: pad }, () => Array(cols).fill("")));
  const endRow = values.length;

  const update = await sheetsFetch(
    accessToken,
    `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(id)}/values/${encodeURIComponent(`${quoted}!A1`)}` +
      `?valueInputOption=RAW`,
    { method: "PUT", body: { values: writeValues } }
  );
  if (!update.res.ok) {
    throw sheetsAuthError(update.json.error?.message || `No se pudo escribir «${title}».`, sa, update.res.status);
  }

  // Formato: todo centrado, columnas expandidas.
  const format = await sheetsFetch(
    accessToken,
    `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(id)}:batchUpdate`,
    {
      method: "POST",
      body: {
        requests: driveSheetFormatRequests({
          tabId,
          cols,
          endRow,
          // Fecha, Día, Horario, Cat, Complejo, Cancha, Pareja1, Pareja2, Resultado
          minWidths: [110, 110, 130, 130, 160, 100, 280, 280, 120],
        }),
      },
    }
  );
  if (!format.res.ok) {
    // Datos ya escritos: no fallamos el pegado por un tema cosmético.
    console.warn("fixture drive format", format.json.error?.message || format.res.status);
  }

  return {
    ok: true,
    sheetId: id,
    sheet: title,
    gid: tabId,
    rows: Math.max(0, values.length - 1),
    kept: merged.kept,
    url: `https://docs.google.com/spreadsheets/d/${id}/edit#gid=${tabId}`,
  };
}

const PENDING_DRIVE_HEADERS = ["Fecha", "Categoria", "Pareja", "WhatsApp 1", "WhatsApp 2", "Puede", "Nota"];
const PENDING_DRIVE_HEADER_KEY = {
  Fecha: "fecha",
  Categoria: "categoria",
  Pareja: "pareja",
  "WhatsApp 1": "whatsapp1",
  "WhatsApp 2": "whatsapp2",
  Puede: "puede",
  Nota: "nota",
};
const PENDING_DRIVE_MIN_WIDTHS = [110, 140, 280, 140, 140, 260, 320];
const FREE_COURTS_DRIVE_HEADERS = ["Fecha", "Dia", "Horario", "Complejo", "Cancha"];
const FREE_COURTS_DRIVE_HEADER_KEY = {
  Fecha: "fecha",
  Dia: "dia",
  Horario: "horario",
  Complejo: "complejo",
  Cancha: "cancha",
};
const FREE_COURTS_DRIVE_MIN_WIDTHS = [110, 110, 140, 180, 120];
export const FIXED_PENDING_DRIVE_SHEET = "1-iy8HSNkDDUJg4do08aydAK1MMtfhqrWmO4PGebkxe4";
export const FIXED_RECOVER_DRIVE_SHEET = "1M4OMDttW86SdOixs-uCbXyZLoPSbf-YLylZO7qwkYrQ";
export const FIXED_FREE_COURTS_DRIVE_SHEET = "1yLTWLdIfrZXuho8dwXdYVuJKcDMLEHxymHXMdIv1hAs";

/**
 * Pega filas en un sheet auxiliar (pendientes, recuperan, complejos libres), una pestaña por fecha.
 * Reemplaza esa pestaña: lo que ya no figura deja de aparecer.
 * No escribe el sheet de resultados.
 */
async function writeTabDriveSheet(
  env,
  {
    sheetId,
    week = "",
    rows = [],
    label = "Sheet",
    fallbackId = "",
    headers = PENDING_DRIVE_HEADERS,
    headerKey = PENDING_DRIVE_HEADER_KEY,
    minWidths = PENDING_DRIVE_MIN_WIDTHS,
  } = {}
) {
  const id = String(sheetId || fallbackId || "")
    .trim()
    .replace(/^.*\/spreadsheets\/d\//i, "")
    .replace(/\/.*$/, "");
  if (!/^[a-zA-Z0-9-_]{20,}$/.test(id)) {
    const err = new Error(`ID del Sheet ${label} inválido.`);
    err.status = 400;
    throw err;
  }
  const colsHeaders = Array.isArray(headers) && headers.length ? headers : PENDING_DRIVE_HEADERS;
  const keyMap = headerKey && typeof headerKey === "object" ? headerKey : PENDING_DRIVE_HEADER_KEY;
  const sa = await googleServiceAccount(env);
  if (!sa?.client_email || !sa?.private_key) {
    const err = new Error("Falta el secret GOOGLE_SERVICE_ACCOUNT en el Worker para escribir el Sheet.");
    err.status = 500;
    throw err;
  }
  const accessToken = await googleAccessToken(sa, "https://www.googleapis.com/auth/spreadsheets");
  const title = fixtureSheetTitle(week);
  const quoted = `'${title.replace(/'/g, "''")}'`;
  const cols = colsHeaders.length;
  const lastCol = String.fromCharCode("A".charCodeAt(0) + cols - 1);

  const meta = await sheetsFetch(
    accessToken,
    `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(id)}?fields=sheets.properties(sheetId,title,index)`
  );
  if (!meta.res.ok) {
    throw sheetsAuthError(meta.json.error?.message || `Google Sheets ${meta.res.status}`, sa, meta.res.status);
  }

  let tabId = null;
  let tabIndex = null;
  let defaultTab = null;
  const want = title.toLowerCase();
  for (const s of meta.json.sheets || []) {
    const t = String(s?.properties?.title || "");
    if (t.toLowerCase() === want) {
      tabId = s.properties.sheetId;
      tabIndex = s.properties.index;
      break;
    }
    if (!defaultTab && isDefaultSheetTitle(t)) {
      defaultTab = { id: s.properties.sheetId, index: s.properties.index, title: t };
    }
  }

  if (tabId == null && defaultTab && (meta.json.sheets || []).length === 1) {
    // Sheet nuevo: renombrar «Hoja 1» a la fecha (evita pegar en una pestaña y mirar otra vacía).
    const renamed = await sheetsFetch(
      accessToken,
      `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(id)}:batchUpdate`,
      {
        method: "POST",
        body: {
          requests: [
            {
              updateSheetProperties: {
                properties: {
                  sheetId: defaultTab.id,
                  title,
                  index: 0,
                  gridProperties: { frozenRowCount: 1, columnCount: cols, rowCount: Math.max(50, (rows?.length || 0) + 20) },
                },
                fields: "title,index,gridProperties.frozenRowCount,gridProperties.columnCount,gridProperties.rowCount",
              },
            },
          ],
        },
      }
    );
    if (!renamed.res.ok) {
      throw sheetsAuthError(renamed.json.error?.message || `No se pudo preparar la hoja «${title}».`, sa, renamed.res.status);
    }
    tabId = defaultTab.id;
    tabIndex = 0;
  } else if (tabId == null) {
    const created = await sheetsFetch(
      accessToken,
      `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(id)}:batchUpdate`,
      {
        method: "POST",
        body: {
          requests: [
            {
              addSheet: {
                properties: {
                  title,
                  index: 0,
                  gridProperties: { frozenRowCount: 1, columnCount: cols, rowCount: Math.max(50, (rows?.length || 0) + 20) },
                },
              },
            },
          ],
        },
      }
    );
    if (!created.res.ok) {
      throw sheetsAuthError(created.json.error?.message || `No se pudo crear la hoja «${title}».`, sa, created.res.status);
    }
    tabId = created.json.replies?.[0]?.addSheet?.properties?.sheetId;
    tabIndex = 0;
    if (tabId == null) {
      const err = new Error(`No se pudo crear la hoja «${title}» en ${label}.`);
      err.status = 502;
      throw err;
    }
  } else if (tabIndex !== 0) {
    const moved = await sheetsFetch(
      accessToken,
      `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(id)}:batchUpdate`,
      {
        method: "POST",
        body: {
          requests: [
            {
              updateSheetProperties: {
                properties: { sheetId: tabId, index: 0 },
                fields: "index",
              },
            },
          ],
        },
      }
    );
    if (!moved.res.ok) console.warn(`${label} drive tab order`, moved.json.error?.message || moved.res.status);
  }

  let previousDataRows = 0;
  const read = await sheetsFetch(
    accessToken,
    `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(id)}/values/${encodeURIComponent(`${quoted}!A:${lastCol}`)}` +
      `?majorDimension=ROWS&valueRenderOption=FORMATTED_VALUE`
  );
  if (read.res.ok) previousDataRows = Math.max(0, (read.json.values || []).length - 1);

  const values = [
    colsHeaders,
    ...(rows || []).map((r) => colsHeaders.map((h) => String(r?.[keyMap[h]] ?? ""))),
  ];
  const pad = Math.max(0, previousDataRows - Math.max(0, values.length - 1));
  const writeValues = values.concat(Array.from({ length: pad }, () => Array(cols).fill("")));
  const endRow = values.length;

  const update = await sheetsFetch(
    accessToken,
    `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(id)}/values/${encodeURIComponent(`${quoted}!A1`)}` +
      `?valueInputOption=RAW`,
    { method: "PUT", body: { values: writeValues } }
  );
  if (!update.res.ok) {
    throw sheetsAuthError(update.json.error?.message || `No se pudo escribir «${title}» en ${label}.`, sa, update.res.status);
  }

  const format = await sheetsFetch(
    accessToken,
    `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(id)}:batchUpdate`,
    {
      method: "POST",
      body: {
        requests: driveSheetFormatRequests({
          tabId,
          cols,
          endRow,
          minWidths: Array.isArray(minWidths) && minWidths.length ? minWidths : PENDING_DRIVE_MIN_WIDTHS,
        }),
      },
    }
  );
  if (!format.res.ok) console.warn(`${label} drive format`, format.json.error?.message || format.res.status);

  return {
    ok: true,
    sheetId: id,
    sheet: title,
    gid: tabId,
    rows: Math.max(0, values.length - 1),
    url: `https://docs.google.com/spreadsheets/d/${id}/edit#gid=${tabId}`,
  };
}

export async function writePendingDriveSheet(env, opts = {}) {
  return writeTabDriveSheet(env, {
    ...opts,
    label: opts.label || "Pendientes",
    fallbackId: env.PENDING_DRIVE_SHEET_ID || FIXED_PENDING_DRIVE_SHEET,
    headers: PENDING_DRIVE_HEADERS,
    headerKey: PENDING_DRIVE_HEADER_KEY,
    minWidths: PENDING_DRIVE_MIN_WIDTHS,
  });
}

const PAIRS_DRIVE_NAME = "Inscripciones de parejas";
const PAIRS_DRIVE_KV = "drive:pairs-sheet";

function csvLine(row) {
  return row
    .map((cell) => {
      const text = String(cell ?? "");
      return /[",\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
    })
    .join(",");
}

function camelWord(part) {
  if (!part || /[\s,|/]+/.test(part)) return part;
  if (part.includes("@") || /^\+?\d[\d:+.-]*$/.test(part)) return part;
  return part.charAt(0).toLocaleUpperCase("es-AR") + part.slice(1);
}

function camelText(value) {
  return String(value || "")
    .split(/([\s,|/]+)/)
    .map(camelWord)
    .join("");
}

function seasonSheetTitle(temp) {
  const code = String(temp || "").trim().toUpperCase();
  const number = code.replace(/^T/, "");
  return number && number !== code ? `Temporada ${number}` : camelText(temp) || "Temporada";
}

function waDigits(phone) {
  let digits = String(phone || "").replace(/\D/g, "");
  if (!digits) return "";
  if (digits.startsWith("0")) digits = digits.slice(1);
  if (!digits.startsWith("54") && digits.length === 10) digits = `54${digits}`;
  return digits;
}

function waUri(phone) {
  const digits = waDigits(phone);
  return digits ? `https://wa.me/${digits}` : "";
}

function pairStamp(value) {
  const date = new Date(value || "");
  if (Number.isNaN(date.getTime())) return camelText(value);
  return new Intl.DateTimeFormat("es-AR", {
    timeZone: "America/Argentina/Buenos_Aires",
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  }).format(date);
}

const PAIRS_HEADER = ["Categoría", "Jugador 1", "Wsp 1", "Jugador 2", "Wsp 2"];

export function pairsDriveRows(pairs, contacts, payments) {
  const groups = new Map();
  const sorted = [...(pairs || [])].sort(
    (a, b) =>
      String(a.temp || "").localeCompare(String(b.temp || ""), "es") ||
      String(a.cat || "").localeCompare(String(b.cat || ""), "es") ||
      String(a.p1 || "").localeCompare(String(b.p1 || ""), "es")
  );
  for (const pair of sorted) {
    const title = seasonSheetTitle(pair.temp);
    if (!groups.has(title)) groups.set(title, [PAIRS_HEADER]);
    const contact = contacts?.[pair.id] || {};
    groups.get(title).push([
      camelText(pair.cat),
      camelText(pair.p1),
      waDigits(contact.tel1),
      camelText(pair.p2),
      waDigits(contact.tel2),
    ]);
  }
  if (!groups.size) groups.set("Temporada 5", [PAIRS_HEADER]);
  return [...groups.entries()].map(([title, rows]) => ({ title, rows }));
}

export async function uploadPairsDriveSheet(env, sheets) {
  const folderId = String(env.PAIRS_DRIVE_FOLDER_ID || "1imEWPKC1QP5UZByg84mUAfma4sjjfuVz").trim();
  const sa = await googleServiceAccount(env);
  if (!sa?.client_email || !sa?.private_key) {
    const err = new Error("Falta la cuenta de Google en el Worker.");
    err.status = 500;
    throw err;
  }
  const token = await googleAccessToken(
    sa,
    "https://www.googleapis.com/auth/drive https://www.googleapis.com/auth/spreadsheets"
  );
  let fileId = env.AUTH_KV ? await env.AUTH_KV.get(PAIRS_DRIVE_KV) : "";
  if (fileId) {
    const check = await sheetsFetch(
      token,
      `https://www.googleapis.com/drive/v3/files/${fileId}?fields=id,trashed&supportsAllDrives=true`
    );
    if (!check.res.ok || check.json.trashed) fileId = "";
  }
  if (!fileId) {
    const q = encodeURIComponent(`'${folderId}' in parents and name = '${PAIRS_DRIVE_NAME}' and trashed = false`);
    const found = await sheetsFetch(
      token,
      `https://www.googleapis.com/drive/v3/files?q=${q}&fields=files(id)&supportsAllDrives=true&includeItemsFromAllDrives=true`
    );
    if (!found.res.ok) throw sheetsAuthError(found.json.error?.message, sa, found.res.status);
    fileId = found.json.files?.[0]?.id || "";
  }
  if (!fileId) {
    const boundary = `padelfb${Date.now()}`;
    const meta = JSON.stringify({
      name: PAIRS_DRIVE_NAME,
      parents: [folderId],
      mimeType: "application/vnd.google-apps.spreadsheet",
    });
    const body =
      `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${meta}\r\n` +
      `--${boundary}\r\nContent-Type: text/csv; charset=UTF-8\r\n\r\n${((sheets || [])[0]?.rows || [PAIRS_HEADER]).map(csvLine).join("\n")}\n\r\n` +
      `--${boundary}--`;
    const created = await fetch(
      "https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&supportsAllDrives=true&fields=id,webViewLink",
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": `multipart/related; boundary=${boundary}`,
        },
        body,
      }
    );
    const json = await created.json().catch(() => ({}));
    if (!created.ok) {
      const message = json.error?.message || "No se pudo crear la planilla en Drive.";
      if (/storage quota|do not have storage quota/i.test(message)) {
        const err = new Error(
          "Google no deja crear la planilla desde acá. En la carpeta de Drive tiene que existir Inscripciones de parejas."
        );
        err.status = 403;
        throw err;
      }
      throw sheetsAuthError(message, sa, created.status);
    }
    if (env.AUTH_KV && json.id) await env.AUTH_KV.put(PAIRS_DRIVE_KV, json.id);
    return {
      ok: true,
      count: (sheets || []).reduce((sum, sheet) => sum + Math.max(0, (sheet.rows || []).length - 1), 0),
      id: json.id,
      url: json.webViewLink || `https://docs.google.com/spreadsheets/d/${json.id}/edit`,
    };
  }
  const groups = new Map((sheets || []).map((sheet) => [sheet.title, sheet.rows]));
  if (!groups.size) groups.set("Temporada 5", [PAIRS_HEADER]);
  const meta = await sheetsFetch(
    token,
    `https://sheets.googleapis.com/v4/spreadsheets/${fileId}?fields=sheets.properties(sheetId,title)`
  );
  if (!meta.res.ok) throw sheetsAuthError(meta.json.error?.message, sa, meta.res.status);
  const tabs = meta.json.sheets || [];
  let firstGid = null;
  let firstTitle = "";
  for (const [title, values] of groups) {
    let tab = tabs.find((sheet) => String(sheet.properties?.title || "").toLowerCase() === title.toLowerCase());
    let tabId = tab?.properties?.sheetId;
    if (tabId == null && tabs.length === 1 && groups.size === 1 && /^(hoja 1|sheet1)$/i.test(tabs[0].properties?.title || "")) {
      tabId = tabs[0].properties.sheetId;
      const renamed = await sheetsFetch(token, `https://sheets.googleapis.com/v4/spreadsheets/${fileId}:batchUpdate`, {
        method: "POST",
        body: {
          requests: [
            {
              updateSheetProperties: {
                properties: { sheetId: tabId, title },
                fields: "title",
              },
            },
          ],
        },
      });
      if (!renamed.res.ok) throw sheetsAuthError(renamed.json.error?.message, sa, renamed.res.status);
      tabs[0].properties.title = title;
    }
    if (tabId == null) {
      const created = await sheetsFetch(token, `https://sheets.googleapis.com/v4/spreadsheets/${fileId}:batchUpdate`, {
        method: "POST",
        body: {
          requests: [
            {
              addSheet: {
                properties: {
                  title,
                  gridProperties: { frozenRowCount: 1, columnCount: values[0].length, rowCount: Math.max(50, values.length + 20) },
                },
              },
            },
          ],
        },
      });
      if (!created.res.ok) throw sheetsAuthError(created.json.error?.message, sa, created.res.status);
      tabId = created.json.replies?.[0]?.addSheet?.properties?.sheetId;
    }
    const quoted = `'${String(title).replace(/'/g, "''")}'`;
    const cleared = await sheetsFetch(
      token,
      `https://sheets.googleapis.com/v4/spreadsheets/${fileId}/values/${encodeURIComponent(`${quoted}!A:Z`)}:clear`,
      { method: "POST", body: {} }
    );
    if (!cleared.res.ok) throw sheetsAuthError(cleared.json.error?.message, sa, cleared.res.status);
    const written = await sheetsFetch(
      token,
      `https://sheets.googleapis.com/v4/spreadsheets/${fileId}/values/${encodeURIComponent(`${quoted}!A1`)}?valueInputOption=RAW`,
      { method: "PUT", body: { values } }
    );
    if (!written.res.ok) throw sheetsAuthError(written.json.error?.message, sa, written.res.status);
    const linkRequests = [];
    for (let rowIndex = 1; rowIndex < values.length; rowIndex++) {
      for (const col of [2, 4]) {
        const digits = waDigits(values[rowIndex][col]);
        const uri = waUri(digits);
        if (!uri) continue;
        linkRequests.push({
          updateCells: {
            range: {
              sheetId: tabId,
              startRowIndex: rowIndex,
              endRowIndex: rowIndex + 1,
              startColumnIndex: col,
              endColumnIndex: col + 1,
            },
            rows: [
              {
                values: [
                  {
                    userEnteredValue: { stringValue: digits },
                    userEnteredFormat: {
                      textFormat: {
                        link: { uri },
                        underline: true,
                        foregroundColor: { red: 0.05, green: 0.28, blue: 0.63 },
                      },
                    },
                  },
                ],
              },
            ],
            fields: "userEnteredValue,userEnteredFormat.textFormat",
          },
        });
      }
    }
    const format = await sheetsFetch(token, `https://sheets.googleapis.com/v4/spreadsheets/${fileId}:batchUpdate`, {
      method: "POST",
      body: {
        requests: [
          ...driveSheetFormatRequests({
            tabId,
            cols: values[0].length,
            endRow: values.length,
            minWidths: [150, 220, 160, 220, 160],
            headerBackground: { red: 0.84, green: 1, blue: 0.18 },
            headerForeground: { red: 0.06, green: 0.08, blue: 0.05 },
          }),
          ...linkRequests,
        ],
      },
    });
    if (!format.res.ok) throw sheetsAuthError(format.json.error?.message, sa, format.res.status);
    if (firstGid == null) {
      firstGid = tabId;
      firstTitle = title;
    }
  }
  if (env.AUTH_KV) await env.AUTH_KV.put(PAIRS_DRIVE_KV, fileId);
  const gid = firstGid == null ? "" : `#gid=${firstGid}`;
  return {
    ok: true,
    count: [...groups.values()].reduce((sum, values) => sum + Math.max(0, values.length - 1), 0),
    id: fileId,
    sheet: firstTitle,
    url: `https://docs.google.com/spreadsheets/d/${fileId}/edit${gid}`,
  };
}

export async function writeFreeCourtsDriveSheet(env, opts = {}) {
  return writeTabDriveSheet(env, {
    ...opts,
    label: opts.label || "Complejos libres",
    fallbackId: env.FREE_COURTS_DRIVE_SHEET_ID || FIXED_FREE_COURTS_DRIVE_SHEET,
    headers: FREE_COURTS_DRIVE_HEADERS,
    headerKey: FREE_COURTS_DRIVE_HEADER_KEY,
    minWidths: FREE_COURTS_DRIVE_MIN_WIDTHS,
  });
}
