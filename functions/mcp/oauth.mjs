/**
 * OAuth 2.1 del conector MCP — Delucco es su propio servidor de
 * autorización; el "¿quién eres?" lo resuelve Firebase Auth (mismo correo y
 * clave del portal). La clave nunca llega acá: la página de login la valida
 * directo contra Google y solo nos manda el ID token firmado.
 *
 * Tokens opacos (32 bytes al azar). En Firestore se guarda solo su SHA-256 —
 * un volcado de la base no sirve para entrar.
 *
 * Revocación sin tocar el panel: pausar, resetear clave, eliminar y el cambio
 * de clave del propio cliente ya llaman revokeRefreshTokens / cambian la
 * clave, y eso adelanta `tokensValidAfterTime` del usuario en Firebase Auth.
 * validarUsuario() rechaza cualquier token MCP emitido antes de ese momento.
 *
 * Colecciones (firestore.rules: nadie las lee ni escribe desde el cliente,
 * solo el Admin SDK): mcpClientes, mcpCodigos, mcpTokens.
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { FieldValue, Timestamp } from "firebase-admin/firestore";

/** Campo que lee la política TTL de Firestore (gcloud firestore fields ttls) para
 *  borrar solo el documento después de esa fecha. Un día de margen sobre el
 *  vencimiento real: el token ya es inválido antes de borrarse. */
export const borrarEn = (ms) => Timestamp.fromMillis(ms + 24 * 60 * 60 * 1000);

export const SCOPE = "contabilidad:leer";
const TTL_CODIGO_MS = 60 * 1000;
const TTL_ACCESS_S = 60 * 60;
const TTL_REFRESH_MS = 30 * 24 * 60 * 60 * 1000;

/** Callbacks de Claude (web, escritorio y móvil pasan por acá). Loopback
 *  (http://localhost:<puerto>/…) también se acepta: lo usan Claude Code y el
 *  MCP Inspector para probar — el código igual exige PKCE y la clave real. */
const REDIRECTS_PERMITIDOS = new Set([
  "https://claude.ai/api/mcp/auth_callback",
  "https://claude.com/api/mcp/auth_callback",
]);
export function redirectPermitido(uri) {
  if (REDIRECTS_PERMITIDOS.has(uri)) return true;
  try {
    const u = new URL(uri);
    return u.protocol === "http:" && (u.hostname === "localhost" || u.hostname === "127.0.0.1");
  } catch { return false; }
}

export const hash = (txt) => createHash("sha256").update(String(txt)).digest("hex");
const nuevoSecreto = () => randomBytes(32).toString("base64url");
const s256 = (verifier) => createHash("sha256").update(String(verifier)).digest("base64url");
function igualSeguro(a, b) {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  return x.length === y.length && timingSafeEqual(x, y);
}

export class ErrorOAuth extends Error {
  constructor(codigo, descripcion, status = 400) { super(descripcion); this.codigo = codigo; this.status = status; }
}

/* ---------- metadatos ---------- */

export function metadatosServidor(base) {
  return {
    issuer: base,
    authorization_endpoint: `${base}/authorize`,
    token_endpoint: `${base}/token`,
    registration_endpoint: `${base}/register`,
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["none"],
    scopes_supported: [SCOPE],
    // CIMD (Client ID Metadata Documents, spec MCP 2025-11): el client_id es
    // una URL https que publica la propia aplicación (Claude) con sus
    // redirect_uris. Es lo que Claude propone por defecto al agregar un
    // conector; el registro dinámico (/register) queda para clientes viejos.
    client_id_metadata_document_supported: true,
  };
}

export function metadatosRecurso(base) {
  return {
    resource: `${base}/mcp`,
    authorization_servers: [base],
    scopes_supported: [SCOPE],
    bearer_methods_supported: ["header"],
    resource_name: "Delucco — contabilidad de tu empresa",
  };
}

/* ---------- registro dinámico de clientes (RFC 7591) ---------- */

