/**
 * Conector MCP de Delucco para Claude — una sola función HTTP (mcpDelucco en
 * index.js) que atiende OAuth y el endpoint MCP. Ver docs/diseno-mcp.md.
 *
 * Aislamiento por empresa (la garantía real, igual que Deluquito): ninguna
 * tool recibe un rut. La empresa sale del token → usuarios/{uid}.rut, se
 * lee solo empresas/{ese rut} y pasa por contextoEmpresaParaIA antes de que
 * cualquier tool la toque. No existe un parámetro con el que pedir otra.
 *
 * MCP en modo sin estado (sin sesión, respuesta JSON): cada POST /mcp arma
 * su propio McpServer ligado a la persona del token — encaja con Cloud
 * Functions, donde dos requests seguidos pueden caer en instancias distintas.
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
import { FieldValue, Timestamp } from "firebase-admin/firestore";

/** Política de privacidad (delucco.cl/privacidad, sección 5): los registros de
 *  uso del conector se borran a los 12 meses. Lo hace la política TTL de
 *  Firestore sobre `borrarEn` en mcpAccesos y mcpUso. */
const RETENCION_REGISTROS_MS = 365 * 24 * 60 * 60 * 1000;
const borrarRegistroEn = () => Timestamp.fromMillis(Date.now() + RETENCION_REGISTROS_MS);
import { randomBytes } from "node:crypto";
import { contextoEmpresaParaIA } from "../lib/acceso-empresa.mjs";
import { HERRAMIENTAS, INSTRUCCIONES_SERVIDOR } from "./herramientas.mjs";
import {
  ErrorOAuth, metadatosServidor, metadatosRecurso, registrarCliente, validarSolicitudAutorizacion,
  emitirCodigo, intercambiarToken, autenticarBearer,
} from "./oauth.mjs";
import { paginaLogin, paginaError } from "./paginas.mjs";

/** Llamadas a tools por empresa por día (hora de Chile) — protección contra
 *  abuso o un bucle de Claude, no de costo: acá no hay LLM que pagar. */
export const MCP_LIMITE_DIARIO = 300;

function hoyChile() {
  const p = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Santiago", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
  return p; // AAAA-MM-DD
}

function baseUrl(req) {
  const host = String(req.get("x-forwarded-host") || req.get("host") || "").split(",")[0].trim();
  return `https://${host}`;
}

function enviarErrorOAuth(res, e, base) {
  const status = e.status || 400;
  if (status === 401) {
    res.set("WWW-Authenticate",
      `Bearer error="${e.codigo}", error_description="${e.message.replace(/"/g, "'")}", resource_metadata="${base}/.well-known/oauth-protected-resource"`);
  }
  res.status(status).json({ error: e.codigo, error_description: e.message });
}

/** Cuenta una llamada; devuelve false si la empresa ya pasó el límite de hoy. */
async function registrarUso(db, { uid, rut }, herramienta) {
  const ref = db.doc(`mcpUso/${rut}_${hoyChile()}`);
  const n = await db.runTransaction(async (tx) => {
    const s = await tx.get(ref);
    const actual = s.exists ? s.data().llamadas || 0 : 0;
    if (actual >= MCP_LIMITE_DIARIO) return actual + 1;
    tx.set(ref, { rut, fecha: hoyChile(), llamadas: actual + 1, borrarEn: borrarRegistroEn() }, { merge: true });
    return actual + 1;
  });
  if (n > MCP_LIMITE_DIARIO) return false;
  // Auditoría: quién consultó qué y cuándo. Best-effort, nunca bloquea la respuesta.
  db.collection("mcpAccesos").add({ uid, rut, herramienta, creadoEn: FieldValue.serverTimestamp(), borrarEn: borrarRegistroEn() }).catch(() => {});
  return true;
}

const textoError = (t) => ({ isError: true, content: [{ type: "text", text: t }] });

