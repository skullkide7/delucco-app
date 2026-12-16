/**
 * Páginas HTML del conector (login y error). Sin framework y sin el SDK web
 * de Firebase: el login llama directo a la API REST de Identity Toolkit
 * (accounts:signInWithPassword) desde el navegador — la clave va del
 * navegador a Google, nunca pasa por este servidor. Acá solo llega el ID
 * token resultante, que oauth.mjs verifica con el Admin SDK.
 *
 * La API key web es la misma del portal (pública por naturaleza, ya viaja en
 * el bundle de portal.delucco.cl) — viene de functions/.env
 * (MCP_FIREBASE_WEB_API_KEY), igual criterio que el .env del portal, que no
 * se versiona. Si esa key tiene restricción de "HTTP referrers" en Google
 * Cloud, hay que agregar el dominio del conector o el login falla con
 * "requests from referer ... are blocked".
 */

const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const jsonSeguro = (o) => JSON.stringify(o).replace(/</g, "\\u003c");

const ESTILOS = `
@import url('https://fonts.googleapis.com/css2?family=Plus+Jakarta+Sans:wght@400;600;700;800&display=swap');
*{box-sizing:border-box}body{margin:0;min-height:100vh;display:grid;place-items:center;background:#F4F4FB;
font-family:'Plus Jakarta Sans',system-ui,sans-serif;color:#1B1C55}
.card{width:min(420px,92vw);background:#fff;border-radius:20px;padding:36px 32px;box-shadow:0 20px 50px rgba(27,28,85,.10)}
.marca{font-weight:800;font-size:22px;color:#3C3D9F;letter-spacing:-.02em}
h1{font-size:20px;margin:18px 0 6px}p{font-size:14px;line-height:1.5;color:#4a4b74;margin:0 0 16px}
label{display:block;font-size:13px;font-weight:600;margin:14px 0 6px}
input{width:100%;padding:12px 14px;border:1.5px solid #d9daef;border-radius:12px;font:inherit;font-size:15px}
input:focus{outline:none;border-color:#3C3D9F}
button{width:100%;margin-top:22px;padding:13px;border:0;border-radius:12px;background:#3C3D9F;color:#fff;
font:inherit;font-weight:700;font-size:15px;cursor:pointer}button:disabled{opacity:.6;cursor:wait}
.error{display:none;margin-top:14px;padding:10px 12px;border-radius:10px;background:#fdecec;color:#a52525;font-size:13px}
.aviso{margin-top:20px;padding-top:16px;border-top:1px solid #ececf6;font-size:12px;color:#6b6c8f;line-height:1.5}
a{color:#3C3D9F}`;

export function paginaLogin({ solicitud, apiKey, nonce }) {
  return `<!DOCTYPE html><html lang="es"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex">
<title>Conectar Delucco con Claude</title><style>${ESTILOS}</style></head><body>
<main class="card">
  <div class="marca">Delucco</div>
  <h1>Conectar con Claude</h1>
  <p>Entra con el mismo correo y clave que usas en el portal de Delucco.</p>
  <form id="f" autocomplete="on">
    <label for="email">Correo</label><input id="email" type="email" autocomplete="username" required>
    <label for="clave">Clave</label><input id="clave" type="password" autocomplete="current-password" required>
    <button id="btn" type="submit">Conectar</button>
    <div id="err" class="error" role="alert"></div>
  </form>
  <div class="aviso">Al conectar, autorizas que Claude (de Anthropic) lea la contabilidad de tu empresa para responder tus preguntas, bajo las condiciones de tu propia cuenta de Claude. Solo se comparte la empresa asociada a este correo, y puedes desconectarla cuando quieras desde los conectores de Claude.
  <br><br>¿Olvidaste tu clave? Escríbenos a <a href="mailto:contacto@delucco.cl">contacto@delucco.cl</a>.</div>
</main>
<script type="application/json" id="solicitud">${jsonSeguro(solicitud)}</script>
<script nonce="${esc(nonce)}">
const solicitud = JSON.parse(document.getElementById("solicitud").textContent);
const MENSAJES = {
  INVALID_LOGIN_CREDENTIALS: "Correo o clave incorrectos.", INVALID_PASSWORD: "Correo o clave incorrectos.",
  EMAIL_NOT_FOUND: "Correo o clave incorrectos.", INVALID_EMAIL: "El correo no es válido.",
  USER_DISABLED: "El acceso de esta cuenta está pausado. Escríbenos a contacto@delucco.cl.",
  TOO_MANY_ATTEMPTS_TRY_LATER: "Demasiados intentos. Espera unos minutos e intenta de nuevo.",
};
const f = document.getElementById("f"), btn = document.getElementById("btn"), err = document.getElementById("err");
const mostrar = (t) => { err.textContent = t; err.style.display = "block"; btn.disabled = false; btn.textContent = "Conectar"; };
f.addEventListener("submit", async (e) => {
  e.preventDefault(); err.style.display = "none"; btn.disabled = true; btn.textContent = "Conectando…";
  try {
    const r = await fetch("https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=${esc(apiKey)}", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: document.getElementById("email").value.trim(), password: document.getElementById("clave").value, returnSecureToken: true }),
    });
    const d = await r.json();
    if (!r.ok) { const c = String(d?.error?.message || "").split(" ")[0]; return mostrar(MENSAJES[c] || "No pudimos iniciar sesión. Intenta de nuevo."); }
    const r2 = await fetch("/authorize/callback", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...solicitud, idToken: d.idToken }),
    });
    const d2 = await r2.json();
    if (!r2.ok) return mostrar(d2.error_description || "No pudimos conectar tu cuenta.");
    btn.textContent = "Listo, volviendo a Claude…";
    window.location.assign(d2.redirect);
  } catch { mostrar("Problema de conexión. Revisa tu internet e intenta de nuevo."); }
});
</script></body></html>`;
}

export function paginaError(mensaje) {
  return `<!DOCTYPE html><html lang="es"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>Delucco</title><style>${ESTILOS}</style></head>
<body><main class="card"><div class="marca">Delucco</div><h1>No se pudo conectar</h1><p>${esc(mensaje)}</p>
<div class="aviso">Si el problema sigue, escríbenos a <a href="mailto:contacto@delucco.cl">contacto@delucco.cl</a>.</div></main></body></html>`;
}