export async function registrarCliente(db, body) {
  const uris = Array.isArray(body?.redirect_uris) ? body.redirect_uris.map(String) : [];
  if (!uris.length) throw new ErrorOAuth("invalid_redirect_uri", "Faltan redirect_uris.");
  const malas = uris.filter((u) => !redirectPermitido(u));
  if (malas.length) throw new ErrorOAuth("invalid_redirect_uri", `redirect_uri no permitida: ${malas.join(", ")}`);
  const clientId = `mcp_${randomBytes(16).toString("hex")}`;
  const nombre = String(body.client_name || "Cliente MCP").slice(0, 100);
  await db.doc(`mcpClientes/${clientId}`).set({ nombre, redirectUris: uris, creadoEn: FieldValue.serverTimestamp() });
  return {
    client_id: clientId, client_id_issued_at: Math.floor(Date.now() / 1000), client_name: nombre,
    redirect_uris: uris, token_endpoint_auth_method: "none",
    grant_types: ["authorization_code", "refresh_token"], response_types: ["code"],
  };
}

/** CIMD: descarga el documento de metadatos que publica el cliente en su
 *  propio client_id (una URL https) y devuelve sus redirect_uris. Defensas:
 *  solo https a un nombre de dominio (nunca una IP, localhost ni nombres
 *  internos de Google Cloud), sin seguir redirecciones, 5 s y 64 KB como
 *  máximo, y el documento tiene que declarar exactamente ese client_id. */
async function redirectsDeClienteCimd(clientId, fetchFn = fetch) {
  let url;
  try { url = new URL(clientId); } catch { return null; }
  const host = url.hostname.toLowerCase();
  if (url.protocol !== "https:" || /^[\d.]+$/.test(host) || host.includes(":") || host === "localhost"
    || host.endsWith(".internal") || host.endsWith(".local") || !host.includes(".")) {
    throw new ErrorOAuth("invalid_client", "client_id no válido.");
  }
  let doc;
  try {
    const resp = await fetchFn(url.toString(), {
      redirect: "error", signal: AbortSignal.timeout(5000), headers: { accept: "application/json" },
    });
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    const texto = await resp.text();
    if (texto.length > 64 * 1024) throw new Error("documento muy grande");
    doc = JSON.parse(texto);
  } catch {
    throw new ErrorOAuth("invalid_client", "No se pudo leer la identificación de la aplicación. Intenta de nuevo.");
  }
  if (doc?.client_id !== clientId || !Array.isArray(doc.redirect_uris)) {
    throw new ErrorOAuth("invalid_client", "La identificación de la aplicación no es válida.");
  }
  return doc.redirect_uris.map(String);
}

/** Valida los parámetros de /authorize. Devuelve los que sirven para seguir.
 *  Acepta dos tipos de cliente: CIMD (client_id = URL https) y registro
 *  dinámico (client_id = "mcp_…" guardado en mcpClientes). En ambos casos la
 *  redirect_uri además tiene que estar en REDIRECTS_PERMITIDOS / loopback. */
export async function validarSolicitudAutorizacion({ db, fetch: fetchFn }, q) {
  const clientId = String(q.client_id || "");
  let redirectUris;
  if (clientId.startsWith("https://")) {
    redirectUris = await redirectsDeClienteCimd(clientId, fetchFn);
  } else {
    const cliente = clientId && !clientId.includes("/") ? await db.doc(`mcpClientes/${clientId}`).get() : null;
    if (!cliente?.exists) throw new ErrorOAuth("invalid_client", "Cliente no registrado. Vuelve a agregar el conector en Claude.");
    redirectUris = cliente.data().redirectUris;
  }
  if (!redirectUris.includes(q.redirect_uri) || !redirectPermitido(String(q.redirect_uri))) {
    throw new ErrorOAuth("invalid_request", "redirect_uri no coincide con la registrada.");
  }
  // Desde acá los errores ya se pueden devolver al redirect_uri, pero para
  // una página humana es más claro mostrarlos directo.
  if (q.response_type !== "code") throw new ErrorOAuth("unsupported_response_type", "Solo se admite response_type=code.");
  if (!q.code_challenge || q.code_challenge_method !== "S256") throw new ErrorOAuth("invalid_request", "PKCE (S256) es obligatorio.");
  return {
    client_id: String(q.client_id), redirect_uri: String(q.redirect_uri),
    code_challenge: String(q.code_challenge), state: q.state != null ? String(q.state) : null,
    resource: q.resource ? String(q.resource) : null,
  };
}

