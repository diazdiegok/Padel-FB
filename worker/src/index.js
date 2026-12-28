import {
  createSession,
  loginFailed,
  loginLock,
  loginOk,
  maybeUpgradePassword,
  revokeSession,
  validPassword,
  validSession,
  validTotp,
} from "./auth.js";
import { allowed, cors, formDayOk, response } from "./core.js";
import { appendAvailability, coverPendingMatch, listPendingCovers } from "./fixture.js";
import { adminRequest, forgetLiveSha, github, liveSnapshot, parseBody, readMainSha } from "./github.js";
import { adminSaveSchedule, adminSchedule, lookupSchedule, saveSchedule, scheduleTarget } from "./horarios.js";
import {
  deleteAcademy,
  deletePayment,
  listAcademy,
  listContacts,
  listPairs,
  listPayments,
  readPairs,
  readPayment,
  registerPair,
  registrationState,
  saveAcademy,
  saveContacts,
  setPaymentVerified,
} from "./pairs.js";
import {
  FIXED_FIXTURE_DRIVE_SHEET,
  FIXED_FREE_COURTS_DRIVE_SHEET,
  FIXED_PENDING_DRIVE_SHEET,
  FIXED_RECOVER_DRIVE_SHEET,
  pairsDriveRows,
  readCourtsSheetCsv,
  uploadPairsDriveSheet,
  writeFixtureDriveSheet,
  writeFreeCourtsDriveSheet,
  writePendingDriveSheet,
} from "./sheets.js";
import { listOrders, placeOrder } from "./shop.js";
import { hitRateOk, readStats, recordHit } from "./stats.js";
import { VERCEL_DEPLOY_LIMIT_DAY, VERCEL_STORAGE_LIMIT_GB, readUsage, readVercelUsage } from "./usage.js";

