import React, { useState, useEffect, useMemo, useRef } from "react";
import {
  onAuthStateChanged, signInWithEmailAndPassword, signOut, updatePassword, sendPasswordResetEmail,
} from "firebase/auth";
import {
  doc, getDoc, getDocs, updateDoc, addDoc, collection, onSnapshot,
  query, where, orderBy, limit, serverTimestamp,
} from "firebase/firestore";
import { ref as storageRef, uploadBytes } from "firebase/storage";
import { auth, db, storage } from "./firebase";
import deluquitoIdle from "./assets/deluquito/idle.webp";
import deluquitoFeliz from "./assets/deluquito/feliz.webp";
import deluquitoDespierto from "./assets/deluquito/despierto.webp";
import deluquitoDespiertoVideo from "./assets/deluquito/despierto.mp4";
import deluquitoDurmiendo from "./assets/deluquito/durmiendo.webp";
import deluquitoApagado from "./assets/deluquito/apagado.webp";
import deluquitoEnojado from "./assets/deluquito/enojado.webp";
import {
  BarChart, Bar, LineChart, Line, AreaChart, Area,
  XAxis, YAxis, CartesianGrid, Tooltip, ResponsiveContainer, Cell, ReferenceLine
} from "recharts";
import {
  LineChart as IcoResultados, Scale, Gauge, CreditCard, Lock, LogOut, Home,
  TrendingUp, TrendingDown, Phone, Mail, Send, X, ShieldCheck, AlertTriangle, Check, Users, CheckCircle2, XCircle, UserPlus, UserMinus, Paperclip, Landmark, CreditCard as IcoPago, RefreshCw, ChevronDown, ArrowLeft, Eye, Percent, SlidersHorizontal, Globe
} from "lucide-react";
import { useLanguage, useTr, getLang, translate, MESES_EN, MES_LARGO_EN } from "./i18n.jsx";

// Datos reales: se cargan desde Firestore justo despues del login
// (ver src/firebase.js y el useEffect de autenticacion en PortalDelucco).
// Antes de eso, y mientras no haya sesion, queda vacio.
let DATA = { meses: [] };

const DELUCCO = {
  legal: "Luco y Castro Consultores Auditores Limitada",
  rut: "77.826.715-2",
  email: "contacto@delucco.cl",
  telefono: "+56 9 4961 0802",
  telefonoRaw: "56949610802",
};
// Datos para pagar por transferencia directa (alternativa a Flow). Se muestran
// en el modal de métodos de pago; los campos vacíos no se muestran.
const DATOS_BANCARIOS = {
  titular: "Luco y Castro Consultores Auditores Limitada",
  rut: "77.826.715-2",
  banco: "Banco de Chile",
  tipoCuenta: "Cuenta corriente",
  numeroCuenta: "00-225-81125-01",
  correo: "contacto@delucco.cl",
};
const PRECIOS = { simplificada: 50000, completa: 70000, trabajador: 6000, abogado: 80000 };

// "Crear nuevos clientes": herramienta de venta, solo visible en la cuenta
// demo (ver la pestaña extra más abajo). Precios SOLO para clientes nuevos —
// nunca tocan PRECIOS (los de los clientes actuales) y no son un porcentaje
// de descuento: cada producto trae su propio precio "efectivo" (mensual,
// transferencia o tarjeta de un mes) y "pago anual" (12 meses de una vez,
// solo con tarjeta vía Flow). Mismo criterio en functions/index.js
// (PRODUCTOS_MENSUALES_VENTA/TARIFA_TRABAJADOR_VENTA/PRODUCTOS_EVENTUALES_VENTA)
// — cualquier cambio de precio se hace en los dos archivos a la vez.
const RUT_DEMO_VENTAS = "76500001-9";
const PRODUCTOS_MENSUALES_VENTA = {
  simplificada: { nombre: "Contabilidad Simplificada", efectivo: 54990, anual: 49990 },
  completa: { nombre: "Contabilidad Completa", efectivo: 74990, anual: 69990 },
};
const TARIFA_TRABAJADOR_VENTA = { efectivo: 6490, anual: 6490 };
const PRODUCTOS_EVENTUALES_VENTA = [
  { id: "creacionEmpresa", nombre: "Creación de empresa + inicio de actividades + certificado digital (facturación)", precio: 79990 },
  { id: "auditoria", nombre: "Auditoría", precio: 2499990 },
  { id: "escrituraContratacion", nombre: "Escritura: Contratación", precio: 90000 },
  { id: "escrituraDespidos", nombre: "Escritura: Despidos", precio: 90000 },
];
// Pago inicial (cubre solo el primer mes): nunca crea empresa (solo avisa por
// correo a contacto@delucco.cl con los datos del cliente + comprobante).
// Mantención mensual desde el SEGUNDO mes: se suma sola a la suscripción de
// contabilidad si el cliente contrató o ya tiene una
// (empresa.mantencionWebMensual, calcularMontoSuscripcion) — sin
// contabilidad, queda solo como aviso manual en el correo. `descuentoAnual`:
// si se elige plan anual, el PAGO INICIAL (no la mantención) de ese producto
// se descuenta un 10% — Correo empresa nunca lleva este descuento.
const PRODUCTOS_WEB_VENTA = [
  { id: "paginaWeb", nombre: "Página Web", inicial: 549990, mantencion: 41990, descuentoAnual: true },
  { id: "correoEmpresa", nombre: "Correo empresa", inicial: 19990, mantencion: 19990, requiere: "paginaWeb", descuentoAnual: false },
  { id: "aplicacionWeb", nombre: "Aplicación Web", inicial: 1549990, mantencion: 59990, descuentoAnual: true },
];
const inicialWebEfectivo = (p, ciclo) => (ciclo === "anual" && p.descuentoAnual ? Math.round(p.inicial * 0.9) : p.inicial);

/** Formatea el rut al vuelo mientras el vendedor escribe (11.111.111-1) —
 *  el último carácter tipeado siempre se trata como dígito verificador, así
 *  que a medida que escribe más números el guión se corre solo hacia la
 *  derecha. Solo toca puntos y guión; los números y el dígito verificador
 *  (0-9 o K) son exactamente los que escribió, nunca se inventan ni se
 *  reordenan. */
function formatearRutEnVivo(valor) {
  const limpio = String(valor || "").replace(/[^0-9kK]/g, "").toUpperCase();
  if (!limpio) return "";
  const cuerpo = limpio.slice(0, -1);
  const dv = limpio.slice(-1);
  if (!cuerpo) return dv;
  const cuerpoConPuntos = cuerpo.replace(/\B(?=(\d{3})+(?!\d))/g, ".");
  return `${cuerpoConPuntos}-${dv}`;
}

/** Formato $ sin decimales, mientras el vendedor escribe un monto libre —
 *  solo deja dígitos, el resto (separador de miles) lo pone clp(). */
function soloDigitos(valor) {
  return String(valor || "").replace(/\D/g, "");
}

/** Válido = tiene algo antes del @ y un punto después del @ — ni más ni
 *  menos que lo que pidió el negocio, no una regex de RFC completa. */
function emailValido(v) {
  const i = String(v || "").indexOf("@");
  return i > 0 && String(v).slice(i + 1).includes(".");
}
const PREFIJO_TEL = "+569";
const telefonoCompleto = (v) => String(v || "").length === PREFIJO_TEL.length + 8;
// Solo para el saludo del chat — el límite real lo aplica responderDeluquito
// (functions/index.js, DELUQUITO_LIMITE_DIARIO). Frontend y función son
// deploys separados, así que este número hay que mantenerlo igual a mano.
const DELUQUITO_LIMITE_DIARIO = 15;

/** Medianoche de hoy en hora de Chile, como Date — mismo criterio que
 *  claveDeMesActual/inicioHoy en el importador y en responderDeluquito
 *  (Intl con timeZone explícito, porque el navegador puede estar en
 *  cualquier zona horaria y el día "de verdad" para el tope de preguntas
 *  siempre es el de Santiago). */
function inicioHoyChile() {
  const partes = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/Santiago", year: "numeric", month: "2-digit", day: "2-digit",
  }).formatToParts(new Date());
  const parte = (tipo) => partes.find((p) => p.type === tipo).value;
  return new Date(`${parte("year")}-${parte("month")}-${parte("day")}T00:00:00-03:00`);
}

/** Monto mensual de la suscripción (antes del descuento anual), respetando
 *  cualquier precio negociado a mano para esa empresa — mismo criterio que
 *  calcularMontoSuscripcion() en functions/index.js, para que lo que el
 *  cliente ve acá sea siempre lo mismo que Flow le cobra de verdad:
 *  - `precioContabilidad`: reemplaza el precio de tabla del plan (simplificada/
 *    completa) si está presente.
 *  - `remuneracionesFijo`: si está presente, es el monto fijo de Remuneraciones
 *    y Previred completo — no se recalcula con la cantidad de trabajadores
 *    (caso puntual: un precio pactado que no sigue la tarifa por persona).
 *  - `tarifaTrabajador`: si no hay `remuneracionesFijo`, reemplaza los
 *    $6.000/trabajador de tabla por una tarifa negociada distinta.
 *  `trabajadoresOverride` permite previsualizar el monto con una dotación
 *  hipotética (ej. al agregar/quitar un trabajador en ModalTrabajador), sin
 *  tocar empresa.trabajadores. */
function montoMensual(empresa, trabajadoresOverride) {
  const base = empresa.precioContabilidad ?? (empresa.plan === "completa" ? PRECIOS.completa : PRECIOS.simplificada);
  const trab = trabajadoresOverride ?? (empresa.trabajadores || 0);
  const rem = empresa.remuneracionesFijo != null
    ? empresa.remuneracionesFijo
    : trab * (empresa.tarifaTrabajador ?? PRECIOS.trabajador);
  // Mantención mensual de servicios web (ver "Crear nuevos clientes"): se
  // cobra con el mismo mecanismo que la suscripción contable — mismo
  // criterio que calcularMontoSuscripcion() en functions/index.js.
  const web = empresa.mantencionWebMensual || 0;
  return { base, trab, rem, web, total: base + rem + web };
}

/** Monto del ciclo anual — mismo criterio que calcularMontoSuscripcion() en
 *  functions/index.js: si la empresa tiene precioContabilidadAnual o
 *  tarifaTrabajadorAnual (clientes cerrados desde "Crear nuevos clientes",
 *  con su propia tabla de precios), esos reemplazan el 10% de descuento
 *  plano que se usa para todos los demás. */
function montoAnual(empresa) {
  const { base, trab, rem, web } = montoMensual(empresa);
  if (empresa.precioContabilidadAnual != null || empresa.tarifaTrabajadorAnual != null) {
    const baseAnual = empresa.precioContabilidadAnual ?? base;
    const remAnual = empresa.remuneracionesFijo != null
      ? empresa.remuneracionesFijo
      : trab * (empresa.tarifaTrabajadorAnual ?? empresa.tarifaTrabajador ?? PRECIOS.trabajador);
    return Math.round((baseAnual + remAnual + web) * 12);
  }
  return Math.round((base + rem + web) * 12 * 0.9);
}

/* ————— Formato contable ————— */
const miles = (n) => Math.round(Math.abs(n)).toLocaleString("es-CL");
/** resta=true ⇒ la línea se descuenta del resultado: se muestra entre paréntesis. */
const contable = (n, resta = false) => {
  if (n === null || n === undefined || isNaN(n)) return "—";
  const v = resta ? -n : n;
  if (Math.round(v) === 0) return "—";
  return v < 0 ? "($" + miles(v) + ")" : "$" + miles(v);
};
const clp = (n) => contable(n, false);
const compact = (n) => {
  const a = Math.abs(n), s = n < 0 ? "-" : "";
  if (a >= 1e9) return s + (a / 1e9).toFixed(1).replace(".", ",") + " MM";
  if (a >= 1e6) return s + (a / 1e6).toFixed(1).replace(".", ",") + " M";
  if (a >= 1e3) return s + Math.round(a / 1e3) + " m";
  return s + Math.round(a);
};
const pct = (n, dec = 1) =>
  n === null || !isFinite(n) ? "—"
    : (n < 0 ? "(" + Math.abs(n).toFixed(dec).replace(".", ",") + "%)"
      : "+" + n.toFixed(dec).replace(".", ",") + "%");
const pctSimple = (n, dec = 1) =>
  n === null || !isFinite(n) ? "—" : n.toFixed(dec).replace(".", ",") + "%";
const num = (n, dec = 2) => (n === null || !isFinite(n) ? "—" : n.toFixed(dec).replace(".", ","));
const variacion = (a, b) =>
  b === null || b === undefined || Math.round(b) === 0 || !isFinite(a) ? null : ((a - b) / Math.abs(b)) * 100;

const MESES_C = ["Ene", "Feb", "Mar", "Abr", "May", "Jun", "Jul", "Ago", "Sep", "Oct", "Nov", "Dic"];
const etiquetaMes = (ym) => {
  const [y, m] = ym.split("-");
  const meses = getLang() === "en" ? MESES_EN : MESES_C;
  return meses[+m - 1] + " " + y.slice(2);
};
const fechaLarga = (iso) => {
  if (!iso) return "—";
  const [y, m, d] = iso.split("-");
  if (getLang() === "en") return `${MES_LARGO_EN[+m - 1]} ${+d}, ${y}`;
  const L = ["enero", "febrero", "marzo", "abril", "mayo", "junio", "julio", "agosto",
    "septiembre", "octubre", "noviembre", "diciembre"];
  return `${+d} de ${L[+m - 1]} de ${y}`;
};
/** "Contabilidad simplificada"/"Contabilidad completa" como una sola frase —
 *  nunca "Accounting" + el valor crudo del plan, que en inglés se lee al
 *  revés que en español. */
const planLabel = (plan, language) => {
  if (language === "en") return plan === "completa" ? "Full Accounting" : "Simplified Accounting";
  return `Contabilidad ${plan}`;
};
const normRut = (s) => (s || "").replace(/[.\s]/g, "").toUpperCase();
const IDX = {};
/** Sincroniza el eje global DATA.meses (que usan serieMensual/serieBalance) con lo
 *  que se acaba de leer de meta/config en Firestore. Se llama una vez por sesión. */
function sincronizarMeses(meses) {
  DATA.meses = meses;
  Object.keys(IDX).forEach((k) => delete IDX[k]);
  meses.forEach((m, i) => (IDX[m] = i));
}

const C = {
  ingreso: "#3C3D9F", costo: "#E8823D", gasto: "#8A79C4", inversion: "#16A34A",
  ebitda: "#23245E", impuesto: "#C99A2E", bruto: "#7F8BCB", util: "#16A34A", da: "#9AA2BE",
};

/* ————— Motor ————— */
function serieMensual(empresa) {
  const r = empresa.res;
  return DATA.meses.map((ym, i) => {
    const ingresos = (r.ingresos[i] || 0) + (r.otrosIngresos[i] || 0);
    const costos = r.costoVentas[i] || 0;
    const gastos = (r.remuneraciones[i] || 0) + (r.arriendos[i] || 0) + (r.serviciosBasicos[i] || 0)
      + (r.marketing[i] || 0) + (r.honorarios[i] || 0) + (r.otrosGastos[i] || 0);
    const dep = r.depreciacion[i] || 0, amo = r.amortizacion[i] || 0;
    const gf = r.gastosFinancieros[i] || 0, imp = r.impuestos[i] || 0, capex = r.capex[i] || 0;
    // No operacionales: afectan solo la Utilidad final, nunca Margen bruto/EBITDA/EBIT
    // (esos son medidas puramente operacionales). "otrasGananciasPerdidas" se suma tal
    // cual (puede ser positiva o negativa de verdad), el resto son siempre deducciones.
    // Acceso con "?." — campos agregados después de que muchas empresas ya tenían su
    // `res` en Firestore sin reprocesarse; sin esto, una empresa vieja rompía el portal
    // completo (TypeError: Cannot read properties of undefined) apenas alguien entraba.
    const ingresosNoOperacionales = r.ingresosNoOperacionales?.[i] || 0;
    const gastosNoOperacionales = r.gastosNoOperacionales?.[i] || 0;
    const multasIntereses = r.multasIntereses?.[i] || 0;
    const otrasGananciasPerdidas = r.otrasGananciasPerdidas?.[i] || 0;
    const margenBruto = ingresos - costos;
    const ebitda = margenBruto - gastos;
    const ebit = ebitda - dep - amo;
    const utilidad = ebit + ingresosNoOperacionales - gastosNoOperacionales - multasIntereses
      + otrasGananciasPerdidas - gf - imp;
    return {
      ym, mes: etiquetaMes(ym), idx: i, mesNum: +ym.split("-")[1], anio: ym.split("-")[0],
      ingresos, costos, gastos, dep, amo, depAmo: dep + amo, gf, impuestos: imp, capex,
      ingresosNoOperacionales, gastosNoOperacionales, multasIntereses, otrasGananciasPerdidas,
      margenBruto, ebitda, ebit, utilidad, costoVentas: costos,
      remuneraciones: r.remuneraciones[i] || 0, arriendos: r.arriendos[i] || 0,
      serviciosBasicos: r.serviciosBasicos[i] || 0, marketing: r.marketing[i] || 0,
      honorarios: r.honorarios[i] || 0, otrosGastos: r.otrosGastos[i] || 0,
      ingresoVentas: r.ingresos[i] || 0, otrosIngresos: r.otrosIngresos[i] || 0,
    };
  });
}
// Cuentas de pasivo y patrimonio (el "lado acreedor" del balance).
const CUENTAS_ACREEDORAS = ["cxp", "deudaCP", "otrosPasivosCorr", "deudaLP", "otrosPasivosNoCorr", "capital", "resultadosAcum"];
function serieBalance(empresa) {
  if (!empresa.bal) return null;
  const b = empresa.bal;
  // El balance se presenta con activos, pasivos y patrimonio en positivo (activo = pasivo +
  // patrimonio), y todos los indicadores del portal (razón corriente, capital de trabajo,
  // deuda/patrimonio, ROE, días de pago…) suponen eso. Pero el Excel del contador guarda las
  // cuentas acreedoras en negativo (contablemente activo + pasivo + patrimonio = 0, que es la
  // fila de control "Diferencia · debe ser 0"). En vez de asumir una convención fija —ya cambió
  // más de una vez en otras hojas—, se detecta por empresa: si Σ|activo + acreedoras| es menor
  // que Σ|activo − acreedoras|, las acreedoras vienen negativas y se invierten acá, en el único
  // punto por donde pasa todo el balance. Si ya vinieran positivas, no se toca nada.
  const suma = (i, ks) => ks.reduce((a, k) => a + (b[k][i] || 0), 0);
  const ACT = ["efectivo", "cxc", "inventario", "otrosActivosCorr", "activoFijo", "intangibles", "otrosActivosNoCorr"];
  let sumaMas = 0, sumaMenos = 0;
  DATA.meses.forEach((_, i) => {
    const a = suma(i, ACT), p = suma(i, CUENTAS_ACREEDORAS);
    sumaMas += Math.abs(a + p); sumaMenos += Math.abs(a - p);
  });
  const signoAcreedoras = sumaMas < sumaMenos ? -1 : 1;
  const acree = (k, i) => { const v = b[k][i]; return v ? signoAcreedoras * v : 0; };
  return DATA.meses.map((ym, i) => {
    const actCorr = b.efectivo[i] + b.cxc[i] + b.inventario[i] + b.otrosActivosCorr[i];
    const actNoCorr = b.activoFijo[i] + b.intangibles[i] + b.otrosActivosNoCorr[i];
    const pasCorr = acree("cxp", i) + acree("deudaCP", i) + acree("otrosPasivosCorr", i);
    const pasNoCorr = acree("deudaLP", i) + acree("otrosPasivosNoCorr", i);
    const o = { ym, mes: etiquetaMes(ym), idx: i, mesNum: +ym.split("-")[1], anio: ym.split("-")[0] };
    Object.keys(b).forEach((k) => (o[k] = CUENTAS_ACREEDORAS.includes(k) ? acree(k, i) : b[k][i]));
    o.actCorr = actCorr; o.actNoCorr = actNoCorr; o.pasCorr = pasCorr; o.pasNoCorr = pasNoCorr;
    o.patrimonio = acree("capital", i) + acree("resultadosAcum", i);
    o.totalActivos = actCorr + actNoCorr; o.totalPasivos = pasCorr + pasNoCorr;
    o.deudaFinanciera = acree("deudaCP", i) + acree("deudaLP", i);
    return o;
  });
}
const suma = (arr, k) => arr.reduce((a, x) => a + (x[k] || 0), 0);
const sumaIdx = (full, idxs, k) => idxs.reduce((a, i) => a + ((full[i] && full[i][k]) || 0), 0);
function ranking(lista, idxs, n = 8) {
  return lista
    .map((e) => ({ nombre: e.n, monto: idxs.reduce((a, i) => a + (e.v[String(i)] || 0), 0) }))
    .filter((x) => x.monto > 0).sort((a, b) => b.monto - a.monto).slice(0, n);
}

/* ————— UI base ————— */
function Eyebrow({ children, right, tono }) {
  return <div className="eyebrow-row"><span className={`eyebrow${tono ? " eyebrow-" + tono : ""}`}>{children}</span>
    {right ? <span className="eb-right">{right}</span> : null}</div>;
}
function Card({ children, className = "", pad = true }) {
  return <section className={`card ${pad ? "card-pad" : ""} ${className}`}>{children}</section>;
}
function Pct({ v, invertir }) {
  if (v === null || !isFinite(v)) return <span className="pc-n">—</span>;
  const favorable = invertir ? v < 0 : v > 0;
  return <span className={Math.round(v * 10) === 0 ? "pc-n" : favorable ? "pc-ok" : "pc-bad"}>{pct(v)}</span>;
}
function TT({ active, payload, label, resta }) {
  if (!active || !payload || !payload.length) return null;
  return (
    <div className="tt"><div className="tt-h">{label}</div>
      {payload.map((p, i) => (
        <div key={i} className="tt-r"><span className="tt-d" style={{ background: p.color || p.fill }} />
          <span className="tt-n">{p.name}</span>
          <span className="tt-v">{contable(p.value, resta)}</span></div>
      ))}</div>
  );
}
const ejeX = { tick: { fontSize: 10, fill: "#6B7391" }, tickLine: false, axisLine: { stroke: "#E4E7F0" }, interval: "preserveStartEnd" };
const ejeY = { tick: { fontSize: 10, fill: "#6B7391" }, tickLine: false, axisLine: false, tickFormatter: compact, width: 54 };

/* ————— Marca Delucco ————— */
/* El isotipo son dos anillos entrelazados. Geometría tomada del original:
   lienzo 611×612, centros (227,307) y (383,307), radio de trazo 139,5 y grosor 71.
   Cada anillo se recorta donde entra al hueco del otro, y el orden de dibujo se
   invierte entre la mitad superior e inferior para que se vean encadenados.     */
function Iso({ size = 32, a = "#8A79C4", b = "#7F8BCB" }) {
  const L = <circle cx="227" cy="307" r="139.5" fill="none" stroke={a} strokeWidth="71" mask="url(#dl-mL)" />;
  const R = <circle cx="383" cy="307" r="139.5" fill="none" stroke={b} strokeWidth="71" mask="url(#dl-mR)" />;
  return (
    <svg width={size} height={size} viewBox="0 0 611 612" aria-hidden="true" focusable="false" className="iso">
      <defs>
        <mask id="dl-mL"><rect width="611" height="612" fill="#fff" />
          <path d="M279 307 A104 104 0 0 1 487 307 Z" fill="#000" /></mask>
        <mask id="dl-mR"><rect width="611" height="612" fill="#fff" />
          <path d="M123 307 A104 104 0 0 0 331 307 Z" fill="#000" /></mask>
        <clipPath id="dl-up"><rect x="0" y="0" width="611" height="307" /></clipPath>
        <clipPath id="dl-dn"><rect x="0" y="307" width="611" height="305" /></clipPath>
      </defs>
      <g clipPath="url(#dl-up)">{L}{R}</g>
      <g clipPath="url(#dl-dn)">{R}{L}</g>
    </svg>
  );
}
function Marca({ size = 32, claro, sinTagline }) {
  const tr = useTr();
  return (
    <div className={`marca ${claro ? "marca-claro" : ""}`}>
      <Iso size={size} a={claro ? "#fff" : "#8A79C4"} b="#7F8BCB" />
      <div className="marca-txt">
        <div className="marca-w" style={{ fontSize: size * 0.58 }}>DELUCCO</div>
        {!sinTagline && <div className="marca-tl" style={{ fontSize: Math.max(6.5, size * 0.163) }}>
          {tr("Consultoría · Auditoría · Finanzas")}</div>}
      </div>
    </div>
  );
}

/* ————— Login ————— */
const ERRORES_AUTH = {
  "auth/invalid-email": "Ese correo no tiene un formato válido.",
  "auth/user-not-found": "Correo o clave incorrectos. Revisa los datos que te entregó Delucco.",
  "auth/wrong-password": "Correo o clave incorrectos. Revisa los datos que te entregó Delucco.",
  "auth/invalid-credential": "Correo o clave incorrectos. Revisa los datos que te entregó Delucco.",
  "auth/too-many-requests": "Demasiados intentos. Espera un momento y vuelve a intentar.",
  "auth/user-disabled": "Tu acceso está pausado temporalmente. Escríbenos para regularizar tu situación.",
};
/** Selector ES/EN visible ANTES de iniciar sesión (Login y CambioClave) —
 *  el del rail lateral solo existe una vez autenticado, así que sin esto no
 *  había ninguna forma de ver el portal en inglés antes de entrar. Muestra
 *  el idioma al que cambiaría, no el actual (patrón estándar: "English"
 *  mientras se está en español, "Español" mientras se está en inglés). */
function LoginLangToggle() {
  const { language, toggleLanguage } = useLanguage();
  const tr = useTr();
  return (
    <button type="button" className="login-lang" onClick={toggleLanguage} aria-label={tr("Idioma")} title={tr("Idioma")}>
      <Globe size={14} /> {language === "es" ? "English" : "Español"}
    </button>
  );
}

function Login({ error }) {
  const tr = useTr();
  const [correo, setCorreo] = useState(""); const [clave, setClave] = useState("");
  const [err, setErr] = useState(""); const [enviando, setEnviando] = useState(false);
  const [recuperando, setRecuperando] = useState(false);
  const [aviso, setAviso] = useState("");
  // Firebase manda el correo con el enlace para elegir una clave nueva. Por la
  // protección contra enumeración de correos, no distingue entre un correo
  // registrado y uno que no: el mensaje es el mismo en ambos casos.
  const recuperar = async () => {
    if (enviando) return;
    setErr(""); setAviso("");
    if (!correo.trim()) { setErr(tr("Escribe el correo de tu cuenta.")); return; }
    setEnviando(true);
    try {
      await sendPasswordResetEmail(auth, correo.trim());
      setAviso(tr("Si el correo está registrado, te enviamos un enlace para elegir una clave nueva. Revisa también la carpeta de spam."));
    } catch (e) {
      setErr(tr(ERRORES_AUTH[e.code] || "No se pudo enviar el correo. Intenta de nuevo."));
    } finally {
      setEnviando(false);
    }
  };
  const enviar = async () => {
    if (enviando) return;
    setErr(""); setEnviando(true);
    try {
      await signInWithEmailAndPassword(auth, correo.trim(), clave);
    } catch (e) {
      setErr(tr(ERRORES_AUTH[e.code] || "No se pudo iniciar sesión. Intenta de nuevo."));
    } finally {
      setEnviando(false);
    }
  };
  return (
    <div className="login">
      <LoginLangToggle />
      <div className="login-art" aria-hidden="true">
        <Marca size={56} claro />
        <div className="cinta-deco">{Array.from({ length: 26 }).map((_, i) =>
          <span key={i} style={{ height: 8 + ((i * 37) % 92) + "%" }} />)}</div>
        <p className="login-copy">{tr("Mira los resultados de tu negocio en tiempo real. Administra tu negocio con información.")}</p>
      </div>
      <div className="login-form">
        <h1 className="h-display">{recuperando ? tr("Recuperar clave") : tr("Acceso a clientes")}</h1>
        <p className="sub">{recuperando
          ? tr("Escribe el correo de tu cuenta y te enviaremos un enlace para definir una clave nueva.")
          : tr("Usa el correo y la clave que te entregó Delucco.")}</p>
        <label className="lbl" htmlFor="correo">{tr("Correo")}</label>
        <input id="correo" className="inp mono" type="email" placeholder="contacto@tuempresa.cl" value={correo}
          onChange={(e) => setCorreo(e.target.value)}
          onKeyDown={(e) => e.key === "Enter" && (recuperando ? recuperar() : enviar())} />
        {!recuperando && (<>
          <label className="lbl" htmlFor="clave">{tr("Clave")}</label>
          <input id="clave" className="inp mono" type="password" placeholder="••••••••" value={clave}
            onChange={(e) => setClave(e.target.value)} onKeyDown={(e) => e.key === "Enter" && enviar()} />
        </>)}
        {(err || error) && <div className="err"><AlertTriangle size={14} /> {tr(err || error)}</div>}
        {aviso && <div className="ok" style={{ marginTop: 14 }}><Check size={14} /> {aviso}</div>}
        {recuperando ? (<>
          <button className="btn btn-primary" onClick={recuperar} disabled={enviando}>
            {enviando ? tr("Enviando…") : tr("Enviarme el enlace")}
          </button>
          <button className="link-btn" onClick={() => { setRecuperando(false); setErr(""); setAviso(""); }}>{tr("Volver al inicio de sesión")}</button>
        </>) : (<>
          <button className="btn btn-primary" onClick={enviar} disabled={enviando}>
            {enviando ? tr("Entrando…") : tr("Entrar")}
          </button>
          <button className="link-btn" onClick={() => { setRecuperando(true); setErr(""); setAviso(""); }}>{tr("¿Olvidaste tu clave?")}</button>
        </>)}
        <div className="login-ayuda">{tr("¿Problemas para entrar? Escríbenos a")}{" "}
          <a href={`mailto:${DELUCCO.email}`}>{DELUCCO.email}</a> {tr("o llama al")}{" "}
          <a href={`tel:+${DELUCCO.telefonoRaw}`}>{DELUCCO.telefono}</a>.</div>
      </div>
    </div>
  );
}
function CambioClave({ empresa, onListo }) {
  const tr = useTr();
  const [a, setA] = useState(""); const [b, setB] = useState(""); const [err, setErr] = useState("");
  const [guardando, setGuardando] = useState(false);
  const reglas = [
    { ok: a.length >= 10, t: tr("Al menos 10 caracteres") },
    { ok: /[A-Z]/.test(a) && /[a-z]/.test(a), t: tr("Mayúsculas y minúsculas") },
    { ok: /[0-9]/.test(a), t: tr("Al menos un número") },
    { ok: /[^A-Za-z0-9]/.test(a), t: tr("Al menos un símbolo") },
  ];
  return (
    <div className="login">
      <LoginLangToggle />
      <div className="login-art" aria-hidden="true">
        <Marca size={56} claro /><div className="tagline">{tr("Primer ingreso")}</div></div>
      <div className="login-form">
        <h1 className="h-display">{tr("Cambia tu clave")}</h1>
        <p className="sub">{tr("La clave inicial la generó Delucco. Define una propia antes de ver los datos de")} <b>{empresa.razonSocial}</b>.</p>
        <label className="lbl" htmlFor="n1">{tr("Nueva clave")}</label>
        <input id="n1" className="inp mono" type="password" value={a} onChange={(e) => setA(e.target.value)} />
        <label className="lbl" htmlFor="n2">{tr("Repite la clave")}</label>
        <input id="n2" className="inp mono" type="password" value={b} onChange={(e) => setB(e.target.value)} />
        <ul className="reglas">{reglas.map((r, i) =>
          <li key={i} className={r.ok ? "ok" : ""}><Check size={13} /> {r.t}</li>)}</ul>
        {err && <div className="err"><AlertTriangle size={14} /> {err}</div>}
        <button className="btn btn-primary" disabled={guardando} onClick={async () => {
          if (!reglas.every((r) => r.ok)) { setErr(tr("La clave todavía no cumple los requisitos.")); return; }
          if (a !== b) { setErr(tr("Las dos claves no coinciden.")); return; }
          setErr(""); setGuardando(true);
          try {
            await updatePassword(auth.currentUser, a);
            await updateDoc(doc(db, "empresas", empresa.rut), { debeCambiarClave: false });
            onListo();
          } catch (e) {
            setErr(e.code === "auth/requires-recent-login"
              ? tr("Por seguridad, vuelve a iniciar sesión e intenta de nuevo.")
              : tr("No se pudo guardar la clave nueva. Intenta de nuevo."));
          } finally {
            setGuardando(false);
          }
        }}>{guardando ? tr("Guardando…") : tr("Guardar y entrar")}</button>
        {/* Salida siempre visible, sin importar qué error dé el cambio de
            clave (requires-recent-login u otro) ni si todavía no se ha
            intentado guardar — antes esta pantalla no tenía ninguna forma
            de volver al login, así que cualquier sesión atascada acá (un
            cliente real o un admin) quedaba sin poder salir ni cambiar de
            cuenta más que borrando a mano los datos del sitio. */}
        <button className="link-btn" disabled={guardando} onClick={() => signOut(auth)}>{tr("Cancelar y volver a iniciar sesión")}</button>
      </div>
    </div>
  );
}

/* ————— Inicio ————— */
/* ————— Indicadores económicos del día (UF, dólar, euro, IPC) ————— */
// Vienen de https://mindicador.cl/api (público, sin clave, con CORS abierto). Los valores
// cambian una vez al día, así que se guardan en localStorage y abrir Inicio muchas veces no
// vuelve a llamar a la API; si la API falla se muestra el último valor guardado.
// "Al día" NO significa "ya consulté hoy" sino "tengo el dato de hoy": la API puede demorar en
// publicar el del día nuevo y su respuesta se cachea hasta 1 h (max-age=3600), así que justo
// después de la medianoche puede devolver el de ayer. Si pasa, se guarda igual (mejor que
// nada) pero se reintenta cada ~20 min hasta que la UF —que existe todos los días, incluso
// fines de semana— traiga la fecha de hoy. Se mira la UF y no el dólar/euro porque estos dos
// no cambian sábados, domingos ni feriados: exigirles la fecha de hoy reintentaría sin fin.
// El IPC es la variación mensual del último mes que publica el INE (no el del día).
const ECO_CLAVE = "delucco-indicadores-eco-v1";
const diaChile = () => new Intl.DateTimeFormat("en-CA", { timeZone: "America/Santiago" }).format(new Date());
const leerEco = () => { try { return JSON.parse(localStorage.getItem(ECO_CLAVE)); } catch { return null; } };
const ECO_REINTENTO_MS = 20 * 60 * 1000;
/** ¿Lo guardado sirve para hoy (día de Chile) o hay que volver a preguntarle a la API? */
const ecoAlDia = (c, hoy) => {
  if (!c || c.dia !== hoy) return false; // nunca se consultó, o fue otro día
  if (String(c.uf?.fecha || "").slice(0, 10) >= hoy) return true; // trae la UF de hoy
  return Date.now() - (c.guardadoEn || 0) < ECO_REINTENTO_MS; // no la trae: reintenta cada tanto
};
const guardarEco = (v) => { try { localStorage.setItem(ECO_CLAVE, JSON.stringify(v)); } catch { /* sin storage: no pasa nada */ } };