/* ---------- quién puede conectarse ---------- */

/** Toda la autorización de una persona en un solo lugar — se revisa al
 *  conectar, al refrescar y en CADA llamada a una tool, no solo una vez.
 *  `emitidoEnMs`: si el token MCP es anterior al último revokeRefreshTokens
 *  (pausar, resetear, cambio de clave), ya no vale.
 *  Devuelve { uid, rut, empresa } o lanza ErrorOAuth con un mensaje para la persona. */
export async function validarUsuario({ db, authAdmin }, uid, emitidoEnMs = null) {
  let user;
  try { user = await authAdmin.getUser(uid); } catch {
    throw new ErrorOAuth("access_denied", "Esta cuenta ya no existe en Delucco.", 401);
  }
  if (user.disabled) throw new ErrorOAuth("access_denied", "El acceso de esta cuenta está pausado. Escríbenos a contacto@delucco.cl.", 401);
  if (emitidoEnMs != null && user.tokensValidAfterTime && emitidoEnMs < Date.parse(user.tokensValidAfterTime)) {
    throw new ErrorOAuth("invalid_token", "La sesión con Claude expiró (cambio de clave o acceso modificado). Vuelve a conectar Delucco.", 401);
  }
  // Las cuentas de contador ven TODA la cartera en el portal — por este canal
  // eso significaría que una sola sesión de Claude comprometida expone a
  // todos los clientes. Por diseño, el conector es solo para empresas.
  if (user.customClaims?.admin) {
    throw new ErrorOAuth("access_denied", "Las cuentas de administración de Delucco no pueden conectarse a Claude. Usa la cuenta de una empresa.", 403);
  }
  const uSnap = await db.doc(`usuarios/${uid}`).get();
  const rut = uSnap.exists ? uSnap.data().rut : null;
  if (!rut) throw new ErrorOAuth("access_denied", "Esta cuenta no tiene una empresa asociada.", 403);
  const eSnap = await db.doc(`empresas/${rut}`).get();
  if (!eSnap.exists) throw new ErrorOAuth("access_denied", "No encontramos la ficha de tu empresa.", 403);
  const empresa = eSnap.data();
  if (empresa.accesoSuspendido) throw new ErrorOAuth("access_denied", "El acceso de esta cuenta está pausado. Escríbenos a contacto@delucco.cl.", 401);
  if (empresa.debeCambiarClave === true) {
    throw new ErrorOAuth("access_denied", "Antes de conectar Claude, entra a portal.delucco.cl y cambia tu clave temporal.", 403);
  }
  return { uid, rut, empresa };
}

/* ---------- código de autorización ---------- */

/** Recibe el ID token de Firebase que generó la página de login, verifica a
 *  la persona y devuelve la URL de vuelta a Claude con el código. */
export async function emitirCodigo(deps, solicitud, idToken) {
  let decoded;
  try { decoded = await deps.authAdmin.verifyIdToken(String(idToken || ""), true); } catch {
    throw new ErrorOAuth("access_denied", "No pudimos verificar tu sesión. Intenta de nuevo.", 401);
  }
  const { uid, rut } = await validarUsuario(deps, decoded.uid);
  const codigo = nuevoSecreto();
  await deps.db.doc(`mcpCodigos/${hash(codigo)}`).set({
    uid, rut, clientId: solicitud.client_id, redirectUri: solicitud.redirect_uri,
    codeChallenge: solicitud.code_challenge, resource: solicitud.resource,
    expira: Date.now() + TTL_CODIGO_MS, borrarEn: borrarEn(Date.now() + TTL_CODIGO_MS),
  });
  const url = new URL(solicitud.redirect_uri);
  url.searchParams.set("code", codigo);
  if (solicitud.state != null) url.searchParams.set("state", solicitud.state);
  return url.toString();
}

/* ---------- /token ---------- */