export default {
  async fetch(request, env) {
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors(request, env) });
    const url = new URL(request.url);

    try {
      if (url.pathname === "/health") return response(request, env, { ok: true });

      if (url.pathname === "/auth/login" && request.method === "POST") {
        const lockedMinutes = await loginLock(env, request);
        if (lockedMinutes) {
          const wait = lockedMinutes >= 60 ? "1 hora" : lockedMinutes > 1 ? `${lockedMinutes} minutos` : "1 minuto";
          return response(request, env, { message: `Demasiados intentos fallidos. Probá de nuevo en ${wait}.` }, 429);
        }
        if (!(await allowed(env.LOGIN_LIMITER, request, "login"))) {
          return response(request, env, { message: "Demasiados intentos. Esperá un minuto y probá de nuevo." }, 429);
        }
        const body = await request.json();
        const passwordOk = await validPassword(env, body.user, body.password);
        const otpOk = passwordOk && (await validTotp(env.TOTP_SECRET, body.otp));
        if (!otpOk) {
          await loginFailed(env, request);
          return response(request, env, { message: "Datos de acceso incorrectos." }, 401);
        }
        await maybeUpgradePassword(env, body.password);
        await loginOk(request);
        return response(request, env, await createSession(env));
      }

      if (url.pathname === "/auth/logout" && request.method === "POST") {
        await revokeSession(request, env);
        return response(request, env, { ok: true });
      }

      if (url.pathname === "/admin/live" && request.method === "GET") {
        if (!(await validSession(request, env))) return response(request, env, { message: "Sesión vencida." }, 401);
        try {
          const sha = await readMainSha(env);
          const since = String(url.searchParams.get("sha") || "");
          const payload = since === sha ? { sha, changed: false } : { ...(await liveSnapshot(env, sha)), changed: true };
          const res = response(request, env, payload);
          res.headers.set("Cache-Control", "no-store");
          return res;
        } catch (err) {
          return response(request, env, { message: err.message || "No se pudo leer el sitio." }, 502);
        }
      }

      if (url.pathname === "/github" && request.method === "POST") {
        if (!(await validSession(request, env))) return response(request, env, { message: "Sesión vencida." }, 401);
        const body = await request.json();
        const method = String(body.method || "GET").toUpperCase();
        const call = adminRequest(env, String(body.path || ""), method, body.body);
        if (!call) return response(request, env, { message: "Operación no permitida desde el admin." }, 403);
        const upstream = await github(env, call.path, { method: call.method, body: call.body });
        if (call.method !== "GET" && upstream.ok) await forgetLiveSha();
        return new Response(await upstream.text(), {
          status: upstream.status,
          headers: { "Content-Type": "application/json; charset=utf-8", ...cors(request, env) },
        });
      }

      if (url.pathname === "/availability" && request.method === "POST") {
        const body = await request.json();
        if (body.website) return response(request, env, { ok: true });
        if (!(await allowed(env.FORM_LIMITER, request, "form"))) {
          return response(request, env, { message: "Muchos envíos seguidos. Esperá un minuto y probá de nuevo." }, 429);
        }
        if (!(await formDayOk(env, request, "form"))) {
          return response(request, env, { message: "Llegaste al límite de envíos por hoy. Probá mañana." }, 429);
        }
        return response(request, env, await appendAvailability(env, body));
      }

      if (url.pathname === "/fixture/courts" && request.method === "GET") {
        if (!(await validSession(request, env))) return response(request, env, { message: "Sesión vencida." }, 401);
        const week = String(url.searchParams.get("week") || "").trim();
        // Sheet fijo de canchas (Complejos); pestañas = Fecha 1, Fecha 2…
        const FIXED_COURTS_SHEET = "1OHnpx9ganzFR805yv8f5mmyYH_-o-2bNsOn9agmJcvg";
        const sheetId = String(url.searchParams.get("sheetId") || env.COURTS_SHEET_ID || FIXED_COURTS_SHEET)
          .trim()
          .replace(/^.*\/spreadsheets\/d\//i, "")
          .replace(/\/.*$/, "") || FIXED_COURTS_SHEET;
        if (!week) return response(request, env, { message: "Falta la fecha (ej. Fecha 1)." }, 400);
        if (!/^[a-zA-Z0-9-_]{20,}$/.test(sheetId)) {
          return response(request, env, { message: "ID de Google Sheet inválido." }, 400);
        }
        try {
          const csv = await readCourtsSheetCsv(env, sheetId, week);
          if (!String(csv || "").trim()) {
            return response(request, env, { message: `La hoja «${week}» está vacía o no existe en el Sheet.` }, 404);
          }
          return response(request, env, { ok: true, week, sheetId, csv });
        } catch (err) {
          return response(request, env, { message: err.message || "No se pudo leer el Sheet." }, err.status || 502);
        }
      }

      // Pega resultados + Pendientes + Recuperan + Complejos libres. Un score ya cargado no se pisa.
      if (url.pathname === "/fixture/drive" && request.method === "POST") {
        if (!(await validSession(request, env))) return response(request, env, { message: "Sesión vencida." }, 401);
        const body = await request.json().catch(() => ({}));
        const rows = Array.isArray(body?.rows) ? body.rows : [];
        const hasPending = Array.isArray(body?.pendingRows);
        const pendingRows = hasPending ? body.pendingRows : [];
        const hasRecover = Array.isArray(body?.recoverRows);
        const recoverRows = hasRecover ? body.recoverRows : [];
        const hasFreeCourts = Array.isArray(body?.freeCourtsRows);
        const freeCourtsRows = hasFreeCourts ? body.freeCourtsRows : [];
        if (!rows.length && !hasPending && !hasRecover && !hasFreeCourts) {
          return response(request, env, { message: "No hay partidos para pegar (solo se envían los que tienen rival)." }, 400);
        }
        try {
          const week = String(body.week || "").trim();
          if (!week) {
            return response(request, env, { message: "Falta la fecha (ej. Fecha 1) para elegir la hoja." }, 400);
          }
          let result = { ok: true, rows: 0, kept: 0 };
          if (rows.length) {
            result = await writeFixtureDriveSheet(env, {
              sheetId: body.sheetId || env.FIXTURE_DRIVE_SHEET_ID || FIXED_FIXTURE_DRIVE_SHEET,
              week,
              rows,
              mode: body.mode || "complejo",
            });
          }
          let pending = null;
          let pendingError = "";
          if (hasPending) {
            try {
              pending = await writePendingDriveSheet(env, {
                sheetId: body.pendingSheetId || env.PENDING_DRIVE_SHEET_ID || FIXED_PENDING_DRIVE_SHEET,
                week,
                rows: pendingRows,
                label: "Pendientes",
              });
            } catch (err) {
              pendingError = err.message || "No se pudo pegar en Pendientes.";
            }
          }
          let recover = null;
          let recoverError = "";
          if (hasRecover) {
            try {
              recover = await writePendingDriveSheet(env, {
                sheetId: body.recoverSheetId || env.RECOVER_DRIVE_SHEET_ID || FIXED_RECOVER_DRIVE_SHEET,
                week,
                rows: recoverRows,
                label: "Recuperan",
              });
            } catch (err) {
              recoverError = err.message || "No se pudo pegar en Recuperan fecha.";
            }
          }
          let freeCourts = null;
          let freeCourtsError = "";
          if (hasFreeCourts) {
            try {
              freeCourts = await writeFreeCourtsDriveSheet(env, {
                sheetId: body.freeCourtsSheetId || env.FREE_COURTS_DRIVE_SHEET_ID || FIXED_FREE_COURTS_DRIVE_SHEET,
                week,
                rows: freeCourtsRows,
                label: "Complejos libres",
              });
            } catch (err) {
              freeCourtsError = err.message || "No se pudo pegar en Complejos libres.";
            }
          }
          return response(request, env, {
            ...result,
            pending,
            pendingError,
            recover,
            recoverError,
            freeCourts,
            freeCourtsError,
          });
        } catch (err) {
          return response(request, env, { message: err.message || "No se pudo pegar en Drive." }, err.status || 502);
        }
      }

      if (url.pathname === "/fixture/pending" && request.method === "GET") {
        const temp = String(url.searchParams.get("temp") || "").toUpperCase();
        return response(request, env, await listPendingCovers(env, temp));
      }

      if (url.pathname === "/fixture/cover" && request.method === "POST") {
        const body = await request.json();
        if (body.website) return response(request, env, { ok: true });
        if (!(await allowed(env.FORM_LIMITER, request, "form"))) {
          return response(request, env, { message: "Muchos envíos seguidos. Esperá un minuto y probá de nuevo." }, 429);
        }
        if (!(await formDayOk(env, request, "form"))) {
          return response(request, env, { message: "Llegaste al límite de envíos por hoy. Probá mañana." }, 429);
        }
        return response(request, env, await coverPendingMatch(env, body));
      }

      if (url.pathname === "/pairs" && request.method === "GET") {
        const temp = String(url.searchParams.get("temp") || "").toUpperCase();
        const list = await listPairs(env);
        return response(request, env, temp ? list.filter((p) => p.temp === temp) : list);
      }

      if (url.pathname === "/academia" && request.method === "POST") {
        const body = await request.json();
        if (body.website) return response(request, env, { ok: true });
        if (!(await allowed(env.FORM_LIMITER, request, "form"))) {
          return response(request, env, { message: "Muchos envíos seguidos. Esperá un minuto y probá de nuevo." }, 429);
        }
        if (!(await formDayOk(env, request, "form"))) {
          return response(request, env, { message: "Llegaste al límite de envíos por hoy. Probá mañana." }, 429);
        }
        return response(request, env, await saveAcademy(env, body));
      }

      if (url.pathname === "/academia" && request.method === "GET") {
        if (!(await validSession(request, env))) return response(request, env, { message: "Sesión vencida." }, 401);
        return response(request, env, await listAcademy(env));
      }

      if (url.pathname === "/academia/delete" && request.method === "POST") {
        if (!(await validSession(request, env))) return response(request, env, { message: "Sesión vencida." }, 401);
        const body = await request.json();
        return response(request, env, await deleteAcademy(env, body.id));
      }

      if (url.pathname === "/pairs/status" && request.method === "GET") {
        return response(request, env, await registrationState(env));
      }

      if (url.pathname === "/horarios/week" && request.method === "GET") {
        const target = await scheduleTarget(env);
        return response(request, env, target);
      }

      if (url.pathname === "/horarios/ver" && request.method === "POST") {
        const body = await request.json().catch(() => ({}));
        if (body.website) return response(request, env, { ok: true });
        if (!(await allowed(env.FORM_LIMITER, request, "horarios"))) {
          return response(request, env, { message: "Muchos intentos seguidos. Esperá un minuto y probá de nuevo." }, 429);
        }
        if (!(await formDayOk(env, request, "horarios"))) {
          return response(request, env, { message: "Llegaste al límite de intentos de hoy. Probá mañana." }, 429);
        }
        return response(request, env, await lookupSchedule(env, body));
      }

      if (url.pathname === "/horarios/guardar" && request.method === "POST") {
        const body = await request.json().catch(() => ({}));
        if (body.website) return response(request, env, { ok: true });
        if (!(await allowed(env.FORM_LIMITER, request, "horarios"))) {
          return response(request, env, { message: "Muchos intentos seguidos. Esperá un minuto y probá de nuevo." }, 429);
        }
        if (!(await formDayOk(env, request, "horarios"))) {
          return response(request, env, { message: "Llegaste al límite de intentos de hoy. Probá mañana." }, 429);
        }
        return response(request, env, await saveSchedule(env, body));
      }

      if (url.pathname === "/horarios" && request.method === "GET") {
        if (!(await validSession(request, env))) return response(request, env, { message: "Sesión vencida." }, 401);
        return response(request, env, await adminSchedule(env, url.searchParams.get("temp") || ""));
      }

      if (url.pathname === "/horarios" && request.method === "POST") {
        if (!(await validSession(request, env))) return response(request, env, { message: "Sesión vencida." }, 401);
        return response(request, env, await adminSaveSchedule(env, await request.json().catch(() => ({}))));
      }

      if (url.pathname === "/pairs/drive" && request.method === "POST") {
        if (!(await validSession(request, env))) return response(request, env, { message: "Sesión vencida." }, 401);
        const [pairs, contacts, payments] = await Promise.all([readPairs(env), listContacts(env), listPayments(env)]);
        return response(request, env, await uploadPairsDriveSheet(env, pairsDriveRows(pairs.json, contacts, payments)));
      }

      if (url.pathname === "/pairs/contacts") {
        if (!(await validSession(request, env))) return response(request, env, { message: "Sesión vencida." }, 401);
        if (request.method === "GET") return response(request, env, await listContacts(env));
        if (request.method === "POST") return response(request, env, await saveContacts(env, (await request.json()).contacts));
      }

      if (url.pathname === "/pairs/payments" && request.method === "GET") {
        if (!(await validSession(request, env))) return response(request, env, { message: "Sesión vencida." }, 401);
        return response(request, env, await listPayments(env));
      }

      if (url.pathname === "/pairs/payment" && request.method === "GET") {
        if (!(await validSession(request, env))) return response(request, env, { message: "Sesión vencida." }, 401);
        return response(request, env, await readPayment(env, url.searchParams.get("id")));
      }

      if (url.pathname === "/pairs/payment/verify" && request.method === "POST") {
        if (!(await validSession(request, env))) return response(request, env, { message: "Sesión vencida." }, 401);
        const body = await request.json();
        return response(request, env, await setPaymentVerified(env, body.id, body.verified));
      }

      if (url.pathname === "/pairs/payment/delete" && request.method === "POST") {
        if (!(await validSession(request, env))) return response(request, env, { message: "Sesión vencida." }, 401);
        const body = await request.json();
        await deletePayment(env, body.id);
        return response(request, env, { ok: true });
      }

      if (url.pathname === "/pairs" && request.method === "POST") {
        const body = await request.json();
        if (body.website) return response(request, env, { ok: true });
        if (!(await allowed(env.FORM_LIMITER, request, "form"))) {
          return response(request, env, { message: "Muchos envíos seguidos. Esperá un minuto y probá de nuevo." }, 429);
        }
        if (!(await formDayOk(env, request, "pairs"))) {
          return response(request, env, { message: "Llegaste al límite de inscripciones por hoy. Probá mañana." }, 429);
        }
        return response(request, env, await registerPair(env, body));
      }

      if (url.pathname === "/shop/order" && request.method === "POST") {
        const body = await request.json().catch(() => ({}));
        if (body.website) return response(request, env, { ok: true });
        if (!(await allowed(env.FORM_LIMITER, request, "form"))) {
          return response(request, env, { message: "Muchos envíos seguidos. Esperá un minuto y probá de nuevo." }, 429);
        }
        try {
          return response(request, env, await placeOrder(env, body));
        } catch (err) {
          return response(request, env, { message: err.message || "No se pudo registrar la compra." }, err.status || 400);
        }
      }

      if (url.pathname === "/shop/orders" && request.method === "GET") {
        if (!(await validSession(request, env))) return response(request, env, { message: "Sesión vencida." }, 401);
        return response(request, env, { orders: await listOrders(env) });
      }

      if (url.pathname === "/hit" && request.method === "POST") {
        if (!(await hitRateOk(env, request))) return response(request, env, { ok: true });
        let body = {};
        const ct = request.headers.get("Content-Type") || "";
        if (ct.includes("application/json")) {
          body = await request.json().catch(() => ({}));
        } else {
          const text = await request.text().catch(() => "");
          body = parseBody(text) || {};
        }
        return response(request, env, await recordHit(env, request, body));
      }

      if (url.pathname === "/stats" && request.method === "GET") {
        if (!(await validSession(request, env))) return response(request, env, { message: "Sesión vencida." }, 401);
        const days = Number(url.searchParams.get("days") || 14);
        return response(request, env, await readStats(env, days));
      }

      
      
      
      
      
      
      if (url.pathname === "/usage" && request.method === "GET") {
        if (!(await validSession(request, env))) return response(request, env, { message: "Sesión vencida." }, 401);
        return response(request, env, await readUsage(env));
      }

      // Snapshot exacto de la ventana Hobby (cuenta). Solo sesión admin.
      if (url.pathname === "/usage/vercel-window" && request.method === "GET") {
        if (!(await validSession(request, env))) {
          return response(request, env, { message: "Sesión vencida." }, 401);
        }
        const v = await readVercelUsage(env);
        const usedCount = Number(v.usedCount ?? v.meters?.[0]?.usedCount ?? v.meters?.[0]?.used) || 0;
        const snap = {
          ok: true,
          generatedAt: new Date().toISOString(),
          used: usedCount,
          limit: VERCEL_DEPLOY_LIMIT_DAY,
          blocked: usedCount >= VERCEL_DEPLOY_LIMIT_DAY,
          renewsAt: v.renewsAt,
          renewsAtMs: v.renewsAtMs,
          oldestAt: v.oldestAt,
          oldestAtMs: v.oldestAtMs,
          nextFrees: v.nextFrees || [],
          projectInWindow: v.projectInWindow,
          source: v.source,
          note: v.note,
        };
        try {
          await env.AUTH_KV?.put("usage:vercel-window", JSON.stringify(snap), { expirationTtl: 3600 });
        } catch {
          /* ignore */
        }
        return response(request, env, snap);
      }

      // Apaga el cartel temporal «HACER DEPLOY» (solo Vercel UI pendiente).
      if (url.pathname === "/usage/hacer-deploy" && request.method === "POST") {
        if (!(await validSession(request, env))) return response(request, env, { message: "Sesión vencida." }, 401);
        const body = await request.json().catch(() => ({}));
        const hide = body?.hide !== false;
        if (hide) {
          await env.AUTH_KV?.put("usage:hacer-deploy-banner", "off");
        } else {
          await env.AUTH_KV?.delete("usage:hacer-deploy-banner");
        }
        return response(request, env, { ok: true, hacerDeployBanner: !hide });
      }

      // Actualiza el GB de Deployment Storage (Hobby no lo expone por API estable).
      if (url.pathname === "/usage/vercel-storage" && request.method === "POST") {
        if (!(await validSession(request, env))) return response(request, env, { message: "Sesión vencida." }, 401);
        const body = await request.json().catch(() => ({}));
        const usedGb = Number(body?.usedGb);
        const limitGb = Number(body?.limitGb) || VERCEL_STORAGE_LIMIT_GB;
        if (!Number.isFinite(usedGb) || usedGb < 0) {
          return response(request, env, { message: "usedGb inválido." }, 400);
        }
        const snap = {
          usedGb: Math.round(usedGb * 100) / 100,
          limitGb,
          updatedAt: new Date().toISOString(),
          source: body?.source || "admin",
        };
        await env.AUTH_KV?.put("usage:vercel-storage", JSON.stringify(snap));
        return response(request, env, { ok: true, storage: snap });
      }

      return response(request, env, { message: "No encontrado." }, 404);
    } catch (error) {
      const raw = String(error?.message || error || "");
      // Cuota free de Cloudflare KV (~1000 writes/día). Sin esto, login/inscripción/publish mueren con un mensaje críptico.
      if (/KV put\(\) limit exceeded|put\(\) limit exceeded for the day/i.test(raw)) {
        return response(
          request,
          env,
          {
            message:
              "Se agotó la cuota diaria de Cloudflare KV (escrituras). Inscripción, login y comprobantes vuelven solas a las 00:00 UTC (~21:00 Argentina). No es Vercel ni falta de espacio en Google.",
          },
          503
        );
      }
      if (/list\(\) limit exceeded/i.test(raw)) {
        return response(
          request,
          env,
          {
            message:
              "Se agotó la cuota diaria de listados de Cloudflare KV. WhatsApp, comprobantes y academia se vuelven a ver a las 00:00 UTC (~21:00 Argentina). Las inscripciones nuevas se siguen guardando.",
          },
          503
        );
      }
      return response(request, env, { message: raw || "Error inesperado." }, 400);
    }
  },
};