function useIndicadoresEco() {
  const [eco, setEco] = useState(leerEco);
  useEffect(() => {
    let vivo = true;
    const actualizar = async () => {
      const hoy = diaChile();
      if (ecoAlDia(leerEco(), hoy)) return;
      try {
        // no-cache: revalida contra la API en vez de aceptar la copia de hasta 1 h del navegador.
        const r = await fetch("https://mindicador.cl/api", { cache: "no-cache" });
        if (!r.ok) return;
        const j = await r.json();
        if (!j.uf || !j.dolar || !j.euro || !j.ipc) return;
        const nuevo = { dia: hoy, guardadoEn: Date.now(), uf: j.uf, dolar: j.dolar, euro: j.euro, ipc: j.ipc };
        guardarEco(nuevo);
        if (vivo) setEco(nuevo);
      } catch { /* sin red o API caída: se queda con lo último guardado */ }
    };
    actualizar();
    // Si la pestaña queda abierta pasada la medianoche, al día siguiente se refresca sola
    // (y reintenta si la API aún no publica el dato del día nuevo).
    const t = setInterval(actualizar, 30 * 60 * 1000);
    return () => { vivo = false; clearInterval(t); };
  }, []);
  return eco;
}

function IndicadoresEconomicos() {
  const tr = useTr();
  const { language } = useLanguage();
  const eco = useIndicadoresEco();
  const pesos = (n, dec) => "$" + n.toLocaleString("es-CL", { minimumFractionDigits: dec, maximumFractionDigits: dec });
  // "2026-09-25T03:00:00.000Z" -> "25-09-2026" (la fecha ya viene en día de Chile, se lee del texto).
  const dia = (iso) => iso.slice(0, 10).split("-").reverse().join("-");
  const mes = (iso) => {
    const [y, m] = iso.slice(0, 7).split("-");
    const meses = language === "en" ? MESES_EN : MESES_C;
    return `${meses[+m - 1].toLowerCase()} ${y}`;
  };
  // Negativo entre paréntesis, igual que en el resto del portal.
  const ipc = (n) => (n < 0 ? "(" + Math.abs(n).toFixed(1).replace(".", ",") + "%)" : n.toFixed(1).replace(".", ",") + "%");
  const tarjetas = [
    { n: "UF", c: C.ingreso, v: eco && pesos(eco.uf.valor, 2), s: eco && dia(eco.uf.fecha) },
    { n: tr("Dólar · USD/CLP"), c: C.inversion, v: eco && pesos(eco.dolar.valor, 2), s: eco && dia(eco.dolar.fecha) },
    { n: tr("Euro · EUR/CLP"), c: C.impuesto, v: eco && pesos(eco.euro.valor, 2), s: eco && dia(eco.euro.fecha) },
    { n: tr("IPC"), c: C.costo, v: eco && ipc(eco.ipc.valor), s: eco && `${tr("Variación mensual · ")}${mes(eco.ipc.fecha)}` },
  ];
  return (
    <div className="eco">
      <div className="kpis kpis-plain" title={tr("Fuente: mindicador.cl")}>
        {tarjetas.map((t) => (
          <div className="kpi" key={t.n}>
            <span className="kpi-l"><i style={{ background: t.c }} />{t.n}</span>
            <span className="kpi-v">{t.v || "—"}</span>
            <span className="kpi-s">{t.s || tr("Cargando…")}</span>
          </div>
        ))}
      </div>
    </div>
  );
}

function TabInicio({ empresa, serie, bal, periodo, onPagar }) {
  const tr = useTr();
  const { language } = useLanguage();
  const t = useMemo(() => {
    const o = {};
    ["ingresos", "costos", "utilidad"].forEach((k) => (o[k] = suma(serie, k)));
    return o;
  }, [serie]);
  const margen = t.ingresos ? (t.utilidad / t.ingresos) * 100 : null;
  const u = bal && bal.length ? bal[bal.length - 1] : null;
  const pagada = empresa.estadoPago === "pagada";
  const cicloActual = empresa.cicloSuscripcion || empresa.ultimoCicloPagado || "mensual";
  const { total: totalMensual } = montoMensual(empresa);

  return (
    <div className="stack">
      <div className="kpis kpis-plain">
        <div className="kpi"><span className="kpi-l">{tr("Ingresos")}</span>
          <span className="kpi-v">{clp(t.ingresos)}</span>
          <span className="kpi-s">{serie.length} {tr(serie.length === 1 ? "mes" : "meses")}</span></div>
        <div className="kpi"><span className="kpi-l">{tr("Utilidad")}</span>
          <span className="kpi-v" style={{ color: t.utilidad < 0 ? "#DC2626" : undefined }}>{clp(t.utilidad)}</span>
          <span className="kpi-s">{tr("Margen")} {pctSimple(margen)}</span></div>
        <div className="kpi"><span className="kpi-l">{tr("Costo de ventas")}</span>
          <span className="kpi-v">{contable(t.costos, true)}</span>
          <span className="kpi-s">{t.ingresos ? pctSimple((t.costos / t.ingresos) * 100) : "—"} {tr("de los ingresos")}</span></div>
        <div className="kpi"><span className="kpi-l">{tr("Trabajadores")}</span>
          <span className="kpi-v">{empresa.trabajadores || 0}</span>
          <span className="kpi-s">{tr("Con contrato vigente")}</span></div>
      </div>

      {u && (
        <div className="kpis kpis-plain">
          <div className="kpi"><span className="kpi-l">{tr("Total activos")}</span>
            <span className="kpi-v">{clp(u.totalActivos)}</span>
            <span className="kpi-s">{tr("Al ")}{etiquetaMes(u.ym)}</span></div>
          <div className="kpi"><span className="kpi-l">{tr("Patrimonio")}</span>
            <span className="kpi-v">{clp(u.patrimonio)}</span>
            <span className="kpi-s">{tr("Capital")} {compact(u.capital)}</span></div>
          <div className="kpi"><span className="kpi-l">{tr("Efectivo")}</span>
            <span className="kpi-v">{clp(u.efectivo)}</span>
            <span className="kpi-s">{u.totalActivos ? pctSimple((u.efectivo / u.totalActivos) * 100) : "—"} {tr("del activo")}</span></div>
        </div>
      )}

      <Card>
        <Eyebrow right={<span className="periodo mono">{periodo}</span>}>{tr("Ingresos y utilidad por mes")}</Eyebrow>
        <ResponsiveContainer width="100%" height={240}>
          <BarChart data={serie} margin={{ top: 6, right: 4, bottom: 0, left: -14 }}>
            <CartesianGrid stroke="#EFF1F7" vertical={false} />
            <XAxis dataKey="mes" {...ejeX} /><YAxis {...ejeY} />
            <Tooltip content={<TT />} cursor={{ fill: "rgba(60,61,159,.07)" }} />
            <ReferenceLine y={0} stroke="#C6CBDC" />
            <Bar dataKey="ingresos" name={tr("Ingresos")} fill={C.ingreso} radius={[2, 2, 0, 0]} />
            <Bar dataKey="utilidad" name={tr("Utilidad")} radius={[2, 2, 0, 0]}>
              {serie.map((d, i) => <Cell key={i} fill={d.utilidad < 0 ? "#DC2626" : C.util} />)}
            </Bar>
          </BarChart>
        </ResponsiveContainer>
        <p className="nota">{tr("Responde a los filtros de año y meses. Sin ingresos cargados, igual se ven los costos y la utilidad (puede quedar negativa).")}</p>
      </Card>

      <Card>
        <Eyebrow>{tr("Tu cuenta")}</Eyebrow>
        <dl className="susc-meta">
          <div><dt>{tr("Plan")}</dt><dd>{planLabel(empresa.plan, language)}</dd></div>
          <div><dt>{tr("Estado de pago")}</dt>
            <dd><span className={`badge ${pagada ? "b-ok" : "b-bad"}`}>{tr(pagada ? "Al día" : "Pago pendiente")}</span></dd></div>
          <div><dt>{tr("Valor mensual")}</dt><dd className="mono">{clp(totalMensual)} + {tr("IVA")}</dd></div>
          <div><dt>{tr("Ciclo de pago")}</dt><dd>{tr(cicloActual === "anual" ? "Anual" : "Mensual")}</dd></div>
          <div><dt>{tr("Próximo cobro")}</dt><dd>{fechaLarga(empresa.proximoCobro)}</dd></div>
          <div><dt>{tr("Cliente desde")}</dt><dd>{mesAnio(empresa.clienteDesde)}</dd></div>
          <div><dt>{tr("Trabajadores")}</dt><dd className="mono">{empresa.trabajadores || 0}</dd></div>
        </dl>
        {!pagada && <button className="btn btn-alerta" onClick={onPagar} style={{ marginTop: 14 }}>{tr("Regularizar pago")}</button>}
      </Card>
    </div>
  );
}

/* ————— Pestaña 1 · Resultados ————— */
const METRICAS = [
  { id: "ingresos", n: "Ingresos", c: C.ingreso, r: false },
  { id: "costos", n: "Costos", c: C.costo, r: true },
  { id: "gastos", n: "Gastos", c: C.gasto, r: true },
  { id: "margenBruto", n: "Margen bruto", c: C.bruto, r: false },
  { id: "ebitda", n: "EBITDA", c: C.ebitda, r: false },
  { id: "utilidad", n: "Utilidad", c: C.util, r: false },
  { id: "impuestos", n: "Impuestos", c: C.impuesto, r: true },
  { id: "capex", n: "Inversiones", c: C.inversion, r: false },
  { id: "depAmo", n: "Dep. y amort.", c: C.da, r: true },
];

