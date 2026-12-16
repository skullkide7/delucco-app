// Prueba de punta a punta del conector MCP con Firestore/Auth simulados y datos inventados
// (nunca datos reales). Correr: cd functions && npm run probar-mcp
import { createHash, randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
const F = fileURLToPath(new URL("..", import.meta.url)).replace(/\/$/, ""); // carpeta functions
const express = (await import(F + "/node_modules/express/index.js")).default;
const { crearManejadorMcp } = await import(F + "/mcp/servidor.mjs");

// --- Firestore en memoria ---
const store = new Map();
const docRef = (path) => ({
  path, id: path.split("/").pop(),
  async get() { const d = store.get(path); return { exists: !!d, id: path.split("/").pop(), data: () => d && structuredClone(d) }; },
  async set(v, o) { store.set(path, o?.merge ? { ...(store.get(path) || {}), ...v } : v); },
  async update(v) { store.set(path, { ...store.get(path), ...v }); },
  async delete() { store.delete(path); },
});
let seq = 0;
const db = {
  doc: docRef,
  collection: (c) => ({ add: async (v) => { const r = docRef(`${c}/${++seq}`); await r.set(v); return r; } }),
  batch() { const ops = []; return { set: (r, v) => ops.push(() => r.set(v)), commit: async () => { for (const o of ops) await o(); } }; },
  async runTransaction(fn) { return fn({ get: (r) => r.get(), set: (r, v, o) => r.set(v, o), update: (r, v) => r.update(v), delete: (r) => r.delete() }); },
};
// --- Auth simulado ---
const usuarios = {
  uidA: { uid: "uidA", disabled: false, customClaims: { rut: "11111111-1" }, tokensValidAfterTime: new Date(Date.now() - 60000).toUTCString() },
  uidB: { uid: "uidB", disabled: false, customClaims: { rut: "22222222-2" }, tokensValidAfterTime: new Date(Date.now() - 60000).toUTCString() },
  uidAdmin: { uid: "uidAdmin", disabled: false, customClaims: { admin: true } },
};
const authAdmin = {
  async getUser(uid) { if (!usuarios[uid]) throw new Error("not found"); return usuarios[uid]; },
  async verifyIdToken(t) { if (!t.startsWith("idtoken-")) throw new Error("bad"); return { uid: t.slice(8) }; },
};
// --- datos inventados ---
const meses = []; for (let a = 2025; a <= 2026; a++) for (let m = 1; m <= 12; m++) meses.push(`${a}-${m}`);
const ult = meses.indexOf("2026-10");
const serie = (f) => meses.map((_, i) => (i <= ult ? Math.round(f(i)) : 0));
const empresa = (nombre, base) => ({
  razonSocial: nombre, giro: "Servicios", plan: "completa", clienteDesde: "2025-01", trabajadores: 3,
  email: "x@x.cl", precioContabilidad: 99999, flowCustomerId: "SECRETO", estadoPago: "pagada", debeCambiarClave: false,
  res: { ingresos: serie((i) => base + i * 1000), otrosIngresos: serie(() => 0), costoVentas: serie((i) => base * 0.4),
    remuneraciones: serie(() => base * 0.2), arriendos: serie(() => 500), serviciosBasicos: serie(() => 100), marketing: serie(() => 0),
    honorarios: serie(() => 200), otrosGastos: serie(() => 300), depreciacion: serie(() => 50), amortizacion: serie(() => 0),
    gastosFinancieros: serie(() => 20), impuestos: serie(() => base * 0.05), capex: serie(() => 0) },
  bal: { efectivo: serie(() => 9000), cxc: serie(() => 1000), inventario: serie(() => 0), otrosActivosCorr: serie(() => 0),
    activoFijo: serie(() => 5000), intangibles: serie(() => 0), otrosActivosNoCorr: serie(() => 0),
    cxp: serie(() => -3000), deudaCP: serie(() => -1000), otrosPasivosCorr: serie(() => 0), deudaLP: serie(() => -2000),
    otrosPasivosNoCorr: serie(() => 0), capital: serie(() => -10000), resultadosAcum: serie(() => 1000) },
  f29: { ivaTotalPagar: serie(() => -1900), ppm: serie(() => -100), retencion: serie(() => -20), impUnico: serie(() => -30), interesesMultas: serie(() => 0), aPagar: serie(() => -2050) },
  iva: { ivaDebito: serie(() => -3800), ivaCredito: serie(() => 1900), remanenteInicial: serie(() => 0), totalNeto: serie(() => -1900), remanenteFinal: serie(() => 0), postergacionIva: serie(() => 0), totalIvaPagar: serie(() => -1900) },
  previred: { total: serie(() => 700) }, remun: { personas: serie(() => 3), liquido: serie(() => 3000), previred: serie(() => 700), impUnico: serie(() => 30), total: serie(() => 3800) },
  honMes: { brutos: serie(() => 200), retenido: serie(() => 20), pagado: serie(() => 180), boletas: serie(() => 1) }, honTop: [{ n: "Juan", v: { [ult]: 200 } }],
  prov: [{ n: "Proveedor A", v: { [ult]: 5000 } }], cli: [{ n: "Cliente Grande", v: { [ult]: 90000 } }],
});
store.set("meta/config", { meses });
store.set("usuarios/uidA", { rut: "11111111-1" }); store.set("usuarios/uidB", { rut: "22222222-2" });
store.set("empresas/11111111-1", empresa("EMPRESA A SPA", 100000));
store.set("empresas/22222222-2", empresa("EMPRESA B SECRETA", 777777));

const app = express(); app.use(express.json()); app.use(express.urlencoded({ extended: false }));
// Documento CIMD simulado (en producción lo publica Claude en su propia URL).
const CIMD_ID = "https://claude.ai/oauth/claude-cimd.json";
const fetchStub = async (url) => {
  if (url === CIMD_ID) return new Response(JSON.stringify({ client_id: CIMD_ID, redirect_uris: ["https://claude.ai/api/mcp/auth_callback"] }), { status: 200 });
  if (url === "https://malo.com/cimd.json") return new Response(JSON.stringify({ client_id: "https://otro.com/x.json", redirect_uris: ["https://claude.ai/api/mcp/auth_callback"] }), { status: 200 });
  return new Response("no", { status: 404 });
};
app.use(crearManejadorMcp({ db, authAdmin, logger: console, apiKeyWeb: "KEY", fetch: fetchStub }));
const srv = app.listen(0); const B = `http://localhost:${srv.address().port}`;
const H = { host: `localhost:${srv.address().port}` };
let fallas = 0; const ok = (c, m) => { console.log((c ? "  OK   " : "  FALLA ") + m); if (!c) fallas++; };

// 1. metadatos
const meta = await (await fetch(B + "/.well-known/oauth-authorization-server")).json();
ok(meta.code_challenge_methods_supported?.includes("S256"), "metadatos OAuth");
ok(meta.client_id_metadata_document_supported === true, "metadatos anuncian CIMD");
// detección de OAuth como la hace Claude: GET/HEAD sin token → 401 con WWW-Authenticate
for (const m of ["GET", "HEAD"]) {
  const r = await fetch(B + "/mcp", { method: m });
  ok(r.status === 401 && (r.headers.get("www-authenticate") || "").includes("resource_metadata"), `${m} /mcp sin token → 401`);
}
// 2. registro: redirect ajeno rechazado, claude aceptado
ok((await fetch(B + "/register", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ redirect_uris: ["https://malo.com/cb"] }) })).status === 400, "registro con redirect ajeno rechazado");
const cli = await (await fetch(B + "/register", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ redirect_uris: ["https://claude.ai/api/mcp/auth_callback"], client_name: "Claude" }) })).json();
ok(cli.client_id, "registro de Claude");
// 3. authorize page
const verifier = randomBytes(32).toString("base64url"); const challenge = createHash("sha256").update(verifier).digest("base64url");
const q = new URLSearchParams({ response_type: "code", client_id: cli.client_id, redirect_uri: "https://claude.ai/api/mcp/auth_callback", code_challenge: challenge, code_challenge_method: "S256", state: "xyz" });
const pag = await fetch(B + "/authorize?" + q); const html = await pag.text();
ok(pag.status === 200 && html.includes("Conectar con Claude") && pag.headers.get("content-security-policy").includes("nonce-"), "página de login con CSP");
// 4. callback: admin rechazado, A ok
const cb = (idToken) => fetch(B + "/authorize/callback", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ...Object.fromEntries(q), idToken }) });
ok((await cb("idtoken-uidAdmin")).status === 403, "cuenta admin no puede conectarse");
const { redirect } = await (await cb("idtoken-uidA")).json();
const code = new URL(redirect).searchParams.get("code");
ok(code && new URL(redirect).searchParams.get("state") === "xyz", "código emitido con state");
// 5. token: PKCE malo falla, bueno ok, reuso falla
const tok = (body) => fetch(B + "/token", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(body) });
const base = { grant_type: "authorization_code", code, client_id: cli.client_id, redirect_uri: "https://claude.ai/api/mcp/auth_callback" };
// (el primer intento con PKCE malo consume el código, así que se prueba con otro)
const t = await (await tok({ ...base, code_verifier: verifier })).json();
ok(t.access_token && t.refresh_token, "token emitido");
ok((await tok({ ...base, code_verifier: verifier })).status === 400, "código de un solo uso");
// 6. MCP
const mcp = async (token, method, params = {}) => {
  const r = await fetch(B + "/mcp", { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${token}` }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
  return { status: r.status, body: r.status === 200 ? await r.json() : await r.text(), www: r.headers.get("www-authenticate") };
};
const sin = await mcp("malo", "tools/list");
ok(sin.status === 401 && sin.www?.includes("resource_metadata"), "sin token → 401 con resource_metadata");
const init = await mcp(t.access_token, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } });
ok(init.body.result?.instructions?.includes("Delucco"), "initialize con instrucciones");
const lista = await mcp(t.access_token, "tools/list");
const nombres = lista.body.result.tools.map((x) => x.name);
console.log("       tools:", nombres.join(", "));
ok(lista.body.result.tools.every((x) => !("rut" in (x.inputSchema.properties || {}))), "ninguna tool acepta rut");
ok(lista.body.result.tools.every((x) => x.annotations?.title && x.annotations?.readOnlyHint === true), "todas las tools con annotations.title y readOnlyHint");
const call = async (name, args = {}) => { const r = await mcp(t.access_token, "tools/call", { name, arguments: args }); return r.body.result; };
const todas = [];
for (const n of nombres) { const r = await call(n); todas.push(r.content[0].text); ok(!r.isError, `${n} responde`); }
const blob = todas.join(" ");
ok(!blob.includes("EMPRESA B") && !blob.includes("777777"), "ninguna respuesta trae datos de la empresa B");
ok(!blob.includes("SECRETO") && !blob.includes("99999") && !blob.includes("x@x.cl"), "no salen precio negociado, flowCustomerId ni email");
// inyección: rut como argumento extra
const iny = await call("resumen_empresa", { rut: "22222222-2" });
ok(!JSON.stringify(iny).includes("EMPRESA B"), "pasar rut de B como argumento no cambia nada");
const bal = JSON.parse((await call("balance")).content[0].text);
ok(bal.pasivos.totalPasivos === 6000 && bal.patrimonio.totalPatrimonio === 9000 && bal.activos.totalActivos === 15000, `balance con signos normalizados (A=${bal.activos.totalActivos} P=${bal.pasivos.totalPasivos} Pt=${bal.patrimonio.totalPatrimonio})`);
const imp = JSON.parse((await call("impuestos", { desde: "2026-10", hasta: "2026-10" })).content[0].text);
ok(imp.meses[0].f29.totalF29.sentido === "a pagar" && imp.meses[0].f29.totalF29.monto === 2050, "F29 con sentido 'a pagar'");
const fuera = await call("estado_resultados", { desde: "2030-01" });
ok(fuera.isError && fuera.content[0].text.includes("No hay datos"), "mes fuera de rango → error legible");
console.log("       resumen:", (await call("resumen_empresa")).content[0].text.slice(0, 300), "…");
// 7. pago pendiente
store.get("empresas/11111111-1").estadoPago = "pendiente";
ok((await call("resumen_empresa")).isError, "pago pendiente → sin datos");
store.get("empresas/11111111-1").estadoPago = "pagada";
// 7b. flujo completo con CIMD (client_id = URL)
{
  const v2 = randomBytes(32).toString("base64url"); const c2 = createHash("sha256").update(v2).digest("base64url");
  const q2 = new URLSearchParams({ response_type: "code", client_id: CIMD_ID, redirect_uri: "https://claude.ai/api/mcp/auth_callback", code_challenge: c2, code_challenge_method: "S256", state: "cimd" });
  ok((await fetch(B + "/authorize?" + q2)).status === 200, "CIMD: página de login");
  const malo = new URLSearchParams({ ...Object.fromEntries(q2), client_id: "https://malo.com/cimd.json" });
  ok((await fetch(B + "/authorize?" + malo)).status === 400, "CIMD: documento con otro client_id rechazado");
  const ip = new URLSearchParams({ ...Object.fromEntries(q2), client_id: "https://169.254.169.254/x" });
  ok((await fetch(B + "/authorize?" + ip)).status === 400, "CIMD: client_id con IP rechazado");
  const otroRedirect = new URLSearchParams({ ...Object.fromEntries(q2), redirect_uri: "https://malo.com/cb" });
  ok((await fetch(B + "/authorize?" + otroRedirect)).status === 400, "CIMD: redirect fuera del documento rechazado");
  const r2 = await (await fetch(B + "/authorize/callback", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ...Object.fromEntries(q2), idToken: "idtoken-uidA" }) })).json();
  const code2 = new URL(r2.redirect).searchParams.get("code");
  const t2 = await (await tok({ grant_type: "authorization_code", code: code2, client_id: CIMD_ID, redirect_uri: "https://claude.ai/api/mcp/auth_callback", code_verifier: v2 })).json();
  ok(t2.access_token, "CIMD: token emitido");
  const rr = await mcp(t2.access_token, "tools/call", { name: "resumen_empresa", arguments: {} });
  ok(rr.body.result && !rr.body.result.isError && rr.body.result.content[0].text.includes("EMPRESA A"), "CIMD: herramienta responde con la empresa correcta");
}
// 8. refresh rota
const r1 = await (await tok({ grant_type: "refresh_token", refresh_token: t.refresh_token, client_id: cli.client_id })).json();
ok(r1.access_token, "refresh emite tokens nuevos");
ok((await tok({ grant_type: "refresh_token", refresh_token: t.refresh_token, client_id: cli.client_id })).status === 400, "refresh viejo ya no sirve (rotación)");
// 9. revocación vía tokensValidAfterTime (pausar/resetear/cambio de clave)
usuarios.uidA.tokensValidAfterTime = new Date(Date.now() + 1000).toUTCString();
ok((await mcp(r1.access_token, "tools/list")).status === 401, "tras revokeRefreshTokens el token MCP deja de servir");
usuarios.uidA.tokensValidAfterTime = new Date(Date.now() - 60000).toUTCString();
usuarios.uidA.disabled = true;
ok((await mcp(r1.access_token, "tools/list")).status === 401, "cuenta pausada → 401");
srv.close();
console.log(fallas ? `\n${fallas} FALLA(S)` : "\nTodo OK");
process.exit(fallas ? 1 : 0);