async function emitirTokens(db, { uid, rut, clientId }) {
  const access = nuevoSecreto(), refresh = nuevoSecreto();
  const ahora = Date.now();
  const batch = db.batch();
  batch.set(db.doc(`mcpTokens/${hash(access)}`), {
    tipo: "access", uid, rut, clientId, emitidoEnMs: ahora, expira: ahora + TTL_ACCESS_S * 1000, revocado: false,
    borrarEn: borrarEn(ahora + TTL_ACCESS_S * 1000),
  });
  batch.set(db.doc(`mcpTokens/${hash(refresh)}`), {
    tipo: "refresh", uid, rut, clientId, emitidoEnMs: ahora, expira: ahora + TTL_REFRESH_MS, revocado: false,
    borrarEn: borrarEn(ahora + TTL_REFRESH_MS),
  });
  await batch.commit();
  return { access_token: access, token_type: "Bearer", expires_in: TTL_ACCESS_S, refresh_token: refresh, scope: SCOPE };
}

export async function intercambiarToken(deps, body) {
  const { db } = deps;
  const clientId = String(body.client_id || "");

  if (body.grant_type === "authorization_code") {
    const ref = db.doc(`mcpCodigos/${hash(body.code || "")}`);
    // Un solo uso: se lee y se borra en la misma transacción, así dos
    // intercambios simultáneos del mismo código no pueden ganar ambos.
    const datos = await db.runTransaction(async (tx) => {
      const s = await tx.get(ref);
      if (!s.exists) return null;
      tx.delete(ref);
      return s.data();
    });
    if (!datos || datos.expira < Date.now()) throw new ErrorOAuth("invalid_grant", "Código inválido o expirado.");
    if (datos.clientId !== clientId || datos.redirectUri !== body.redirect_uri) throw new ErrorOAuth("invalid_grant", "El código no corresponde a este cliente.");
    if (!body.code_verifier || !igualSeguro(s256(body.code_verifier), datos.codeChallenge)) throw new ErrorOAuth("invalid_grant", "PKCE inválido.");
    const { uid, rut } = await validarUsuario(deps, datos.uid);
    return emitirTokens(db, { uid, rut, clientId });
  }

  if (body.grant_type === "refresh_token") {
    const ref = db.doc(`mcpTokens/${hash(body.refresh_token || "")}`);
    // Rotación: el refresh token usado queda revocado en la misma transacción.
    const datos = await db.runTransaction(async (tx) => {
      const s = await tx.get(ref);
      if (!s.exists || s.data().tipo !== "refresh" || s.data().revocado) return null;
      tx.update(ref, { revocado: true });
      return s.data();
    });
    if (!datos || datos.expira < Date.now() || datos.clientId !== clientId) throw new ErrorOAuth("invalid_grant", "Refresh token inválido o expirado.");
    const { uid, rut } = await validarUsuario(deps, datos.uid, datos.emitidoEnMs);
    return emitirTokens(db, { uid, rut, clientId });
  }

  throw new ErrorOAuth("unsupported_grant_type", "grant_type no soportado.");
}

/** Bearer → { uid, rut, empresa } ya validado contra el estado actual de la cuenta. */
export async function autenticarBearer(deps, header) {
  const m = String(header || "").match(/^Bearer\s+(.+)$/i);
  if (!m) throw new ErrorOAuth("invalid_token", "Falta el token.", 401);
  const s = await deps.db.doc(`mcpTokens/${hash(m[1].trim())}`).get();
  const t = s.exists ? s.data() : null;
  if (!t || t.tipo !== "access" || t.revocado || t.expira < Date.now()) throw new ErrorOAuth("invalid_token", "Token inválido o expirado.", 401);
  const v = await validarUsuario(deps, t.uid, t.emitidoEnMs);
  // Defensa extra: si el rut de la cuenta cambió desde que se emitió el
  // token (migración manual tipo DO IT SPA), se obliga a reconectar.
  if (v.rut !== t.rut) throw new ErrorOAuth("invalid_token", "La cuenta cambió. Vuelve a conectar Delucco.", 401);
  return v;
}