function TabResultados({ serie, serieAnio, serieFull, empresa, periodo, idxs, anio }) {
  const tr = useTr();
  const [met, setMet] = useState("ingresos");
  const [modo, setModo] = useState("montos");
  const M = METRICAS.find((m) => m.id === met);

  const t = useMemo(() => {
    const o = {};
    ["ingresos", "costos", "gastos", "dep", "amo", "depAmo", "gf", "impuestos", "capex",
      "margenBruto", "ebitda", "ebit", "utilidad", "remuneraciones", "arriendos", "serviciosBasicos",
      "marketing", "honorarios", "otrosGastos", "ingresoVentas", "otrosIngresos", "costoVentas"]
      .forEach((k) => (o[k] = suma(serie, k)));
    return o;
  }, [serie]);

  const mg = (v) => (t.ingresos ? (v / t.ingresos) * 100 : null);
  const subK = {
    ingresos: `${serie.length} ${tr(serie.length === 1 ? "mes" : "meses")}`,
    costos: `${pctSimple(mg(t.costos))} ${tr("de los ingresos")}`,
    gastos: `${pctSimple(mg(t.gastos))} ${tr("de los ingresos")}`,
    margenBruto: `${tr("Margen")} ${pctSimple(mg(t.margenBruto))}`,
    ebitda: `${tr("Margen")} ${pctSimple(mg(t.ebitda))}`,
    utilidad: `${tr("Margen")} ${pctSimple(mg(t.utilidad))}`,
    impuestos: tr("Renta del período"),
    capex: tr("CAPEX del período"),
    depAmo: tr("No desembolsable"),
  };

  /* Estado de resultados */
  const filas = [
    ["Ingresos por ventas", "ingresoVentas", 0, false],
    ["Otros ingresos operacionales", "otrosIngresos", 0, false],
    ["Costo de ventas", "costoVentas", 1, true],
    ["Margen bruto", "margenBruto", 2, false],
    ["Remuneraciones", "remuneraciones", 1, true],
    ["Arriendos", "arriendos", 1, true],
    ["Servicios básicos", "serviciosBasicos", 1, true],
    ["Marketing y ventas", "marketing", 1, true],
    ["Honorarios y asesorías", "honorarios", 1, true],
    ["Otros gastos de administración", "otrosGastos", 1, true],
    ["EBITDA", "ebitda", 2, false],
    ["Depreciación del ejercicio", "dep", 1, true],
    ["Amortización de intangibles", "amo", 1, true],
    ["Resultado operacional (EBIT)", "ebit", 2, false],
    ["Otros ingresos no operacionales", "ingresosNoOperacionales", 1, false],
    ["Otros gastos no operacionales", "gastosNoOperacionales", 1, true],
    ["Multas e intereses", "multasIntereses", 1, true],
    ["Otras ganancias / pérdidas", "otrasGananciasPerdidas", 1, false],
    ["Gastos financieros", "gf", 1, true],
    ["Impuesto a la renta", "impuestos", 1, true],
    ["Utilidad del ejercicio", "utilidad", 3, false],
  ];
  const idxAnio = serieAnio.map((d) => d.idx);
  const idxPrev = idxAnio.map((i) => i - 12);
  const comparable = idxPrev.every((i) => i >= 0);
  const totalAnio = (k) => sumaIdx(serieFull, idxAnio, k);
  const totalPrev = (k) => (comparable ? sumaIdx(serieFull, idxPrev, k) : null);

  // Crecimiento acumulado (compuesto) de una fila sobre un tramo de meses,
  // en modo "vs mes anterior": no tiene sentido sumar montos ni promediar
  // los % de cada mes — hay que encadenarlos como interés compuesto, mes a
  // mes, partiendo de 100 % ((1+g₁)×(1+g₂)×…×(1+gₙ) − 1). Un mes sin mes
  // anterior con el que compararse (fuera del eje) no aporta al producto,
  // pero no rompe el resto de la cadena. `null` si ningún mes del tramo
  // tenía con qué compararse.
  const crecimientoCompuesto = (idxsTramo, key) => {
    let factor = 1, algunaValida = false;
    for (const i of idxsTramo) {
      const base = serieFull[i - 1];
      const v = base ? variacion(serieFull[i][key], base[key]) : null;
      if (v === null) continue;
      factor *= 1 + v / 100;
      algunaValida = true;
    }
    return algunaValida ? (factor - 1) * 100 : null;
  };

  const celda = (d, key, resta) => {
    if (modo === "montos") return <span className="mono" style={!resta && d[key] < 0 ? { color: "#DC2626" } : undefined}>{contable(d[key], resta)}</span>;
    const base = modo === "mom" ? serieFull[d.idx - 1] : serieFull[d.idx - 12];
    return <span className="mono"><Pct v={base ? variacion(d[key], base[key]) : null} invertir={resta} /></span>;
  };

  return (
    <div className="stack">
      <div className="kpis">
        {METRICAS.map((m) => (
          <button key={m.id} className={`kpi ${met === m.id ? "kpi-on" : ""}`} onClick={() => setMet(m.id)}
            aria-pressed={met === m.id}>
            <span className="kpi-l"><i style={{ background: !m.r && t[m.id] < 0 ? "#DC2626" : m.c }} />{tr(m.n)}</span>
            <span className="kpi-v" style={!m.r && t[m.id] < 0 ? { color: "#DC2626" } : undefined}>{contable(t[m.id], m.r)}</span>
            <span className="kpi-s">{subK[m.id]}</span>
          </button>
        ))}
      </div>

      <Card>
        <Eyebrow right={<span className="periodo mono">{periodo}</span>}>{tr(M.n)} {tr("por mes")}</Eyebrow>
        <ResponsiveContainer width="100%" height={250}>
          <BarChart data={serie} margin={{ top: 6, right: 4, bottom: 0, left: -14 }}>
            <CartesianGrid stroke="#EFF1F7" vertical={false} />
            <XAxis dataKey="mes" {...ejeX} /><YAxis {...ejeY} />
            <Tooltip content={<TT resta={M.r} />} cursor={{ fill: "rgba(60,61,159,.07)" }} />
            <ReferenceLine y={0} stroke="#C6CBDC" />
            <Bar dataKey={met} name={tr(M.n)} radius={[2, 2, 0, 0]}>
              {serie.map((d, i) => <Cell key={i} fill={d[met] < 0 ? "#DC2626" : M.c} />)}
            </Bar>
          </BarChart>
        </ResponsiveContainer>
        <p className="nota">{tr("Toca cualquier recuadro de arriba para cambiar el gráfico.")}</p>
      </Card>

      <Card>
        <Eyebrow right={<span className="periodo mono">{periodo}</span>}>{tr("Margen de utilidad mensual")}</Eyebrow>
        {(() => {
          // Sin ingresos, utilidad÷ingresos no existe — se usa -100% (pérdida total)
          // o 0% (sin pérdida) como piso, para que la línea siga en vez de cortarse.
          // Además se acota la escala a [-100%, 150%]: un mes con ingresos muy chicos
          // frente a los costos puede dar un % descomunal (mil y tantos por ciento) que
          // aplasta la escala y hace ilegible el resto de los meses — el valor real
          // (sin acotar) siempre se ve en el tooltip.
          const PISO = -100, TECHO = 150;
          const datosMargen = serie.map((d) => {
            const real = d.ingresos ? (d.utilidad / d.ingresos) * 100 : (d.utilidad < 0 ? PISO : d.utilidad > 0 ? TECHO : 0);
            return { mes: d.mes, real, margen: Math.max(PISO, Math.min(TECHO, real)) };
          });
          // Tooltip propio: el color de la letra sigue el signo real (rojo si
          // desfavorece, verde si favorece), nunca el color fijo de la línea —
          // con solo `formatter` el punto salía siempre en verde aunque el
          // número (entre paréntesis) fuera negativo.
          const TTMargen = ({ active, payload, label }) => {
            if (!active || !payload || !payload.length) return null;
            const { real, margen } = payload[0].payload;
            const fueraDeEscala = Math.abs(real - margen) > 0.5;
            return (
              <div className="tt"><div className="tt-h">{label}</div>
                <div className="tt-r">
                  <span className="tt-n">{tr("Margen")}</span>
                  <span className={`tt-v ${real < 0 ? "pc-bad" : real > 0 ? "pc-ok" : ""}`}>
                    {pct(real)}{fueraDeEscala ? ` ${tr("(fuera de la escala del gráfico)")}` : ""}
                  </span>
                </div>
              </div>
            );
          };
          return (
            <ResponsiveContainer width="100%" height={220}>
              <LineChart data={datosMargen} margin={{ top: 6, right: 4, bottom: 0, left: -14 }}>
                <CartesianGrid stroke="#EFF1F7" vertical={false} />
                <XAxis dataKey="mes" {...ejeX} />
                <YAxis domain={[PISO, TECHO]} ticks={[PISO, PISO / 2, 0, TECHO / 3, (TECHO / 3) * 2, TECHO]}
                  tick={{ fontSize: 10, fill: "#6B7391" }} tickLine={false} axisLine={false} width={54}
                  tickFormatter={(x) => Math.round(x) + "%"} />
                <Tooltip content={<TTMargen />} />
                <ReferenceLine y={0} stroke="#8B92AD" />
                <Line type="monotone" dataKey="margen" name="margen" stroke={C.util} strokeWidth={2.2}
                  dot={(p) => (
                    <circle key={p.payload.mes} cx={p.cx} cy={p.cy} r={3.5}
                      fill={p.payload.real < 0 ? "#DC2626" : p.payload.real > 0 ? C.util : "#8B92AD"} stroke="none" />
                  )} connectNulls />
              </LineChart>
            </ResponsiveContainer>
          );
        })()}
        <p className="nota">{tr("Margen de utilidad = utilidad del ejercicio ÷ ingresos de cada mes. Sin ingresos ese mes se muestra como -100% (hubo pérdida) o 0% (no la hubo). La escala queda fija entre -100% y 150% para que un mes puntual no aplaste la lectura del resto — el valor exacto siempre aparece al tocar el punto. Responde a los filtros de año y meses.")}</p>
      </Card>

      <Card pad={false}>
        <div className="card-pad pb0">
          <Eyebrow right={
            <label className="sel-wrap">{tr("Crecimiento vs")}
              <select className="sel" value={modo} onChange={(e) => setModo(e.target.value)}>
                <option value="montos">{tr("— (mostrar montos)")}</option>
                <option value="mom">{tr("Mes anterior")}</option>
                <option value="yoy">{tr("Mismo mes año anterior")}</option>
              </select></label>
          }>{tr("Estado de resultados · ")}{anio === "todos" ? tr("histórico completo") : `${tr("año")} ${anio}`}</Eyebrow>
        </div>
        <div className="tabla-wrap">
          <table className="tabla">
            <thead><tr>
              <th className="sticky">{tr("Cuenta")}</th>
              {serieAnio.map((d) => <th key={d.ym} className="num">{d.mes}</th>)}
              <th className="num total">{tr("Total")}</th>
              <th className="num hist">{tr("Evolución %")}</th>
            </tr></thead>
            <tbody>
              {filas.map(([nombre, key, nivel, resta]) => {
                // "vs mes anterior": la columna Total ya no puede ser la
                // suma de montos (las celdas de al lado son %, sumar pesos
                // ahí es incongruente) — es el crecimiento compuesto de la
                // fila en el tramo. Evolución % sigue el mismo criterio de
                // siempre (comparar la columna Total contra el año
                // anterior), solo que ahora compara dos crecimientos
                // compuestos en vez de dos montos.
                const totalMoM = modo === "mom" ? crecimientoCompuesto(idxAnio, key) : null;
                const totalPrevMoM = modo === "mom" && comparable ? crecimientoCompuesto(idxPrev, key) : null;
                return (
                  <tr key={key} className={`n${nivel}`}>
                    <td className="sticky">{tr(nombre)}</td>
                    {serieAnio.map((d) => <td key={d.ym} className="num">{celda(d, key, resta)}</td>)}
                    <td className="num mono total">
                      {modo === "mom"
                        ? <Pct v={totalMoM} invertir={resta} />
                        : contable(totalAnio(key), resta)}
                    </td>
                    <td className="num mono hist">
                      <Pct v={modo === "mom"
                        // variacion() solo revisa que la BASE (segundo argumento) no
                        // sea null — con totalMoM en null (ningún mes del tramo tenía
                        // mes anterior) igual "calcularía" algo vía coerción a 0, en
                        // vez de mostrar "—" como corresponde. Se corta acá antes.
                        ? (comparable && totalMoM !== null && totalPrevMoM !== null ? variacion(totalMoM, totalPrevMoM) : null)
                        : (comparable ? variacion(totalAnio(key), totalPrev(key)) : null)} invertir={resta} />
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        <p className="nota card-pad">
          {tr("Lo que se descuenta del resultado va entre paréntesis. Esta tabla responde solo al filtro de año. «Evolución %» compara el total contra los mismos meses del año anterior. En las variaciones, verde significa que el movimiento favorece al resultado. La columna Evolución % calcula la evolución del resultado vs los datos del año anterior, por lo que se necesitan estos datos para mostrar el resultado.")}
        </p>
      </Card>

      <div className="grid2">
        <Ranking titulo={tr("Proveedores con mayor gasto")} items={ranking(empresa.prov, idxs)} color={C.costo} resta periodo={periodo} />
        <Ranking titulo={tr("Clientes con mayor facturación")} items={ranking(empresa.cli, idxs)} color={C.ingreso} periodo={periodo} />
      </div>
    </div>
  );
}

function Ranking({ titulo, items, color, resta, periodo }) {
  const tr = useTr();
  if (!items.length) return (
    <Card><Eyebrow right={<span className="periodo mono">{periodo}</span>}>{titulo}</Eyebrow>
      <div className="vacio">{tr("Sin documentos en el período seleccionado")}</div></Card>
  );
  const max = Math.max(...items.map((i) => i.monto), 1);
  const total = items.reduce((a, i) => a + i.monto, 0);
  return (
    <Card>
      <Eyebrow right={<b className="mono">{contable(total, resta)}</b>}>{titulo}</Eyebrow>
      <ol className="rank">
        {items.map((it, i) => (
          <li key={i}>
            <span className="rank-i mono">{String(i + 1).padStart(2, "0")}</span>
            <span className="rank-n" title={it.nombre}>{it.nombre}</span>
            <span className="rank-b"><i style={{ width: (it.monto / max) * 100 + "%", background: color }} /></span>
            <span className="rank-v mono">{contable(it.monto, resta)}</span>
          </li>
        ))}
      </ol>
      <p className="nota">{periodo}</p>
    </Card>
  );
}

/* ————— Pestaña 2 · Balance ————— */
function TabBalance({ bal, balAnio, balFull, periodo, anio, onContacto }) {
  const tr = useTr();
  const { language } = useLanguage();
  if (!balFull) return (
    <Card className="bloqueo"><Lock size={28} />
      <h2 className="h-display">{tr("El balance viene con Contabilidad Completa")}</h2>
      <p>{tr("Tu plan actual es")} <b>{language === "en" ? "Simplified Accounting" : "Contabilidad Simplificada"}</b>: {tr("incluye registro de compras y ventas, impuestos mensuales y estado de resultados mensual, pero no balance general. Para ver activos, pasivos y patrimonio necesitas cambiar a Contabilidad Completa, que entrega balance general mensual.")}</p>
      <button className="btn btn-primary" onClick={onContacto}>{tr("Consultar el cambio de plan")}</button></Card>
  );
  if (!bal.length) return <Card className="bloqueo"><p>{tr("No hay meses seleccionados en este período.")}</p></Card>;

  const u = bal[bal.length - 1];
  const filas = [
    ["ACTIVOS CORRIENTES", null, 4], ["Efectivo y equivalentes", "efectivo", 0],
    ["Cuentas por cobrar", "cxc", 0], ["Inventario", "inventario", 0],
    ["Otros activos corrientes", "otrosActivosCorr", 0], ["Total activos corrientes", "actCorr", 2],
    ["ACTIVOS NO CORRIENTES", null, 4], ["Activo fijo neto", "activoFijo", 0],
    ["Intangibles", "intangibles", 0], ["Otros activos no corrientes", "otrosActivosNoCorr", 0],
    ["Total activos", "totalActivos", 3],
    ["PASIVOS", null, 4], ["Cuentas por pagar", "cxp", 0], ["Deuda financiera corto plazo", "deudaCP", 0],
    ["Otros pasivos corrientes", "otrosPasivosCorr", 0], ["Deuda financiera largo plazo", "deudaLP", 0],
    ["Otros pasivos no corrientes", "otrosPasivosNoCorr", 0], ["Total pasivos", "totalPasivos", 3],
    ["PATRIMONIO", null, 4], ["Capital pagado", "capital", 0],
    ["Resultados acumulados", "resultadosAcum", 0], ["Total patrimonio", "patrimonio", 3],
  ];
  /* Referencia histórica: mismo mes del año anterior; si no existe, cierre de diciembre anterior. */
  const ultimo = balAnio[balAnio.length - 1];
  let ref = null, refTipo = "";
  if (ultimo) {
    const [y, m] = ultimo.ym.split("-");
    const mismoMes = IDX[`${+y - 1}-${+m}`];
    const cierre = IDX[`${+y - 1}-12`];
    if (mismoMes !== undefined) { ref = balFull[mismoMes]; refTipo = "mismo mes año anterior"; }
    else if (cierre !== undefined) { ref = balFull[cierre]; refTipo = "cierre año anterior"; }
  }

  return (
    <div className="stack">
      <div className="kpis kpis-plain">
        {[["Total activos", u.totalActivos, `${tr("Al ")}${etiquetaMes(u.ym)}`],
        ["Total pasivos", u.totalPasivos, `${tr("Deuda financiera ")}${compact(u.deudaFinanciera)}`],
        ["Patrimonio", u.patrimonio, `${tr("Capital")} ${compact(u.capital)}`],
        ["Inventario", u.inventario, `${pctSimple((u.inventario / u.totalActivos) * 100)} ${tr("del activo")}`],
        ["Efectivo", u.efectivo, `${pctSimple((u.efectivo / u.totalActivos) * 100)} ${tr("del activo")}`],
        ["Capital de trabajo", u.actCorr - u.pasCorr, tr("Activo corr. − Pasivo corr.")]].map(([l, v, s], i) => (
          <div className="kpi" key={i}><span className="kpi-l">{tr(l)}</span>
            <span className="kpi-v" style={{ color: v < 0 ? "#DC2626" : undefined }}>{clp(v)}</span>
            <span className="kpi-s">{s}</span></div>
        ))}
      </div>

      <Card>
        <Eyebrow right={<span className="periodo mono">{periodo}</span>}>{tr("Evolución del inventario")}</Eyebrow>
        <ResponsiveContainer width="100%" height={200}>
          <AreaChart data={bal} margin={{ top: 6, right: 4, bottom: 0, left: -14 }}>
            <defs><linearGradient id="gInv" x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor={C.inversion} stopOpacity={0.35} />
              <stop offset="100%" stopColor={C.inversion} stopOpacity={0.02} /></linearGradient></defs>
            <CartesianGrid stroke="#EFF1F7" vertical={false} />
            <XAxis dataKey="mes" {...ejeX} /><YAxis {...ejeY} /><Tooltip content={<TT />} />
            <Area type="monotone" dataKey="inventario" name={tr("Inventario")} stroke={C.inversion} strokeWidth={2} fill="url(#gInv)" />
          </AreaChart>
        </ResponsiveContainer>
      </Card>

      <div className="grid2">
        <Card><Eyebrow>{tr("Otros activos")}</Eyebrow>
          <ResponsiveContainer width="100%" height={200}>
            <LineChart data={bal} margin={{ top: 6, right: 4, bottom: 0, left: -14 }}>
              <CartesianGrid stroke="#EFF1F7" vertical={false} />
              <XAxis dataKey="mes" {...ejeX} /><YAxis {...ejeY} /><Tooltip content={<TT />} />
              <Line type="monotone" dataKey="efectivo" name={tr("Efectivo")} stroke={C.ingreso} strokeWidth={2} dot={false} />
              <Line type="monotone" dataKey="cxc" name={tr("Cuentas por cobrar")} stroke={C.gasto} strokeWidth={2} dot={false} />
              <Line type="monotone" dataKey="activoFijo" name={tr("Activo fijo neto")} stroke={C.costo} strokeWidth={2} dot={false} />
              <Line type="monotone" dataKey="intangibles" name={tr("Intangibles")} stroke={C.da} strokeWidth={2} dot={false} />
            </LineChart>
          </ResponsiveContainer>
          <Leyenda items={[[tr("Efectivo"), C.ingreso], [tr("Cuentas por cobrar"), C.gasto], [tr("Activo fijo neto"), C.costo], [tr("Intangibles"), C.da]]} />
        </Card>
        <Card><Eyebrow>{tr("Evolución de los pasivos")}</Eyebrow>
          <ResponsiveContainer width="100%" height={200}>
            <BarChart data={bal} margin={{ top: 6, right: 4, bottom: 0, left: -14 }}>
              <CartesianGrid stroke="#EFF1F7" vertical={false} />
              <XAxis dataKey="mes" {...ejeX} /><YAxis {...ejeY} />
              <Tooltip content={<TT />} cursor={{ fill: "rgba(60,61,159,.07)" }} />
              <Bar dataKey="pasCorr" name={tr("Pasivo corriente")} stackId="p" fill={C.costo} />
              <Bar dataKey="pasNoCorr" name={tr("Pasivo no corriente")} stackId="p" fill={C.gasto} radius={[2, 2, 0, 0]} />
            </BarChart>
          </ResponsiveContainer>
          <Leyenda items={[[tr("Pasivo corriente"), C.costo], [tr("Pasivo no corriente"), C.gasto]]} />
        </Card>
      </div>

      <Card>
        <Eyebrow right={<b className="mono">{clp(u.patrimonio)}</b>}>{tr("Patrimonio")}</Eyebrow>
        <ResponsiveContainer width="100%" height={200}>
          <AreaChart data={bal} margin={{ top: 6, right: 4, bottom: 0, left: -14 }}>
            <CartesianGrid stroke="#EFF1F7" vertical={false} />
            <XAxis dataKey="mes" {...ejeX} /><YAxis {...ejeY} /><Tooltip content={<TT />} />
            <Area type="monotone" dataKey="capital" name={tr("Capital pagado")} stackId="q" stroke="#1E2757" fill="#1E2757" fillOpacity={0.75} />
            <Area type="monotone" dataKey="resultadosAcum" name={tr("Resultados acumulados")} stackId="q" stroke={C.util} fill={C.util} fillOpacity={0.5} />
          </AreaChart>
        </ResponsiveContainer>
        <Leyenda items={[[tr("Capital pagado"), "#1E2757"], [tr("Resultados acumulados"), C.util]]} />
      </Card>

      <Card pad={false}>
        <div className="card-pad pb0"><Eyebrow right={<span className="periodo mono">{tr("Saldos al cierre")}</span>}>
          {tr("Balance general · ")}{anio === "todos" ? tr("histórico completo") : `${tr("año")} ${anio}`}</Eyebrow></div>
        <div className="tabla-wrap">
          <table className="tabla">
            <thead><tr>
              <th className="sticky">{tr("Cuenta")}</th>
              {balAnio.map((d) => <th key={d.ym} className="num">{d.mes}</th>)}
              <th className="num hist">{ref ? etiquetaMes(ref.ym) : "—"}<br /><small>{tr(refTipo) || tr("sin referencia")}</small></th>
              <th className="num">{tr("Var. %")}</th>
            </tr></thead>
            <tbody>
              {filas.map(([nombre, key, nivel], i) => (
                <tr key={i} className={`n${nivel}`}>
                  <td className="sticky">{tr(nombre)}</td>
                  {balAnio.map((d) => <td key={d.ym} className="num mono">{key ? clp(d[key]) : ""}</td>)}
                  <td className="num mono hist">{key && ref ? clp(ref[key]) : ""}</td>
                  <td className="num mono">{key && ref && ultimo ? <Pct v={variacion(ultimo[key], ref[key])} /> : ""}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <p className="nota card-pad">
          {tr("La columna gris es histórica: ")}{ref ? `${tr("saldos de ")}${etiquetaMes(ref.ym)} (${tr(refTipo)})` : tr("no hay año anterior cargado")}.
          {tr("«Var. %» compara ese saldo contra ")}{ultimo ? etiquetaMes(ultimo.ym) : tr("el último mes")}{tr(". Esta tabla responde solo al filtro de año.")}
        </p>
      </Card>
    </div>
  );
}
function Leyenda({ items }) {
  return <div className="leyenda">{items.map(([t, c], i) =>
    <span key={i}><i style={{ background: c }} />{t}</span>)}</div>;
}

/* ————— Pestaña 3 · Indicadores —————
   Regla única: sobre un conjunto de meses, toda razón se calcula como
   Σ(numerador) ÷ Σ(denominador). Nunca como promedio de razones mensuales.
   Cuando el numerador es un saldo (balance) y el denominador un flujo, el flujo
   del período se anualiza (×12/nº de meses) para que la razón sea comparable.   */
const S = (w, k) => w.reduce((a, x) => a + (x[k] || 0), 0);
const div = (a, b) => (b === 0 || b === null || !isFinite(b) ? null : a / b);

function construirIndicadores() {
  /* calc(w, b): w = meses del período, b = saldo de balance de cierre del período. */
  return [
    { g: "Liquidez", req: true, items: [
      { id: "rc", n: "Razón corriente", u: "x", ref: "Sano entre 1,2 y 2,0",
        f: "Activo corriente ÷ Pasivo corriente",
        d: "Cuántos pesos de activo de corto plazo tienes por cada peso que debes pagar dentro del año.",
        bien: (x) => x >= 1.2, calc: (w, b) => (b ? div(b.actCorr, b.pasCorr) : null) },
      { id: "pa", n: "Prueba ácida", u: "x", ref: "Sano sobre 1,0",
        f: "(Activo corriente − Inventario) ÷ Pasivo corriente",
        d: "Lo mismo que la razón corriente, pero sin contar con vender el inventario.",
        bien: (x) => x >= 1, calc: (w, b) => (b ? div(b.actCorr - b.inventario, b.pasCorr) : null) },
      { id: "ct", n: "Capital de trabajo", u: "$", ref: "Debe ser positivo",
        f: "Activo corriente − Pasivo corriente",
        d: "El colchón con el que operas día a día una vez cubiertas las obligaciones del año.",
        bien: (x) => x > 0, calc: (w, b) => (b ? b.actCorr - b.pasCorr : null) },
    ]},
    { g: "Endeudamiento", req: true, items: [
      { id: "lev", n: "Deuda / patrimonio", u: "x", ref: "Vigilar sobre 2,0",
        f: "Total pasivos ÷ Patrimonio",
        d: "Cuánto de la empresa está financiado por terceros frente a lo aportado por los socios.",
        bien: (x) => x <= 2, calc: (w, b) => (b ? div(b.totalPasivos, b.patrimonio) : null) },
      { id: "de", n: "Deuda financiera / EBITDA (anualizado)", u: "x", ref: "Cómodo bajo 3,0",
        f: "Deuda financiera ÷ (Σ EBITDA del período × 12 ÷ nº de meses)",
        d: "Cuántos años de EBITDA tomaría pagar toda la deuda con bancos.",
        bien: (x) => x <= 3,
        calc: (w, b) => (b ? div(b.deudaFinanciera, (S(w, "ebitda") * 12) / w.length) : null) },
      { id: "cob", n: "Cobertura de intereses", u: "x", ref: "Seguro sobre 3,0", req: false,
        f: "Σ EBIT del período ÷ Σ Gastos financieros del período",
        d: "Cuántas veces el resultado operacional alcanza a pagar los intereses del período.",
        bien: (x) => x >= 3, calc: (w) => div(S(w, "ebit"), S(w, "gf")) },
    ]},
    { g: "Rentabilidad", req: false, items: [
      { id: "mb", n: "Margen bruto", u: "%", ref: "Depende del rubro",
        f: "(Σ Ingresos − Σ Costo de ventas) ÷ Σ Ingresos",
        d: "Qué porcentaje de cada venta queda después de pagar el costo directo de producirla.",
        bien: (x) => x > 0, calc: (w) => { const r = div(S(w, "margenBruto"), S(w, "ingresos")); return r === null ? null : r * 100; } },
      { id: "me", n: "Margen EBITDA", u: "%", ref: "Positivo y estable",
        f: "Σ EBITDA del período ÷ Σ Ingresos del período",
        d: "Rentabilidad de la operación antes de depreciación, intereses e impuestos.",
        bien: (x) => x > 0, calc: (w) => { const r = div(S(w, "ebitda"), S(w, "ingresos")); return r === null ? null : r * 100; } },
      { id: "mn", n: "Margen neto", u: "%", ref: "Positivo",
        f: "Σ Utilidad del período ÷ Σ Ingresos del período",
        d: "Lo que finalmente queda para los socios por cada peso vendido.",
        bien: (x) => x > 0, calc: (w) => { const r = div(S(w, "utilidad"), S(w, "ingresos")); return r === null ? null : r * 100; } },
      { id: "roa", n: "ROA · rentabilidad del activo (anualizado)", u: "%", req: true,
        ref: "Comparar con el costo de la deuda",
        f: "(Σ Utilidad del período × 12 ÷ nº de meses) ÷ Total activos",
        d: "Cuánto rinde todo lo que la empresa tiene, sin importar cómo se financió.",
        bien: (x) => x > 0,
        calc: (w, b) => { if (!b) return null; const r = div((S(w, "utilidad") * 12) / w.length, b.totalActivos); return r === null ? null : r * 100; } },
      { id: "roe", n: "ROE · rentabilidad del patrimonio (anualizado)", u: "%", req: true,
        ref: "Comparar con otras inversiones",
        f: "(Σ Utilidad del período × 12 ÷ nº de meses) ÷ Patrimonio",
        d: "Cuánto gana el dinero puesto por los socios en la empresa.",
        bien: (x) => x > 0,
        calc: (w, b) => { if (!b) return null; const r = div((S(w, "utilidad") * 12) / w.length, b.patrimonio); return r === null ? null : r * 100; } },
    ]},
    { g: "Actividad", req: true, items: [
      { id: "dso", n: "Días de cobro (DSO) (anualizado)", u: "d", ref: "Menor es mejor",
        f: "Cuentas por cobrar ÷ (Σ Ingresos × 12 ÷ nº de meses) × 365",
        d: "Cuánto demoras en promedio en cobrar una venta.",
        bien: (x) => x <= 60,
        calc: (w, b) => { if (!b) return null; const r = div(b.cxc, (S(w, "ingresos") * 12) / w.length); return r === null ? null : r * 365; } },
      { id: "dpo", n: "Días de pago (DPO) (anualizado)", u: "d", ref: "Alinear con el plazo de cobro",
        f: "Cuentas por pagar ÷ (Σ Costo de ventas × 12 ÷ nº de meses) × 365",
        d: "Cuánto demoras en promedio en pagarle a tus proveedores.",
        bien: () => true,
        calc: (w, b) => { if (!b) return null; const r = div(b.cxp, (S(w, "costos") * 12) / w.length); return r === null ? null : r * 365; } },
      { id: "dinv", n: "Días de inventario (anualizado)", u: "d", ref: "Menor es mejor",
        f: "Inventario ÷ (Σ Costo de ventas × 12 ÷ nº de meses) × 365",
        d: "Cuántos días de venta tienes detenidos en bodega.",
        bien: (x) => x <= 90,
        calc: (w, b) => { if (!b) return null; const r = div(b.inventario, (S(w, "costos") * 12) / w.length); return r === null ? null : r * 365; } },
      { id: "ccc", n: "Ciclo de conversión de efectivo (anualizado)", u: "d", ref: "Menor es mejor; negativo es excelente",
        f: "Días de inventario + Días de cobro − Días de pago",
        d: "Días que tu plata queda inmovilizada entre que pagas al proveedor y cobras al cliente.",
        bien: (x) => x <= 60,
        calc: (w, b) => {
          if (!b) return null;
          const cos = (S(w, "costos") * 12) / w.length, ing = (S(w, "ingresos") * 12) / w.length;
          const di = div(b.inventario, cos), dc = div(b.cxc, ing), dp = div(b.cxp, cos);
          return di === null || dc === null || dp === null ? null : (di + dc - dp) * 365;
        } },
    ]},
  ];
}

function TabIndicadores({ serie, bal, periodo, onContacto }) {
  const tr = useTr();
  const grupos = useMemo(construirIndicadores, []);
  const planos = grupos.flatMap((g) => g.items.map((i) => ({ ...i, grupo: g.g, req: i.req !== undefined ? i.req : g.req })));
  const cierre = bal && bal.length ? bal[bal.length - 1] : null;
  const valor = (it) => it.calc(serie, cierre);

  const [sel, setSel] = useState((planos.find((i) => !i.req || bal) || planos[0]).id);
  const [modo, setModo] = useState("acum");
  const ind = planos.find((i) => i.id === sel) || planos[0];
  const bloqueado = ind.req && !bal;
  const v = valor(ind);

  const evolucion = serie.map((x, k) => ({
    mes: x.mes,
    v: ind.calc(modo === "acum" ? serie.slice(0, k + 1) : [x], bal ? bal[k] : null),
  })).map((p) => ({ ...p, v: p.v === null ? NaN : p.v })).filter((p) => isFinite(p.v));

  const fmtV = (x) => (x === null || !isFinite(x) ? "—"
    : ind.u === "$" ? clp(x) : ind.u === "%" ? pctSimple(x)
      : ind.u === "d" ? Math.round(x) + " " + tr("días") : num(x) + "x");
  const estado = v !== null && isFinite(v) ? (ind.bien(v) ? "ok" : "bad") : "n";
  const chico = (it) => {
    const x = valor(it);
    return x === null || !isFinite(x) ? "—"
      : it.u === "$" ? compact(x) : it.u === "%" ? pctSimple(x, 0)
        : it.u === "d" ? Math.round(x) + "d" : num(x, 1) + "x";
  };

  return (
    <div className="indic">
      <nav className="indic-nav" aria-label={tr("Indicadores financieros")}>
        {grupos.map((g) => (
          <div key={g.g} className="indic-g"><div className="indic-gt">{tr(g.g)}</div>
            {g.items.map((i) => {
              const off = (i.req !== undefined ? i.req : g.req) && !bal;
              return (
                <button key={i.id} className={`indic-b ${sel === i.id ? "on" : ""} ${off ? "off" : ""}`}
                  onClick={() => setSel(i.id)}>
                  <span>{tr(i.n)}</span>
                  {off ? <Lock size={12} /> : <b className="mono">{chico(i)}</b>}
                </button>
              );
            })}
          </div>
        ))}
      </nav>
      <div className="indic-panel">
        {bloqueado ? (
          <Card className="bloqueo"><Lock size={26} />
            <h2 className="h-display">{tr(ind.n)} {tr("necesita balance")}</h2>
            <p>{tr("Este indicador se calcula con cuentas del balance general, que se entrega mensualmente en el plan de")} <b>Full Accounting</b>. {tr("plan. Con tu plan simplificado puedes ver todos los indicadores de rentabilidad, que salen del estado de resultados.")}</p>
            <button className="btn btn-primary" onClick={onContacto}>{tr("Consultar el cambio de plan")}</button></Card>
        ) : (
          <>
            <Card>
              <Eyebrow right={<span className="periodo mono">{tr(ind.grupo)} · {periodo}</span>}>{tr(ind.n)}</Eyebrow>
              <div className={`indic-valor v-${estado}`}>{fmtV(v)}</div>
              <div className="indic-ref"><span className={`chip chip-${estado}`}>
                {estado === "ok" ? <TrendingUp size={12} /> : estado === "bad" ? <TrendingDown size={12} /> : null}
                {tr(ind.ref)}</span></div>
              <div className="formula mono">{tr(ind.f)}</div>
              <p className="indic-d">{tr(ind.d)}</p>
            </Card>
            {evolucion.length > 1 && (
              <Card>
                <Eyebrow right={
                  <div className="seg seg-mini">
                    <button className={modo === "acum" ? "on" : ""} onClick={() => setModo("acum")}>{tr("Acumulado")}</button>
                    <button className={modo === "mes" ? "on" : ""} onClick={() => setModo("mes")}>{tr("Mes a mes")}</button>
                  </div>
                }>{tr("Evolución en el período")}</Eyebrow>
                <ResponsiveContainer width="100%" height={220}>
                  <LineChart data={evolucion} margin={{ top: 6, right: 8, bottom: 0, left: -10 }}>
                    <CartesianGrid stroke="#EFF1F7" vertical={false} />
                    <XAxis dataKey="mes" {...ejeX} />
                    <YAxis tick={{ fontSize: 10, fill: "#6B7391" }} tickLine={false} axisLine={false} width={54}
                      tickFormatter={(x) => (ind.u === "$" ? compact(x) : ind.u === "%" ? Math.round(x) + "%" : num(x, 1))} />
                    <Tooltip formatter={(x) => fmtV(x)}
                      contentStyle={{ fontSize: 12, borderRadius: 4, border: "1px solid #E4E7F0" }} />
                    <ReferenceLine y={0} stroke="#C6CBDC" />
                    <Line type="monotone" dataKey="v" name={tr(ind.n)} stroke={C.ingreso} strokeWidth={2.2} dot={false} />
                  </LineChart>
                </ResponsiveContainer>
                <p className="nota">
                  {modo === "acum"
                    ? tr("Acumulado: cada punto suma los meses transcurridos desde el inicio del período, así que el último punto coincide exactamente con el número de arriba.")
                    : tr("Mes a mes: cada punto usa solo ese mes de forma aislada. Sirve para ver estacionalidad, pero no promedia al valor del período.")}
                </p>
              </Card>
            )}
            <p className="nota">
              {tr("Cuando el período abarca varios meses, la razón se calcula sumando primero el numerador y el denominador de todos los meses y recién ahí dividiendo — nunca promediando los porcentajes mensuales. Los saldos de balance vienen del último mes del período; cuando se cruzan con un flujo, ese flujo se lleva a base anual. Las referencias son orientativas: el rango sano depende del rubro.")}
            </p>
          </>
        )}
      </div>
    </div>
  );
}

/* ————— Pestaña · Impuestos (F29) ————— */
// Tercer cambio de plantilla: el contador rehizo el signo de F29 e IVA con
// un criterio único e intuitivo — negativo es lo que corresponde PAGAR,
// positivo lo que corresponde RECIBIR o queda a favor (ver el comentario de
// IVA_DEDUCCION en scripts/lib/importador-core.mjs, donde se verificó contra
// el Excel real). El importador ya no fuerza ninguna cuenta a "siempre
// positiva" — se guarda tal cual viene. Por eso acá `resta` es SIEMPRE
// false: no hay que invertir nada, `contable()` ya muestra en paréntesis
// cualquier valor negativo por su cuenta. Antes (plantilla anterior) el
// criterio era el opuesto (`resta:true` para forzar el paréntesis en cuentas
// que venían siempre positivas) — dejarlo así con la plantilla nueva
// invertía el signo de vuelta y mostraba en positivo justo lo que se debe.
const F29_FILAS = [
  ["Total IVA a pagar", "ivaTotalPagar", false, "Resultado de IVA del período, consolidado desde la pestaña IVA."],
  ["PPM", "ppm", false, "Pago provisional mensual a cuenta del impuesto a la renta."],
  ["Retención", "retencion", false, "Retención de boletas de honorarios que enteras al SII."],
  ["Impuesto único", "impUnico", false, "Impuesto de segunda categoría de las remuneraciones."],
  ["Intereses y multas", "interesesMultas", false, "Recargos por atraso u otras causas, aplicados sobre el F29 del período."],
];

function TabImpuestos({ empresa, serie, periodo }) {
  const tr = useTr();
  const [met, setMet] = useState("aPagar");
  const f = empresa.f29;
  if (!f) return <Card className="bloqueo"><p>{tr("Sin datos de F29 cargados por tu contador.")}</p></Card>;

  const datos = serie.map((d) => {
    const o = { mes: d.mes, ym: d.ym };
    ["ivaTotalPagar", "ppm", "retencion", "impUnico", "interesesMultas", "aPagar"]
      .forEach((k) => (o[k] = (f[k] && f[k][d.idx]) || 0));
    return o;
  });
  const T = (k) => datos.reduce((a, x) => a + (x[k] || 0), 0);
  const vacio = datos.every((d) => !d.aPagar && !d.ivaTotalPagar);

  // r siempre false — mismo criterio que F29_FILAS, arriba: el signo real ya
  // viene correcto desde el Excel (negativo = a pagar), no hay que invertirlo.
  const tarjetas = [
    { id: "aPagar", n: "F29 a pagar", c: C.impuesto, r: false, s: "Total del período" },
    { id: "ivaTotalPagar", n: "Total IVA a pagar", c: C.ingreso, r: false, s: "Consolidado desde IVA" },
    { id: "ppm", n: "PPM", c: C.inversion, r: false, s: "A cuenta de la renta" },
    { id: "retencion", n: "Retención honorarios", c: C.gasto, r: false, s: "Enterada al SII" },
  ];
  const M = tarjetas.find((x) => x.id === met);

  if (vacio) return (
    <Card className="bloqueo"><Landmark size={28} />
      <h2 className="h-display">{tr("Sin F29 en este período")}</h2>
      <p>{tr("Tu contador todavía no carga declaraciones para los meses seleccionados. Prueba ampliando el filtro de año o de meses.")}</p>
    </Card>
  );

  return (
    <div className="stack">
      <div className="kpis">
        {tarjetas.map((t) => (
          <button key={t.id} className={`kpi ${met === t.id ? "kpi-on" : ""}`} onClick={() => setMet(t.id)}
            aria-pressed={met === t.id}>
            <span className="kpi-l"><i style={{ background: t.c }} />{tr(t.n)}</span>
            <span className="kpi-v">{contable(T(t.id), t.r)}</span>
            <span className="kpi-s">{tr(t.s)}</span>
          </button>
        ))}
      </div>

      <Card>
        <Eyebrow right={<span className="periodo mono">{periodo}</span>}>{tr(M.n)} {tr("por mes")}</Eyebrow>
        <ResponsiveContainer width="100%" height={250}>
          <BarChart data={datos} margin={{ top: 6, right: 4, bottom: 0, left: -14 }}>
            <CartesianGrid stroke="#E9EAF4" vertical={false} />
            <XAxis dataKey="mes" {...ejeX} /><YAxis {...ejeY} />
            <Tooltip content={<TT resta={M.r} />} cursor={{ fill: "rgba(60,61,159,.07)" }} />
            <ReferenceLine y={0} stroke="#C6C8DC" />
            <Bar dataKey={met} name={tr(M.n)} radius={[3, 3, 0, 0]}>
              {datos.map((d, i) => <Cell key={i} fill={d[met] < 0 ? "#DC2626" : M.c} />)}
            </Bar>
          </BarChart>
        </ResponsiveContainer>
        <p className="nota">{tr("Toca cualquier recuadro de arriba para cambiar el gráfico.")}</p>
      </Card>

      <Card pad={false}>
        <div className="card-pad pb0"><Eyebrow right={<span className="periodo mono">{periodo}</span>}>
          {tr("Formulario 29")}</Eyebrow></div>
        <div className="tabla-wrap">
          <table className="tabla">
            <thead><tr><th className="sticky">{tr("Concepto")}</th>
              {datos.map((d) => <th key={d.ym} className="num">{d.mes}</th>)}
              <th className="num total">{tr("Total")}</th></tr></thead>
            <tbody>
              {F29_FILAS.map(([nombre, key, resta, ayuda]) => (
                <tr key={key}>
                  <td className="sticky" title={tr(ayuda)}>{tr(nombre)}</td>
                  {datos.map((d) => <td key={d.ym} className="num mono">{contable(d[key], resta)}</td>)}
                  <td className="num mono total">{contable(T(key), resta)}</td>
                </tr>
              ))}
              <tr className="n3"><td className="sticky">{tr("F29 a pagar")}</td>
                {datos.map((d) => <td key={d.ym} className="num mono">{contable(d.aPagar, false)}</td>)}
                <td className="num mono total">{contable(T("aPagar"), false)}</td></tr>
            </tbody>
          </table>
        </div>
        <p className="nota card-pad">
          {tr("Lo que se descuenta va entre paréntesis. Los montos vienen de las declaraciones mensuales presentadas al SII por tu contador. El detalle de IVA (débito, crédito, remanente, postergación) está en la pestaña IVA.")}
        </p>
      </Card>
    </div>
  );
}

/* ————— Pestaña · IVA ————— */
// Hoja aparte desde que el contador separó el detalle de IVA de F29. Sin
// columna de Total horizontal: son conceptos acumulados (remanente inicial/
// final, el total intermedio) que no tiene sentido sumar mes a mes — el dato
// de cada mes ya es la foto completa, no un flujo que se acumule al sumarlo.
// resta siempre false — mismo criterio que F29_FILAS: negativo es lo que
// corresponde pagar, positivo lo que corresponde recibir o queda a favor, y
// ese signo ya viene correcto desde el Excel, no hay que invertir nada.
const IVA_FILAS = [
  ["IVA débito fiscal", "ivaDebito", false, "El IVA que recargaste en tus ventas."],
  ["IVA crédito fiscal", "ivaCredito", false, "El IVA que pagaste en tus compras y que puedes descontar."],
  ["Remanente inicial", "remanenteInicial", false, "Crédito a favor con el que partió el mes."],
  ["Total", "totalNeto", false, "Débito menos crédito y remanente inicial, antes de postergación — negativo si queda a favor."],
  ["Remanente Final", "remanenteFinal", false, "Crédito que queda a favor y se arrastra al mes siguiente."],
  ["Postergación de IVA", "postergacionIva", false, "IVA que este mes se posterga (programa de postergación del SII)."],
  ["Total IVA a pagar", "totalIvaPagar", false, "Total + Remanente Final + Postergación de IVA. Negativo es lo que debes pagar; positivo, lo que queda a favor."],
];

function TabIva({ empresa, serie, periodo }) {
  const tr = useTr();
  const f = empresa.iva;
  if (!f) return <Card className="bloqueo"><p>{tr("Sin datos de IVA cargados por tu contador.")}</p></Card>;

  const datos = serie.map((d) => {
    const o = { mes: d.mes, ym: d.ym };
    IVA_FILAS.forEach(([, key]) => (o[key] = (f[key] && f[key][d.idx]) || 0));
    // "Total IVA a pagar" se calcula acá, no se lee tal cual la celda del
    // Excel — verificado mes a mes contra el archivo real (Comercializadora
    // Eralon, 2026-1 y 2026-2): Total + Remanente Final + Postergación de
    // IVA calza exacto con lo que trae esa celda cuando existe. Es una SUMA,
    // no una resta: con el signo intuitivo nuevo (negativo = a pagar,
    // positivo = a favor) postergacionIva ya viene con el signo que le
    // corresponde a su propio efecto — positiva cuando reduce lo que debes
    // (se suma, alivia la deuda), así que restarla invertiría su efecto real
    // (ver el comentario de IVA_DEDUCCION en el importador). Calcularlo en
    // vez de leerlo además sigue funcionando en archivos con la plantilla
    // vieja, que ni siquiera traen esa fila (pasó con Servicios
    // Odontológicos Andrea Rivas, cuyo F29 tampoco tenía "Total IVA a
    // pagar").
    o.totalIvaPagar = o.totalNeto + o.remanenteFinal + o.postergacionIva;
    return o;
  });
  const vacio = datos.every((d) => !d.ivaDebito && !d.ivaCredito && !d.totalIvaPagar);

  if (vacio) return (
    <Card className="bloqueo"><Percent size={28} />
      <h2 className="h-display">{tr("Sin IVA en este período")}</h2>
      <p>{tr("Tu contador todavía no carga declaraciones para los meses seleccionados. Prueba ampliando el filtro de año o de meses.")}</p>
    </Card>
  );

  return (
    <div className="stack">
      <Card>
        <Eyebrow right={<span className="periodo mono">{periodo}</span>}>{tr("IVA débito contra crédito")}</Eyebrow>
        <ResponsiveContainer width="100%" height={220}>
          <BarChart data={datos} margin={{ top: 6, right: 4, bottom: 0, left: -14 }}>
            <CartesianGrid stroke="#E9EAF4" vertical={false} />
            <XAxis dataKey="mes" {...ejeX} /><YAxis {...ejeY} />
            <Tooltip content={<TT />} cursor={{ fill: "rgba(60,61,159,.07)" }} />
            <ReferenceLine y={0} stroke="#23245E" />
            <Bar dataKey="ivaDebito" name={tr("IVA débito")} fill={C.ingreso} radius={[3, 3, 0, 0]} />
            <Bar dataKey="ivaCredito" name={tr("IVA crédito")} fill={C.bruto} radius={[3, 3, 0, 0]} />
          </BarChart>
        </ResponsiveContainer>
        <Leyenda items={[[tr("IVA débito (ventas)"), C.ingreso], [tr("IVA crédito (compras)"), C.bruto]]} />
        <p className="nota">{tr("Cuando el crédito supera al débito no pagas IVA ese mes: la diferencia se acumula como remanente a favor.")}</p>
      </Card>

      <Card pad={false}>
        <div className="card-pad pb0"><Eyebrow right={<span className="periodo mono">{periodo}</span>}>
          {tr("Detalle IVA")}</Eyebrow></div>
        <div className="tabla-wrap">
          <table className="tabla">
            <thead><tr><th className="sticky">{tr("Concepto")}</th>
              {datos.map((d) => <th key={d.ym} className="num">{d.mes}</th>)}</tr></thead>
            <tbody>
              {IVA_FILAS.map(([nombre, key, resta, ayuda]) => (
                <tr key={key} className={key === "totalNeto" || key === "totalIvaPagar" ? "n3" : undefined}>
                  <td className="sticky" title={tr(ayuda)}>{tr(nombre)}</td>
                  {datos.map((d) => <td key={d.ym} className="num mono">{contable(d[key], resta)}</td>)}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <p className="nota card-pad">
          {tr("Lo que se descuenta va entre paréntesis. Sin columna de total: son conceptos acumulados (remanente, el total del período) que no se pueden sumar entre meses — cada mes es su propia foto completa. Los montos vienen de las declaraciones mensuales presentadas al SII por tu contador.")}
        </p>
      </Card>
    </div>
  );
}

/* ————— Pestaña · Trabajadores ————— */
const PREV_FILAS = [
  ["AFP", "afp"], ["Isapre / Fonasa", "isapre"], ["Mutual", "mutual"], ["SIS", "sis"],
  ["Seguro social", "segSocial"], ["Seguro cesantía · trabajador", "cesTrab"],
  ["Seguro cesantía · empleador", "cesEmp"],
];

function TabTrabajadores({ empresa, serie, periodo, onGestionar }) {
  const tr = useTr();
  const p = empresa.previred, rm = empresa.remun, hm = empresa.honMes;
  if (!p) return <Card className="bloqueo"><p>{tr("Sin datos previsionales cargados.")}</p></Card>;

  const datos = serie.map((d) => {
    const o = { mes: d.mes, ym: d.ym, idx: d.idx };
    PREV_FILAS.forEach(([, k]) => (o[k] = p[k][d.idx] || 0));
    o.previred = p.total[d.idx] || 0;
    o.liquido = rm.liquido[d.idx] || 0;
    o.costoTotal = rm.total[d.idx] || 0;
    o.brutos = hm.brutos[d.idx] || 0;
    o.retenido = hm.retenido[d.idx] || 0;
    o.pagado = hm.pagado[d.idx] || 0;
    o.boletas = hm.boletas[d.idx] || 0;
    return o;
  });
  const T = (k) => datos.reduce((a, x) => a + (x[k] || 0), 0);
  const idxs = serie.map((d) => d.idx);
  const conContrato = empresa.trabajadores || 0;
  const hayPrevired = T("previred") > 0;
  const hayHonorarios = T("brutos") > 0;
  const personas = ranking(empresa.honTop || [], idxs, 10);

  return (
    <div className="stack">
      <div className="kpis kpis-plain">
        <div className="kpi"><span className="kpi-l">{tr("Con contrato")}</span>
          <span className="kpi-v">{conContrato}</span>
          <span className="kpi-s">{tr("En Previred de la empresa")}</span></div>
        <div className="kpi"><span className="kpi-l">{tr("Costo Previred")}</span>
          <span className="kpi-v">{contable(T("previred"), true)}</span>
          <span className="kpi-s">{tr("Cotizaciones del período")}</span></div>
        <div className="kpi"><span className="kpi-l">{tr("Líquido pagado")}</span>
          <span className="kpi-v">{contable(T("liquido"), true)}</span>
          <span className="kpi-s">{tr("Remuneraciones netas")}</span></div>
        <div className="kpi"><span className="kpi-l">{tr("Boletas de honorarios")}</span>
          <span className="kpi-v">{T("boletas")}</span>
          <span className="kpi-s">{personas.length} {tr("personas distintas")}</span></div>
        <div className="kpi"><span className="kpi-l">{tr("Honorarios brutos")}</span>
          <span className="kpi-v">{contable(T("brutos"), true)}</span>
          <span className="kpi-s">{tr("Antes de retención")}</span></div>
        <div className="kpi"><span className="kpi-l">{tr("Retención")}</span>
          <span className="kpi-v">{contable(T("retenido"), true)}</span>
          <span className="kpi-s">{tr("Enterada al SII")}</span></div>
      </div>

      {hayPrevired ? (
        <>
          <Card>
            <Eyebrow right={<b className="mono">{contable(T("previred"), true)}</b>}>{tr("Cotizaciones Previred por mes")}</Eyebrow>
            <ResponsiveContainer width="100%" height={230}>
              <BarChart data={datos} margin={{ top: 6, right: 4, bottom: 0, left: -14 }}>
                <CartesianGrid stroke="#E9EAF4" vertical={false} />
                <XAxis dataKey="mes" {...ejeX} /><YAxis {...ejeY} />
                <Tooltip content={<TT resta />} cursor={{ fill: "rgba(60,61,159,.07)" }} />
                <Bar dataKey="afp" name="AFP" stackId="p" fill={C.ingreso} />
                <Bar dataKey="isapre" name={tr("Salud")} stackId="p" fill={C.bruto} />
                <Bar dataKey="sis" name="SIS" stackId="p" fill={C.gasto} />
                <Bar dataKey="mutual" name="Mutual" stackId="p" fill={C.inversion} />
                <Bar dataKey="cesEmp" name={tr("Cesantía empleador")} stackId="p" fill={C.impuesto} />
                <Bar dataKey="cesTrab" name={tr("Cesantía trabajador")} stackId="p" fill={C.da} radius={[3, 3, 0, 0]} />
              </BarChart>
            </ResponsiveContainer>
            <Leyenda items={[["AFP", C.ingreso], [tr("Salud"), C.bruto], ["SIS", C.gasto],
            ["Mutual", C.inversion], [tr("Cesantía empleador"), C.impuesto], [tr("Cesantía trabajador"), C.da]]} />
          </Card>

          <Card pad={false}>
            <div className="card-pad pb0"><Eyebrow right={<span className="periodo mono">{periodo}</span>}>
              {tr("Detalle Previred")}</Eyebrow></div>
            <div className="tabla-wrap">
              <table className="tabla">
                <thead><tr><th className="sticky">{tr("Concepto")}</th>
                  {datos.map((d) => <th key={d.ym} className="num">{d.mes}</th>)}
                  <th className="num total">{tr("Total")}</th></tr></thead>
                <tbody>
                  {PREV_FILAS.map(([nombre, key]) => (
                    <tr key={key}><td className="sticky">{tr(nombre)}</td>
                      {datos.map((d) => <td key={d.ym} className="num mono">{contable(d[key], true)}</td>)}
                      <td className="num mono total">{contable(T(key), true)}</td></tr>
                  ))}
                  <tr className="n2"><td className="sticky">{tr("Total Previred")}</td>
                    {datos.map((d) => <td key={d.ym} className="num mono">{contable(d.previred, true)}</td>)}
                    <td className="num mono total">{contable(T("previred"), true)}</td></tr>
                  <tr className="n1"><td className="sticky">{tr("Líquido pagado")}</td>
                    {datos.map((d) => <td key={d.ym} className="num mono">{contable(d.liquido, true)}</td>)}
                    <td className="num mono total">{contable(T("liquido"), true)}</td></tr>
                  <tr className="n3"><td className="sticky">{tr("Costo total empresa")}</td>
                    {datos.map((d) => <td key={d.ym} className="num mono">{contable(d.costoTotal, true)}</td>)}
                    <td className="num mono total">{contable(T("costoTotal"), true)}</td></tr>
                </tbody>
              </table>
            </div>
          </Card>
        </>
      ) : (
        <Card className="bloqueo"><Users size={26} />
          <h2 className="h-display">{tr("Sin trabajadores con contrato")}</h2>
          <p>{tr("No hay cotizaciones de Previred ni liquidaciones cargadas en este período. Si contratas a alguien, Delucco lo incorpora a la Previred de tu empresa y aquí verás el detalle mes a mes de AFP, salud, mutual, SIS y seguro de cesantía.")}</p>
          <button className="btn btn-primary" onClick={() => onGestionar("alta")}><UserPlus size={16} /> {tr("Agregar trabajador")}</button>
        </Card>
      )}

      {hayHonorarios && (
        <>
          <Card>
            <Eyebrow right={<b className="mono">{contable(T("brutos"), true)}</b>}>{tr("Boletas de honorarios por mes")}</Eyebrow>
            <ResponsiveContainer width="100%" height={230}>
              <BarChart data={datos} margin={{ top: 6, right: 4, bottom: 0, left: -14 }}>
                <CartesianGrid stroke="#E9EAF4" vertical={false} />
                <XAxis dataKey="mes" {...ejeX} /><YAxis {...ejeY} />
                <Tooltip content={<TT resta />} cursor={{ fill: "rgba(60,61,159,.07)" }} />
                <Bar dataKey="pagado" name={tr("Pagado a la persona")} stackId="h" fill={C.gasto} />
                <Bar dataKey="retenido" name={tr("Retenido al SII")} stackId="h" fill={C.impuesto} radius={[3, 3, 0, 0]} />
              </BarChart>
            </ResponsiveContainer>
            <Leyenda items={[[tr("Pagado a la persona"), C.gasto], [tr("Retenido al SII"), C.impuesto]]} />
            <p className="nota">{tr("Los honorarios no generan cotizaciones previsionales de cargo de la empresa; sí obligan a retener y enterar el impuesto en el F29.")}</p>
          </Card>

          <Ranking titulo={tr("Personas con más honorarios")} items={personas} color={C.gasto} resta periodo={periodo} />
        </>
      )}
    </div>
  );
}

/* ————— Pestaña 4 · Suscripción ————— */
const MES_LARGO = ["enero", "febrero", "marzo", "abril", "mayo", "junio", "julio",
  "agosto", "septiembre", "octubre", "noviembre", "diciembre"];
const mesAnio = (ym) => {
  if (!ym) return "—";
  const [y, m] = ym.split("-");
  const n = (getLang() === "en" ? MES_LARGO_EN : MES_LARGO)[+m - 1];
  return n.charAt(0).toUpperCase() + n.slice(1) + " " + y;
};

function TabSuscripcion({ empresa, onContacto, onGestionar, onPagar }) {
  const tr = useTr();
  const { language } = useLanguage();
  const completa = empresa.plan === "completa";
  const pagada = empresa.estadoPago === "pagada";
  const cicloActual = empresa.cicloSuscripcion || empresa.ultimoCicloPagado || "mensual";
  const { base, trab, rem, total } = montoMensual(empresa);
  // La tarifa por trabajador solo tiene sentido para mostrar cuando de verdad
  // es $X por persona (rem = trab × tarifa) — con remuneracionesFijo el monto
  // no se arma así, y mostrar una "tarifa" inventada confundiría más de lo
  // que explica.
  const tarifaTrabajadorMostrar = empresa.remuneracionesFijo != null ? null : (empresa.tarifaTrabajador ?? PRECIOS.trabajador);

  const descripcion = tr(completa
    ? "Contabilidad completa con libro diario, libro mayor y balance general mensual."
    : "Contabilidad de ingresos y gastos, con estado de resultados mensual y sin balance general.");

  const incluye = (completa
    ? ["Estado de resultados mensual", "Balance general mensual", "Libro diario y libro mayor",
      "Registro de compras y ventas", "Declaraciones mensuales de IVA (F29)",
      "Declaración de renta anual", "Inicio de actividades ante el SII",
      "Guía del contador para habilitar la facturación electrónica",
      "1 capacitación anual de emisión de boletas y facturas",
      "Indicadores financieros completos calculados",
      "Ranking de proveedores y clientes", "Acceso al portal de inteligencia de negocios",
      "Agente Delucco de IA en WhatsApp y en la web para responder tus preguntas",
      "Contacta a un contador auditor gratis para tus consultas en un plazo máximo de 24 horas hábiles"]
    : ["Estado de resultados mensual", "Registro de compras y ventas",
      "Declaraciones mensuales de IVA (F29)", "Declaración de renta anual",
      "Inicio de actividades ante el SII",
      "Guía del contador para habilitar la facturación electrónica",
      "1 capacitación anual de emisión de boletas y facturas",
      "Indicadores de rentabilidad calculados", "Ranking de proveedores y clientes",
      "Acceso al portal de inteligencia de negocios",
      "Agente Delucco de IA en WhatsApp y en la web para responder tus preguntas",
      "Contacta a un contador auditor gratis para tus consultas en un plazo máximo de 24 horas hábiles"]).map(tr);

  const noIncluye = ["Balance general mensual (activos, pasivos y patrimonio)",
    "Indicadores de liquidez, endeudamiento y actividad", "Libro diario y libro mayor"].map(tr);

  return (
    <div className="stack">
      <section className={`card susc-top ${pagada ? "acc-ok" : "acc-bad"}`}>
        <div className="susc-grid">
          <div>
            <span className="eyebrow">{tr("Tu plan actual")}</span>
            <h2 className="h-display susc-t">{planLabel(empresa.plan, language)}</h2>
            <p className="susc-d">{descripcion}</p>
            <dl className="susc-meta">
              <div><dt>{tr("Valor mensual")}</dt><dd className="mono">{clp(total)} + {tr("IVA")}</dd></div>
              <div><dt>{tr("Ciclo de pago")}</dt><dd>{tr(cicloActual === "anual" ? "Anual" : "Mensual")}</dd></div>
              <div><dt>{tr("Próximo cobro")}</dt><dd>{fechaLarga(empresa.proximoCobro)}</dd></div>
              <div><dt>{tr("Cliente desde")}</dt><dd>{mesAnio(empresa.clienteDesde)}</dd></div>
              <div><dt>{tr("Trabajadores")}</dt><dd className="mono">{trab}</dd></div>
            </dl>
            <div className="iva0"><ShieldCheck size={14} /> {tr("Con beneficio IVA = 0 incluido para nuevos clientes.")}</div>
          </div>
          <div className={`susc-estado ${pagada ? "estado-ok" : "estado-bad"}`}>
            <div className="se-h">
              {pagada ? <ShieldCheck size={22} /> : <AlertTriangle size={22} />}
              <div className="se-t">{tr(pagada ? "Suscripción pagada" : "Pago pendiente")}</div>
            </div>
            <span className="se-s">{tr(pagada ? "Contabilidad activa" : "Contabilidad pausada")}</span>
            <p className="se-p">{pagada
              ? tr("Todos los servicios de tu plan están operativos y tu información se actualiza con cada cierre mensual.")
              : `${tr("Tenemos pendiente el pago con vencimiento el")} ${fechaLarga(empresa.proximoCobro)}. ${tr("Mientras tanto pausamos el procesamiento contable: los datos que ves son los del último cierre.")}`}</p>
            {!pagada && <button className="btn btn-alerta btn-block" onClick={onPagar}>{tr("Regularizar pago")}</button>}
            <button className="btn btn-ghost btn-block" onClick={onPagar} style={{ marginTop: 8 }}>{tr("Métodos de pago")}</button>
          </div>
        </div>
      </section>

      <div className="grid2">
        <Card>
          <Eyebrow tono="ok">{tr("Incluido en tu plan")}</Eyebrow>
          <h3 className="lista-t">{incluye.length} {tr("servicios activos")}</h3>
          <ul className="lista">
            {incluye.map((x, i) => <li key={i} className="si"><CheckCircle2 size={18} /> {x}</li>)}
          </ul>
        </Card>

        <Card>
          <Eyebrow tono="mute">{tr("Se cobra aparte")}</Eyebrow>
          <h3 className="lista-t">{tr("Remuneraciones y Previred")}</h3>
          <div className="trab-box">
            <div className="trab-cifra">
              <span className="trab-n mono">{trab}</span>
              <span className="trab-l">{tr(trab === 1 ? "trabajador contratado" : "trabajadores contratados")}</span>
            </div>
            <div className="trab-precio mono">{rem ? clp(rem) : "$0"}<small> + {tr("IVA")} / {tr("mes")}</small></div>
          </div>
          <p className="nota trab-nota">{tr("Gestión de remuneraciones y Previred")}{tarifaTrabajadorMostrar != null
            ? <>: {clp(tarifaTrabajadorMostrar)} {tr("por trabajador al mes")}</> : ""}. {tr("El cobro se ajusta en el siguiente ciclo cuando contratas o desvinculas.")}</p>
          <div className="iva0"><ShieldCheck size={14} /> {tr("Con beneficio IVA = 0 incluido para nuevos clientes.")}</div>
          <div className="trab-btns">
            <button className="btn btn-primary" onClick={() => onGestionar("alta")}><UserPlus size={16} /> {tr("Agregar trabajador")}</button>
            <button className="btn btn-ghost" onClick={() => onGestionar("baja")} disabled={trab === 0}><UserMinus size={16} /> {tr("Quitar trabajador")}</button>
          </div>
        </Card>
      </div>

      {!completa && (
        <Card className="upgrade">
          <div className="upgrade-l">
            <Eyebrow tono="mute">{tr("Disponible en Contabilidad completa")}</Eyebrow>
            <ul className="lista lista-inline">
              {noIncluye.map((x, i) => <li key={i} className="no"><XCircle size={18} /> {x}</li>)}
            </ul>
          </div>
          <div className="upgrade-r">
            <button className="btn btn-primary btn-lg" onClick={onContacto}>
              {tr("Cambiar a completa · ")}{clp(PRECIOS.completa + rem)} + {tr("IVA")}
            </button>
            <div className="iva0 iva0-r"><ShieldCheck size={14} /> {tr("Con beneficio IVA = 0 incluido para nuevos clientes.")}</div>
          </div>
        </Card>
      )}

      <Card>
        <Eyebrow right={<span className="periodo">{language === "en" ? "Billed on the" : "Se cobra el"} {empresa.proximoCobro.split("-")[2]} {language === "en" ? "of each month" : "de cada mes"}</span>}>
          {tr("Detalle del cobro mensual")}</Eyebrow>
        <div className="desglose">
          <div className="dg-r"><span>{planLabel(empresa.plan, language)}</span>
            <b className="mono">{clp(base)}</b></div>
          <div className="dg-r"><span><Users size={14} /> {tr("Remuneraciones y Previred")} · {trab} {tr(trab === 1 ? "trabajador" : "trabajadores")}
            {tarifaTrabajadorMostrar != null && <> × {clp(tarifaTrabajadorMostrar)}</>}</span>
            <b className="mono">{rem ? clp(rem) : "$0"}</b></div>
          <div className="dg-r dg-sub"><span>{tr("Total neto")}</span><b className="mono">{clp(total)}</b></div>
          <div className="dg-r"><span>{tr("IVA")}</span><b className="mono dg-cero">$0</b></div>
          <div className="dg-r dg-tot"><span>{tr("Total")}</span><b className="mono">{clp(total)}</b></div>
        </div>
        <p className="plan-benef">{tr("Con beneficio IVA = 0 incluido para nuevos clientes.")}</p>
        {trab === 0 && tarifaTrabajadorMostrar != null && <p className="nota">{tr("No tienes trabajadores con contrato cargados. Si contratas, cada uno suma")} {clp(tarifaTrabajadorMostrar)} {tr("al mes.")}</p>}
      </Card>

      <Card className="contacto-cta">
        <div>
          <Eyebrow>{tr("¿Necesitas ayuda?")}</Eyebrow>
          <h3 className="lista-t">{tr("Habla con tu equipo contable")}</h3>
          <p className="cta-p">{tr("Escríbenos por cambios de plan, documentos pendientes o dudas sobre tus estados financieros.")}</p>
          <div className="cta-datos">
            <a className="dato" href={`tel:+${DELUCCO.telefonoRaw}`}><Phone size={15} /> {DELUCCO.telefono}</a>
            <a className="dato" href={`mailto:${DELUCCO.email}`}><Mail size={15} /> {DELUCCO.email}</a>
          </div>
        </div>
        <button className="btn btn-primary btn-lg" onClick={onContacto}><Send size={16} /> {tr("Contáctanos")}</button>
      </Card>
    </div>
  );
}

/* ————— Alta / baja de trabajador ————— */
const AFP = ["AFP Capital", "AFP Cuprum", "AFP Habitat", "AFP Modelo", "AFP PlanVital", "AFP ProVida", "AFP Uno"];
const SALUD = ["Fonasa", "Banmédica", "Colmena", "Cruz Blanca", "Consalud", "Nueva Masvida", "Vida Tres", "Esencial"];
const CIVIL = ["Soltero/a", "Casado/a", "Conviviente civil", "Divorciado/a", "Viudo/a"];

/** RUT chileno con puntos de mil desde la derecha y guion antes del dígito
 *  verificador: xx.xxx.xxx-x. Se arma sobre la marcha con solo los dígitos
 *  que se llevan escritos, así que también sirve para formatear mientras
 *  se tipea. Exige los 9 dígitos exactos (8 del cuerpo + verificador) — no
 *  admite verificador "K", una limitación a propósito que pidió el negocio. */
const formatearRut = (digitos) => {
  if (digitos.length <= 1) return digitos;
  const cuerpo = digitos.slice(0, -1).replace(/\B(?=(\d{3})+(?!\d))/g, ".");
  return `${cuerpo}-${digitos.slice(-1)}`;
};
const rutCompleto = (v) => String(v || "").replace(/\D/g, "").length === 9;

function ModalTrabajador({ empresa, modo, onCerrar }) {
  const tr = useTr();
  const baja = modo === "baja";
  const [f, setF] = useState({
    nombre: "", rut: "", nacimiento: "", civil: "", direccion: "",
    salud: "", afp: "", cargo: "", sueldo: "", tareas: "", inicio: "",
    bonoSi: false, bonoMonto: "", asigSi: false, asigMonto: "",
    certAfp: null, certSalud: null, certContrato: null, contratoAbogado: false,
    // baja
    bajaNombre: "", bajaRut: "", bajaFecha: "", bajaMotivo: "",
    certFiniquito: null, finiquitoAbogado: false,
  });
  const [paso, setPaso] = useState("form"); // form → pago → listo
  const [estado, setEstado] = useState("idle"); // idle | enviando | error
  const [errorMsg, setErrorMsg] = useState("");
  const set = (k) => (e) => setF({ ...f, [k]: e.target.value });
  const setChk = (k) => (e) => setF({ ...f, [k]: e.target.checked });
  const setRut = (k) => (e) => setF({ ...f, [k]: formatearRut(e.target.value.replace(/\D/g, "").slice(0, 9)) });
  const file = (k) => (e) => setF({ ...f, [k]: e.target.files?.[0] || null });
  const unsubRef = React.useRef(null);

  useEffect(() => () => unsubRef.current?.(), []);

  const fonasa = f.salud === "Fonasa";
  const faltan = (baja
    ? [["bajaNombre", "Nombre del trabajador"], ["bajaRut", "RUT"], ["bajaFecha", "Fecha de término"]]
      .filter(([k]) => k === "bajaRut" ? !rutCompleto(f[k]) : !String(f[k]).trim())
      .concat(!f.finiquitoAbogado && !f.certFiniquito ? [["certFiniquito", "Finiquito"]] : [])
    : [
      ["nombre", "Nombre completo"], ["rut", "RUT"], ["nacimiento", "Fecha de nacimiento"],
      ["civil", "Estado civil"], ["direccion", "Dirección"], ["salud", "Previsión de salud"],
      ["afp", "AFP"], ["cargo", "Cargo"], ["sueldo", "Sueldo líquido"], ["inicio", "Inicio de contrato"],
      ["tareas", "Tareas del cargo"],
    ].filter(([k]) => k === "rut" ? !rutCompleto(f[k]) : !String(f[k]).trim())
      .concat(!f.certAfp ? [["certAfp", "Certificado de AFP"]] : [])
      .concat(!fonasa && !f.certSalud ? [["certSalud", "Certificado de Isapre"]] : [])
      .concat(!f.contratoAbogado && !f.certContrato ? [["certContrato", "Contrato de trabajo"]] : [])
  ).map(([k, l]) => [k, tr(l)]);

  const { total: valorNuevo } = montoMensual(empresa, empresa.trabajadores + (baja ? -1 : 1));
  // Delta real del cobro mensual, no el valor de tabla ($6.000): con una tarifa
  // negociada por trabajador es otro número, y con un monto fijo de
  // Remuneraciones (no escala con la dotación) el cambio es directamente $0.
  const deltaMensual = Math.abs(valorNuevo - montoMensual(empresa).total);
  const costoAbogado = (baja ? f.finiquitoAbogado : f.contratoAbogado) ? PRECIOS.abogado : 0;
  const totalHoy = (baja ? 0 : PRECIOS.trabajador) + costoAbogado;

  const enviarSolicitud = async () => {
    if (estado === "enviando") return;
    setEstado("enviando"); setErrorMsg("");
    try {
      const sello = Date.now();
      const subir = async (archivo, etiqueta) => {
        if (!archivo) return null;
        const path = `certificados/${empresa.rut}/${sello}-${etiqueta}-${archivo.name}`;
        await uploadBytes(storageRef(storage, path), archivo);
        return path;
      };
      let certAfpPath = null, certSaludPath = null, certContratoPath = null, certFiniquitoPath = null;
      if (!baja) {
        certAfpPath = await subir(f.certAfp, "afp");
        certSaludPath = await subir(!fonasa ? f.certSalud : null, "salud");
        certContratoPath = await subir(!f.contratoAbogado ? f.certContrato : null, "contrato");
      } else {
        certFiniquitoPath = await subir(!f.finiquitoAbogado ? f.certFiniquito : null, "finiquito");
      }
      const datos = baja
        ? {
          rut: empresa.rut, tipo: "baja", nombre: f.bajaNombre, rutTrabajador: f.bajaRut, fecha: f.bajaFecha,
          motivo: f.bajaMotivo, finiquitoAbogado: f.finiquitoAbogado, certFiniquitoPath,
        }
        : {
          rut: empresa.rut, tipo: "alta", nombre: f.nombre, rutTrabajador: f.rut, nacimiento: f.nacimiento,
          civil: f.civil, direccion: f.direccion, salud: f.salud, afp: f.afp, cargo: f.cargo, sueldo: f.sueldo,
          tareas: f.tareas, inicio: f.inicio,
          bono: f.bonoSi ? (f.bonoMonto || tr("Monto por definir")) : null,
          asignacion: f.asigSi ? (f.asigMonto || tr("Monto por definir")) : null,
          certAfpPath, certSaludPath, contratoAbogado: f.contratoAbogado, certContratoPath,
        };
      const ref = await addDoc(collection(db, "gestionesTrabajador"), datos);
      const timeout = setTimeout(() => {
        unsubRef.current?.();
        setErrorMsg(tr("Esto está tardando más de lo normal, pero tu solicitud puede llegar igual en unos segundos más."));
        setEstado("error");
      }, 40000);
      unsubRef.current = onSnapshot(ref, (snap) => {
        const d = snap.data();
        if (d?.checkoutUrl) {
          clearTimeout(timeout); unsubRef.current?.();
          window.location.href = d.checkoutUrl;
        } else if (d?.estadoPago === "error") {
          clearTimeout(timeout); unsubRef.current?.();
          setErrorMsg(d.error || tr("No se pudo iniciar el pago."));
          setEstado("error");
        } else if (d?.estado === "enviado") {
          clearTimeout(timeout); unsubRef.current?.();
          setEstado("idle"); setPaso("listo");
        } else if (d?.estado === "error") {
          clearTimeout(timeout); unsubRef.current?.();
          setErrorMsg(d.error || tr("No se pudo enviar la solicitud."));
          setEstado("error");
        }
      });
    } catch (e) {
      setErrorMsg(e.message || tr("No se pudo enviar la solicitud."));
      setEstado("error");
    }
  };

  return (
    <div className="modal-bg" onClick={onCerrar}>
      <div className="modal modal-lg" onClick={(e) => e.stopPropagation()} role="dialog"
        aria-label={tr(baja ? "Quitar trabajador" : "Agregar trabajador")}>
        <button className="modal-x" onClick={onCerrar} aria-label={tr("Cerrar")}><X size={18} /></button>

        {paso === "form" && (<>
          <Eyebrow>{tr(baja ? "Remuneraciones" : "Remuneraciones y Previred")}</Eyebrow>
          <h2 className="h-display modal-t">{tr(baja ? "Quitar un trabajador" : "Agregar un trabajador")}</h2>
          <p className="modal-sub">{tr(baja
            ? "Cuéntanos a quién desvincular. Un contador de Delucco te contactará para gestionar el finiquito y el ajuste en Previred."
            : "Completa los datos del trabajador para incorporarlo a la Previred de tu empresa. Al finalizar pasarás al pago y un contador tomará el caso.")}</p>

          {baja ? (
            <>
              <div className="form-grid">
                <Campo l={tr("Nombre completo del trabajador")} v={f.bajaNombre} on={set("bajaNombre")} req />
                <Campo l={tr("RUT")} v={f.bajaRut} on={setRut("bajaRut")} ph="12.345.678-9" req />
                <Campo l={tr("Fecha de término")} v={f.bajaFecha} on={set("bajaFecha")} type="date" req />
                <Campo l={tr("Motivo (opcional)")} v={f.bajaMotivo} on={set("bajaMotivo")} ph={tr("Renuncia, término de contrato…")} />
              </div>
              <div className="adj-grid">
                <Adjunto l={tr("Finiquito")} nombre={f.certFiniquito?.name} on={file("certFiniquito")}
                  disabled={f.finiquitoAbogado} req={!f.finiquitoAbogado} />
              </div>
              <div className="form-cond">
                <label className="chk"><input type="checkbox" checked={f.finiquitoAbogado} onChange={setChk("finiquitoAbogado")} />
                  {" "}{tr("Quiero que el finiquito lo realice un abogado de Delucco.")} {clp(PRECIOS.abogado)} {tr("(pago único)")}</label>
              </div>
            </>
          ) : (
            <>
              <div className="form-grid">
                <Campo l={tr("Nombre completo")} v={f.nombre} on={set("nombre")} req ancho />
                <Campo l={tr("RUT")} v={f.rut} on={setRut("rut")} ph="12.345.678-9" req />
                <Campo l={tr("Fecha de nacimiento")} v={f.nacimiento} on={set("nacimiento")} type="date" req />
                <CampoSel l={tr("Estado civil")} v={f.civil} on={set("civil")} ops={CIVIL} req />
                <Campo l={tr("Dirección")} v={f.direccion} on={set("direccion")} req ancho />
                <CampoSel l={tr("Previsión de salud")} v={f.salud} on={set("salud")} ops={SALUD} req />
                <CampoSel l="AFP" v={f.afp} on={set("afp")} ops={AFP} req />
                <Campo l={tr("Cargo")} v={f.cargo} on={set("cargo")} req />
                <Campo l={tr("Sueldo líquido a pagar")} v={f.sueldo} on={set("sueldo")} ph="$ 800.000" req />
                <Campo l={tr("Inicio de contrato")} v={f.inicio} on={set("inicio")} type="date" req />
              </div>

              <div className="form-cond">
                <label className="chk"><input type="checkbox" checked={f.bonoSi} onChange={setChk("bonoSi")} /> {tr("¿Tienes pensado algún bono a pagar?")}</label>
                {f.bonoSi && <input className="inp" placeholder={tr("Monto y detalle del bono")} value={f.bonoMonto} onChange={set("bonoMonto")} />}
              </div>
              <div className="form-cond">
                <label className="chk"><input type="checkbox" checked={f.asigSi} onChange={setChk("asigSi")} /> {tr("¿Asignación de colación o movilización?")}</label>
                {f.asigSi && <input className="inp" placeholder={tr("Monto de colación / movilización")} value={f.asigMonto} onChange={set("asigMonto")} />}
              </div>

              <label className="lbl">{tr("Principales tareas del cargo")}</label>
              <textarea className="inp ta" rows={3} value={f.tareas} onChange={set("tareas")}
                placeholder={tr("Describe brevemente las funciones principales…")} />

              <div className="adj-grid">
                <Adjunto l={tr("Certificado de afiliación AFP")} nombre={f.certAfp?.name} on={file("certAfp")} req />
                <Adjunto l={`${tr("Certificado Isapre")}${fonasa ? ` ${tr("(no aplica en Fonasa)")}` : ""}`}
                  nombre={f.certSalud?.name} on={file("certSalud")} disabled={fonasa} req={!fonasa} />
              </div>
              <p className="nota">{tr("Si el trabajador está en Fonasa basta el certificado de AFP. Con Isapre, adjunta ambos.")}</p>

              <div className="adj-grid">
                <Adjunto l={tr("Contrato de trabajo")} nombre={f.certContrato?.name} on={file("certContrato")}
                  disabled={f.contratoAbogado} req={!f.contratoAbogado} />
              </div>
              <div className="form-cond">
                <label className="chk"><input type="checkbox" checked={f.contratoAbogado} onChange={setChk("contratoAbogado")} />
                  {" "}{tr("Quiero que el contrato lo realice un abogado de Delucco.")} {clp(PRECIOS.abogado)} {tr("(pago único)")}</label>
              </div>
            </>
          )}

          {faltan.length > 0 && <div className="err form-err"><AlertTriangle size={14} /> {tr("Falta completar: ")}{faltan.map((x) => x[1]).join(", ")}.</div>}
          {estado === "error" && <div className="err"><AlertTriangle size={14} /> {errorMsg} {tr("Escríbenos directo a")} {DELUCCO.email} {tr("si el problema sigue.")}</div>}
          <div className="modal-pie">
            <span className="pie-precio">
              {baja
                ? <>{tr("Disminución mensual del costo: ")}<b className="mono">{clp(deltaMensual)} + {tr("IVA")} / {tr("mes")}</b>
                  {costoAbogado > 0 && <span className="pie-sub">+ {clp(costoAbogado)} {tr("finiquito (pago único)")}</span>}</>
                : <>{tr("Costo adicional: ")}<b className="mono">{clp(deltaMensual)} + {tr("IVA")} / {tr("mes")}</b>
                  <span className="pie-sub">{tr("Se suma a lo que ya pagas por tu plan actual.")}
                    {costoAbogado > 0 && ` + ${clp(costoAbogado)} ${tr("contrato (pago único)")}`}</span></>}
            </span>
            {baja
              ? (faltan.length === 0
                ? (f.finiquitoAbogado
                  ? <button className="btn btn-primary" onClick={() => setPaso("pago")}>{tr("Continuar al pago")}</button>
                  : <button className="btn btn-primary" onClick={enviarSolicitud} disabled={estado === "enviando"}>
                    <Send size={15} /> {estado === "enviando" ? tr("Enviando…") : tr("Enviar solicitud")}</button>)
                : <span className="btn btn-primary btn-off"><Send size={15} /> {tr("Enviar solicitud")}</span>)
              : <button className="btn btn-primary" onClick={() => faltan.length === 0 && setPaso("pago")} disabled={faltan.length > 0}>{tr("Continuar al pago")}</button>}
          </div>
          <div className="iva0"><ShieldCheck size={14} /> {tr("Con beneficio IVA = 0 incluido para nuevos clientes.")}</div>
        </>)}

        {paso === "pago" && (<>
          <Eyebrow>{tr("Pago")}</Eyebrow>
          <h2 className="h-display modal-t">{tr(baja ? "Confirma el finiquito" : "Confirma la incorporación")}</h2>
          <p className="modal-sub">{baja
            ? <>{tr("Vamos a redactar el finiquito de ")}<b>{f.bajaNombre}</b>{tr(". Al pagar, un abogado de Delucco toma el caso.")}</>
            : <>{tr("Estás agregando a ")}<b>{f.nombre}</b>{tr(" a la Previred de ")}{empresa.razonSocial}{tr(". Al pagar, un contador de Delucco toma el caso y te contacta para formalizar el contrato.")}</>}</p>
          <div className="desglose">
            {!baja && <div className="dg-r"><span>{tr("Gestión de remuneraciones y Previred · 1 trabajador")}</span><b className="mono">{clp(PRECIOS.trabajador)}</b></div>}
            {costoAbogado > 0 && <div className="dg-r">
              <span>{tr(baja ? "Redacción de finiquito" : "Redacción de contrato de trabajo")} {tr("(abogado Delucco) · pago único")}</span>
              <b className="mono">{clp(costoAbogado)}</b></div>}
            <div className="dg-r dg-sub"><span>{tr("Total neto")}</span><b className="mono">{clp(totalHoy)}</b></div>
            <div className="dg-r"><span>{tr("IVA")}</span><b className="mono dg-cero">$0</b></div>
            <div className="dg-r dg-tot"><span>{tr("Total a pagar hoy")}</span><b className="mono">{clp(totalHoy)}</b></div>
          </div>
          <p className="nota">{baja
            ? <>{tr("Este cobro es único, no se repite. Tu nuevo total mensual será ")}{clp(valorNuevo)}{tr(" + IVA al mes.")}</>
            : <>{tr("El costo mensual del trabajador se suma a tu cobro recurrente — tu nuevo total será ")}{clp(valorNuevo)}{tr(" + IVA al mes.")}
              {costoAbogado > 0 && ` ${tr("La redacción del contrato es un pago único, no se repite.")}`}</>}</p>
          {estado === "error" && <div className="err"><AlertTriangle size={14} /> {errorMsg} {tr("Escríbenos directo a")} {DELUCCO.email} {tr("si el problema sigue.")}</div>}
          <div className="modal-pie">
            <button className="btn btn-ghost" onClick={() => setPaso("form")} disabled={estado === "enviando"}>{tr("Volver")}</button>
            <button className="btn btn-primary" onClick={enviarSolicitud} disabled={estado === "enviando"}>
              <IcoPago size={15} /> {estado === "enviando" ? tr("Enviando…") : tr("Pagar y enviar")}</button>
          </div>
        </>)}

        {paso === "listo" && (
          <div className="enviado"><ShieldCheck size={26} />
            <h2 className="h-display modal-t" style={{ marginTop: 10 }}>{tr(baja ? "Solicitud enviada" : "¡Listo!")}</h2>
            <p>{tr(baja
              ? "Recibimos la desvinculación. Un contador de Delucco te contactará dentro de 24 horas hábiles para gestionar el finiquito."
              : "Recibimos la solicitud y los certificados. Un contador te contactará dentro de 24 horas hábiles para formalizar el contrato y el ingreso a Previred.")}</p>
            <button className="btn btn-primary" onClick={onCerrar}>{tr("Volver al portal")}</button>
          </div>
        )}
      </div>
    </div>
  );
}
function Campo({ l, v, on, ph, type = "text", req, ancho }) {
  return (
    <div className={ancho ? "f-full" : ""}>
      <label className="lbl">{l}{req && <i className="req">*</i>}</label>
      <input className="inp" type={type} value={v} onChange={on} placeholder={ph} />
    </div>
  );
}
function CampoSel({ l, v, on, ops, req }) {
  const tr = useTr();
  return (
    <div>
      <label className="lbl">{l}{req && <i className="req">*</i>}</label>
      <select className="inp" value={v} onChange={on}>
        <option value="">{tr("Selecciona…")}</option>
        {ops.map((o) => <option key={o} value={o}>{tr(o)}</option>)}
      </select>
    </div>
  );
}
function Adjunto({ l, nombre, on, req, disabled }) {
  const tr = useTr();
  return (
    <label className={`adj ${disabled ? "adj-off" : ""} ${nombre ? "adj-ok" : ""}`}>
      <Paperclip size={15} />
      <span className="adj-l">{l}{req && !disabled && <i className="req">*</i>}</span>
      <span className="adj-v">{disabled ? tr("No requerido") : nombre || tr("Adjuntar archivo")}</span>
      <input type="file" accept=".pdf,.jpg,.jpeg,.png" onChange={on} disabled={disabled} hidden />
    </label>
  );
}

/* ————— Contacto —————
 * El formulario escribe un documento en `contactos/{id}` (permitido por
 * firestore.rules solo para el rut propio) en vez de llamar una función HTTP
 * directamente — Cloud Run en este proyecto no puede aceptar invocaciones
 * públicas por política de la organización delucco.cl, así que el envío real
 * lo dispara una Cloud Function que reacciona a la creación del documento
 * (ver functions/index.js). Acá solo escuchamos ese mismo documento para
 * mostrar el resultado apenas la función lo marca como enviado o con error. */
function ModalContacto({ empresa, onCerrar }) {
  const tr = useTr();
  const [f, setF] = useState({
    nombre: empresa.contacto || "", email: empresa.email || "", telefono: empresa.telefono || "",
    asunto: "Consulta contable", mensaje: "",
  });
  const [estado, setEstado] = useState("editando"); // editando | enviando | enviado | error
  const [error, setError] = useState("");
  const set = (k) => (e) => setF({ ...f, [k]: e.target.value });
  const listo = f.mensaje.trim().length > 0;
  const unsubRef = React.useRef(null);

  useEffect(() => () => unsubRef.current?.(), []);

  const enviar = async () => {
    if (!listo || estado === "enviando") return;
    setEstado("enviando"); setError("");
    try {
      const ref = await addDoc(collection(db, "contactos"), {
        rut: empresa.rut, asunto: f.asunto, mensaje: f.mensaje,
        nombreContacto: f.nombre, telefonoContacto: f.telefono, correoContacto: f.email,
      });
      const timeout = setTimeout(() => {
        unsubRef.current?.();
        setError(tr("Esto está tardando más de lo normal, pero tu mensaje puede llegar igual en unos segundos más."));
        setEstado("error");
      }, 40000);
      unsubRef.current = onSnapshot(ref, (snap) => {
        const d = snap.data();
        if (d?.estado === "enviado") {
          clearTimeout(timeout); unsubRef.current?.();
          setEstado("enviado");
        } else if (d?.estado === "error") {
          clearTimeout(timeout); unsubRef.current?.();
          setError(d.error || tr("No se pudo enviar el mensaje."));
          setEstado("error");
        }
      });
    } catch (e) {
      setError(e.message || tr("No se pudo enviar el mensaje."));
      setEstado("error");
    }
  };

  return (
    <div className="modal-bg" onClick={onCerrar}>
      <div className="modal" onClick={(e) => e.stopPropagation()} role="dialog" aria-label={tr("Formulario de contacto")}>
        <button className="modal-x" onClick={onCerrar} aria-label={tr("Cerrar")}><X size={18} /></button>
        <Eyebrow>{tr("Contáctanos")}</Eyebrow>
        <h2 className="h-display modal-t">{tr("Escríbele a tu equipo Delucco")}</h2>
        {estado === "enviado" ? (
          <div className="enviado"><ShieldCheck size={26} />
            <p>{tr("Tu mensaje llegó a nuestro equipo. Te respondemos a la brevedad a ")}<b>{f.email}</b>.</p>
            <button className="btn btn-primary" onClick={onCerrar}>{tr("Volver al portal")}</button></div>
        ) : (
          <>
            <div className="f2">
              <div><label className="lbl" htmlFor="c1">{tr("Nombre")}</label>
                <input id="c1" className="inp" value={f.nombre} onChange={set("nombre")} /></div>
              <div><label className="lbl" htmlFor="c2">{tr("Teléfono")}</label>
                <input id="c2" className="inp" value={f.telefono} onChange={set("telefono")} placeholder="+56 9 ..." /></div>
            </div>
            <label className="lbl" htmlFor="c3">{tr("Correo")}</label>
            <input id="c3" className="inp" value={f.email} onChange={set("email")} />
            <label className="lbl" htmlFor="c4">{tr("Motivo")}</label>
            <select id="c4" className="inp" value={f.asunto} onChange={set("asunto")}>
              {["Consulta contable", "Consulta tributaria", "Remuneraciones", "Cambio de plan",
                "Estado de pago de la suscripción", "Factoring", "Otro"].map((o) => <option key={o} value={o}>{tr(o)}</option>)}
            </select>
            <label className="lbl" htmlFor="c5">{tr("Mensaje")}</label>
            <textarea id="c5" className="inp ta" rows={4} value={f.mensaje} onChange={set("mensaje")}
              placeholder={tr("Cuéntanos en qué te ayudamos…")} />
            {estado === "error" && <div className="err"><AlertTriangle size={14} /> {error} {tr("Escríbenos directo a")} {DELUCCO.email} {tr("si el problema sigue.")}</div>}
            <div className="modal-pie">
              <div className="modal-datos">
                <a href={`tel:+${DELUCCO.telefonoRaw}`}><Phone size={14} /> {DELUCCO.telefono}</a>
                <a href={`mailto:${DELUCCO.email}`}><Mail size={14} /> {DELUCCO.email}</a>
              </div>
              {listo
                ? <button className="btn btn-primary" onClick={enviar} disabled={estado === "enviando"}>
                  <Send size={15} /> {estado === "enviando" ? tr("Enviando…") : tr("Enviar")}</button>
                : <span className="btn btn-primary btn-off"><Send size={15} /> {tr("Enviar")}</span>}
            </div>
            <p className="nota">{tr("El mensaje llega a ")}{DELUCCO.email}{tr(" con el RUT y el plan de tu empresa adjuntos automáticamente.")}</p>
          </>
        )}
      </div>
    </div>
  );
}

/* ————— Métodos de pago (Flow) —————
 * Igual que Contacto y Trabajador: el cliente pide "quiero pagar
 * mensual/anual" (nunca manda el monto — lo calcula crearPagoFlow a partir
 * de empresas/{rut}) y escucha el mismo documento hasta que aparece la URL
 * de checkout de Flow, momento en el que redirige el navegador ahí mismo.
 * Etapa 1: solo transferencia/tarjeta (pago único). La suscripción con
 * cobro automático (10% de descuento) es la Etapa 2, todavía no conectada. */
function ModalMetodosPago({ empresa, onCerrar }) {
  const tr = useTr();
  const { language } = useLanguage();
  const [ciclo, setCiclo] = useState(empresa.cicloSuscripcion || empresa.ultimoCicloPagado || "mensual");
  const [accion, setAccion] = useState(null); // null | "pago" | "activar" | "cancelar"
  const [errorMsg, setErrorMsg] = useState("");
  const [autocobro, setAutocobro] = useState(!!empresa.autocobro);
  const [vista, setVista] = useState("metodos"); // metodos | transferencia
  const unsubRef = React.useRef(null);

  useEffect(() => () => unsubRef.current?.(), []);

  // "pagada" es un estado general (¿está al día?), pero puede estar al día
  // en mensual y no en anual (o viceversa) — solo hay que ocultar el pago
  // único cuando el ciclo que se está mirando es justo el que ya se pagó.
  const cicloPagado = empresa.ultimoCicloPagado || "mensual";
  const pagada = empresa.estadoPago === "pagada" && ciclo === cicloPagado;
  const { base, total: mensual } = montoMensual(empresa);
  const anual = montoAnual(empresa);
  const monto = ciclo === "anual" ? anual : mensual;

  // pagar() y activarAutomatico() terminan redirigiendo a Flow (checkoutUrl);
  // cancelarAutomatico() no redirige a ninguna parte, solo apaga el cargo
  // automático — por eso necesita su propio criterio de "listo".
  const conColeccion = (coleccion, datos, listo) => async () => {
    if (accion) return;
    setAccion(datos.accion || "pago"); setErrorMsg("");
    try {
      const ref = await addDoc(collection(db, coleccion), { rut: empresa.rut, ...datos });
      const timeout = setTimeout(() => {
        unsubRef.current?.();
        setErrorMsg(tr("Esto está tardando más de lo normal. Intenta de nuevo en un momento."));
        setAccion(null);
      }, 20000);
      unsubRef.current = onSnapshot(ref, (snap) => {
        const d = snap.data();
        if (!d) return;
        if (d.estado === "error") {
          clearTimeout(timeout); unsubRef.current?.();
          setErrorMsg(d.error || tr("No se pudo completar la operación."));
          setAccion(null);
        } else if (listo(d)) {
          clearTimeout(timeout); unsubRef.current?.();
        }
      });
    } catch (e) {
      setErrorMsg(e.message || tr("No se pudo completar la operación."));
      setAccion(null);
    }
  };

  const pagar = conColeccion("pagosSuscripcion", { ciclo }, (d) => {
    if (!d.checkoutUrl) return false;
    window.location.href = d.checkoutUrl;
    return true;
  });

  const activarAutomatico = conColeccion("suscripcionesAutomaticas", { accion: "activar", ciclo }, (d) => {
    if (!d.checkoutUrl) return false;
    window.location.href = d.checkoutUrl;
    return true;
  });

  const cancelarAutomatico = conColeccion("suscripcionesAutomaticas", { accion: "cancelar" }, (d) => {
    if (d.estado !== "listo") return false;
    setAutocobro(false); setAccion(null);
    return true;
  });

  if (vista === "transferencia") {
    return <ModalTransferencia empresa={empresa} ciclo={ciclo} monto={monto}
      onVolver={() => setVista("metodos")} onCerrar={onCerrar} />;
  }

  return (
    <div className="modal-bg" onClick={onCerrar}>
      <div className="modal" onClick={(e) => e.stopPropagation()} role="dialog" aria-label={tr("Métodos de pago")}>
        <button className="modal-x" onClick={onCerrar} aria-label={tr("Cerrar")}><X size={18} /></button>
        <Eyebrow>{tr("Suscripción")}</Eyebrow>
        <h2 className="h-display modal-t">{tr("Métodos de pago")}</h2>
        <p className="modal-sub">{language === "en"
          ? <>Choose how you'd like to pay for {empresa.razonSocial}'s {planLabel(empresa.plan, language)}.</>
          : <>Elige cómo quieres pagar la contabilidad {empresa.plan} de {empresa.razonSocial}.</>}</p>

        <div className="seg" style={{ marginBottom: 16 }}>
          <button className={ciclo === "mensual" ? "on" : ""} onClick={() => setCiclo("mensual")}>{tr("Mensual")}</button>
          <button className={ciclo === "anual" ? "on" : ""} onClick={() => setCiclo("anual")}>{tr("Anual")}</button>
        </div>

        <div className="desglose">
          <div className="dg-r"><span>{planLabel(empresa.plan, language)} · {empresa.trabajadores || 0} {tr("trabajador(es)")}</span>
            <b className="mono">{clp(mensual)} / {tr("mes")}</b></div>
          {ciclo === "anual" && (
            <div className="dg-r"><span>{tr("12 meses con 10% de descuento por pago anual")}</span>
              <b className="mono">{clp(anual)}</b></div>
          )}
          <div className="dg-r dg-tot"><span>{tr("Total a pagar")} {tr(pagada ? "por adelantado" : ciclo === "anual" ? "hoy" : "este mes")}</span>
            <b className="mono">{clp(monto)}</b></div>
        </div>

        {errorMsg && <div className="err"><AlertTriangle size={14} /> {errorMsg}</div>}

        {pagada && (
          <div className="iva0" style={{ background: "var(--accent-soft)", borderColor: "var(--accent)", color: "var(--accent)" }}>
            <ShieldCheck size={14} /> {tr("Ya pagaste este")} {tr(ciclo === "anual" ? "año" : "mes")} — {tr("esto sería un adelanto al siguiente pago.")}
          </div>
        )}

        {empresa.transferenciaEnRevision && (
          <div className="iva0" style={{ background: "var(--accent-soft)", borderColor: "var(--accent)", color: "var(--accent)" }}>
            <ShieldCheck size={14} /> {tr("Recibimos tu comprobante de transferencia (")}{tr(empresa.transferenciaEnRevision.ciclo)}{tr("). Lo estamos revisando; te marcaremos al día apenas lo confirmemos.")}
          </div>
        )}

        <div className="metodos-pago-op">
          <button className="btn btn-primary" onClick={pagar} disabled={!!accion}>
            <IcoPago size={15} /> {accion === "pago" ? tr("Redirigiendo…") : tr("Pagar con tarjeta o transferencia (Flow)")}
          </button>
          <button className="btn btn-ghost" onClick={() => setVista("transferencia")} disabled={!!accion}>
            <Paperclip size={15} /> {tr("Pagar por transferencia y subir comprobante")}
          </button>
          {!autocobro && (
            <button className="btn btn-primary" onClick={activarAutomatico} disabled={!!accion}>
              <RefreshCw size={15} /> {accion === "activar" ? tr("Redirigiendo…") : `${tr("Activar cobro automático · ")}${clp(monto)}${ciclo === "anual" ? ` / ${tr("año")}` : ` / ${tr("mes")}`}`}
            </button>
          )}
        </div>

        <p className="nota">{tr("Te llevamos a la pasarela de pago de Flow — ahí eliges transferencia bancaria o tarjeta de crédito/débito.")}</p>
        {!autocobro && (
          <p className="nota">{tr("Registra tu tarjeta una vez en Flow y olvídate de pagar a mano: se cobra sola cada")} {ciclo === "anual" ? tr("año, con 10% de descuento permanente") : tr("mes")}. {tr("Puedes cancelarlo cuando quieras.")}</p>
        )}

        {autocobro && (
          <div className="autocobro-box">
            <div className="ac-t"><RefreshCw size={14} />
              {tr("Cobro automático")} {tr(empresa.cicloSuscripcion === "anual" ? "anual" : "mensual")} {tr("activo")}
              {empresa.tarjeta ? ` · ${empresa.tarjeta.tipo} ${tr("terminada en")} ${empresa.tarjeta.ultimos4}` : ""}
              {empresa.cicloSuscripcion === "anual" ? ` — ${tr("10% de descuento permanente.")}` : "."}
            </div>
            <button className="btn btn-ghost btn-block" onClick={cancelarAutomatico} disabled={!!accion}>
              {accion === "cancelar" ? tr("Cancelando…") : tr("Cancelar cobro automático")}
            </button>
          </div>
        )}
      </div>
    </div>
  );
}

/* Pago por transferencia directa: el cliente ve los datos bancarios, sube el
 * comprobante y los dueños lo revisan a mano (notificarComprobanteTransferencia).
 * No cambia el estado de pago — eso lo hace un superadmin con el switch del panel. */
function ModalTransferencia({ empresa, ciclo, monto, onVolver, onCerrar }) {
  const tr = useTr();
  const [archivo, setArchivo] = useState(null);
  const [estado, setEstado] = useState("idle"); // idle | enviando | listo
  const [errorMsg, setErrorMsg] = useState("");
  const unsubRef = React.useRef(null);
  useEffect(() => () => unsubRef.current?.(), []);

  const filas = [
    ["Titular", DATOS_BANCARIOS.titular], ["RUT", DATOS_BANCARIOS.rut], ["Banco", DATOS_BANCARIOS.banco],
    ["Tipo de cuenta", DATOS_BANCARIOS.tipoCuenta], ["N.º de cuenta", DATOS_BANCARIOS.numeroCuenta],
    ["Correo", DATOS_BANCARIOS.correo],
  ].filter(([, v]) => v);

  const enviar = async () => {
    if (estado === "enviando") return;
    if (!archivo) { setErrorMsg(tr("Adjunta el comprobante del banco (PDF, JPG o PNG).")); return; }
    if (!/^(application\/pdf|image\/jpeg|image\/png)$/.test(archivo.type)) { setErrorMsg(tr("El comprobante debe ser PDF, JPG o PNG.")); return; }
    if (archivo.size >= 10 * 1024 * 1024) { setErrorMsg(tr("El archivo pesa más de 10 MB.")); return; }
    setEstado("enviando"); setErrorMsg("");
    try {
      const path = `comprobantes/${empresa.rut}/${Date.now()}-${archivo.name}`;
      await uploadBytes(storageRef(storage, path), archivo);
      const ref = await addDoc(collection(db, "comprobantesTransferencia"), { rut: empresa.rut, ciclo, comprobantePath: path });
      const timeout = setTimeout(() => {
        unsubRef.current?.();
        setErrorMsg(tr("Esto está tardando más de lo normal, pero tu comprobante puede llegar igual en unos segundos más."));
        setEstado("idle");
      }, 40000);
      unsubRef.current = onSnapshot(ref, (snap) => {
        const d = snap.data();
        if (d?.estado === "enviado") { clearTimeout(timeout); unsubRef.current?.(); setEstado("listo"); }
        else if (d?.estado === "error") {
          clearTimeout(timeout); unsubRef.current?.();
          setErrorMsg(d.error || tr("No se pudo enviar el comprobante.")); setEstado("idle");
        }
      });
    } catch (e) {
      setErrorMsg(e.message || tr("No se pudo subir el comprobante.")); setEstado("idle");
    }
  };

  return (
    <div className="modal-bg" onClick={onCerrar}>
      <div className="modal" onClick={(e) => e.stopPropagation()} role="dialog" aria-label={tr("Pago por transferencia")}>
        <button className="modal-x" onClick={onCerrar} aria-label={tr("Cerrar")}><X size={18} /></button>
        <Eyebrow>{tr("Suscripción")}</Eyebrow>
        <h2 className="h-display modal-t">{tr("Pago por transferencia")}</h2>
        {estado === "listo" ? (<>
          <div className="iva0" style={{ background: "var(--ok-bg)", borderColor: "var(--ok-line)", color: "var(--ok)" }}>
            <CheckCircle2 size={14} /> {tr("Recibimos tu comprobante. Lo revisaremos y te marcaremos al día apenas confirmemos la transferencia.")}
          </div>
          <div className="modal-pie"><span className="pie-precio" />
            <button className="btn btn-primary" onClick={onCerrar}>{tr("Cerrar")}</button></div>
        </>) : (<>
          <p className="modal-sub">{tr("Transfiere")} {clp(monto)} ({ciclo === "anual" ? tr("pago anual con 10% de descuento") : tr("mes")}) {tr("y sube el comprobante del banco. Revisamos cada comprobante a mano.")}</p>
          <div className="desglose">
            {filas.length ? filas.map(([k, v]) => (
              <div className="dg-r" key={k}><span>{tr(k)}</span><b className="mono">{tr(v)}</b></div>
            )) : (
              <div className="dg-r"><span>{tr("Pide los datos bancarios a ")}{DELUCCO.email}.</span></div>
            )}
            <div className="dg-r dg-tot"><span>{tr("Monto a transferir")}</span><b className="mono">{clp(monto)}</b></div>
          </div>
          <label className="lbl" htmlFor="comprobante">{tr("Comprobante de transferencia")}</label>
          <input id="comprobante" className="inp" type="file" accept="application/pdf,image/jpeg,image/png"
            onChange={(e) => { setArchivo(e.target.files?.[0] || null); setErrorMsg(""); }} />
          {errorMsg && <div className="err"><AlertTriangle size={14} /> {errorMsg}</div>}
          <div className="modal-pie">
            <button className="btn btn-ghost" style={{ marginTop: 0, width: "auto" }} onClick={onVolver} disabled={estado === "enviando"}>{tr("Volver")}</button>
            <button className="btn btn-primary" onClick={enviar} disabled={estado === "enviando"}>
              <Send size={15} /> {estado === "enviando" ? tr("Enviando…") : tr("Enviar comprobante")}
            </button>
          </div>
          <p className="nota">{tr("Puedes pagar por transferencia sin pasar por Flow. Tu cuenta se marca al día cuando confirmamos el pago en el banco.")}</p>
        </>)}
      </div>
    </div>
  );
}

/* Aviso flotante (error u ok), fijo en la pantalla — para que el vendedor lo vea
 * sin importar dónde tenga el scroll dentro de "Crear nuevos clientes", a
 * diferencia del mensaje inline de arriba del formulario, que puede quedar
 * fuera de vista si ya bajó a un cuadro de más abajo. */
function ToastFlotante({ error, ok }) {
  if (!error && !ok) return null;
  return (
    <div className={`toast-flot ${error ? "toast-err" : "toast-ok"}`} role="alert">
      {error ? <AlertTriangle size={16} /> : <CheckCircle2 size={16} />}
      <span>{error || ok}</span>
    </div>
  );
}

/* ————— Pestaña · Crear nuevos clientes (herramienta de venta, cuenta demo) —————
 * Solo aparece cuando empresa.rut === RUT_DEMO_VENTAS (ver la definición de
 * `tabs` más abajo). El vendedor completa la ficha del prospecto y cierra la
 * venta acá mismo — al confirmar el pago (o subir el comprobante), su cuenta
 * se crea de inmediato en el portal (`procesarVentaVendedor`,
 * functions/index.js). Nunca escribe en pagosSuscripcion/suscripcionesAutomaticas/
 * comprobantesTransferencia directamente — esas colecciones exigen que el rut
 * coincida con el de quien escribe (firestore.rules), y acá el rut siempre es
 * el del prospecto, no el de la cuenta demo. Todo pasa por ventasVendedor,
 * la única colección donde la cuenta demo puede escribir en nombre de otro rut. */
function TabCrearClientes({ authUser }) {
  const tr = useTr();
  const [rut, setRut] = useState("");
  const [razonSocial, setRazonSocial] = useState("");
  const [email, setEmail] = useState("");
  const [telefono, setTelefono] = useState("");
  const [asesor, setAsesor] = useState("");

  const [plan, setPlan] = useState(""); // "" | "simplificada" | "completa"
  const [trabajadores, setTrabajadores] = useState(0);
  const [ciclo, setCiclo] = useState("mensual");

  const [eventualesSel, setEventualesSel] = useState([]);
  const toggleEventual = (id) =>
    setEventualesSel((s) => (s.includes(id) ? s.filter((x) => x !== id) : [...s, id]));
  const [metodoEventuales, setMetodoEventuales] = useState("transferencia");

  const [webSel, setWebSel] = useState([]);
  const toggleWeb = (id) =>
    setWebSel((s) => {
      const fuera = s.includes(id) ? s.filter((x) => x !== id) : [...s, id];
      // Correo empresa exige Página Web en la misma venta — si se quita Página
      // Web, Correo empresa se destilda solo (no tiene sentido dejarlo marcado
      // sin lo que necesita).
      return fuera.includes("correoEmpresa") && !fuera.includes("paginaWeb")
        ? fuera.filter((x) => x !== "correoEmpresa")
        : fuera;
    });
  const [metodoInicialWeb, setMetodoInicialWeb] = useState("transferencia");
  const [cicloWeb, setCicloWeb] = useState("mensual"); // solo afecta el descuento del pago inicial
  // Correo empresa es por casilla — a diferencia de Página Web/Aplicación
  // Web, que son un solo producto, acá el vendedor elige cuántas casillas
  // quiere el cliente, igual que "Trabajadores" en el servicio financiero.
  const [cantidadCorreos, setCantidadCorreos] = useState(1);
  const cantidadWeb = (id) => (id === "correoEmpresa" ? Math.max(1, cantidadCorreos) : 1);

  const [montoLibre, setMontoLibre] = useState(""); // dígitos crudos, sin formato
  const [comentarioLibre, setComentarioLibre] = useState("");
  const montoLibreNum = Number(montoLibre) || 0;

  const [vista, setVista] = useState("form"); // form | transferencia
  const [accion, setAccion] = useState(null); // null | "flow" | "autocobro"
  const [errorMsg, setErrorMsg] = useState("");
  const [okMsg, setOkMsg] = useState("");
  const unsubRef = React.useRef(null);
  useEffect(() => () => unsubRef.current?.(), []);

  const contabilidadMensual = plan ? PRODUCTOS_MENSUALES_VENTA[plan].efectivo : 0;
  const trabajadoresMensual = plan ? trabajadores * TARIFA_TRABAJADOR_VENTA.efectivo : 0;
  const totalMensual = contabilidadMensual + trabajadoresMensual;
  // El descuento por pago anual aplica SOLO a la contabilidad — los
  // trabajadores no llevan descuento en la totalización anual, por eso se
  // muestran en líneas separadas (y la tarifa anual de trabajador es igual a
  // la efectiva: TARIFA_TRABAJADOR_VENTA.anual === .efectivo).
  const contabilidadAnualBruta = contabilidadMensual * 12;
  const descuentoAnual = plan ? Math.round((contabilidadMensual - PRODUCTOS_MENSUALES_VENTA[plan].anual) * 12) : 0;
  const trabajadoresAnual = trabajadoresMensual * 12;
  const totalAnual = contabilidadAnualBruta - descuentoAnual + trabajadoresAnual;
  const totalEventuales = eventualesSel.reduce(
    (a, id) => a + (PRODUCTOS_EVENTUALES_VENTA.find((x) => x.id === id)?.precio || 0), 0
  );
  const webElegidos = webSel.map((id) => PRODUCTOS_WEB_VENTA.find((x) => x.id === id));
  const totalInicialWeb = webElegidos.reduce((a, p) => a + inicialWebEfectivo(p, cicloWeb) * cantidadWeb(p.id), 0);
  const totalMantencionWeb = webElegidos.reduce((a, p) => a + p.mantencion * cantidadWeb(p.id), 0);
  // Pago anual: el inicial (ya con su descuento) + 11 meses de mantención — los
  // meses 2 a 12 pagados de una vez junto con el inicial. Mensual: solo el inicial.
  const totalAPagarWeb = cicloWeb === "anual" ? totalInicialWeb + 11 * totalMantencionWeb : totalInicialWeb;

  const enviarVenta = async (campos) => {
    if (accion) return;
    // Estos cuatro datos se piden siempre, para cualquier servicio — no solo
    // cuando se contrata contabilidad (esa es la única que crea cuenta en el
    // portal; los demás solo avisan por correo, pero igual necesitan con
    // quién y a quién contactar).
    if (!rut.trim() || !razonSocial.trim() || !asesor.trim()) {
      setErrorMsg(tr("Completa rut, razón social y asesor de negocio antes de cobrar.")); return;
    }
    if (!emailValido(email.trim())) {
      setErrorMsg(tr("El email de acceso no es válido (falta @ o el punto después del @).")); return;
    }
    if (!telefonoCompleto(telefono)) {
      setErrorMsg(`${tr("Completa los 8 números del teléfono (después de")} ${PREFIJO_TEL}).`); return;
    }
    setErrorMsg(""); setOkMsg(""); setAccion(campos.metodo || campos.web?.metodoInicial);
    try {
      const ref = await addDoc(collection(db, "ventasVendedor"), {
        creadoPorUid: authUser.uid,
        rut: rut.trim(), razonSocial: razonSocial.trim(), email: email.trim(), telefono: telefono.trim(),
        asesor: asesor.trim(),
        ...campos,
      });
      const timeout = setTimeout(() => {
        unsubRef.current?.();
        setErrorMsg(tr("Esto está tardando más de lo normal. Intenta de nuevo en un momento."));
        setAccion(null);
      }, 25000);
      unsubRef.current = onSnapshot(ref, (snap) => {
        const d = snap.data();
        if (!d) return;
        if (d.estado === "error") {
          clearTimeout(timeout); unsubRef.current?.();
          setErrorMsg(d.error || tr("No se pudo completar la operación.")); setAccion(null);
        } else if (d.estado === "ok") {
          clearTimeout(timeout); unsubRef.current?.();
          if (d.checkoutUrl) { window.location.href = d.checkoutUrl; return; }
          setOkMsg(d.mensaje || tr("Listo.")); setAccion(null);
        }
      });
    } catch (e) {
      setErrorMsg(e.message || tr("No se pudo completar la operación.")); setAccion(null);
    }
  };

  const pagarConTarjeta = () => enviarVenta({ plan, trabajadores, ciclo, metodo: "flow" });
  const activarAutomatico = () => enviarVenta({ plan, trabajadores, ciclo, metodo: "autocobro" });
  const pagarEventualesConTarjeta = () => enviarVenta({ eventuales: eventualesSel, eventualesMetodo: "flow" });
  const pagarWebConTarjeta = () => enviarVenta({
    web: { productos: webSel, metodoInicial: "flow", ciclo: cicloWeb, cantidadCorreos },
  });
  const pagarLibreConTarjeta = () => enviarVenta({
    montoLibre: { monto: montoLibreNum, comentario: comentarioLibre.trim(), metodo: "flow" },
  });
  const suscribirLibreConTarjeta = () => enviarVenta({
    montoLibre: { monto: montoLibreNum, comentario: comentarioLibre.trim(), metodo: "autocobro" },
  });

  if (vista === "transferencia") {
    return <ModalTransferenciaVenta
      rut={rut.trim()} razonSocial={razonSocial.trim()} email={email.trim()} telefono={telefono.trim()} asesor={asesor.trim()}
      incluirMensual={plan ? { plan, trabajadores, ciclo, monto: ciclo === "anual" ? totalAnual : totalMensual } : null}
      eventuales={metodoEventuales === "transferencia" ? eventualesSel.map((id) => PRODUCTOS_EVENTUALES_VENTA.find((x) => x.id === id)) : []}
      totalEventuales={metodoEventuales === "transferencia" ? totalEventuales : 0}
      web={webSel.length && metodoInicialWeb === "transferencia"
        ? {
            productos: webSel, ciclo: cicloWeb, monto: totalAPagarWeb, cantidadCorreos,
            items: webElegidos.map((p) => ({ ...p, inicial: inicialWebEfectivo(p, cicloWeb) * cantidadWeb(p.id) })),
          }
        : null}
      montoLibre={montoLibreNum > 0 ? { monto: montoLibreNum, comentario: comentarioLibre.trim() } : null}
      authUser={authUser}
      onVolver={() => setVista("form")}
      onListo={(msg) => { setVista("form"); setOkMsg(msg); setEventualesSel([]); setWebSel([]); setMontoLibre(""); setComentarioLibre(""); }}
    />;
  }

  return (
    <div className="stack">
      <ToastFlotante error={errorMsg} ok={okMsg} />
      <Card>
        <Eyebrow>{tr("Herramienta de venta")}</Eyebrow>
        <h2 className="h-display">{tr("Crear nuevos clientes")}</h2>
        <p className="nota">{tr("Cierra la venta con el prospecto acá mismo. Al confirmar el pago (o subir el comprobante), su cuenta queda creada en el portal — el contador solo tiene que subir su Excel normal después.")}</p>
        {okMsg && <div className="iva0" style={{ background: "var(--ok-bg)", borderColor: "var(--ok-line)", color: "var(--ok)" }}>
          <CheckCircle2 size={14} /> {okMsg}</div>}
        {errorMsg && <div className="err"><AlertTriangle size={14} /> {errorMsg}</div>}

        <label className="lbl">{tr("Rut de cliente")}</label>
        <input className="inp mono" value={rut} onChange={(e) => setRut(formatearRutEnVivo(e.target.value))} placeholder="12.345.678-9" />
        <label className="lbl">{tr("Razón social de cliente")}</label>
        <input className="inp" value={razonSocial} onChange={(e) => setRazonSocial(e.target.value)} />
        <label className="lbl">{tr("Email de acceso de cliente")}</label>
        <input className="inp mono" type="email" value={email} onChange={(e) => setEmail(e.target.value)} placeholder="cliente@empresa.cl" />
        <label className="lbl">{tr("Teléfono (WhatsApp) de cliente")}</label>
        <div style={{ display: "flex", gap: 6 }}>
          <span className="inp mono" style={{ flex: "0 0 auto", width: 70, textAlign: "center", background: "#F2F2FA", color: "#6670a4" }}>
            {PREFIJO_TEL}
          </span>
          <input className="inp mono" inputMode="numeric" maxLength={8}
            value={telefono.slice(PREFIJO_TEL.length)}
            onChange={(e) => setTelefono(PREFIJO_TEL + soloDigitos(e.target.value).slice(0, 8))}
            placeholder="12345678" />
        </div>
        <label className="lbl">{tr("Nombre de asesor de negocio")}</label>
        <input className="inp" value={asesor} onChange={(e) => setAsesor(e.target.value)} />
      </Card>

      <Card>
        <Eyebrow>{tr("Servicios contables y legales mensuales")}</Eyebrow>
        <div className="seg" style={{ marginTop: 10 }}>
          <button className={plan === "simplificada" ? "on" : ""} onClick={() => setPlan((p) => (p === "simplificada" ? "" : "simplificada"))}>{tr("Simplificada")}</button>
          <button className={plan === "completa" ? "on" : ""} onClick={() => setPlan((p) => (p === "completa" ? "" : "completa"))}>{tr("Completa")}</button>
        </div>

        {plan && (<>
          <label className="lbl" style={{ marginTop: 14 }}>{tr("Trabajadores")}</label>
          <input className="inp mono" type="number" min="0" value={trabajadores}
            onChange={(e) => setTrabajadores(Math.max(0, parseInt(e.target.value, 10) || 0))}
            style={{ maxWidth: 120 }} />

          <div className="seg" style={{ marginTop: 14 }}>
            <button className={ciclo === "mensual" ? "on" : ""} onClick={() => setCiclo("mensual")}>{tr("Mensual")}</button>
            <button className={ciclo === "anual" ? "on" : ""} onClick={() => setCiclo("anual")}>{tr("Pago anual")}</button>
          </div>

          <div className="desglose" style={{ marginTop: 14 }}>
            {ciclo === "mensual" ? (<>
              <div className="dg-r"><span>{tr("Contabilidad")} {PRODUCTOS_MENSUALES_VENTA[plan].nombre.replace("Contabilidad ", "")}</span>
                <b className="mono">{clp(contabilidadMensual)} / {tr("mes")}</b></div>
              <div className="dg-r"><span>{tr("Trabajadores")} ({trabajadores})</span>
                <b className="mono">{clp(trabajadoresMensual)} / {tr("mes")}</b></div>
              <div className="dg-r dg-tot"><span>{tr("Total a pagar este mes")}</span><b className="mono">{clp(totalMensual)}</b></div>
            </>) : (<>
              <div className="dg-r"><span>{tr("Contabilidad")} {PRODUCTOS_MENSUALES_VENTA[plan].nombre.replace("Contabilidad ", "")} · 12 {tr("meses")}</span>
                <b className="mono">{clp(contabilidadAnualBruta)}</b></div>
              <div className="dg-r"><span>{tr("Descuento pago anual")}</span>
                <b className="mono">−{clp(descuentoAnual)}</b></div>
              <div className="dg-r"><span>{tr("Trabajadores")} ({trabajadores}) · 12 {tr("meses")}</span>
                <b className="mono">{clp(trabajadoresAnual)}</b></div>
              <div className="dg-r dg-tot"><span>{tr("Total a pagar hoy")}</span><b className="mono">{clp(totalAnual)}</b></div>
            </>)}
          </div>

          <div className="metodos-pago-op">
            <button className="btn btn-ghost" onClick={() => setVista("transferencia")} disabled={!!accion}>
              <Paperclip size={15} /> {tr("Pagar por transferencia y subir comprobante")}
            </button>
            <button className="btn btn-primary" onClick={pagarConTarjeta} disabled={!!accion}>
              <IcoPago size={15} /> {accion === "flow" ? tr("Redirigiendo…") : `${tr("Pagar con tarjeta ahora (Flow)")} · ${clp(ciclo === "anual" ? totalAnual : totalMensual)}`}
            </button>
            <button className="btn btn-primary" onClick={activarAutomatico} disabled={!!accion}>
              <RefreshCw size={15} /> {accion === "autocobro" ? tr("Redirigiendo…") : (ciclo === "anual" ? `${tr("Suscribir pago automático con tarjeta (cobro anual")} · ${clp(totalAnual)})` : tr("Suscribir pago automático con tarjeta"))}
            </button>
          </div>
          {ciclo === "anual" && (
            <p className="nota">{tr("La suscripción anual con tarjeta registra la tarjeta una vez y cobra el total del año de golpe cada 12 meses — mismo mecanismo que la suscripción mensual, solo que el ciclo de cobro es anual.")}</p>
          )}
          <p className="nota">{tr('El precio anual (transferencia o tarjeta) es la tarifa preferencial de la tabla, no un 10% sobre el mensual, y no aplica a los trabajadores. Pagar un solo mes siempre es el precio "efectivo".')}</p>
        </>)}
      </Card>

      <Card>
        <Eyebrow>{tr("Servicios contables y legales eventuales")}</Eyebrow>
        <div className="stack" style={{ marginTop: 10, gap: 8 }}>
          {PRODUCTOS_EVENTUALES_VENTA.map((p) => (
            <label key={p.id} style={{ display: "flex", alignItems: "center", gap: 10 }}>
              <input type="checkbox" checked={eventualesSel.includes(p.id)} onChange={() => toggleEventual(p.id)} />
              <span style={{ flex: 1 }}>{p.nombre}</span>
              <b className="mono">{clp(p.precio)}</b>
            </label>
          ))}
        </div>
        {eventualesSel.length > 0 && (<>
          <div className="desglose" style={{ marginTop: 14 }}>
            <div className="dg-r dg-tot"><span>{tr("Total a pagar")}</span><b className="mono">{clp(totalEventuales)}</b></div>
          </div>

          <label className="lbl" style={{ marginTop: 10 }}>{tr("Cómo lo paga")}</label>
          <div className="seg">
            <button className={metodoEventuales === "transferencia" ? "on" : ""} onClick={() => setMetodoEventuales("transferencia")}>{tr("Transferencia")}</button>
            <button className={metodoEventuales === "flow" ? "on" : ""} onClick={() => setMetodoEventuales("flow")}>{tr("Tarjeta (Flow)")}</button>
          </div>

          <div className="metodos-pago-op" style={{ marginTop: 10 }}>
            {metodoEventuales === "transferencia" ? (
              <button className="btn btn-ghost" onClick={() => setVista("transferencia")} disabled={!!accion}>
                <Paperclip size={15} /> {tr("Pagar por transferencia y subir comprobante")}
              </button>
            ) : (
              <button className="btn btn-primary" onClick={pagarEventualesConTarjeta} disabled={!!accion}>
                <IcoPago size={15} /> {accion === "flow" ? tr("Redirigiendo…") : `${tr("Pagar con tarjeta ahora (Flow)")} · ${clp(totalEventuales)}`}
              </button>
            )}
          </div>
        </>)}
      </Card>

      <Card>
        <Eyebrow>{tr("Servicios web")}</Eyebrow>

        {webSel.length > 0 && (
          <div style={{ marginTop: 10 }}>
            <label className="lbl">{tr("Plan — solo cambia el descuento del pago inicial")}</label>
            <div className="seg">
              <button className={cicloWeb === "mensual" ? "on" : ""} onClick={() => setCicloWeb("mensual")}>{tr("Mensual")}</button>
              <button className={cicloWeb === "anual" ? "on" : ""} onClick={() => setCicloWeb("anual")}>{tr("Pago anual (10% dcto. en el inicial)")}</button>
            </div>
          </div>
        )}

        <div className="stack" style={{ marginTop: 10, gap: 8 }}>
          {PRODUCTOS_WEB_VENTA.map((p) => {
            const bloqueado = p.requiere && !webSel.includes(p.requiere);
            const cant = cantidadWeb(p.id);
            const inicialEfectivo = inicialWebEfectivo(p, cicloWeb) * cant;
            const mantencionEfectiva = p.mantencion * cant;
            return (
              <React.Fragment key={p.id}>
                <label style={{ display: "flex", alignItems: "center", gap: 10, opacity: bloqueado ? 0.5 : 1 }}>
                  <input type="checkbox" checked={webSel.includes(p.id)} disabled={bloqueado} onChange={() => toggleWeb(p.id)} />
                  <span style={{ flex: 1 }}>{p.nombre}{p.requiere && <span className="nota"> · {tr("requiere")} {PRODUCTOS_WEB_VENTA.find(x => x.id === p.requiere).nombre}</span>}</span>
                  <b className="mono">{clp(inicialEfectivo)} {tr("inicial")} + {clp(mantencionEfectiva)}/{tr("mes")} {tr("desde el 2do mes")}{cant > 1 ? ` (${cant} ${tr("correos")})` : ""}</b>
                </label>
                {p.id === "correoEmpresa" && webSel.includes(p.id) && (
                  <div style={{ display: "flex", alignItems: "center", gap: 10, paddingLeft: 26 }}>
                    <label className="lbl" style={{ margin: 0 }}>{tr("Cantidad de correos")}</label>
                    <input className="inp mono" type="number" min="1" value={cantidadCorreos}
                      onChange={(e) => setCantidadCorreos(Math.max(1, parseInt(e.target.value, 10) || 1))}
                      style={{ maxWidth: 100 }} />
                  </div>
                )}
              </React.Fragment>
            );
          })}
        </div>

        {webSel.length > 0 && (<>
          <div className="desglose" style={{ marginTop: 14 }}>
            <div className="dg-r"><span>{tr("Pago inicial (cubre el primer mes)")}</span><b className="mono">{clp(totalInicialWeb)}</b></div>
            {cicloWeb === "anual" ? (
              <div className="dg-r"><span>{tr("Mantención (meses 2 a 12)")}</span>
                <b className="mono">{clp(totalMantencionWeb)}/{tr("mes")} × 11 {tr("meses")} = {clp(totalMantencionWeb * 11)}</b></div>
            ) : (
              <div className="dg-r"><span>{tr("Mantención mensual desde el 2do mes")}</span><b className="mono">{clp(totalMantencionWeb)} / {tr("mes")}</b></div>
            )}
            <div className="dg-r dg-tot"><span>{tr("Total a pagar")} {tr(cicloWeb === "anual" ? "hoy (inicial + 11 meses de mantención)" : "hoy (primer mes)")}</span>
              <b className="mono">{clp(totalAPagarWeb)}</b></div>
          </div>

          <p className="nota">
            {plan
              ? tr("La mantención mensual se suma a la suscripción de contabilidad que estás dejando activa arriba — se cobra igual que el resto (transferencia o tarjeta automática), sin nada más que configurar.")
              : tr("Este cliente no está contratando contabilidad en esta venta, así que la mantención mensual no queda con cobro automático — avísale a contacto@delucco.cl para coordinar cómo se cobrará. Si más adelante SÍ contrata contabilidad, no vuelvas a marcar estos mismos servicios web acá (cobraría el pago inicial otra vez) — pide que sumen la mantención a mano a esa suscripción.")}
          </p>

          <label className="lbl" style={{ marginTop: 10 }}>{tr("Pago inicial — cómo lo paga ahora")}</label>
          <div className="seg">
            <button className={metodoInicialWeb === "transferencia" ? "on" : ""} onClick={() => setMetodoInicialWeb("transferencia")}>{tr("Transferencia")}</button>
            <button className={metodoInicialWeb === "flow" ? "on" : ""} onClick={() => setMetodoInicialWeb("flow")}>{tr("Tarjeta (Flow)")}</button>
          </div>

          <div className="metodos-pago-op" style={{ marginTop: 10 }}>
            {metodoInicialWeb === "transferencia" ? (
              <button className="btn btn-ghost" onClick={() => setVista("transferencia")} disabled={!!accion}>
                <Paperclip size={15} /> {tr("Pagar por transferencia y subir comprobante")}
              </button>
            ) : (
              <button className="btn btn-primary" onClick={pagarWebConTarjeta} disabled={!!accion}>
                <IcoPago size={15} /> {accion === "flow" ? tr("Redirigiendo…") : `${tr("Pagar con tarjeta ahora (Flow)")} · ${clp(totalAPagarWeb)}`}
              </button>
            )}
          </div>
        </>)}
      </Card>

      <Card>
        <Eyebrow>{tr("Monto libre")}</Eyebrow>
        <p className="nota">{tr("Para cualquier cobro puntual que no calce en los cuadros de arriba — anota el monto y a qué corresponde.")}</p>
        <label className="lbl">{tr("Monto")}</label>
        <input className="inp mono" inputMode="numeric" value={montoLibre ? clp(montoLibreNum) : ""}
          onChange={(e) => setMontoLibre(soloDigitos(e.target.value))} placeholder="$0" />
        <label className="lbl" style={{ marginTop: 10 }}>{tr("Comentario — a qué corresponde el pago")}</label>
        <textarea className="inp ta" rows={2} value={comentarioLibre} onChange={(e) => setComentarioLibre(e.target.value)} />

        {montoLibreNum > 0 && (
          <div className="metodos-pago-op" style={{ marginTop: 14 }}>
            <button className="btn btn-ghost" onClick={() => setVista("transferencia")} disabled={!!accion || !comentarioLibre.trim()}>
              <Paperclip size={15} /> {tr("Transferencia")}
            </button>
            <button className="btn btn-primary" onClick={pagarLibreConTarjeta} disabled={!!accion || !comentarioLibre.trim()}>
              <IcoPago size={15} /> {accion === "flow" ? tr("Redirigiendo…") : `${tr("Tarjeta (pago único)")} · ${clp(montoLibreNum)}`}
            </button>
            <button className="btn btn-primary" onClick={suscribirLibreConTarjeta} disabled={!!accion || !comentarioLibre.trim()}>
              <RefreshCw size={15} /> {accion === "autocobro" ? tr("Redirigiendo…") : `${tr("Suscripción mensual (tarjeta)")} · ${clp(montoLibreNum)}/${tr("mes")}`}
            </button>
          </div>
        )}
        {montoLibreNum > 0 && !comentarioLibre.trim() && (
          <p className="nota">{tr("Falta el comentario para poder cobrar.")}</p>
        )}
      </Card>
    </div>
  );
}

/* Pago por transferencia de "Crear nuevos clientes" — mismo patrón visual que
 * ModalTransferencia, pero sube el comprobante a la carpeta de la propia
 * cuenta demo (comprobantes/{RUT_DEMO_VENTAS}/, storage.rules la autoriza por
 * el custom claim `rut` del token) y crea la solicitud en ventasVendedor en
 * vez de comprobantesTransferencia — esta sí puede describir un rut distinto
 * al de quien la crea. */
function ModalTransferenciaVenta({ rut, razonSocial, email, telefono, asesor, incluirMensual, eventuales, totalEventuales, web, montoLibre, authUser, onVolver, onListo }) {
  const tr = useTr();
  const [archivo, setArchivo] = useState(null);
  const [estado, setEstado] = useState("idle"); // idle | enviando | listo
  const [errorMsg, setErrorMsg] = useState("");
  const unsubRef = React.useRef(null);
  useEffect(() => () => unsubRef.current?.(), []);

  const monto = (incluirMensual?.monto || 0) + totalEventuales + (web?.monto || 0) + (montoLibre?.monto || 0);
  const filas = [
    [tr("Titular"), DATOS_BANCARIOS.titular], [tr("RUT"), DATOS_BANCARIOS.rut], [tr("Banco"), DATOS_BANCARIOS.banco],
    [tr("Tipo de cuenta"), DATOS_BANCARIOS.tipoCuenta], [tr("N.º de cuenta"), DATOS_BANCARIOS.numeroCuenta],
    [tr("Correo"), DATOS_BANCARIOS.correo],
  ].filter(([, v]) => v);

  const enviar = async () => {
    if (estado === "enviando") return;
    if (!archivo) { setErrorMsg(tr("Adjunta el comprobante del banco (PDF, JPG o PNG).")); return; }
    if (!/^(application\/pdf|image\/jpeg|image\/png)$/.test(archivo.type)) { setErrorMsg(tr("El comprobante debe ser PDF, JPG o PNG.")); return; }
    if (archivo.size >= 10 * 1024 * 1024) { setErrorMsg(tr("El archivo pesa más de 10 MB.")); return; }
    setEstado("enviando"); setErrorMsg("");
    try {
      const path = `comprobantes/${RUT_DEMO_VENTAS}/venta-${rut}-${Date.now()}-${archivo.name}`;
      await uploadBytes(storageRef(storage, path), archivo);
      const ref = await addDoc(collection(db, "ventasVendedor"), {
        creadoPorUid: authUser.uid,
        rut, razonSocial, email, telefono, asesor,
        ...(incluirMensual ? { plan: incluirMensual.plan, trabajadores: incluirMensual.trabajadores, ciclo: incluirMensual.ciclo, metodo: "transferencia" } : {}),
        eventuales: eventuales.map((e) => e.id),
        ...(eventuales.length ? { eventualesMetodo: "transferencia" } : {}),
        ...(web ? { web: { productos: web.productos, metodoInicial: "transferencia", ciclo: web.ciclo, cantidadCorreos: web.cantidadCorreos } } : {}),
        ...(montoLibre ? { montoLibre: { monto: montoLibre.monto, comentario: montoLibre.comentario, metodo: "transferencia" } } : {}),
        comprobantePath: path,
      });
      const timeout = setTimeout(() => {
        unsubRef.current?.();
        setErrorMsg(tr("Esto está tardando más de lo normal, pero puede llegar igual en unos segundos más."));
        setEstado("idle");
      }, 40000);
      unsubRef.current = onSnapshot(ref, (snap) => {
        const d = snap.data();
        if (d?.estado === "ok") { clearTimeout(timeout); unsubRef.current?.(); setEstado("listo"); }
        else if (d?.estado === "error") {
          clearTimeout(timeout); unsubRef.current?.();
          setErrorMsg(d.error || tr("No se pudo enviar el comprobante.")); setEstado("idle");
        }
      });
    } catch (e) {
      setErrorMsg(e.message || tr("No se pudo subir el comprobante.")); setEstado("idle");
    }
  };

  return (
    <div className="stack">
      <ToastFlotante error={errorMsg} />
      <Card>
        <Eyebrow>{tr("Crear nuevos clientes")}</Eyebrow>
        <h2 className="h-display">{tr("Pago por transferencia")}</h2>
        {estado === "listo" ? (<>
          <div className="iva0" style={{ background: "var(--ok-bg)", borderColor: "var(--ok-line)", color: "var(--ok)" }}>
            <CheckCircle2 size={14} /> {tr("Recibimos el comprobante. Se revisa a mano y, si corresponde, la cuenta del cliente queda creada.")}
          </div>
          <div className="modal-pie"><span className="pie-precio" />
            <button className="btn btn-primary" onClick={() => onListo(tr("Comprobante enviado a revisión."))}>{tr("Volver")}</button></div>
        </>) : (<>
          <p className="nota">{tr("Transfiere")} {clp(monto)} {tr("y sube el comprobante del banco.")}</p>
          <div className="desglose">
            {filas.map(([k, v]) => (<div className="dg-r" key={k}><span>{k}</span><b className="mono">{v}</b></div>))}
            {incluirMensual && <div className="dg-r"><span>{tr("Suscripción")} {tr(incluirMensual.ciclo === "anual" ? "anual (12 meses)" : "mensual")}</span><b className="mono">{clp(incluirMensual.monto)}</b></div>}
            {eventuales.map((e) => (<div className="dg-r" key={e.id}><span>{e.nombre}</span><b className="mono">{clp(e.precio)}</b></div>))}
            {web?.items.map((p) => (
              <div className="dg-r" key={p.id}>
                <span>{p.nombre}{p.id === "correoEmpresa" && web.cantidadCorreos > 1 ? ` × ${web.cantidadCorreos}` : ""} ({tr("pago inicial")})</span>
                <b className="mono">{clp(p.inicial)}</b>
              </div>
            ))}
            {montoLibre && <div className="dg-r"><span>{montoLibre.comentario}</span><b className="mono">{clp(montoLibre.monto)}</b></div>}
            <div className="dg-r dg-tot"><span>{tr("Monto a transferir")}</span><b className="mono">{clp(monto)}</b></div>
          </div>
          <label className="lbl">{tr("Comprobante de transferencia")}</label>
          <input className="inp" type="file" accept="application/pdf,image/jpeg,image/png"
            onChange={(e) => { setArchivo(e.target.files?.[0] || null); setErrorMsg(""); }} />
          {errorMsg && <div className="err"><AlertTriangle size={14} /> {errorMsg}</div>}
          <div className="modal-pie">
            <button className="btn btn-ghost" style={{ marginTop: 0, width: "auto" }} onClick={onVolver} disabled={estado === "enviando"}>{tr("Volver")}</button>
            <button className="btn btn-primary" onClick={enviar} disabled={estado === "enviando"}>
              <Send size={15} /> {estado === "enviando" ? tr("Enviando…") : tr("Enviar comprobante")}
            </button>
          </div>
        </>)}
      </Card>
    </div>
  );
}

const anioDeCierre = (meses) => (meses.length ? meses[meses.length - 1].split("-")[0] : "todos");

/** Año por defecto al iniciar sesión: el último con datos reales de ESTA
 *  empresa, no el último del eje compartido. El eje de meses es el mismo
 *  para todos los clientes (hasta el mes más nuevo cargado de cualquiera),
 *  así que una empresa cuyo contador todavía no sube el mes en curso vería
 *  el año más reciente vacío por defecto — como si no tuviera nada. */
const ultimoAnioConDatos = (empresa, meses) => {
  const r = empresa?.res;
  if (!r) return anioDeCierre(meses);
  const claves = Object.keys(r);
  for (let i = meses.length - 1; i >= 0; i--) {
    if (claves.some((k) => (r[k][i] || 0) !== 0)) return meses[i].split("-")[0];
  }
  return anioDeCierre(meses);
};

function Cargando() {
  const tr = useTr();
  return (
    <div className="login">
      <LoginLangToggle />
      <div className="login-art" aria-hidden="true"><Marca size={56} claro /></div>
      <div className="login-form"><p className="sub">{tr("Cargando tu empresa…")}</p></div>
    </div>
  );
}

/* ————— Panel de administración ————— */

/** Escribe la solicitud en accionesAdmin/{id} y espera a que
 *  gestionarAccionAdmin (Cloud Function) la resuelva, escuchando el mismo
 *  documento — mismo patrón que el formulario de contacto y las gestiones
 *  de trabajador. Rechaza con un Error si la función marca "error" o si
 *  pasan más de 30s sin respuesta. */
async function dispararAccionAdmin(datos, uid) {
  const ref = await addDoc(collection(db, "accionesAdmin"), { ...datos, creadoPorUid: uid });
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      unsub();
      reject(new Error(translate("Esto está tardando más de lo normal. Puede haber funcionado igual — revisa la lista.", getLang())));
    }, 30000);
    const unsub = onSnapshot(ref, (snap) => {
      const d = snap.data();
      if (d?.estado === "ok") { clearTimeout(timeout); unsub(); resolve(d); }
      else if (d?.estado === "error") { clearTimeout(timeout); unsub(); reject(new Error(d.mensaje || translate("Algo salió mal.", getLang()))); }
    });
  });
}

/** Switch pagada/pendiente — solo lo ve el superadmin. Escribe una acción
 *  marcarPagada/marcarPendiente en accionesAdmin (las reglas y la función
 *  vuelven a exigir el claim superadmin). */
function SwitchPago({ empresa, uid, onCambio }) {
  const tr = useTr();
  const [ocupado, setOcupado] = useState(false);
  const [err, setErr] = useState("");
  const pagada = empresa.estadoPago === "pagada";
  const cambiar = async () => {
    if (ocupado) return;
    setOcupado(true); setErr("");
    try {
      await dispararAccionAdmin({ tipo: pagada ? "marcarPendiente" : "marcarPagada", rut: empresa.rut }, uid);
      await onCambio();
    } catch (e) {
      setErr(e.message);
    } finally {
      setOcupado(false);
    }
  };
  return (
    <div className="sw-pago">
      <button type="button" role="switch" aria-checked={pagada} aria-label={`${tr("Estado de pago de")} ${empresa.razonSocial || empresa.rut}`}
        className={`sw ${pagada ? "on" : ""}`} disabled={ocupado} onClick={cambiar}><i /></button>
      <span className={pagada ? "pc-ok" : "pc-bad"}>{ocupado ? tr("Guardando…") : tr(pagada ? "Pagada" : "Pendiente")}</span>
      {err && <span className="err" style={{ margin: 0 }}>{err}</span>}
    </div>
  );
}

/** Calendario para corregir empresas/{rut}.proximoCobro — solo superadmin. */
function FechaCobro({ empresa, uid, onCambio }) {
  const tr = useTr();
  const [valor, setValor] = useState(empresa.proximoCobro || "");
  const [ocupado, setOcupado] = useState(false);
  const [err, setErr] = useState("");
  useEffect(() => { setValor(empresa.proximoCobro || ""); }, [empresa.proximoCobro]);
  const cambiar = async (v) => {
    setValor(v);
    // El input dispara change mientras se teclea el año ("0002", "0202"…):
    // solo se guarda una fecha completa y razonable.
    const anio = Number(v.slice(0, 4));
    if (!v || anio < 2020 || anio > 2100 || v === empresa.proximoCobro) return;
    setOcupado(true); setErr("");
    try {
      await dispararAccionAdmin({ tipo: "cambiarFechaCobro", rut: empresa.rut, fecha: v }, uid);
      await onCambio();
    } catch (e) {
      setErr(e.message); setValor(empresa.proximoCobro || "");
    } finally {
      setOcupado(false);
    }
  };
  return (
    <label className="fecha-cobro">
      <span>{tr("Próx. cobro")}</span>
      <input type="date" className="inp inp-fecha" value={valor} disabled={ocupado}
        onChange={(e) => cambiar(e.target.value)} />
      {err && <span className="err" style={{ margin: 0 }}>{err}</span>}
    </label>
  );
}

function ModalCrearEmpresa({ uid, onCerrar, onCreada }) {
  const tr = useTr();
  const [f, setF] = useState({ rut: "", razonSocial: "", email: "", plan: "simplificada" });
  const [estado, setEstado] = useState("editando"); // editando | enviando | hecho
  const [error, setError] = useState("");
  const [resultado, setResultado] = useState(null);
  const set = (k) => (e) => setF((v) => ({ ...v, [k]: e.target.value }));

  const crear = async () => {
    if (!f.rut.trim() || !f.razonSocial.trim() || !f.email.trim()) {
      setError(tr("Completa rut, razón social y correo.")); return;
    }
    setEstado("enviando"); setError("");
    try {
      const r = await dispararAccionAdmin({ tipo: "crear", ...f }, uid);
      setResultado(r);
      setEstado("hecho");
    } catch (e) {
      setError(e.message); setEstado("editando");
    }
  };

  if (estado === "hecho") {
    return (
      <div className="modal-bg" onClick={onCreada}>
        <div className="modal" onClick={(e) => e.stopPropagation()}>
          <h2 className="modal-t">{tr("Empresa creada")}</h2>
          <p className="sub">{resultado.mensaje}</p>
          {resultado.claveNueva && (
            <p className="mono" style={{ marginTop: 10 }}>{tr("Clave temporal:")} <b>{resultado.claveNueva}</b></p>
          )}
          <p className="sub" style={{ marginTop: 10 }}>{tr("Avísale al cliente por un canal seguro — el portal le va a exigir cambiarla al entrar.")}</p>
          <div className="modal-pie"><button className="btn btn-primary" onClick={onCreada}>{tr("Listo")}</button></div>
        </div>
      </div>
    );
  }

  return (
    <div className="modal-bg" onClick={onCerrar}>
      <div className="modal" onClick={(e) => e.stopPropagation()}>
        <h2 className="modal-t">{tr("Crear empresa nueva")}</h2>
        <label className="lbl">{tr("Rut")}</label>
        <input className="inp mono" value={f.rut} onChange={set("rut")} placeholder="12.345.678-9" />
        <label className="lbl">{tr("Razón social")}</label>
        <input className="inp" value={f.razonSocial} onChange={set("razonSocial")} />
        <label className="lbl">{tr("Correo de acceso")}</label>
        <input className="inp mono" type="email" value={f.email} onChange={set("email")} placeholder="cliente@empresa.cl" />
        <label className="lbl">{tr("Plan")}</label>
        <select className="inp" value={f.plan} onChange={set("plan")}>
          <option value="simplificada">{tr("Simplificada")}</option>
          <option value="completa">{tr("Completa")}</option>
        </select>
        {error && <div className="err"><AlertTriangle size={14} /> {error}</div>}
        <div className="modal-pie">
          <button className="btn" onClick={onCerrar}>{tr("Cancelar")}</button>
          <button className="btn btn-primary" disabled={estado === "enviando"} onClick={crear}>
            {estado === "enviando" ? tr("Creando…") : tr("Crear")}
          </button>
        </div>
      </div>
    </div>
  );
}

function FilaEmpresaAdmin({ empresa, uid, superadmin, onCambio, onVer }) {
  const tr = useTr();
  const [ocupado, setOcupado] = useState(false);
  const [mensaje, setMensaje] = useState(null); // { tipo: "ok" | "error", texto }
  const [confirmarEliminar, setConfirmarEliminar] = useState(false);

  const ejecutar = async (tipo) => {
    setOcupado(true); setMensaje(null);
    try {
      const r = await dispararAccionAdmin({ tipo, rut: empresa.rut }, uid);
      setMensaje({ tipo: "ok", texto: r.claveNueva ? `${r.mensaje} ${tr("Clave:")} ${r.claveNueva}` : r.mensaje });
      onCambio();
    } catch (e) {
      setMensaje({ tipo: "error", texto: e.message });
    } finally {
      setOcupado(false);
      setConfirmarEliminar(false);
    }
  };

  const pagada = empresa.estadoPago === "pagada";
  const suspendida = !!empresa.accesoSuspendido;

  return (
    <>
      <tr>
        <td className="sticky">{empresa.razonSocial || tr("(sin nombre)")}</td>
        <td className="mono">{empresa.rut}</td>
        <td className="mono">{empresa.email || "—"}</td>
        <td>
          {superadmin
            ? <><SwitchPago empresa={empresa} uid={uid} onCambio={onCambio} />
              <FechaCobro empresa={empresa} uid={uid} onCambio={onCambio} /></>
            : <><span className={`badge ${pagada ? "b-ok" : "b-bad"}`}>{tr(pagada ? "Al día" : "Pendiente")}</span>
              {empresa.proximoCobro && <div className="mono" style={{ fontSize: 12, color: "var(--muted)" }}>{tr("Próx. cobro")} {empresa.proximoCobro}</div>}</>}
          {empresa.transferenciaEnRevision && (
            <div><span className="badge b-rev">{tr("Comprobante en revisión")}</span></div>
          )}
        </td>
        <td><span className={`badge ${suspendida ? "b-bad" : "b-ok"}`}>{tr(suspendida ? "Pausado" : "Activo")}</span></td>
        <td>
          <div className="admin-acciones">
            <button className="btn btn-mini btn-mini-primary" disabled={ocupado} onClick={() => onVer(empresa.rut)}>
              <Eye size={13} /> {tr("Ver contabilidad")}</button>
            <button className="btn btn-mini" disabled={ocupado} onClick={() => ejecutar("resetear")}>{tr("Resetear clave")}</button>
            <button className="btn btn-mini" disabled={ocupado} title={tr('Vuelve a leer el .xlsx desde "procesados/" en Drive y reescribe la contabilidad de esta empresa')} onClick={() => ejecutar("reprocesar")}>{tr("Reprocesar")}</button>
            {suspendida
              ? <button className="btn btn-mini" disabled={ocupado} onClick={() => ejecutar("reactivar")}>{tr("Reactivar")}</button>
              : <button className="btn btn-mini" disabled={ocupado} onClick={() => ejecutar("pausar")}>{tr("Pausar")}</button>}
            {superadmin && !confirmarEliminar && (
              <button className="btn btn-mini btn-alerta" disabled={ocupado} onClick={() => setConfirmarEliminar(true)}>{tr("Eliminar")}</button>
            )}
            {superadmin && confirmarEliminar && (
              <>
                <button className="btn btn-mini btn-alerta" disabled={ocupado} onClick={() => ejecutar("eliminar")}>{tr("¿Seguro? Confirmar")}</button>
                <button className="btn btn-mini" disabled={ocupado} onClick={() => setConfirmarEliminar(false)}>{tr("Cancelar")}</button>
              </>
            )}
          </div>
        </td>
      </tr>
      {mensaje && (
        <tr>
          {/* .tabla td trae white-space:nowrap (para que montos/etiquetas no se
             corten) — un mensaje largo (ej. muchos avisos de un reproceso) sin
             este override estira la celda y rompe el layout de toda la tabla,
             en vez de simplemente pasar a la línea siguiente. */}
          <td colSpan={6} style={{ background: mensaje.tipo === "ok" ? "var(--ok-bg)" : "var(--bad-bg)", whiteSpace: "normal" }}>
            <div className={mensaje.tipo === "ok" ? "ok" : "err"} style={{ margin: "6px 0", alignItems: "flex-start" }}>
              {mensaje.tipo === "ok" ? <Check size={14} /> : <AlertTriangle size={14} />} {mensaje.texto}
            </div>
          </td>
        </tr>
      )}
    </>
  );
}

function AdminPanel({ uid, superadmin, onSalir, onVer, errorVer }) {
  const tr = useTr();
  const { language, toggleLanguage } = useLanguage();
  const [empresas, setEmpresas] = useState(null); // null = cargando
  const [error, setError] = useState("");
  const [busqueda, setBusqueda] = useState("");
  const [mostrarCrear, setMostrarCrear] = useState(false);
  // Cuentas de contador: solo el superadmin las ve — ni siquiera se pide la
  // lista si no lo es (firestore.rules la rechazaría igual, esto solo evita
  // el viaje de red de más).
  const [contadores, setContadores] = useState(null);
  const [errorContadores, setErrorContadores] = useState("");
  const [mostrarCrearContador, setMostrarCrearContador] = useState(false);

  const cargarContadores = async () => {
    if (!superadmin) return;
    setErrorContadores("");
    try {
      const snap = await getDocs(collection(db, "cuentasAdmin"));
      const lista = snap.docs.map((d) => ({ ...d.data(), uid: d.id }));
      lista.sort((a, b) => (a.email || "").localeCompare(b.email || "", "es"));
      setContadores(lista);
    } catch (e) {
      setErrorContadores(e.message || tr("No se pudo cargar la lista de cuentas de contador."));
    }
  };
  useEffect(() => { cargarContadores(); }, [superadmin]);

  const cargar = async () => {
    setError("");
    try {
      const snap = await getDocs(collection(db, "empresas"));
      const lista = snap.docs.map((d) => ({ ...d.data(), rut: d.id }));
      lista.sort((a, b) => (a.razonSocial || "").localeCompare(b.razonSocial || "", "es"));
      setEmpresas(lista);
    } catch (e) {
      setError(e.message || tr("No se pudo cargar la lista de empresas."));
    }
  };

  useEffect(() => { cargar(); }, []);

  const filtradas = useMemo(() => {
    if (!empresas) return [];
    const q = busqueda.trim().toLowerCase();
    if (!q) return empresas;
    return empresas.filter((e) =>
      (e.razonSocial || "").toLowerCase().includes(q) ||
      (e.rut || "").toLowerCase().includes(q) ||
      (e.email || "").toLowerCase().includes(q)
    );
  }, [empresas, busqueda]);

  return (
    <div className="admin-shell">
      <header className="top">
        <Marca size={32} sinTagline />
        <div className="top-emp">
          <div className="top-rs">
            {tr("Administración de cuentas")}
            <button type="button" className="top-lang" onClick={toggleLanguage} aria-label={tr("Idioma")} title={tr("Idioma")}>
              <span className={language === "en" ? "on" : ""}>EN</span>/<span className={language === "es" ? "on" : ""}>ES</span>
            </button>
          </div>
          <div className="top-meta mono">{tr(superadmin ? "Administrador principal" : "Contador")}</div>
        </div>
        <button className="btn" style={{ marginLeft: "auto" }} onClick={onSalir}><LogOut size={16} /> {tr("Cerrar sesión")}</button>
      </header>

      <div className="contenido">
        <div className="admin-toolbar">
          <input
            className="inp"
            placeholder={tr("Buscar por nombre, rut o correo…")}
            value={busqueda}
            onChange={(e) => setBusqueda(e.target.value)}
          />
          <button className="btn btn-primary" style={{ marginTop: 0 }} onClick={() => setMostrarCrear(true)}>
            <UserPlus size={16} /> {tr("Crear empresa")}
          </button>
        </div>

        {(error || errorVer) && <div className="err"><AlertTriangle size={14} /> {error || errorVer}</div>}

        <div className="card">
          {empresas === null ? (
            <div className="card-pad sub">{tr("Cargando empresas…")}</div>
          ) : (
            <div className="tabla-wrap">
              <table className="tabla">
                <thead>
                  <tr>
                    <th className="sticky">{tr("Empresa")}</th><th>{tr("Rut")}</th><th>{tr("Correo")}</th>
                    <th>{tr("Pago")}</th><th>{tr("Acceso")}</th><th>{tr("Acciones")}</th>
                  </tr>
                </thead>
                <tbody>
                  {filtradas.map((e) => (
                    <FilaEmpresaAdmin key={e.rut} empresa={e} uid={uid} superadmin={superadmin} onCambio={cargar} onVer={onVer} />
                  ))}
                  {filtradas.length === 0 && (
                    <tr><td colSpan={6} className="card-pad sub">{tr("Sin resultados.")}</td></tr>
                  )}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </div>

      {mostrarCrear && (
        <ModalCrearEmpresa
          uid={uid}
          onCerrar={() => setMostrarCrear(false)}
          onCreada={() => { setMostrarCrear(false); cargar(); }}
        />
      )}

      {superadmin && (
        <div className="contenido" style={{ paddingTop: 0 }}>
          <div className="admin-toolbar">
            <div>
              <div className="top-rs" style={{ fontSize: 16 }}>{tr("Cuentas de contador")}</div>
              <div className="sub" style={{ margin: "2px 0 0" }}>{tr("Ven todas las empresas, no pueden eliminar cuentas de clientes ni cambiar el estado de pago.")}</div>
            </div>
            <button className="btn btn-primary" style={{ marginTop: 0, marginLeft: "auto" }} onClick={() => setMostrarCrearContador(true)}>
              <UserPlus size={16} /> {tr("Crear cuenta de contador")}
            </button>
          </div>

          {errorContadores && <div className="err"><AlertTriangle size={14} /> {errorContadores}</div>}

          <div className="card">
            {contadores === null ? (
              <div className="card-pad sub">{tr("Cargando…")}</div>
            ) : (
              <div className="tabla-wrap">
                <table className="tabla">
                  <thead><tr><th className="sticky">{tr("Correo")}</th><th>{tr("Creada")}</th><th>{tr("Acciones")}</th></tr></thead>
                  <tbody>
                    {contadores.map((c) => (
                      <FilaContadorAdmin key={c.uid} contador={c} uid={uid} onCambio={cargarContadores} />
                    ))}
                    {contadores.length === 0 && (
                      <tr><td colSpan={3} className="card-pad sub">{tr("Todavía no hay ninguna cuenta de contador.")}</td></tr>
                    )}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </div>
      )}

      {mostrarCrearContador && (
        <ModalCrearContador
          uid={uid}
          onCerrar={() => setMostrarCrearContador(false)}
          onCreada={() => { setMostrarCrearContador(false); cargarContadores(); }}
        />
      )}
    </div>
  );
}

function FilaContadorAdmin({ contador, uid, onCambio }) {
  const tr = useTr();
  const [ocupado, setOcupado] = useState(false);
  const [mensaje, setMensaje] = useState(null); // { tipo: "ok" | "error", texto }
  const [confirmarEliminar, setConfirmarEliminar] = useState(false);

  const ejecutar = async (tipo) => {
    setOcupado(true); setMensaje(null);
    try {
      const r = await dispararAccionAdmin({ tipo, uid: contador.uid }, uid);
      setMensaje({ tipo: "ok", texto: r.claveNueva ? `${r.mensaje} ${tr("Clave:")} ${r.claveNueva}` : r.mensaje });
      if (tipo === "eliminarContador") onCambio(); else onCambio();
    } catch (e) {
      setMensaje({ tipo: "error", texto: e.message });
    } finally {
      setOcupado(false);
      setConfirmarEliminar(false);
    }
  };

  const creada = contador.creadoEn?.toDate ? contador.creadoEn.toDate().toLocaleDateString("es-CL") : "—";

  return (
    <>
      <tr>
        <td className="sticky mono">{contador.email}</td>
        <td className="mono">{creada}</td>
        <td>
          <div className="admin-acciones">
            <button className="btn btn-mini" disabled={ocupado} onClick={() => ejecutar("resetearContador")}>{tr("Resetear clave")}</button>
            {!confirmarEliminar
              ? <button className="btn btn-mini btn-alerta" disabled={ocupado} onClick={() => setConfirmarEliminar(true)}>{tr("Eliminar")}</button>
              : (<>
                <button className="btn btn-mini btn-alerta" disabled={ocupado} onClick={() => ejecutar("eliminarContador")}>{tr("¿Seguro? Confirmar")}</button>
                <button className="btn btn-mini" disabled={ocupado} onClick={() => setConfirmarEliminar(false)}>{tr("Cancelar")}</button>
              </>)}
          </div>
        </td>
      </tr>
      {mensaje && (
        <tr>
          <td colSpan={3} style={{ background: mensaje.tipo === "ok" ? "var(--ok-bg)" : "var(--bad-bg)" }}>
            <div className={mensaje.tipo === "ok" ? "ok" : "err"} style={{ margin: "6px 0" }}>
              {mensaje.tipo === "ok" ? <Check size={14} /> : <AlertTriangle size={14} />} {mensaje.texto}
            </div>
          </td>
        </tr>
      )}
    </>
  );
}

function ModalCrearContador({ uid, onCerrar, onCreada }) {
  const tr = useTr();
  const [email, setEmail] = useState("");
  const [estado, setEstado] = useState("editando"); // editando | enviando | hecho
  const [error, setError] = useState("");
  const [resultado, setResultado] = useState(null);

  const crear = async () => {
    if (!email.trim()) { setError(tr("Escribe el correo de la cuenta nueva.")); return; }
    setEstado("enviando"); setError("");
    try {
      const r = await dispararAccionAdmin({ tipo: "crearContador", email }, uid);
      setResultado(r);
      setEstado("hecho");
    } catch (e) {
      setError(e.message); setEstado("editando");
    }
  };

  return (
    <div className="modal-bg" onClick={estado !== "enviando" ? onCerrar : undefined}>
      <div className="modal" onClick={(e) => e.stopPropagation()} role="dialog" aria-label={tr("Crear cuenta de contador")}>
        <button className="modal-x" onClick={onCerrar} aria-label={tr("Cerrar")}><X size={18} /></button>
        <Eyebrow>{tr("Administración")}</Eyebrow>
        <h2 className="h-display modal-t">{tr("Crear cuenta de contador")}</h2>
        {estado === "hecho" ? (<>
          <div className="ok" style={{ marginTop: 10 }}><Check size={14} /> {resultado.mensaje}</div>
          {resultado.claveNueva && (
            <p className="mono" style={{ marginTop: 10 }}>{tr("Clave temporal:")} <b>{resultado.claveNueva}</b></p>
          )}
          <div className="modal-pie" style={{ marginTop: 20 }}>
            <button className="btn btn-primary" style={{ marginLeft: "auto" }} onClick={onCerrar}>{tr("Cerrar")}</button>
          </div>
        </>) : (<>
          <p className="modal-sub">{tr("Ve todas las empresas del panel, pero no puede eliminar cuentas de clientes ni cambiar el estado de pago — eso queda solo para el administrador principal.")}</p>
          <label className="lbl" htmlFor="email-contador">{tr("Correo")}</label>
          <input id="email-contador" className="inp mono" type="email" value={email}
            onChange={(e) => setEmail(e.target.value)} disabled={estado === "enviando"} />
          {error && <div className="err"><AlertTriangle size={14} /> {error}</div>}
          <div className="modal-pie" style={{ marginTop: 20 }}>
            <button className="btn btn-primary" style={{ marginLeft: "auto" }} onClick={crear} disabled={estado === "enviando"}>
              {estado === "enviando" ? tr("Creando…") : tr("Crear")}
            </button>
          </div>
        </>)}
      </div>
    </div>
  );
}

/** Lee la ficha de una empresa y el eje de meses. Lo usan tanto el login de un
 *  cliente (su propio rut) como el administrador que abre la empresa de otro. */
// Todo campo que RES_MAP (scripts/lib/importador-core.mjs) pueda producir
// algún día — tiene que estar acá también. Cuando se agrega un campo nuevo a
// RES_MAP, cualquier empresa de Firestore que no se haya reprocesado todavía
// contra ese campo nuevo simplemente no lo trae en su `res` — y serieMensual()
// lee esos campos por índice directo (`r.campo[i]`), así que un campo
// faltante no da "undefined", tira abajo TODO el portal con un TypeError al
// iniciar sesión. Pasó de verdad: al agregar la sección "NO OPERACIONALES",
// 11 de 16 empresas (incluida la cuenta demo) quedaron así hasta que se
// corrigió acá. `normalizarRes` es la red de seguridad genérica — cualquier
// campo que falte se rellena con ceros, nunca más un campo nuevo rompe el
// portal mientras no se haya reprocesado cada empresa.
const CAMPOS_RES = [
  "ingresos", "otrosIngresos", "costoVentas", "remuneraciones", "arriendos",
  "serviciosBasicos", "marketing", "honorarios", "otrosGastos",
  "ingresosNoOperacionales", "depreciacion", "amortizacion", "multasIntereses",
  "gastosFinancieros", "impuestos", "otrasGananciasPerdidas", "gastosNoOperacionales", "capex",
];
function normalizarRes(res, largo) {
  const out = { ...res };
  CAMPOS_RES.forEach((campo) => {
    if (!Array.isArray(out[campo])) out[campo] = new Array(largo).fill(0);
  });
  return out;
}

async function leerEmpresaYMeses(rut) {
  const [eSnap, mSnap] = await Promise.all([
    getDoc(doc(db, "empresas", rut)),
    getDoc(doc(db, "meta", "config")),
  ]);
  if (!eSnap.exists()) throw new Error(`${translate("No encontramos la ficha de la empresa", getLang())} ${rut}.`);
  const meses = mSnap.exists() ? (mSnap.data().meses || []) : [];
  const data = eSnap.data();
  const empresa = { ...data, rut, res: normalizarRes(data.res || {}, meses.length) };
  return { empresa, meses };
}

/* ————— Deluquito (chat con IA) —————
 * Burbuja flotante, visible en cualquier pestaña — funciona igual para un
 * cliente (su propia empresa) que para un admin viendo la contabilidad de
 * otra (ambos ya comparten `empresa` como prop). El cliente solo escribe su
 * pregunta en conversacionesDeluquito/{id} (rol:"usuario") y escucha esa
 * misma colección — la respuesta (rol:"deluquito") la escribe
 * responderDeluquito (Cloud Function) del lado del servidor; acá nunca se
 * llama a ninguna IA directamente. */
function DeluquitoChat({ empresa, uid }) {
  const tr = useTr();
  const { language } = useLanguage();
  const [abierto, setAbierto] = useState(false);
  const [mensajes, setMensajes] = useState([]);
  const [texto, setTexto] = useState("");
  const [enviando, setEnviando] = useState(false);
  // Preguntas que le quedan a ESTE usuario hoy (hora Chile) — arranca en el
  // tope completo por defecto, mientras el listener todavía no trae nada.
  // Ojo: el tope real que aplica responderDeluquito es por EMPRESA, no por
  // uid (lo comparte el cliente con un admin que esté viendo la misma
  // empresa el mismo día) — este contador solo cuenta las preguntas de esta
  // sesión de usuario, así que en el caso normal (nadie más pregunta por
  // esta empresa hoy) es exacto; si un admin también preguntó, puede
  // mostrar más de lo que en verdad queda hasta que este usuario intente y
  // Deluquito le aclare el tope real.
  const [restantesHoy, setRestantesHoy] = useState(DELUQUITO_LIMITE_DIARIO);
  const finRef = useRef(null);
  const rut = empresa?.rut;
  // Momento en que arrancó ESTA sesión — <DeluquitoChat> se desmonta al
  // cerrar sesión (la rama de render pasa a <Login>) y vuelve a montarse
  // recién al volver a entrar, así que este useState(() => …) se recalcula
  // solo, una vez por sesión real. El historial sigue viviendo en Firestore
  // completo (el límite diario y una futura revisión del admin lo
  // necesitan), pero la burbuja nunca vuelve a mostrar lo que se preguntó
  // en una sesión anterior — "cierra sesión, el chat empieza de 0".
  const [sesionDesde] = useState(() => Date.now());

  useEffect(() => {
    if (!rut || !uid) { setMensajes([]); return; }
    const q = query(collection(db, "conversacionesDeluquito"),
      where("rut", "==", rut), where("uid", "==", uid),
      orderBy("creadoEn", "desc"), limit(100));
    return onSnapshot(q, (snap) => {
      const todos = snap.docs.map((d) => ({ id: d.id, ...d.data() })).reverse();
      // Un mensaje recién enviado llega primero con creadoEn en null (el
      // serverTimestamp() todavía no resuelve) — nunca filtrarlo por eso,
      // o el propio mensaje del usuario desaparecería un instante.
      setMensajes(todos.filter((m) => !m.creadoEn || m.creadoEn.toMillis() >= sesionDesde));

      // El contador de "preguntas restantes hoy" mira TODO lo de hoy (los
      // 100 mensajes que ya trae este mismo listener alcanzan de sobra: el
      // tope es 15 al día), no solo lo de esta sesión — si el cliente cerró
      // el chat y lo volvió a abrir más tarde el mismo día, lo ya preguntado
      // sigue contando. Un mensaje pendiente (creadoEn null) cuenta como de
      // hoy: se está mandando ahora mismo.
      const inicioHoy = inicioHoyChile().getTime();
      const preguntasHoy = todos.filter((m) =>
        m.rol === "usuario" && (!m.creadoEn || m.creadoEn.toMillis() >= inicioHoy)
      ).length;
      setRestantesHoy(Math.max(0, DELUQUITO_LIMITE_DIARIO - preguntasHoy));
    }, (error) => {
      // Antes esto quedaba como un "Uncaught Error" genérico en consola, sin
      // código ni mensaje real — imposible de diagnosticar a distancia.
      console.error("Deluquito onSnapshot error:", error.code, error.message);
    });
  }, [rut, uid, sesionDesde]);

  useEffect(() => {
    if (abierto) finRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [mensajes, abierto]);

  const enviar = async () => {
    const t = texto.trim();
    if (!t || enviando || !rut || !uid || empresa.estadoPago === "pendiente") return;
    setEnviando(true); setTexto("");
    try {
      await addDoc(collection(db, "conversacionesDeluquito"), {
        rut, uid, rol: "usuario", texto: t, creadoEn: serverTimestamp(),
      });
    } catch (e) {
      console.error("Deluquito enviar() error:", e.code, e.message);
      setTexto(t); // si falló el envío, no perder lo que había escrito
    } finally {
      setEnviando(false);
    }
  };

  if (!rut || !uid) return null;

  // Cuenta con el pago pendiente: nada de conversación nueva — ni cara feliz
  // ni saludo normal. "Apagado" mientras el botón está cerrado, y "enojado"
  // justo al abrirlo (el cliente igual le hizo click sabiendo que no puede
  // conversar todavía). Esta condición pisa TODO lo demás — el resto del
  // componente (saludo animado, límite diario, envío) sigue exactamente
  // igual para una empresa al día.
  const noPagado = empresa.estadoPago === "pendiente";

  // Esperando respuesta = el último mensaje del hilo es del propio usuario y
  // Deluquito todavía no contestó — no hace falta guardar un estado aparte.
  // Sin cara de enojo por un error de Deluquito: eso no es culpa del
  // cliente, así que un error se ve igual que el estado neutral (idle).
  const esperando = mensajes.length > 0 && mensajes[mensajes.length - 1].rol === "usuario";
  const caraBurbuja = noPagado
    ? (abierto ? deluquitoEnojado : deluquitoApagado)
    : (esperando ? deluquitoIdle : abierto ? deluquitoFeliz : deluquitoIdle);

  return (
    <>
      <button className="deluquito-fab" onClick={() => setAbierto((v) => !v)}
        aria-label={tr(abierto ? "Cerrar chat con Deluquito" : "Abrir chat con Deluquito")}>
        <img src={caraBurbuja} alt="" />
      </button>

      {abierto && (
        <div className="deluquito-panel" role="dialog" aria-label={tr("Chat con Deluquito")}>
          <div className="deluquito-cab">
            <img src={noPagado ? deluquitoEnojado : deluquitoIdle} alt="" />
            <div className="deluquito-cab-t">
              <b>Deluquito</b>
              <span>{tr(noPagado ? "Contabilidad en pausa" : "Pregúntame sobre tu contabilidad")}</span>
              {!noPagado && (
                <small className="deluquito-restantes">
                  {language === "en"
                    ? `${restantesHoy} of ${DELUQUITO_LIMITE_DIARIO} questions today`
                    : `${restantesHoy} de ${DELUQUITO_LIMITE_DIARIO} preguntas hoy`}
                </small>
              )}
            </div>
            <button className="deluquito-x" onClick={() => setAbierto(false)} aria-label={tr("Cerrar")}><X size={16} /></button>
          </div>

          {noPagado ? (
            <div className="deluquito-pausado">
              <img src={deluquitoEnojado} alt="" />
              <p>{tr("Tu contabilidad está en pausa por pago, favor regulariza antes de poder seguir conversando.")}</p>
            </div>
          ) : (<>
            <div className="deluquito-msgs">
              {mensajes.length === 0 && (
                <div className="deluquito-saludo">
                  <video src={deluquitoDespiertoVideo} poster={deluquitoDespierto}
                    autoPlay loop muted playsInline aria-hidden="true" />
                  <p>{language === "en"
                    ? <>Hi, I'm Deluquito. I can answer up to {DELUQUITO_LIMITE_DIARIO} questions a day about <b>{empresa.razonSocial}</b>'s accounting and about finance in general. What would you like to know?</>
                    : <>Hola, soy Deluquito. Puedo responderte {DELUQUITO_LIMITE_DIARIO} preguntas diarias sobre la
                    contabilidad de <b>{empresa.razonSocial}</b> y sobre finanzas en general. ¿Qué quieres saber?</>}</p>
                </div>
              )}
              {mensajes.map((m) => (
                <div key={m.id} className={`deluquito-burbuja ${m.rol === "usuario" ? "yo" : "el"}`}>{m.texto}</div>
              ))}
              {esperando && (
                <div className="deluquito-burbuja el pensando">
                  <img src={deluquitoIdle} alt="" /><span className="deluquito-puntos"><i /><i /><i /></span>
                </div>
              )}
              <div ref={finRef} />
            </div>

            <div className="deluquito-input">
              <input className="inp" value={texto} onChange={(e) => setTexto(e.target.value)}
                onKeyDown={(e) => e.key === "Enter" && !e.shiftKey && enviar()}
                placeholder={tr("Escribe tu pregunta…")} disabled={enviando} maxLength={1900} />
              <button className="btn btn-primary" onClick={enviar} disabled={enviando || !texto.trim()}
                aria-label={tr("Enviar")}><Send size={15} /></button>
            </div>
          </>)}
        </div>
      )}
    </>
  );
}

/* ————— App ————— */
export default function PortalDelucco() {
  const tr = useTr();
  const { language, toggleLanguage } = useLanguage();
  // undefined = todavía no se sabe si hay sesión; null = confirmado que no hay.
  const [authUser, setAuthUser] = useState(undefined);
  // null = no es cuenta de administración; { superadmin } si sí.
  const [admin, setAdmin] = useState(null);
  const [empresa, setEmpresa] = useState(null);
  const [claveOk, setClaveOk] = useState(false);
  const [meses, setMesesState] = useState([]);
  const [cargando, setCargando] = useState(false);
  const [errorCarga, setErrorCarga] = useState("");
  const [tab, setTab] = useState("inicio");
  const [menuAbierto, setMenuAbierto] = useState(false);
  // Solo se usa en celular: ahí los filtros se pliegan en una barra resumen.
  const [filtrosAbiertos, setFiltrosAbiertos] = useState(false);
  const [anio, setAnio] = useState("todos");
  const [mesesSel, setMesesSel] = useState([]);
  const [contacto, setContacto] = useState(false);
  const [gestion, setGestion] = useState(null); // "alta" | "baja" | null
  const [pago, setPago] = useState(false);

  // Se dispara al iniciar sesión, al recargar la página con una sesión ya
  // activa, y al cerrar sesión. Es el único lugar donde se leen empresas/{rut}
  // y meta/config — el resto del árbol solo recibe `empresa` como prop.
  useEffect(() => (
    onAuthStateChanged(auth, async (user) => {
      setAuthUser(user);
      if (!user) { setEmpresa(null); setClaveOk(false); setAdmin(null); return; }
      setCargando(true); setErrorCarga(""); setAdmin(null);
      try {
        // Fuerza a refrescar el token para que un custom claim (ej. el rut,
        // usado por storage.rules, o admin/superadmin acá abajo) recién
        // asignado quede disponible sin pedirle a nadie que cierre y vuelva
        // a abrir sesión.
        await user.getIdToken(true);

        // Cuenta de administración (panel de gestión de clientes, no un
        // cliente): no está ligada a ningún rut — usuarios/{uid} ni siquiera
        // existe para ella — así que se resuelve aparte y nunca intenta
        // cargar una empresa.
        const { claims } = await user.getIdTokenResult();
        if (claims.admin) {
          setAdmin({ superadmin: !!claims.superadmin });
          return;
        }

        const uSnap = await getDoc(doc(db, "usuarios", user.uid));
        if (!uSnap.exists()) throw new Error(`${translate("Esta cuenta no está vinculada a ninguna empresa. Escríbenos a ", getLang())}${DELUCCO.email}.`);
        const { rut } = uSnap.data();
        let cargada;
        try { cargada = await leerEmpresaYMeses(rut); }
        catch { throw new Error(`${translate("No encontramos la ficha de tu empresa. Escríbenos a ", getLang())}${DELUCCO.email}.`); }
        const { empresa: e, meses: mesesCargados } = cargada;
        sincronizarMeses(mesesCargados);
        setMesesState(mesesCargados);
        setEmpresa(e);
        setClaveOk(!e.debeCambiarClave);
        setAnio(ultimoAnioConDatos(e, mesesCargados));
        setMesesSel([]);
      } catch (e) {
        setErrorCarga(e.message || translate("No se pudo cargar tu empresa. Intenta de nuevo.", getLang()));
        await signOut(auth);
      } finally {
        setCargando(false);
      }
    })
  ), []);

  // Administrador mirando la contabilidad de una empresa: misma vista que ve
  // el cliente, pero de solo lectura — las reglas de Firestore ya impiden que
  // escriba en nombre de esa empresa, acá además no se abre ningún formulario.
  const abrirEmpresa = async (rut) => {
    setCargando(true); setErrorCarga("");
    try {
      const { empresa: e, meses: mesesCargados } = await leerEmpresaYMeses(rut);
      sincronizarMeses(mesesCargados);
      setMesesState(mesesCargados);
      setEmpresa(e);
      setClaveOk(true);
      setAnio(ultimoAnioConDatos(e, mesesCargados));
      setMesesSel([]); setTab("inicio"); setMenuAbierto(false);
    } catch (e) {
      setErrorCarga(e.message || "No se pudo abrir la empresa.");
    } finally {
      setCargando(false);
    }
  };
  const refrescarEmpresa = async () => {
    const { empresa: e } = await leerEmpresaYMeses(empresa.rut);
    setEmpresa(e);
  };
  const volverAlPanel = () => { setEmpresa(null); setTab("inicio"); setMesesSel([]); setMenuAbierto(false); };
  const abrirContacto = () => { if (!admin) setContacto(true); };
  const abrirGestion = (modo) => { if (!admin) setGestion(modo); };
  const abrirPago = () => { if (!admin) setPago(true); };

  const serieFull = useMemo(() => (empresa ? serieMensual(empresa) : []), [empresa]);
  const balFull = useMemo(() => (empresa ? serieBalance(empresa) : null), [empresa]);
  const anios = useMemo(() => [...new Set(meses.map((m) => m.split("-")[0]))].sort().reverse(), [meses]);

  const porAnio = (arr) => (!arr ? null : anio === "todos" ? arr : arr.filter((x) => x.anio === anio));
  const porMes = (arr) => (!arr ? null : mesesSel.length === 0 ? arr : arr.filter((x) => mesesSel.includes(x.mesNum)));
  const serieAnio = porAnio(serieFull) || [];
  const serie = porMes(serieAnio) || [];
  const balAnio = porAnio(balFull);
  const bal = porMes(balAnio);
  const idxs = serie.map((d) => d.idx);

  const periodo = (() => {
    if (!meses.length) return "";
    const a = anio === "todos" ? tr("todos los años") : anio;
    if (!mesesSel.length) return anio === "todos"
      ? `${etiquetaMes(meses[0])} — ${etiquetaMes(meses[meses.length - 1])}`
      : `${tr("Año")} ${anio}`;
    const ms = [...mesesSel].sort((x, y) => x - y).map((m) => (language === "en" ? MESES_EN : MESES_C)[m - 1]).join(", ");
    return `${ms} · ${a}`;
  })();

  if (authUser === undefined || cargando) return (<><Estilos /><Cargando /></>);
  if (authUser && admin && !empresa) return (
    <><Estilos />
      <AdminPanel uid={authUser.uid} superadmin={admin.superadmin} onSalir={() => signOut(auth)}
        onVer={abrirEmpresa} errorVer={errorCarga} />
    </>
  );
  if (!authUser || !empresa) return (<><Estilos /><Login error={errorCarga} /></>);
  if (!claveOk) return (<><Estilos /><CambioClave empresa={empresa} onListo={() => setClaveOk(true)} /></>);

  const pagada = empresa.estadoPago === "pagada";
  const tabs = [
    { id: "inicio", n: tr("Inicio"), ic: <Home size={17} /> },
    { id: "resultados", n: tr("Resultados"), ic: <IcoResultados size={17} /> },
    { id: "balance", n: tr("Balance"), ic: <Scale size={17} /> },
    { id: "impuestos", n: tr("Impuestos"), ic: <Landmark size={17} /> },
    { id: "iva", n: tr("IVA"), ic: <Percent size={17} /> },
    { id: "trabajadores", n: tr("Trabajadores"), ic: <Users size={17} /> },
    { id: "indicadores", n: tr("Indicadores"), ic: <Gauge size={17} /> },
    { id: "suscripcion", n: tr("Suscripción"), ic: <CreditCard size={17} /> },
    ...(empresa.rut === RUT_DEMO_VENTAS
      ? [{ id: "crearClientes", n: tr("Crear nuevos clientes"), ic: <UserPlus size={17} /> }]
      : []),
  ];
  const conFiltros = tab !== "suscripcion" && tab !== "crearClientes";
  const toggleMes = (m) => setMesesSel((s) => (s.includes(m) ? s.filter((x) => x !== m) : [...s, m]));

  return (
    <>
      <Estilos />
      <div className="app">
        <aside className={`rail ${menuAbierto ? "rail-abierto" : ""}`}>
          <div className="rail-cabecera">
            <div className="rail-marca"><Marca size={32} claro sinTagline /></div>
            <button
              className={`rail-toggle ${menuAbierto ? "abierto" : ""}`}
              onClick={() => setMenuAbierto((v) => !v)}
              aria-expanded={menuAbierto}
            >
              {(tabs.find((t) => t.id === tab) || {}).ic}
              <span>{(tabs.find((t) => t.id === tab) || {}).n}</span>
              <ChevronDown size={16} className="chev" />
            </button>
          </div>
          <div className="rail-menu">
            <nav>{tabs.map((t) => (
              <button key={t.id} className={`rail-b ${tab === t.id ? "on" : ""}`} onClick={() => { setTab(t.id); setMenuAbierto(false); }}>
                {t.ic}<span>{t.n}</span>
                {t.id === "balance" && !empresa.bal && <Lock size={13} className="rail-lock" />}
                {t.id === "suscripcion" && !pagada && <i className="punto" />}
              </button>))}</nav>
            <div className="rail-plan">
              <div className="rail-plan-l">{tr("Plan activo")}</div>
              <div className="rail-plan-n">{planLabel(empresa.plan, language)}</div>
              <span className={`badge ${pagada ? "b-ok" : "b-bad"}`}>{tr(pagada ? "Al día" : "Pago pendiente")}</span>
            </div>
            {admin && (
              <button className="rail-b" onClick={volverAlPanel}>
                <ArrowLeft size={17} /><span>{tr("Volver al panel")}</span></button>
            )}
            <button className="rail-b rail-lang" onClick={toggleLanguage} aria-label={tr("Idioma")} title={tr("Idioma")}>
              <Globe size={17} /><span>{language === "es" ? "ES" : "EN"} <span className="rail-lang-alt">· {language === "es" ? "EN" : "ES"}</span></span>
            </button>
            <button className="rail-b rail-salir" onClick={() => { signOut(auth); setTab("inicio"); setMesesSel([]); setMenuAbierto(false); }}>
              <LogOut size={17} /><span>{tr("Salir")}</span></button>
          </div>
        </aside>

        <div className="main">
          <header className="top">
            <div className="top-emp">
              <div className="top-rs">{(tabs.find((t) => t.id === tab) || {}).n}</div>
              <div className="top-meta mono">{empresa.razonSocial} · {empresa.rut}</div>
            </div>
          </header>

          {admin && (
            <div className="aviso-admin"><Eye size={16} />
              <span><b>{tr("Vista de administración, solo lectura.")}</b> {tr("Estás viendo la cuenta de")} {empresa.razonSocial} ({empresa.rut}).</span>
              {admin.superadmin && <SwitchPago empresa={empresa} uid={authUser.uid} onCambio={refrescarEmpresa} />}
              {admin.superadmin && <FechaCobro empresa={empresa} uid={authUser.uid} onCambio={refrescarEmpresa} />}
              <button onClick={volverAlPanel}><ArrowLeft size={14} /> {tr("Volver al panel")}</button></div>
          )}

          {tab === "inicio" && <IndicadoresEconomicos />}

          {conFiltros && (
            <div className={`filtros ${filtrosAbiertos ? "filtros-abiertos" : ""}`}>
              <button className="filtros-resumen" onClick={() => setFiltrosAbiertos((v) => !v)}
                aria-expanded={filtrosAbiertos}>
                <SlidersHorizontal size={15} />
                <span>
                  {anio === "todos" ? tr("Todos los años") : anio} · {mesesSel.length === 0
                    ? tr("Todos los meses")
                    : mesesSel.length <= 3
                      ? [...mesesSel].sort((a, b) => a - b).map((m) => (language === "en" ? MESES_EN : MESES_C)[m - 1]).join(", ")
                      : `${mesesSel.length} ${tr("meses")}`}
                </span>
                <ChevronDown size={16} className="chev" />
              </button>
              <div className="filtros-cuerpo">
              <div className="filtro-fila">
                <span className="filtro-l">{tr("Año")}</span>
                <div className="seg">
                  <button className={anio === "todos" ? "on" : ""} onClick={() => setAnio("todos")}>{tr("Todo")}</button>
                  {anios.map((a) => <button key={a} className={anio === a ? "on" : ""} onClick={() => setAnio(a)}>{a}</button>)}
                </div>
              </div>
              <div className="filtro-fila">
                <span className="filtro-l">{tr("Meses")}</span>
                <div className="seg seg-mes">
                  <button className={mesesSel.length === 0 ? "on" : ""} onClick={() => setMesesSel([])}>{tr("Todo")}</button>
                  {(language === "en" ? MESES_EN : MESES_C).map((m, i) => (
                    <button key={m} className={mesesSel.includes(i + 1) ? "on" : ""} onClick={() => toggleMes(i + 1)}>{m}</button>
                  ))}
                </div>
                {mesesSel.length > 0 && <button className="limpiar" onClick={() => setMesesSel([])}>{tr("Limpiar")}</button>}
              </div>
              </div>
            </div>
          )}

          {!pagada && (
            <div className="aviso-rojo"><AlertTriangle size={16} />
              <span><b>{tr("Contabilidad pausada por pago pendiente.")}</b> {tr("Los datos mostrados son los del último período cerrado.")}</span>
              <button onClick={() => abrirPago()}>{tr("Regularizar")}</button></div>
          )}

          <main className="contenido">
            {tab === "inicio" && (serie.length
              ? <TabInicio empresa={empresa} serie={serie} bal={bal || []} periodo={periodo}
                onPagar={() => abrirPago()} />
              : <Card className="bloqueo"><p>{tr("No hay meses seleccionados. Elige al menos uno arriba.")}</p></Card>)}
            {tab === "resultados" && (serie.length
              ? <TabResultados serie={serie} serieAnio={serieAnio} serieFull={serieFull} empresa={empresa}
                periodo={periodo} idxs={idxs} anio={anio} />
              : <Card className="bloqueo"><p>{tr("No hay meses seleccionados. Elige al menos uno arriba.")}</p></Card>)}
            {tab === "balance" && <TabBalance bal={bal || []} balAnio={balAnio || []} balFull={balFull}
              periodo={periodo} anio={anio} onContacto={() => abrirContacto()} />}
            {tab === "impuestos" && (serie.length
              ? <TabImpuestos empresa={empresa} serie={serie} periodo={periodo} />
              : <Card className="bloqueo"><p>{tr("No hay meses seleccionados. Elige al menos uno arriba.")}</p></Card>)}
            {tab === "iva" && (serie.length
              ? <TabIva empresa={empresa} serie={serie} periodo={periodo} />
              : <Card className="bloqueo"><p>{tr("No hay meses seleccionados. Elige al menos uno arriba.")}</p></Card>)}
            {tab === "trabajadores" && (serie.length
              ? <TabTrabajadores empresa={empresa} serie={serie} periodo={periodo} onGestionar={abrirGestion} />
              : <Card className="bloqueo"><p>{tr("No hay meses seleccionados. Elige al menos uno arriba.")}</p></Card>)}
            {tab === "indicadores" && (serie.length
              ? <TabIndicadores serie={serie} bal={bal && bal.length ? bal : null}
                periodo={periodo} onContacto={() => abrirContacto()} />
              : <Card className="bloqueo"><p>{tr("No hay meses seleccionados. Elige al menos uno arriba.")}</p></Card>)}
            {tab === "suscripcion" && <TabSuscripcion empresa={empresa} onContacto={() => abrirContacto()} onGestionar={abrirGestion} onPagar={() => abrirPago()} />}
            {tab === "crearClientes" && <TabCrearClientes authUser={authUser} />}
          </main>

          <footer className="pie">
            <span>{empresa.razonSocial} · RUT {empresa.rut}</span>
          </footer>
        </div>
      </div>
      {contacto && <ModalContacto empresa={empresa} onCerrar={() => setContacto(false)} />}
      {gestion && <ModalTrabajador empresa={empresa} modo={gestion} onCerrar={() => setGestion(null)} />}
      {pago && <ModalMetodosPago empresa={empresa} onCerrar={() => setPago(false)} />}
      <DeluquitoChat empresa={empresa} uid={authUser?.uid} />
    </>
  );
}

/* ————— Estilos ————— */
function Estilos() {
  return (
    <style>{`
@import url('https://fonts.googleapis.com/css2?family=Plus+Jakarta+Sans:wght@400;500;600;700;800&display=swap');
@import url('https://fonts.googleapis.com/css2?family=Hanken+Grotesk:ital,wght@0,400;0,500;0,600;0,700;0,800;1,400&display=swap');
:root{
  --navy:#1B1C55;--ink:#23245E;--ink2:#33357F;--paper:#F4F5FA;--card:#fff;--line:#E4E7F0;
  --muted:#6B7391;--accent:#3C3D9F;--accent-2:#4E50BC;--accent-soft:#ECEDF8;--peri:#7F8BCB;
  --ok:#16A34A;--ok-bg:#E8F7EE;--ok-line:#BFE6CE;
  --bad:#DC2626;--bad-bg:#FDECEA;--bad-line:#F5C7C2;
  --hist:#8B92AD;--histbg:#F4F5FA;--r:12px;--rs:9px;
  --sombra:0 1px 2px rgba(18,26,61,.04),0 4px 16px rgba(18,26,61,.05);
}
*{box-sizing:border-box}
.app,.login,.modal-bg{font-family:'Plus Jakarta Sans',ui-sans-serif,system-ui,sans-serif;color:var(--ink);-webkit-font-smoothing:antialiased}
.mono{font-variant-numeric:tabular-nums lining-nums;font-feature-settings:"tnum" 1,"lnum" 1;letter-spacing:-.01em}
.h-display{font-family:'Plus Jakarta Sans',sans-serif;font-weight:800;letter-spacing:-.03em;line-height:1.12;margin:0}
button{font-family:inherit;cursor:pointer}
a{color:var(--accent)} a.btn{text-decoration:none}
:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
.pc-ok{color:var(--ok);font-weight:600} .pc-bad{color:var(--bad);font-weight:600} .pc-n{color:#A8AEC4}

/* Login */
.login{position:relative;display:grid;grid-template-columns:1.05fr .95fr;min-height:100vh;min-height:100dvh;background:var(--paper)}
.login-lang{position:absolute;top:18px;right:18px;z-index:1;display:flex;align-items:center;gap:6px;padding:7px 12px;border:1px solid rgba(60,61,159,.25);border-radius:20px;background:#fff;color:var(--ink);font-size:12px;font-weight:700;cursor:pointer}
.login-lang:hover{border-color:var(--accent)}
.login-art{background:var(--navy);color:#C7CCE4;padding:56px 48px;display:flex;flex-direction:column;justify-content:center;gap:14px}
.marca{display:flex;align-items:center;gap:13px}
.iso{flex:none;display:block}
.marca-txt{min-width:0}
.marca-w{font-weight:700;letter-spacing:.19em;line-height:1;color:var(--accent)}
.marca-tl{letter-spacing:.055em;line-height:1;margin-top:.42em;color:var(--peri);font-weight:500;text-transform:uppercase}
.marca-claro .marca-w{color:#fff}
.marca-claro .marca-tl{color:#A9B2DD}
.tagline{font-size:11px;letter-spacing:.2em;text-transform:uppercase;color:#7C84AE;font-weight:600}
.cinta-deco{display:flex;align-items:flex-end;gap:3px;height:130px;margin:26px 0 8px}
.cinta-deco span{flex:1;background:linear-gradient(180deg,var(--peri),var(--accent));opacity:.85;border-radius:2px 2px 0 0}
.login-copy{font-size:15px;line-height:1.65;color:#9AA2C4;max-width:34ch;margin:0}
.login-form{padding:56px 48px;display:flex;flex-direction:column;justify-content:center;max-width:540px}
.login-form .h-display{font-size:30px}
.sub{color:var(--muted);font-size:14px;margin:10px 0 22px;line-height:1.6}
.lbl{font-size:11px;letter-spacing:.09em;text-transform:uppercase;color:var(--muted);margin:14px 0 6px;display:block;font-weight:700}
.inp{width:100%;padding:12px 14px;border:1px solid var(--line);background:#fff;border-radius:var(--rs);font-size:14px;color:var(--ink);font-family:inherit;font-weight:500}
.inp:focus{border-color:var(--accent);outline:none;box-shadow:0 0 0 3px rgba(60,61,159,.14)}
.ta{resize:vertical;line-height:1.55}
.err{margin-top:14px;color:var(--bad);font-size:13px;display:flex;gap:7px;align-items:center;font-weight:600}
/* Aviso flotante: además del mensaje inline (arriba del todo del formulario),
   este queda fijo en la pantalla — se ve sin importar dónde esté el scroll
   del vendedor cuando el pago falla. */
.toast-flot{position:fixed;left:50%;bottom:22px;transform:translateX(-50%);z-index:500;
  display:flex;align-items:flex-start;gap:9px;padding:13px 18px;border-radius:12px;
  font-size:13.5px;font-weight:600;line-height:1.4;max-width:min(92vw,460px);
  box-shadow:0 10px 30px rgba(20,22,60,.22);border:1px solid transparent;animation:toast-in .18s ease-out}
.toast-flot svg{flex:0 0 auto;margin-top:1px}
.toast-err{background:var(--bad-bg);border-color:var(--bad-line);color:var(--bad)}
.toast-ok{background:var(--ok-bg);border-color:var(--ok-line);color:var(--ok)}
@keyframes toast-in{from{opacity:0;transform:translate(-50%,10px)}to{opacity:1;transform:translate(-50%,0)}}
@media (max-width:640px){.toast-flot{bottom:14px;left:16px;right:16px;transform:none;max-width:none}
  @keyframes toast-in{from{opacity:0;transform:translateY(10px)}to{opacity:1;transform:translateY(0)}}}
.btn{display:inline-flex;align-items:center;justify-content:center;gap:8px;border:1px solid transparent;border-radius:var(--rs);padding:12px 20px;font-size:13.5px;font-weight:700;transition:.15s}
.btn-primary{background:var(--accent);color:#fff;margin-top:20px}
.btn-primary:hover{background:var(--accent-2)}
.btn-off{opacity:.4;cursor:not-allowed}
.btn-ghost{background:#fff;color:var(--accent);border-color:var(--accent);margin-top:16px;width:100%}
.btn-ghost:hover{background:var(--accent-soft)}
.btn-alerta{background:var(--bad);color:#fff;margin-left:auto;white-space:nowrap}
.btn-lg{padding:14px 24px;font-size:14px}
.login-ayuda{margin-top:20px;font-size:12.5px;color:var(--muted);line-height:1.65}
.demo{margin-top:26px;border-top:1px solid var(--line);padding-top:14px;font-size:12px;color:var(--muted)}
.demo-t{font-size:10.5px;letter-spacing:.11em;text-transform:uppercase;font-weight:700;margin-bottom:7px}
.demo-r{line-height:1.8}
.reglas{list-style:none;padding:0;margin:16px 0 0;font-size:12.5px;color:var(--muted)}
.reglas li{display:flex;gap:7px;align-items:center;padding:3px 0;opacity:.5}
.reglas li.ok{opacity:1;color:var(--ok);font-weight:600}

/* Shell */
.app{display:grid;grid-template-columns:238px 1fr;min-height:100vh;min-height:100dvh;background:var(--paper)}
.rail{background:var(--navy);color:#8F97BC;display:flex;flex-direction:column;padding:22px 16px;position:sticky;top:0;height:100vh;height:100dvh}
.rail-cabecera{display:contents}
.rail-menu{display:contents}
.rail-marca{display:flex;align-items:center;gap:11px;font-weight:800;font-size:19px;color:#fff;letter-spacing:-.02em;padding:2px 6px 26px}
.rail-toggle{display:none}
.rail nav{display:flex;flex-direction:column;gap:4px}
.rail-b{display:flex;align-items:center;gap:12px;background:transparent;border:0;color:#8F97BC;padding:11px 13px;border-radius:var(--rs);font-size:14px;font-weight:600;text-align:left;width:100%;transition:.14s}
.rail-b:hover{background:rgba(255,255,255,.07);color:#fff}
.rail-b.on{background:var(--accent);color:#fff}
.rail-plan{margin-top:auto;background:rgba(255,255,255,.06);border:1px solid rgba(255,255,255,.09);border-radius:var(--r);padding:13px 14px;margin-bottom:8px}
.rail-plan-l{font-size:9.5px;letter-spacing:.13em;text-transform:uppercase;color:var(--ok);font-weight:800}
.rail-plan-n{color:#fff;font-weight:700;font-size:13.5px;margin:5px 0 8px;text-transform:capitalize;letter-spacing:-.01em}
.rail-lock{margin-left:auto;opacity:.75}
.rail-lang{border-top:1px solid rgba(255,255,255,.09);margin-top:4px;padding-top:15px}
.rail-lang-alt{opacity:.55;font-weight:500}
.punto{width:7px;height:7px;border-radius:50%;background:#FF6B5E;margin-left:auto}
.main{display:flex;flex-direction:column;min-width:0}
.top{display:flex;align-items:center;gap:20px;padding:18px 28px;background:#fff;border-bottom:1px solid var(--line);flex-wrap:wrap}
.top-rs{font-weight:800;font-size:19px;letter-spacing:-.025em}
.top-lang{margin-left:10px;padding:2px 8px;border:1px solid var(--line);border-radius:20px;background:none;font-size:11px;font-weight:700;letter-spacing:.02em;color:var(--muted);cursor:pointer;vertical-align:middle}
.top-lang span.on{color:var(--accent)}
.top-lang:hover{border-color:var(--accent)}
.top-meta{font-size:12px;color:var(--muted);margin-top:4px;display:flex;align-items:center;gap:9px;flex-wrap:wrap;font-weight:500}
.badge{font-size:10px;letter-spacing:.07em;text-transform:uppercase;font-weight:800;padding:3px 9px;border-radius:99px}
.b-ok{background:var(--ok-bg);color:var(--ok)} .b-bad{background:var(--bad-bg);color:var(--bad)}
.ok{color:var(--ok);font-size:13px;display:flex;gap:7px;align-items:center;font-weight:600}

/* Panel de administración */
/* <AdminPanel> se renderiza fuera de .app (como <Estilos/><AdminPanel/> en el
   return, no dentro del div.app) — igual que le pasaba a Deluquito, no
   heredaba la tipografía global y caía al font-family por defecto del
   navegador. Eso incluye el wordmark "DELUCCO" del header (.marca-w no
   define su propia fuente, depende de heredarla) — de ahí que el logo se
   viera distinto al del login, aunque sea el mismo componente <Marca>. */
.admin-shell{min-height:100vh;min-height:100dvh;background:var(--paper);font-family:'Hanken Grotesk',ui-sans-serif,system-ui,sans-serif;color:var(--ink)}
.admin-toolbar{display:flex;gap:12px;align-items:center;margin-bottom:16px;flex-wrap:wrap}
.admin-toolbar .inp{max-width:340px}
.admin-acciones{display:flex;gap:8px;flex-wrap:wrap}
.btn-mini{padding:7px 12px;font-size:12px;background:var(--paper);border-color:var(--line);color:var(--ink)}
.btn-mini:hover{background:var(--accent-soft);color:var(--accent)}
.btn-mini.btn-alerta{background:var(--bad-bg);color:var(--bad);margin-left:0}
.btn-mini.btn-alerta:hover{background:var(--bad);color:#fff}

/* Filtros */
.filtros{background:#fff;border-bottom:1px solid var(--line);padding:12px 28px 14px;display:flex;flex-direction:column;gap:9px}
.filtro-fila{display:flex;align-items:center;gap:12px;flex-wrap:wrap}
.filtros-resumen{display:none}
.eco{background:var(--paper);padding:14px 28px}
.filtros-cuerpo{display:flex;flex-direction:column;gap:9px}
.filtro-l{font-size:10.5px;letter-spacing:.11em;text-transform:uppercase;color:var(--muted);font-weight:700;min-width:48px}
.seg{display:flex;border:1px solid var(--line);border-radius:var(--rs);overflow:hidden;flex-wrap:wrap;background:#fff}
.seg button{background:#fff;border:0;border-right:1px solid var(--line);padding:7px 14px;font-size:12.5px;color:var(--muted);font-weight:600}
.seg button:last-child{border-right:0}
.seg button:hover{background:var(--accent-soft);color:var(--accent)}
.seg button.on{background:var(--accent);color:#fff}
.seg-mes button{padding:7px 11px;font-size:12px}
.seg-mini button{padding:5px 11px;font-size:11.5px}
.limpiar{background:transparent;border:0;color:var(--accent);font-size:12.5px;font-weight:700}
.aviso-rojo{display:flex;align-items:center;gap:10px;background:var(--bad-bg);color:#8E1B14;padding:12px 28px;font-size:13px;border-bottom:1px solid var(--bad-line);font-weight:500}
.aviso-admin{display:flex;align-items:center;gap:10px;background:var(--accent-soft);color:var(--navy);padding:12px 28px;font-size:13px;border-bottom:1px solid var(--line);font-weight:500}
.aviso-admin .sw-pago{margin-left:auto}
.aviso-admin .sw-pago+button{margin-left:0}
.aviso-admin button:not(.sw){margin-left:auto;display:inline-flex;align-items:center;gap:6px;background:var(--accent);color:#fff;border:0;border-radius:var(--rs);padding:7px 15px;font-size:12.5px;font-weight:700}
.fecha-cobro{display:flex;align-items:center;gap:6px;margin-top:6px;font-size:11.5px;font-weight:600;color:var(--muted)}
.inp-fecha{width:auto;padding:5px 8px;font-size:12px}
.aviso-admin{flex-wrap:wrap}
.aviso-admin .fecha-cobro{margin-top:0}
.sw-pago{display:inline-flex;align-items:center;gap:8px;font-size:12.5px;font-weight:700}
.sw{position:relative;width:38px;height:22px;border-radius:999px;border:0;padding:0;background:#C4C8DA;transition:.15s;flex:none}
.sw i{position:absolute;top:3px;left:3px;width:16px;height:16px;border-radius:50%;background:#fff;transition:.15s;box-shadow:0 1px 2px rgba(0,0,0,.25)}
.sw.on{background:var(--ok)} .sw.on i{left:19px}
.sw:disabled{opacity:.55;cursor:wait}
.badge.b-rev{background:var(--accent-soft);color:var(--accent);margin-top:4px;display:inline-block}
.link-btn{background:none;border:0;padding:0;margin-top:16px;color:var(--accent);font-size:13px;font-weight:600;text-align:left;text-decoration:underline}
.btn-mini.btn-mini-primary{background:var(--accent);color:#fff;border-color:var(--accent)}
.aviso-rojo button{margin-left:auto;background:var(--bad);color:#fff;border:0;border-radius:var(--rs);padding:7px 15px;font-size:12.5px;font-weight:700}
.contenido{padding:22px 28px 34px;min-width:0}
.pie{display:flex;align-items:center;gap:14px;padding:18px 28px;border-top:1px solid var(--line);font-size:12px;color:var(--muted);background:#fff;margin-top:auto;font-weight:500}

/* Cards */
.stack{display:flex;flex-direction:column;gap:16px}
.card{background:var(--card);border:1px solid var(--line);border-radius:var(--r);box-shadow:var(--sombra)}
.card-pad{padding:18px 20px}
.pb0{padding-bottom:8px}
.eyebrow-row{display:flex;align-items:center;gap:12px;margin-bottom:14px}
.eyebrow{font-size:10.5px;letter-spacing:.12em;text-transform:uppercase;font-weight:800;color:var(--accent)}
.eb-right{margin-left:auto;font-size:12.5px}
.periodo{color:var(--muted);font-size:12px;font-weight:600}
.grid2{display:grid;grid-template-columns:repeat(auto-fit,minmax(340px,1fr));gap:16px}
.sel-wrap{display:inline-flex;align-items:center;gap:8px;font-size:10.5px;letter-spacing:.11em;text-transform:uppercase;color:var(--muted);font-weight:700}
.sel{font-family:inherit;font-size:12.5px;padding:6px 10px;border:1px solid var(--line);border-radius:var(--rs);background:#fff;color:var(--ink);letter-spacing:0;text-transform:none;font-weight:600}

/* KPI */
.kpis{display:grid;grid-template-columns:repeat(auto-fit,minmax(168px,1fr));gap:1px;background:var(--line);border:1px solid var(--line);border-radius:var(--r);overflow:hidden;box-shadow:var(--sombra)}
.kpi{background:#fff;padding:14px 16px;border:0;text-align:left;display:flex;flex-direction:column;gap:6px;transition:.14s}
.kpis:not(.kpis-plain) .kpi{cursor:pointer}
.kpis:not(.kpis-plain) .kpi:hover{background:var(--accent-soft)}
.kpi-on{background:var(--ink) !important}
.kpi-on .kpi-l,.kpi-on .kpi-s{color:#A6ADCB} .kpi-on .kpi-v{color:#fff}
.kpi-l{font-size:10px;letter-spacing:.1em;text-transform:uppercase;color:var(--muted);font-weight:700;display:flex;align-items:center;gap:6px}
.kpi-l i{width:8px;height:8px;border-radius:2px;flex:none}
.kpi-v{font-size:19px;font-weight:800;letter-spacing:-.035em;font-variant-numeric:tabular-nums}
.kpi-s{font-size:11.5px;color:var(--muted);font-weight:500}
.vacio{height:190px;display:flex;align-items:center;justify-content:center;color:var(--muted);font-size:13px;border:1px dashed var(--line);border-radius:var(--rs);text-align:center;padding:0 16px;background:var(--paper);font-weight:500}
.nota{font-size:11.5px;color:var(--muted);line-height:1.65;margin:10px 2px 0;font-weight:500}

/* Tooltip */
.tt{background:#fff;border:1px solid var(--line);border-radius:var(--rs);padding:10px 12px;font-size:12px;box-shadow:0 8px 24px rgba(18,26,61,.12)}
.tt-h{font-weight:800;margin-bottom:7px;font-size:11.5px}
.tt-r{display:flex;align-items:center;gap:9px;line-height:1.75}
.tt-d{width:9px;height:9px;border-radius:2px;flex:none}
.tt-n{color:var(--muted);font-weight:500}
.tt-v{margin-left:auto;font-weight:700;font-variant-numeric:tabular-nums}
.leyenda{display:flex;flex-wrap:wrap;gap:15px;margin-top:12px;font-size:11.5px;color:var(--muted);font-weight:500}
.leyenda span{display:flex;align-items:center;gap:6px}
.leyenda i{width:10px;height:10px;border-radius:2px}

/* Tabla */
.tabla-wrap{overflow-x:auto;border-top:1px solid var(--line)}
.tabla{border-collapse:collapse;font-size:12.5px;width:100%;min-width:680px}
.tabla th,.tabla td{padding:8px 12px;border-bottom:1px solid #EFF1F7;white-space:nowrap}
/* <th> se centra solo por el estilo por defecto del navegador — las tablas
   con columnas de texto (empresas, contadores) nunca lo pisaban porque
   sus <td> nunca llevan la clase .num, así que quedaban con el título
   centrado y el valor a la izquierda, descuadrado. .tabla .num (más
   abajo) sigue ganando para las columnas numéricas por especificidad
   (dos clases vs. una), así que esto no afecta Resultados/F29/IVA. */
.tabla thead th{background:var(--paper);font-size:10px;letter-spacing:.08em;text-transform:uppercase;color:var(--muted);font-weight:800;position:sticky;top:0;vertical-align:bottom;text-align:left}
.tabla thead small{font-weight:500;letter-spacing:0;text-transform:none;font-size:9.5px;opacity:.85}
.tabla .num{text-align:right;font-variant-numeric:tabular-nums}
.tabla .sticky{position:sticky;left:0;background:#fff;z-index:1;min-width:216px;font-weight:600}
.tabla thead .sticky{background:var(--paper)}
.tabla thead .sticky{z-index:2}
.tabla .total{background:var(--paper);font-weight:800}
.tabla .hist{background:var(--histbg);color:var(--hist)}
.tabla tr.n1 td:first-child{padding-left:24px;color:var(--muted);font-weight:500}
.tabla tr.n2 td{background:#F8F9FD;font-weight:700}
.tabla tr.n2 .sticky{background:#F8F9FD}
.tabla tr.n2 .hist{background:#EEF0F7}
.tabla tr.n3 td{background:var(--ink);color:#fff;font-weight:800}
.tabla tr.n3 .sticky{background:var(--ink)}
.tabla tr.n3 .hist{background:#2A3363;color:#A6ADCB}
.tabla tr.n3 .pc-ok{color:#5EE0A0} .tabla tr.n3 .pc-bad{color:#FF9C93}
.tabla tr.n4 td{font-size:10px;letter-spacing:.1em;text-transform:uppercase;color:var(--accent);font-weight:800;padding-top:15px}

/* Ranking */
.rank{list-style:none;margin:0;padding:0}
.rank li{display:grid;grid-template-columns:26px minmax(0,1.5fr) 1fr auto;align-items:center;gap:11px;padding:8px 0;border-bottom:1px solid #EFF1F7;font-size:12.5px}
.rank li:last-child{border-bottom:0}
.rank-i{color:#A8AEC4;font-size:11px;font-weight:700}
.rank-n{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-weight:600}
.rank-b{height:7px;background:#EFF1F7;border-radius:99px;overflow:hidden}
.rank-b i{display:block;height:100%;border-radius:99px}
.rank-v{font-size:12.5px;white-space:nowrap;font-weight:700;font-variant-numeric:tabular-nums}

/* Indicadores */
.indic{display:grid;grid-template-columns:262px 1fr;gap:16px;align-items:start}
.indic-nav{background:#fff;border:1px solid var(--line);border-radius:var(--r);padding:12px;position:sticky;top:14px;box-shadow:var(--sombra)}
.indic-g+.indic-g{margin-top:13px;border-top:1px solid #EFF1F7;padding-top:13px}
.indic-gt{font-size:10px;letter-spacing:.12em;text-transform:uppercase;color:var(--accent);font-weight:800;padding:2px 9px 8px}
.indic-b{display:flex;align-items:center;gap:8px;width:100%;background:transparent;border:0;padding:9px;border-radius:var(--rs);font-size:13px;text-align:left;color:var(--ink);line-height:1.35;font-weight:600}
.indic-b b{margin-left:auto;font-size:11.5px;color:var(--muted);font-weight:700;font-variant-numeric:tabular-nums}
.indic-b:hover{background:var(--accent-soft)}
.indic-b.on{background:var(--accent);color:#fff}
.indic-b.on b{color:#C9C5FD}
.indic-b.off{color:#A8AEC4;font-weight:500}
.indic-panel{display:flex;flex-direction:column;gap:16px;min-width:0}
.indic-valor{font-size:46px;font-weight:800;letter-spacing:-.05em;line-height:1;margin:6px 0 14px;font-variant-numeric:tabular-nums}
.v-ok{color:var(--ok)} .v-bad{color:var(--bad)}
.indic-ref{margin-bottom:16px}
.chip{display:inline-flex;align-items:center;gap:6px;font-size:12px;padding:6px 12px;border-radius:99px;background:var(--paper);color:var(--muted);font-weight:700}
.chip-ok{background:var(--ok-bg);color:var(--ok)} .chip-bad{background:var(--bad-bg);color:var(--bad)}
.formula{font-size:12.5px;color:var(--ink2);background:var(--accent-soft);border-left:3px solid var(--accent);padding:11px 14px;border-radius:0 var(--rs) var(--rs) 0;font-weight:600}
.indic-d{font-size:14px;line-height:1.65;color:var(--muted);margin:14px 0 0;font-weight:500}

/* Bloqueo */
.bloqueo{text-align:center;padding:48px 30px;color:var(--muted)}
.bloqueo svg{color:var(--accent)}
.bloqueo .h-display{font-size:22px;color:var(--ink);margin:16px 0 10px}
.bloqueo p{font-size:14px;line-height:1.7;max-width:54ch;margin:0 auto;font-weight:500}

/* Suscripción */
.estado{display:flex;align-items:center;gap:15px;padding:18px 20px;border-radius:var(--r);border:1px solid}
.estado-ok{background:var(--ok-bg);border-color:var(--ok-line);color:#0F6B33}
.estado-bad{background:var(--bad-bg);border-color:var(--bad-line);color:#8E1B14}
.estado-t{font-weight:800;font-size:16px;letter-spacing:-.02em}
.estado-s{font-size:13px;line-height:1.6;margin-top:4px;opacity:.92;font-weight:500}
.plan-t{font-size:24px;margin:6px 0 8px}
.plan-precio{font-size:30px;letter-spacing:-.045em;font-weight:800;font-variant-numeric:tabular-nums}
.plan-precio span{font-size:13px;color:var(--muted);letter-spacing:0;margin-left:8px;font-weight:600}
.plan-benef{font-size:13px;color:var(--ok);font-weight:700;margin-top:7px}
.desglose{margin-top:18px;border:1px solid var(--line);border-radius:var(--rs);padding:14px 15px;background:var(--paper)}
.desglose-t{font-size:10px;letter-spacing:.12em;text-transform:uppercase;color:var(--muted);font-weight:800;margin-bottom:9px}
.dg-r{display:flex;align-items:center;gap:12px;font-size:13px;padding:6px 0;line-height:1.45}
.dg-r span{display:flex;align-items:center;gap:7px;color:var(--muted);font-weight:500}
.dg-r b{margin-left:auto;white-space:nowrap;font-weight:700;font-variant-numeric:tabular-nums}
.dg-sub{border-top:1px solid var(--line);margin-top:7px;padding-top:10px}
.dg-sub span{color:var(--ink);font-weight:700}
.dg-cero{color:var(--ok)}
.dg-tot{border-top:2px solid var(--ink);margin-top:7px;padding-top:10px;font-size:14.5px}
.dg-tot span,.dg-tot b{color:var(--ink);font-weight:800}
.dl{margin:20px 0 0;font-size:13.5px}
.dl>div{display:flex;gap:14px;padding:8px 0;border-top:1px solid #EFF1F7}
.dl dt{color:var(--muted);min-width:128px;font-size:12.5px;font-weight:500}
.dl dd{margin:0;flex:1;font-weight:600}
.incluye{list-style:none;padding:0;margin:0;font-size:13.5px}
.incluye li{display:flex;gap:10px;align-items:flex-start;padding:7px 0;line-height:1.5;font-weight:500}
.incluye .si svg{color:var(--ok);flex:none;margin-top:3px}
.incluye .no{color:#A8AEC4;text-decoration:line-through}
.incluye .no svg{color:#C6CBDC;flex:none;margin-top:3px}
.addon{margin-top:16px;padding:12px 14px;background:var(--accent-soft);border-left:3px solid var(--accent);border-radius:0 var(--rs) var(--rs) 0;font-size:13px;line-height:1.55;color:var(--ink2);font-weight:500}
.addon b{color:var(--accent);font-weight:800}
.contacto-cta{display:flex;align-items:center;gap:24px;flex-wrap:wrap;padding:22px 20px;background:var(--navy);border-color:var(--navy)}
.contacto-cta .eyebrow{color:#9A93FF}
.cta-p{font-size:14.5px;margin:0 0 14px;color:#A6ADCB;font-weight:500;max-width:46ch}
.cta-datos{display:flex;gap:20px;flex-wrap:wrap}
.dato{display:inline-flex;align-items:center;gap:8px;font-size:14px;text-decoration:none;color:#fff;font-weight:700}
.contacto-cta>button{margin-left:auto}

/* Suscripción · tarjeta principal */
.susc-top{border-top:4px solid var(--ok);padding:24px 26px}
.susc-top.acc-bad{border-top-color:var(--bad)}
.susc-grid{display:grid;grid-template-columns:1.15fr 1fr;gap:26px;align-items:start}
.susc-t{font-size:31px;margin:9px 0 9px}
.susc-d{color:var(--muted);font-size:14.5px;line-height:1.6;margin:0 0 24px;max-width:48ch;font-weight:500}
.susc-meta{display:flex;gap:38px;flex-wrap:wrap;margin:0}
.susc-meta dt{font-size:12.5px;color:var(--muted);font-weight:600;margin-bottom:6px}
.susc-meta dd{margin:0;font-size:16.5px;font-weight:800;letter-spacing:-.025em}
/* Modificadores "estado-ok"/"estado-bad" (no "ok"/"bad" a secas): esas dos
   clases sin prefijo ya existen sueltas en otras partes del portal (.ok
   más abajo es un badge inline con icono+texto, display:flex) — al
   reusarlas acá, susc-estado heredaba ese display:flex y toda la caja
   (título, subtítulo, párrafo, botón) se aplastaba en una sola fila en
   vez de apilarse. Nombre de clase distinto, cero choque posible. */
.susc-estado{border-radius:var(--r);padding:19px 21px;border:1px solid}
.susc-estado.estado-ok{background:var(--ok-bg);border-color:var(--ok-line)}
.susc-estado.estado-bad{background:var(--bad-bg);border-color:var(--bad-line)}
.se-h{display:flex;gap:13px;align-items:center}
.se-h svg{flex:none}
.se-t{font-weight:800;font-size:16.5px;letter-spacing:-.025em;flex:1}
.se-s{font-size:13.5px;margin-top:6px;display:block;font-weight:500;font-style:italic}
.se-p{font-size:13.5px;line-height:1.6;margin:12px 0 0;font-weight:500}
.susc-estado.estado-ok,.susc-estado.estado-ok svg{color:#166534}
.susc-estado.estado-bad,.susc-estado.estado-bad svg{color:#8E1B14}
.susc-estado .se-s,.susc-estado .se-p{opacity:.85}

/* Listas de servicios */
.lista-t{font-size:19px;font-weight:800;letter-spacing:-.03em;margin:4px 0 16px}
.lista{list-style:none;padding:0;margin:0}
.lista li{display:flex;gap:12px;align-items:flex-start;padding:8px 0;font-size:14px;line-height:1.5;font-weight:500}
.lista li svg{flex:none;margin-top:2px}
.lista .si svg{color:var(--ok)}
.lista .no{color:var(--muted)} .lista .no svg{color:#A8AEC4}
.lista .add svg{color:var(--accent)}
.eyebrow-ok{color:var(--ok)} .eyebrow-mute{color:var(--muted)}
.btn-block{width:100%;margin-top:20px}


.iva0{display:inline-flex;align-items:center;gap:7px;margin-top:16px;padding:7px 12px;background:var(--ok-bg);border:1px solid var(--ok-line);border-radius:999px;color:#166534;font-size:12.5px;font-weight:700;line-height:1.3}
.iva0 svg{flex:none}

/* Trabajadores */
.trab-box{display:flex;align-items:center;gap:16px;flex-wrap:wrap;padding:16px 0 4px;border-bottom:1px solid var(--line);margin-bottom:14px}
.trab-cifra{display:flex;align-items:baseline;gap:10px}
.trab-n{font-size:40px;font-weight:800;letter-spacing:-.04em;line-height:1;color:var(--accent)}
.trab-l{font-size:13px;color:var(--muted);font-weight:600}
.trab-precio{margin-left:auto;font-size:19px;font-weight:800;letter-spacing:-.03em;white-space:nowrap}
.trab-precio small{font-family:'Plus Jakarta Sans';font-size:11.5px;color:var(--muted);font-weight:500;letter-spacing:0;margin-left:5px}
.trab-nota{margin-top:0}
.trab-btns{display:flex;gap:10px;margin-top:16px;flex-wrap:wrap}
.trab-btns .btn{flex:1;margin-top:0;min-width:150px}
.upgrade{display:flex;align-items:center;gap:22px;flex-wrap:wrap}
.upgrade-l{flex:1;min-width:260px}
.upgrade-r{margin-left:auto;display:flex;flex-direction:column;align-items:flex-end;gap:10px}
.upgrade-r .btn{margin-top:0;white-space:nowrap}
.iva0-r{margin-top:0}
.autocobro-box{margin-top:16px;padding:14px 16px;background:var(--ok-bg);border:1px solid var(--ok-line);border-radius:var(--r);display:flex;flex-direction:column;gap:10px}
.autocobro-box .ac-t{display:flex;align-items:center;gap:7px;color:#166534;font-size:12.5px;font-weight:700;line-height:1.4}
.autocobro-box .ac-t svg{flex:none}
.lista-inline{display:flex;flex-wrap:wrap;gap:4px 22px;margin-top:8px}
.lista-inline li{padding:4px 0}

/* Modal grande / formulario */
.modal-lg{max-width:680px}
.modal-sub{color:var(--muted);font-size:13.5px;line-height:1.6;margin:2px 0 20px;font-weight:500}
.form-grid{display:grid;grid-template-columns:1fr 1fr;gap:13px}
.form-grid .f-full{grid-column:1 / -1}
.req{color:var(--bad);font-style:normal;margin-left:3px}
.form-cond{margin-top:14px}
.chk{display:flex;align-items:center;gap:9px;font-size:13.5px;font-weight:600;cursor:pointer}
.chk input{width:16px;height:16px;accent-color:var(--accent)}
.form-cond .inp{margin-top:9px}
.adj-grid{display:grid;grid-template-columns:1fr 1fr;gap:13px;margin-top:16px}
.adj{display:flex;flex-direction:column;gap:4px;border:1.5px dashed var(--line);border-radius:var(--r);padding:13px 14px;cursor:pointer;transition:.14s;position:relative;color:var(--muted)}
.adj:hover:not(.adj-off){border-color:var(--accent);background:var(--accent-soft)}
.adj>svg{position:absolute;top:13px;right:13px;opacity:.6}
.adj-l{font-size:11px;letter-spacing:.06em;text-transform:uppercase;font-weight:700;padding-right:22px}
.adj-v{font-size:13px;font-weight:600;color:var(--ink);word-break:break-word}
.adj-ok{border-style:solid;border-color:var(--ok);background:var(--ok-bg)}
.adj-ok .adj-v{color:var(--ok)}
.adj-off{opacity:.55;cursor:not-allowed}
.form-err{margin:16px 0 0;align-items:flex-start;line-height:1.5}
.pie-precio{font-size:13px;color:var(--muted);font-weight:600}
.pie-precio b{color:var(--ink);margin-left:4px}
.metodos-pago-op{display:flex;flex-direction:column;gap:10px;margin-top:20px}
.metodos-pago-op .btn{width:100%;margin-top:0}
.pie-sub{display:block;font-size:11.5px;font-weight:500;color:var(--muted);margin-top:2px}

/* Modal */
.modal-bg{position:fixed;inset:0;background:rgba(14,21,51,.6);display:flex;align-items:center;justify-content:center;padding:18px;z-index:50}
.modal{background:#fff;border-radius:16px;padding:26px;max-width:540px;width:100%;position:relative;max-height:92vh;max-height:92dvh;overflow:auto;box-shadow:0 24px 64px rgba(14,21,51,.3)}
.modal-x{position:absolute;top:16px;right:16px;background:transparent;border:0;color:var(--muted);padding:4px}
.modal-t{font-size:22px;margin:2px 0 18px}
.f2{display:grid;grid-template-columns:1fr 1fr;gap:12px}
.modal-pie{display:flex;align-items:center;gap:14px;margin-top:20px;flex-wrap:wrap}
.modal-datos{display:flex;flex-direction:column;gap:6px;font-size:13px;font-weight:600}
.modal-datos a{display:inline-flex;align-items:center;gap:7px;text-decoration:none}
.modal-pie .btn{margin-left:auto;margin-top:0}
.enviado{text-align:center;padding:28px 10px;color:var(--ok)}
.enviado p{color:var(--muted);font-size:14px;line-height:1.65;margin:14px 0 0;font-weight:500}

/* Deluquito */
/* Deluquito tiene su propia tipografía de marca, distinta del resto del
   portal (Plus Jakarta Sans): Hanken Grotesk Regular para el cuerpo,
   SemiBold para "Deluquito" y Italic para el subtítulo. Además,
   .deluquito-fab y .deluquito-panel se renderizan fuera de .app (después
   de su cierre, como hermano en el árbol), así que ni siquiera heredarían
   la tipografía del portal por herencia — hay que declararla acá. Todo lo
   de adentro (botones, .inp) hereda con font-family:inherit. */
/* "3D": relleno de 3px que deja ver un aro con degradé (luz arriba-izquierda,
   sombra abajo-derecha) + sombras internas (inset) que hunden el borde y
   levantan el centro, más un brillo ovalado (::after) simulando una esfera
   pulida — encima de la cara, no reemplazándola. */
.deluquito-fab{position:fixed;right:20px;bottom:20px;z-index:80;width:72px;height:72px;border-radius:50%;
  border:0;padding:3px;background:linear-gradient(145deg,#565899,var(--navy) 65%);
  box-shadow:0 14px 32px rgba(10,14,40,.4),inset 0 2px 3px rgba(255,255,255,.4),inset 0 -4px 7px rgba(0,0,0,.4);
  overflow:hidden;transition:transform .15s;font-family:'Hanken Grotesk',ui-sans-serif,system-ui,sans-serif}
.deluquito-fab:hover{transform:scale(1.06)}
.deluquito-fab img{width:100%;height:100%;object-fit:cover;display:block;border-radius:50%}
.deluquito-fab::after{content:"";position:absolute;top:9%;left:16%;width:32%;height:20%;
  background:radial-gradient(ellipse at center,rgba(255,255,255,.55),rgba(255,255,255,0) 72%);
  border-radius:50%;pointer-events:none}
.deluquito-panel{position:fixed;right:20px;bottom:104px;z-index:80;width:360px;max-width:calc(100vw - 32px);
  height:520px;max-height:calc(100vh - 120px);max-height:calc(100dvh - 120px);background:var(--card);border-radius:16px;
  box-shadow:0 24px 56px rgba(6,9,30,.4);display:flex;flex-direction:column;overflow:hidden;
  font-family:'Hanken Grotesk',ui-sans-serif,system-ui,sans-serif}
.deluquito-cab{display:flex;align-items:center;gap:10px;padding:13px 14px;background:var(--navy);color:#fff;flex:none}
.deluquito-cab img{width:34px;height:34px;border-radius:50%;object-fit:cover;flex:none}
.deluquito-cab-t{display:flex;flex-direction:column;line-height:1.3;min-width:0}
.deluquito-cab-t b{font-size:13.5px;font-family:'Hanken Grotesk',ui-sans-serif,system-ui,sans-serif;font-weight:600}
.deluquito-cab-t span{font-size:11px;color:#A9B2DD;font-family:'Hanken Grotesk',ui-sans-serif,system-ui,sans-serif;font-style:italic}
.deluquito-restantes{display:block;font-size:10.5px;color:#7F8BCB;font-weight:600;margin-top:2px;
  font-family:'Hanken Grotesk',ui-sans-serif,system-ui,sans-serif;font-style:normal}
.deluquito-x{margin-left:auto;background:none;border:0;color:#C7CCE4;padding:4px;border-radius:6px}
.deluquito-x:hover{background:rgba(255,255,255,.12);color:#fff}
.deluquito-msgs{flex:1;overflow-y:auto;padding:14px;display:flex;flex-direction:column;gap:9px;background:var(--paper)}
.deluquito-saludo{display:flex;flex-direction:column;align-items:center;text-align:center;gap:10px;
  padding:18px 10px;color:var(--muted);font-size:13px;line-height:1.6}
.deluquito-saludo img,.deluquito-saludo video{width:52px;height:52px;border-radius:50%;object-fit:cover}
.deluquito-saludo b{color:var(--ink)}
/* Reemplaza .deluquito-msgs + .deluquito-input enteros cuando la empresa
   tiene el pago pendiente — no hay lista de mensajes ni input que mostrar,
   solo el aviso. flex:1 para ocupar el mismo alto que el panel normal. */
.deluquito-pausado{flex:1;display:flex;flex-direction:column;align-items:center;justify-content:center;
  text-align:center;gap:14px;padding:28px;background:var(--paper)}
.deluquito-pausado img{width:64px;height:64px;border-radius:50%;object-fit:cover}
.deluquito-pausado p{font-size:13.5px;line-height:1.6;color:var(--ink2);font-weight:500;margin:0}
.deluquito-burbuja{max-width:82%;padding:9px 12px;border-radius:13px;font-size:13.5px;line-height:1.55;
  white-space:pre-wrap;word-break:break-word}
.deluquito-burbuja.yo{align-self:flex-end;background:var(--accent);color:#fff;border-bottom-right-radius:4px}
.deluquito-burbuja.el{align-self:flex-start;background:#fff;color:var(--ink);border:1px solid var(--line);
  border-bottom-left-radius:4px}
.deluquito-burbuja.pensando{display:flex;align-items:center;gap:8px;padding:7px 12px}
.deluquito-burbuja.pensando img{width:22px;height:22px;border-radius:50%;object-fit:cover}
.deluquito-puntos{display:inline-flex;gap:3px}
.deluquito-puntos i{width:5px;height:5px;border-radius:50%;background:var(--peri);display:block;
  animation:deluquito-parpadeo 1.1s infinite ease-in-out}
.deluquito-puntos i:nth-child(2){animation-delay:.15s}
.deluquito-puntos i:nth-child(3){animation-delay:.3s}
@keyframes deluquito-parpadeo{0%,80%,100%{opacity:.25;transform:translateY(0)}40%{opacity:1;transform:translateY(-2px)}}
.deluquito-input{display:flex;gap:8px;padding:10px;border-top:1px solid var(--line);background:#fff;flex:none}
.deluquito-input .inp{flex:1;padding:10px 12px;font-size:13.5px}
.deluquito-input .btn{margin-top:0;padding:10px 13px}

@media (max-width:900px){
  .deluquito-panel{right:16px;left:16px;bottom:96px;width:auto;max-width:none;height:min(70vh,560px);height:min(70dvh,560px)}
  .deluquito-fab{right:16px;bottom:16px}
  .login{grid-template-columns:1fr}
  .login-art{padding:32px 24px} .cinta-deco{height:70px}
  .login-form{padding:32px 24px;max-width:none}
  .app{grid-template-columns:1fr}
  .rail{position:sticky;top:0;z-index:40;height:auto;flex-direction:column;align-items:stretch;padding:0;overflow:visible;box-shadow:0 2px 14px rgba(10,14,40,.18)}
  .rail-cabecera{display:flex;align-items:center;justify-content:space-between;padding:11px 16px}
  .rail-marca{padding:0;font-size:16px}
  .rail-toggle{display:flex;align-items:center;gap:8px;background:rgba(255,255,255,.1);border:0;color:#fff;padding:9px 13px;border-radius:var(--rs);font-size:13.5px;font-weight:700}
  .rail-toggle .chev{transition:transform .15s}
  .rail-toggle.abierto .chev{transform:rotate(180deg)}
  .rail-menu{display:none}
  .rail-abierto .rail-menu{
    display:flex;flex-direction:column;gap:10px;position:absolute;top:100%;left:12px;right:12px;
    background:var(--navy);border-radius:var(--r);padding:10px;box-shadow:0 24px 48px rgba(6,9,30,.45);
    max-height:calc(100vh - 76px);max-height:calc(100dvh - 76px);overflow-y:auto;
  }
  .rail-menu nav{flex-direction:column;gap:4px}
  .rail-b{padding:11px 13px;white-space:normal;font-size:14px}
  .rail-plan{margin-top:0}
  .rail-salir{margin-top:0;margin-left:0}
  .top,.contenido,.pie,.aviso-rojo,.aviso-admin,.filtros,.eco{padding-left:16px;padding-right:16px}
  .filtro-fila{align-items:flex-start;flex-direction:column;gap:6px}
  .seg{width:100%} .seg button{flex:1}
  .seg-mes{display:grid;grid-template-columns:repeat(auto-fit,minmax(54px,1fr))}
  .seg-mes button{border-right:0;border-bottom:1px solid var(--line)}
  .seg-mini{width:auto} .seg-mini button{flex:none}
  .indic{grid-template-columns:1fr}
  .indic-nav{position:static}
  .indic-valor{font-size:36px}
  .susc-grid{grid-template-columns:1fr;gap:20px}
  .susc-t{font-size:25px}
  .susc-meta{gap:22px}
  .f2{grid-template-columns:1fr}
  .form-grid,.adj-grid{grid-template-columns:1fr}
  .trab-btns .btn{flex:1 1 100%}
  .upgrade-r{margin-left:0;align-items:stretch;width:100%}
  .upgrade-r .btn{width:100%}
  .iva0-r{align-self:flex-start}
  .contacto-cta>button{margin-left:0;width:100%}
  /* Celular: campos a 16px (iOS hace zoom al enfocar si es menos), objetivos táctiles
     de ~44px, columna fija de tablas más angosta y modales más ajustados. */
  .inp,.deluquito-input .inp,.inp-fecha,select,textarea{font-size:16px}
  .btn{padding:14px 20px;font-size:14px}
  .deluquito-input .btn{padding:12px 15px}
  .seg button{padding:12px 14px;font-size:13px}
  .seg-mes button{padding:11px 10px;font-size:12.5px}
  .seg-mini button{padding:9px 12px;font-size:12.5px}
  .limpiar{padding:10px 4px;font-size:13.5px}
  .tabla{font-size:12px}
  .tabla th,.tabla td{padding:9px 10px}
  .tabla .sticky{min-width:118px;max-width:118px;white-space:normal;line-height:1.25;font-size:11.5px}
  .tabla tr.n1 td:first-child{padding-left:14px}
  /* Encabezado de tarjeta: título + control a la derecha (ej. el selector de indicador)
     no cabían en una fila de 390px y desbordaban la página 19px; ahora pueden bajar de línea. */
  .eyebrow-row{flex-wrap:wrap;row-gap:8px}
  .eb-right{max-width:100%;min-width:0}
  .sel-wrap{max-width:100%}
  .sel{font-size:16px;padding:9px 10px;max-width:100%;min-width:0}
  /* Espacio al final para que el botón flotante de Deluquito no tape la última fila. */
  .contenido{padding-bottom:96px}
  /* Filtros plegados: una barra "2026 · Todos los meses" que despliega el panel. Antes los
     dos selectores ocupaban ~1/3 de la primera pantalla, antes de ver una sola cifra. */
  .filtros{padding-top:10px;padding-bottom:10px;gap:0}
  .filtros-resumen{display:flex;align-items:center;gap:9px;width:100%;background:var(--paper);border:1px solid var(--line);border-radius:var(--rs);padding:11px 13px;font-size:13.5px;font-weight:700;color:var(--ink);text-align:left}
  .filtros-resumen span{flex:1;min-width:0}
  .filtros-resumen svg:first-child{color:var(--accent);flex:none}
  .filtros-resumen .chev{transition:transform .15s;flex:none}
  .filtros-abiertos .filtros-resumen .chev{transform:rotate(180deg)}
  .filtros:not(.filtros-abiertos) .filtros-cuerpo{display:none}
  .filtros-abiertos .filtros-cuerpo{margin-top:12px}
  .modal-bg{padding:10px}
  .modal{padding:20px 18px}
  .modal-t{font-size:20px;padding-right:26px}
}
@media (prefers-reduced-motion:reduce){*{transition:none !important;animation:none !important}}
`}</style>
  );
}