function construirServidorMcp(deps, sesion) {
  const server = new McpServer(
    { name: "delucco", title: "Delucco", version: "1.0.0" },
    { instructions: INSTRUCCIONES_SERVIDOR },
  );
  for (const h of HERRAMIENTAS) {
    const schema = Object.fromEntries(Object.entries(h.args).map(([k, desc]) =>
      [k, (k === "cantidad" ? z.number().int().min(1).max(30) : z.string()).optional().describe(desc)]));
    server.registerTool(h.nombre, {
      title: h.titulo, description: h.descripcion, inputSchema: schema,
      // El directorio de Claude lee el título desde annotations.title (además
      // del title de nivel superior que usa el protocolo).
      annotations: { title: h.titulo, readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    }, async (args) => {
      if (!(await registrarUso(deps.db, sesion, h.nombre))) {
        return textoError(`Se alcanzó el límite de ${MCP_LIMITE_DIARIO} consultas diarias. Vuelve a intentar mañana.`);
      }
      // Misma barrera que Deluquito (responderDeluquito): con el pago
      // pendiente no se entrega contabilidad por ningún canal.
      if (sesion.empresa.estadoPago === "pendiente") {
        return textoError("La contabilidad de tu empresa está en pausa por pago pendiente. Regulariza en portal.delucco.cl (pestaña Suscripción) para seguir consultando.");
      }
      try {
        const ctx = contextoEmpresaParaIA(sesion.empresa, deps.meses);
        const resultado = h.fn(ctx, args || {});
        return { content: [{ type: "text", text: JSON.stringify(resultado) }] };
      } catch (e) {
        return textoError(e.message || "No se pudo obtener ese dato.");
      }
    });
  }
  return server;
}

/** Arma el manejador HTTP. `deps`: { db, authAdmin, logger, apiKeyWeb }. */
export function crearManejadorMcp(deps) {
  const { db, logger } = deps;

  return async function manejar(req, res) {
    const base = baseUrl(req);
    const ruta = req.path.replace(/\/+$/, "") || "/";
    res.set("Cache-Control", "no-store");
    try {
      // --- descubrimiento ---
      if (req.method === "GET" && ruta.startsWith("/.well-known/oauth-protected-resource")) {
        return res.json(metadatosRecurso(base));
      }
      if (req.method === "GET" && (ruta.startsWith("/.well-known/oauth-authorization-server") || ruta.startsWith("/.well-known/openid-configuration"))) {
        return res.json(metadatosServidor(base));
      }

      // --- OAuth ---
      if (req.method === "POST" && ruta === "/register") {
        return res.status(201).json(await registrarCliente(db, req.body));
      }
      if (req.method === "GET" && ruta === "/authorize") {
        try {
          const solicitud = await validarSolicitudAutorizacion(deps, req.query);
          const nonce = randomBytes(16).toString("base64");
          res.set("Content-Security-Policy",
            `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'unsafe-inline' https://fonts.googleapis.com; ` +
            "font-src https://fonts.gstatic.com; connect-src 'self' https://identitytoolkit.googleapis.com; form-action 'none'; frame-ancestors 'none'");
          return res.type("html").send(paginaLogin({ solicitud, apiKey: deps.apiKeyWeb, nonce }));
        } catch (e) {
          if (e instanceof ErrorOAuth) return res.status(400).type("html").send(paginaError(e.message));
          throw e;
        }
      }
      if (req.method === "POST" && ruta === "/authorize/callback") {
        const solicitud = await validarSolicitudAutorizacion(deps, { ...req.body, response_type: "code", code_challenge_method: "S256" });
        const redirect = await emitirCodigo(deps, solicitud, req.body?.idToken);
        return res.json({ redirect });
      }
      if (req.method === "POST" && ruta === "/token") {
        return res.json(await intercambiarToken(deps, req.body || {}));
      }

      // --- MCP ---
      if (ruta === "/mcp") {
        // La autenticación va ANTES que el método: Claude detecta que el
        // conector usa OAuth con un GET/HEAD sin token y espera un 401 con
        // WWW-Authenticate. Con el 405 de antes decía "No se pudo detectar el
        // método para iniciar sesión".
        const sesion = await autenticarBearer(deps, req.get("authorization"));
        if (req.method !== "POST") return res.status(405).set("Allow", "POST").json({ error: "Solo POST (modo sin estado)." });
        const mSnap = await db.doc("meta/config").get();
        const meses = mSnap.exists ? (mSnap.data().meses || []) : [];
        const server = construirServidorMcp({ ...deps, meses }, sesion);
        const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
        res.on("close", () => { transport.close(); server.close(); });
        await server.connect(transport);
        await transport.handleRequest(req, res, req.body);
        return;
      }

      if (req.method === "GET" && ruta === "/") {
        return res.type("text").send("Conector MCP de Delucco. Agrega esta URL + /mcp como conector personalizado en Claude.");
      }
      return res.status(404).json({ error: "not_found" });
    } catch (e) {
      if (e instanceof ErrorOAuth) return enviarErrorOAuth(res, e, base);
      logger.error(`mcpDelucco ${req.method} ${ruta} falló`, e);
      if (!res.headersSent) res.status(500).json({ error: "server_error", error_description: "Error interno." });
    }
  };
}
