/**
 * Núcleo del importador de planillas Delucco
 * ============================================
 * Toda la lógica de lectura, mapeo y validación del Excel del contador, sin
 * ninguna dependencia de dónde viene el archivo (disco local, Google Drive,
 * lo que sea) ni de cómo se reporta el resultado (consola, un .txt, etc).
 *
 * La usan dos entradas distintas que SÍ saben de dónde viene el archivo y qué
 * hacer con el resultado:
 *  · scripts/importar-excel.mjs — CLI, lee de datos/ en disco.
 *  · functions/src/importador.js — Cloud Function programada, lee de una
 *    carpeta de Google Drive compartida por los contadores.
 *
 * REGLAS QUE ESTE ARCHIVO IMPLEMENTA (ver CLAUDE.md):
 *  · Columnas por nombre de encabezado, nunca por posición.
 *  · Las deducciones vienen en negativo -> guardar valor absoluto.
 *  · Tipo Doc 61 (nota de crédito) resta; 56 (nota de débito) suma; el resto suma.
 *  · El período sale de "Año Mes" / "Año mes", no de "Fecha Docto".
 *  · Balance solo aplica a plan completa; en simplificada se guarda null.
 *  · El eje de meses (meta/config en Firestore) se puede extender solo cuando un
 *    Excel trae un mes real más nuevo (`ultimoMesConDatos`/`limitarAMesActual`/
 *    `extenderEje`) — pero decidir CUÁNDO extenderlo y persistirlo es trabajo del
 *    llamador (`functions/index.js`), no de este archivo: acá solo se mapean las
 *    columnas del Excel que caen dentro del eje que le pasen, y se avisa si hay
 *    datos reales fuera de él.
 *  · Si la empresa ya existe (mismo RUT), se conserva su "debeCambiarClave" y no
 *    se toca su usuario de Auth — importar contabilidad nueva no debe resetear
 *    una clave que el cliente ya cambió.
 */

import * as XLSX from "xlsx";
import { randomBytes } from "node:crypto";

// NBSP (U+00A0) aparece pegado desde Excel en encabezados como "Nombre o Razón Social" — se normaliza a espacio normal.
export const norm = (s) => String(s ?? "").replace(/\u00a0/g, " ").trim();
export const normRut = (s) => norm(s).replace(/[.\s]/g, "").toUpperCase();

/** "11.111.111-1", "111111111", "111111111 " o "111111111K" → siempre
 *  "111111111-1" / "111111111-K" — la forma canónica que se usa como id de
 *  documento en Firestore (empresas/{rut}), nombre de archivo en Drive
 *  (nombreDestino) y custom claim de Auth (aprovisionarUsuario). null si no
 *  alcanza a ser un rut (menos de 2 caracteres útiles).
 *  Se aplica DENTRO de leerEmpresa (no en cada consumidor por separado) para
 *  que un rut tipeado con puntos en el Excel (p.ej. "22.222.222-2") no
 *  termine como id de Firestore con puntos mientras el resto del sistema
 *  (panel de administración, nombreDestino) sigue asumiendo la forma sin
 *  puntos — eso dejaba a esa empresa fuera del alcance de resetear
 *  clave/pausar/eliminar/marcar pago, todas con "el rut no existe". */
export function normalizarRut(rutCrudo) {
  const limpio = String(rutCrudo || "").toUpperCase().replace(/[^0-9K]/g, "");
  if (limpio.length < 2) return null;
  return `${limpio.slice(0, -1)}-${limpio.slice(-1)}`;
}
/** Cualquier teléfono tipeado por el contador (con +, espacios, guiones, o como
 *  número de Excel en vez de texto) → solo dígitos, con código de país, sin
 *  "+" — la forma que usa la API de WhatsApp para identificar quién escribe
 *  ("56912345678"). Un celular chileno de 9 dígitos que empieza con "9" (lo
 *  más común al tipearlo a mano, sin el 56 adelante) recibe el código de país
 *  solo. Si no calza con ningún patrón conocido, se devuelven los dígitos tal
 *  cual en vez de descartar el dato — igual que normalizarRut, se aplica acá
 *  dentro de leerEmpresa, no en cada consumidor por separado (ver Deluquito
 *  por WhatsApp, que busca la empresa por este mismo campo normalizado). */
export function normalizarTelefono(v) {
  const digitos = String(v ?? "").replace(/\D/g, "");
  if (!digitos) return "";
  if (digitos.length === 9 && digitos.startsWith("9")) return "56" + digitos;
  return digitos;
}
export const numero = (v) => (typeof v === "number" && isFinite(v) ? v : Number(v) || 0);
export const suma = (serie) => Object.values(serie).reduce((a, b) => a + b, 0);

/* Ventana de meses ya validada del prototipo — solo se usa para crear meta/config
 * la primera vez que el proyecto de Firestore no tiene ninguno todavía. */
export const MESES_BOOTSTRAP = [
  "2024-1", "2024-2", "2024-3", "2024-4", "2024-5", "2024-6", "2024-7", "2024-8", "2024-9",
  "2024-10", "2024-11", "2024-12", "2025-1", "2025-2", "2025-3", "2025-4", "2025-5", "2025-6",
  "2025-7", "2025-8", "2025-9", "2025-10", "2025-11", "2025-12", "2026-1", "2026-2", "2026-3",
  "2026-4", "2026-5", "2026-6", "2026-7",
];

export function generarClaveTemporal() {
  const simbolos = "!#$%&*+?@";
  const azar = randomBytes(8).toString("base64").replace(/[/+=]/g, "x");
  return `Bv${azar}${simbolos[randomBytes(1)[0] % simbolos.length]}2`;
}

/* ---------- utilidades de lectura de hojas ---------- */

/** Mapa { nombreEncabezado: índiceColumna }. Si un nombre se repite, gana la última
 *  ocurrencia — así se resuelven las columnas "Mes"/"Año"/"Año Mes" que el contador
 *  agrega después de las que vienen pegadas del SII con el mismo nombre. */
function encabezados(ws, fila = 1) {
  const filas = XLSX.utils.sheet_to_json(ws, { header: 1, blankrows: true });
  const cab = filas[fila - 1] ?? [];
  const H = {};
  cab.forEach((h, i) => { const n = norm(h); if (n) H[n] = i; });
  return H;
}

/** Lee una grilla "concepto x período" (hojas Resultados, Balance, F29, Previred). */
function grilla(ws, filaPeriodos, filaInicio, filaFin) {
  const f = XLSX.utils.sheet_to_json(ws, { header: 1, blankrows: true });
  const periodos = (f[filaPeriodos - 1] ?? []).slice(1).map(norm);
  const out = {};
  for (let r = filaInicio - 1; r < filaFin; r++) {
    const fila = f[r];
    if (!fila || !norm(fila[0])) continue;
    const serie = {};
    periodos.forEach((p, i) => {
      const v = fila[i + 1];
      if (p && typeof v === "number" && v !== 0) serie[p] = v;
    });
    out[norm(fila[0])] = serie;
  }
  return { periodos: periodos.filter(Boolean), cuentas: out };
}

/** Proyecta una serie {periodo: monto} sobre el eje fijo de meses del portal. */
function sobreEje(serie, meses, abs = false) {
  return meses.map((m) => {
    const v = serie[m] ?? 0;
    return abs ? Math.abs(v) : v;
  });
}

/** Períodos con valor real (!= 0) que caen FUERA del eje `meses` del portal. */
function fueraDeEje(serie, meses) {
  const set = new Set(meses);
  return Object.entries(serie).filter(([p, v]) => v !== 0 && !set.has(p)).map(([p]) => p);
}

/** Igual que `sobreEje`, pero devuelve la serie {periodo: monto} en vez de un
 *  array — para series de control que se comparan por suma (`suma(...)`)
 *  contra otra ya proyectada con `sobreEje`. Sin este filtro, un mes fuera
 *  del rango del portal (ej. un mes de más al final del Excel) sumaría en el
 *  control pero no en el otro lado de la comparación, dando una diferencia
 *  que no es real. */
function filtrarEnEje(serie, meses) {
  const set = new Set(meses);
  return Object.fromEntries(Object.entries(serie).filter(([p]) => set.has(p)));
}

/** Convierte "AAAA-MM" o "AAAA-MM-DD" a la misma clave que usa el eje de
 *  meses del portal ("AAAA-M", sin cero a la izquierda en el mes). */
function claveDeMes(fecha) {
  const m = /^(\d{4})-0?(\d{1,2})/.exec(norm(fecha));
  return m ? `${m[1]}-${Number(m[2])}` : null;
}

/* ---------- eje de meses: extensión automática ---------- */
/* El eje de meses del portal (meta/config en Firestore) no debe quedar
 * atado a una ventana fija que alguien tenga que ir extendiendo a mano cada
 * mes: en cuanto cualquier empresa trae un mes real más nuevo en su hoja
 * Resultados, el eje se extiende solo — nunca más allá del mes calendario
 * de hoy (en Chile), para que un typo de fecha en el Excel no le infle el
 * rango a todo el portal. */

/** Compara dos claves "AAAA-M": negativo si `a` es anterior, positivo si es
 *  posterior, 0 si son el mismo mes. */
export function compararClaves(a, b) {
  const [ay, am] = a.split("-").map(Number);
  const [by, bm] = b.split("-").map(Number);
  return ay - by || am - bm;
}

/** Año-mes de hoy ("AAAA-M"), en hora de Chile — el importador corre en
 *  Cloud Functions, que no toma esa zona horaria para Date/Intl por defecto. */
export function claveDeMesActual(ahora = new Date()) {
  const partes = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/Santiago", year: "numeric", month: "numeric",
  }).formatToParts(ahora);
  const anio = partes.find((p) => p.type === "year").value;
  const mes = partes.find((p) => p.type === "month").value;
  return `${anio}-${Number(mes)}`;
}

/** El último período (AAAA-M) con algún valor real (!= 0) en la hoja
 *  Resultados, SIN restringir al eje ya conocido del portal — es la fuente
 *  para decidir si el eje necesita extenderse. `null` si la hoja no existe o
 *  no tiene ningún valor real. */
export function ultimoMesConDatos(wb) {
  const ws = wb.Sheets["Resultados"];
  if (!ws) return null;
  const { cuentas } = grilla(ws, 3, 4, 27);
  let ultimo = null;
  for (const serie of Object.values(cuentas)) {
    for (const [periodo, valor] of Object.entries(serie)) {
      if (!valor || !claveDeMes(periodo)) continue;
      if (!ultimo || compararClaves(periodo, ultimo) > 0) ultimo = periodo;
    }
  }
  return ultimo;
}

/** `clave`, pero nunca más allá del mes calendario actual — así un typo de
 *  fecha (ej. 2027 en vez de 2026) no puede extender el eje del portal más
 *  allá de lo que es posible que haya pasado de verdad todavía. */
export function limitarAMesActual(clave, ahora = new Date()) {
  if (!clave) return null;
  const actual = claveDeMesActual(ahora);
  return compararClaves(clave, actual) > 0 ? actual : clave;
}

/** Agrega a `meses` los meses que falten, en orden, hasta `hastaClave`
 *  (inclusive). Si `hastaClave` no es posterior al último mes ya conocido —
 *  o es `null` —, devuelve `meses` tal cual (nunca acorta el eje). */
export function extenderEje(meses, hastaClave) {
  if (!hastaClave) return meses;
  const ultimo = meses[meses.length - 1];
  if (compararClaves(hastaClave, ultimo) <= 0) return meses;
  let [anio, mes] = ultimo.split("-").map(Number);
  const nuevos = [];
  let clave = ultimo;
  while (compararClaves(clave, hastaClave) < 0) {
    mes += 1;
    if (mes > 12) { mes = 1; anio += 1; }
    clave = `${anio}-${mes}`;
    nuevos.push(clave);
  }
  return [...meses, ...nuevos];
}

/* ---------- recorte de historial anterior a "Cliente desde" ---------- */
/* El contador puede traer en el Excel contabilidad de meses anteriores a
 * "Cliente desde" (por ejemplo, para tener el archivo completo aunque
 * Delucco no le haya llevado la contabilidad desde el principio). Esos meses
 * nunca deben llegar al portal: KPIs, indicadores y gráficos asumen que el
 * historial de una empresa empieza justo en "Cliente desde". En vez de
 * bloquear el import (como antes) o confiar en que el contador los borre a
 * mano, se recortan solos acá, en el único lugar donde se arma el documento
 * final — así aplica igual para todas las empresas y para cualquier hoja. */

/** Índice del primer mes que SÍ debe mostrarse, según "Cliente desde". -1 si
 *  no hay fecha, no cae dentro del eje de meses, o es el primer mes del eje
 *  (no hay nada que recortar). */
function idxClienteDesde(clienteDesde, meses) {
  const clave = claveDeMes(clienteDesde);
  const idx = clave ? meses.indexOf(clave) : -1;
  return idx > 0 ? idx : -1;
}

/** Pone en 0 los meses anteriores a `idxDesde` en cada serie de `obj`
 *  (forma {campo: [valor por mes]}). Muta `obj` in-place; tolera `null`
 *  (Balance en plan simplificada, por ejemplo). */
function truncarSeries(obj, idxDesde) {
  if (!obj) return;
  for (const arr of Object.values(obj)) {
    if (!Array.isArray(arr)) continue;
    for (let i = 0; i < idxDesde; i++) arr[i] = 0;
  }
}

/** Igual que `truncarSeries`, pero para series {periodo: valor} (como
 *  `controles.margenBruto`, que todavía no pasó por `sobreEje`). */
function truncarSerieObjeto(serie, meses, idxDesde) {
  if (!serie) return serie;
  return Object.fromEntries(
    Object.entries(serie).filter(([periodo]) => {
      const idx = meses.indexOf(periodo);
      return idx === -1 || idx >= idxDesde; // fuera del eje no es cosa de este recorte
    })
  );
}

/** Igual, pero para el formato ranking [{n, v:{índiceDeMes: monto}}] que usan
 *  prov/cli/honTop — ahí la clave de `v` ya es el índice de mes como string. */
function truncarRanking(lista, idxDesde) {
  return lista
    .map(({ n, v }) => ({
      n, v: Object.fromEntries(Object.entries(v).filter(([idx]) => Number(idx) >= idxDesde)),
    }))
    .filter((e) => Object.keys(e.v).length > 0);
}

/** Meses (etiquetas del eje) con algún valor real antes de `idxDesde`, entre
 *  varias series {campo: [valor por mes]} — solo para armar el aviso, antes
 *  de truncar. */
function mesesConDatosPrevios(series, meses, idxDesde) {
  const encontrados = new Set();
  for (const obj of series) {
    if (!obj) continue;
    for (const arr of Object.values(obj)) {
      if (!Array.isArray(arr)) continue;
      for (let i = 0; i < idxDesde; i++) {
        if (arr[i]) encontrados.add(meses[i]);
      }
    }
  }
  return [...encontrados].sort((a, b) => meses.indexOf(a) - meses.indexOf(b));
}

/* ---------- ficha de la empresa ---------- */

// La etiqueta de esta columna ha venido con dos variantes en archivos reales
// ("Nimero de Contacto", con este typo tal cual, y "Numero de Contacto", sin
// tilde) — se agrega también la forma con tilde correcta por si algún
// contador la escribe bien. Mismo criterio que el alias de "F29 a Pagar".
const TELEFONO_LABELS = ["Nimero de Contacto", "Numero de Contacto", "Número de Contacto"];

export function leerEmpresa(wb) {
  const f = XLSX.utils.sheet_to_json(wb.Sheets["Empresa"], { header: 1, blankrows: false });
  const campos = Object.fromEntries(
    f.filter((r) => norm(r[0])).map((r) => [norm(r[0]), r[1] ?? ""])
  );
  const telefonoCrudo = TELEFONO_LABELS.map((l) => campos[l]).find((v) => v) ?? "";
  return {
    // Normalizado acá mismo (no en cada consumidor) — ver normalizarRut.
    rut: normalizarRut(campos["RUT"]),
    razonSocial: norm(campos["Razón social"]),
    giro: norm(campos["Giro"]),
    contacto: norm(campos["Nombre contacto"]),
    email: norm(campos["Email contacto"]),
    telefono: normalizarTelefono(telefonoCrudo),
    telefonoCrudo: norm(telefonoCrudo),
    plan: norm(campos["Plan"]).toLowerCase().startsWith("completa") ? "completa" : "simplificada",
    estadoPago: norm(campos["Estado pago"]).toLowerCase().startsWith("pag") ? "pagada" : "pendiente",
    proximoCobro: norm(campos["Fecha de cobro inicial"]),
    clienteDesde: norm(campos["Cliente desde"]),
  };
}

/* ---------- estado de resultados ---------- */

const RES_MAP = {
  "Ingresos por ventas": "ingresos",
  "Otros ingresos operacionales": "otrosIngresos",
  "Costo de ventas": "costoVentas",
  "Remuneraciones": "remuneraciones",
  "Arriendos": "arriendos",
  "Servicios básicos": "serviciosBasicos",
  "Marketing y ventas": "marketing",
  "Honorarios y asesorías": "honorarios",
  "Otros gastos de administración": "otrosGastos",
  // Sección "NO OPERACIONALES" de la plantilla — agregada por el contador
  // primero solo en Luco y Castro ("Otros ingresos no operacionales"), y ya
  // presente en TODAS las empresas con "Multas e intereses" y "Otras
  // ganancias /pérdidas" sin que el importador las leyera todavía (quedaban
  // descartadas en silencio, con montos reales de hasta $68M en empresas que
  // ya estaban en producción). "Otros gastos no operacionales" no existe
  // todavía en ningún Excel — se deja listo acá para cuando el contador lo
  // agregue a la plantilla (mismo criterio "Otros X" que el resto de la
  // hoja), sin que haga falta tocar código de nuevo.
  "Otros ingresos no operacionales": "ingresosNoOperacionales",
  "Depreciación del ejercicio": "depreciacion",
  "Amortización de intangibles": "amortizacion",
  "Multas e intereses": "multasIntereses",
  "Gastos financieros": "gastosFinancieros",
  "Impuesto a la renta": "impuestos",
  // Puede venir positiva (ganancia) o negativa (pérdida) de verdad — a
  // diferencia del resto de las deducciones, acá el signo del Excel se
  // conserva tal cual (no entra a RES_DEDUCCION), y contable()/celda() ya
  // muestran en rojo y entre paréntesis cualquier valor negativo aunque no
  // sea formalmente una deducción (ver convención de notación contable).
  "Otras ganancias /pérdidas": "otrasGananciasPerdidas",
  "Otros gastos no operacionales": "gastosNoOperacionales",
  "Inversiones del período (CAPEX)": "capex",
};
const RES_DEDUCCION = new Set([
  "costoVentas", "remuneraciones", "arriendos", "serviciosBasicos", "marketing",
  "honorarios", "otrosGastos", "depreciacion", "amortizacion", "gastosFinancieros", "impuestos",
  "multasIntereses", "gastosNoOperacionales",
]);

function leerResultados(wb, meses) {
  const ws = wb.Sheets["Resultados"];
  const { cuentas } = grilla(ws, 3, 4, 27);
  const res = {};
  const avisos = [];
  for (const [etiqueta, campo] of Object.entries(RES_MAP)) {
    const serie = cuentas[etiqueta] ?? {};
    res[campo] = sobreEje(serie, meses, RES_DEDUCCION.has(campo));
    fueraDeEje(serie, meses).forEach((p) =>
      avisos.push(`Resultados: "${etiqueta}" tiene datos en ${p}, fuera del rango que muestra el portal (${meses[0]}—${meses[meses.length - 1]}).`)
    );
  }
  const controles = {
    margenBruto: filtrarEnEje(cuentas["Margen bruto (control)"] ?? {}, meses),
    ebitda: filtrarEnEje(cuentas["EBITDA (control)"] ?? {}, meses),
    utilidad: filtrarEnEje(cuentas["Utilidad del ejercicio (control)"] ?? {}, meses),
  };
  return { res, controles, avisos };
}

/* ---------- balance ---------- */

const BAL_MAP = {
  "Efectivo y equivalentes": "efectivo",
  "Cuentas por cobrar": "cxc",
  "Inventario": "inventario",
  "Otros activos corrientes": "otrosActivosCorr",
  "Activo fijo neto": "activoFijo",
  "Intangibles": "intangibles",
  "Otros activos no corrientes": "otrosActivosNoCorr",
  "Cuentas por pagar": "cxp",
  "Deuda financiera corto plazo": "deudaCP",
  "Otros pasivos corrientes": "otrosPasivosCorr",
  "Deuda financiera largo plazo": "deudaLP",
  "Otros pasivos no corrientes": "otrosPasivosNoCorr",
  "Capital pagado": "capital",
  "Resultados acumulados": "resultadosAcum",
};

function leerBalance(wb, meses, plan) {
  const ws = wb.Sheets["Balance"];
  const avisos = [];
  const errores = [];
  if (!ws) return { bal: null, avisos, errores };
  // La fila 3 es un encabezado fusionado "AÑO 2024" (una celda por bloque de
  // 12 meses, vacía en las demás columnas del merge) — no son los períodos.
  // Los períodos reales ("2024-1", "2024-2", …) están en la fila 4, junto
  // con "Cuenta" en la columna A. Con filaPeriodos=3, grilla() nunca
  // encontraba un período real: cada cuenta se leía igual (por nombre, fila
  // 4-30) pero con una serie vacía, así que el balance completo (de
  // cualquier empresa con plan completa) quedaba en 0 sin ningún error ni
  // aviso visible — verificado contra el Excel real de DO IT SPA, celda por
  // celda, comparando además con la copia local del contador antes de tocar
  // esto (no era un problema de Drive ni del archivo, era este desfase).
  const { cuentas } = grilla(ws, 4, 4, 30);
  const tieneDatos = Object.values(cuentas).some((s) => Object.values(s).some((v) => v !== 0));

  if (plan === "simplificada") {
    return { bal: null, avisos, errores };
  }
  if (!tieneDatos) {
    avisos.push("Plan completa sin datos en la hoja Balance.");
    return { bal: null, avisos, errores };
  }

  const bal = {};
  for (const [etiqueta, campo] of Object.entries(BAL_MAP)) {
    const serie = cuentas[etiqueta] ?? {};
    bal[campo] = sobreEje(serie, meses, false);
    fueraDeEje(serie, meses).forEach((p) =>
      avisos.push(`Balance: "${etiqueta}" tiene datos en ${p}, fuera del rango que muestra el portal.`)
    );
  }

  // No bloquea la importación: se guarda igual el balance tal como viene, pero
  // queda registrado para que el contador lo revise y lo corrija en el origen.
  const dif = cuentas["Diferencia · debe ser 0 (control)"] ?? {};
  Object.entries(dif).forEach(([p, v]) => {
    if (v !== 0) avisos.push(`El balance no cuadra en ${p}: "Diferencia · debe ser 0" da ${v}.`);
  });

  return { bal, avisos, errores };
}

/* ---------- F29 / IVA / Previred ---------- */

// Segundo cambio de plantilla: el contador separó el detalle de IVA (débito,
// crédito, remanente inicial/final, postergación) a una hoja "IVA" propia, y
// F29 quedó con una sola fila que consolida ese resultado ("Total IVA a
// pagar") más lo que nunca fue IVA (PPM, Retención, Impuesto único, Intereses
// y multas, F29 a pagar) — de 9 cuentas a 6. Etiquetas verificadas contra el
// Excel real con `accionInspeccionarExcel` (modo "buscar", no adivinadas) —
// "F29 a pagar" sigue con "p" minúscula. Ya se aplicó a todos los clientes.
const F29_MAP = {
  "Total IVA a pagar": "ivaTotalPagar", "PPM": "ppm", "Retención": "retencion",
  "Impuesto Unico": "impUnico", "Intereses y multas": "interesesMultas", "F29 a pagar": "aPagar",
  // Alias de la etiqueta vieja ("F29 a Pagar", con P mayúscula) — el archivo
  // de Servicios Odontológicos Andrea Rivas seguía con la plantilla de antes
  // de que el contador la bajara a minúscula en todos los demás; con eso
  // solo, "F29 a pagar" nunca calzaba y la pestaña Impuestos se veía
  // completamente vacía pese a tener PPM real. Igual que antes con
  // Comercializadora Eralon (mismo tipo de desfase de plantilla), verificado
  // con accionInspeccionarExcel (modo "buscar") contra el archivo real antes
  // de asumir nada. Apunta al mismo campo — solo una de las dos etiquetas
  // existe en cualquier archivo real, así que no hay ambigüedad.
  "F29 a Pagar": "aPagar",
};
// Tercer cambio de plantilla: el contador rehizo el signo de TODA la hoja
// F29 e IVA con un criterio intuitivo único — negativo es lo que corresponde
// PAGAR (un débito, una obligación), positivo es lo que corresponde RECIBIR o
// queda A FAVOR (un crédito). Verificado con accionInspeccionarExcel contra
// el archivo real de Comercializadora Eralon: "PPM"/"Impuesto Unico"/"F29 a
// pagar" vienen negativos; "IVA Credito Fiscal"/"Remanente inicial"/
// "Postergacion IVA" vienen positivos. Por eso NINGUNA cuenta de F29 ni de
// IVA se guarda con Math.abs() — se guarda tal cual viene, sin forzar
// ninguna a "siempre positiva", y es el frontend (F29_FILAS/IVA_FILAS en
// PortalDelucco.jsx) el que muestra el signo real sin invertirlo. Antes
// (plantilla anterior) el criterio era otro: "las deducciones vienen en
// negativo, se guarda el valor absoluto" — ya no aplica a estas dos hojas.
const IVA_DEDUCCION = new Set();
const IVA_MAP = {
  "IVA Debito Fiscal": "ivaDebito", "IVA Credito Fiscal": "ivaCredito",
  "Remanente inicial": "remanenteInicial", "Total": "totalNeto", "Remanente Final": "remanenteFinal",
  "Postergacion IVA": "postergacionIva", "Total IVA a pagar": "totalIvaPagar",
};
const PREVIRED_MAP = {
  "AFP": "afp", "Isapre": "isapre", "Mutual": "mutual", "SIS": "sis",
  "Seguro Social": "segSocial", "Seg Cesantia Trabajador": "cesTrab",
  "Seg Cesantia Empleador": "cesEmp", "Total Previred": "total",
};

function leerGrillaSimple(wb, hoja, mapa, meses, filaPeriodos, filaInicio, filaFin, deducciones = new Set()) {
  const ws = wb.Sheets[hoja];
  const avisos = [];
  const out = {};
  if (!ws) { for (const campo of Object.values(mapa)) out[campo] = meses.map(() => 0); return { out, avisos }; }
  const { cuentas } = grilla(ws, filaPeriodos, filaInicio, filaFin);
  // Dos etiquetas distintas pueden mapear al mismo campo (alias de una etiqueta
  // vieja de plantilla, ej. "F29 a Pagar" con P mayúscula). Si la etiqueta de
  // este alias no existe en ESTE archivo (`cuentas[etiqueta]` es undefined),
  // hay que dejar intacto lo que ya haya encontrado un alias anterior — NO
  // pisarlo con ceros. Antes, con `cuentas[etiqueta] ?? {}`, el alias que no
  // calzaba siempre corría igual y sobrescribía `out[campo]` con puros 0,
  // aunque el alias anterior sí hubiera encontrado datos reales: pasó de
  // verdad con Comercializadora Eralon, cuyo "F29 a pagar" (minúscula) se leía
  // bien pero terminaba en 0 porque el alias "F29 a Pagar" (mayúscula, que no
  // existe en su archivo) corría después y lo limpiaba.
  for (const [etiqueta, campo] of Object.entries(mapa)) {
    if (out[campo] === undefined) out[campo] = meses.map(() => 0);
    const serie = cuentas[etiqueta];
    if (!serie) continue;
    out[campo] = sobreEje(serie, meses, deducciones.has(campo));
    fueraDeEje(serie, meses).forEach((p) =>
      avisos.push(`${hoja}: "${etiqueta}" tiene datos en ${p}, fuera del rango que muestra el portal.`)
    );
  }
  return { out, avisos };
}

/* ---------- documentos (Proveedores / Clientes / Honorario / Remuneraciones) ---------- */

const SIGNO_DOC = { "61": -1, "56": 1 };

/** Agrupa filas de un libro de compras/ventas por contraparte y por período,
 *  aplicando el signo de nota de crédito/débito. */
function leerLibro(ws, { colTipoDoc, colPeriodo, colNombre, colMonto }) {
  const avisos = [];
  if (!ws) return { porEntidad: {}, avisos, tiposVistos: new Set() };
  const H = encabezados(ws);
  const req = [colTipoDoc, colPeriodo, colNombre, colMonto];
  const falta = req.filter((c) => H[c] === undefined);
  if (falta.length) {
    avisos.push(`Faltan columnas ${falta.join(", ")} (se esperaban: ${req.join(", ")}).`);
    return { porEntidad: {}, avisos, tiposVistos: new Set() };
  }
  const filas = XLSX.utils.sheet_to_json(ws, { header: 1, range: 1, blankrows: false });
  const porEntidad = {};
  const tiposVistos = new Set();
  for (const r of filas) {
    const periodo = norm(r[H[colPeriodo]]);
    if (!periodo) continue;
    const tipo = String(r[H[colTipoDoc]] ?? "").trim();
    if (tipo) tiposVistos.add(tipo);
    const signo = SIGNO_DOC[tipo] ?? 1;
    const monto = Math.abs(numero(r[H[colMonto]])) * signo;
    const nombre = norm(r[H[colNombre]]) || "(sin nombre)";
    porEntidad[nombre] ??= {};
    porEntidad[nombre][periodo] = (porEntidad[nombre][periodo] ?? 0) + monto;
  }
  return { porEntidad, avisos, tiposVistos };
}

/** Convierte {entidad: {periodo: monto}} al formato prov/cli: [{n, v:{idx: monto}}]. */
function aFormatoRanking(porEntidad, meses) {
  const idx = {}; meses.forEach((m, i) => (idx[m] = i));
  return Object.entries(porEntidad)
    .map(([n, serie]) => {
      const v = {};
      for (const [p, monto] of Object.entries(serie)) {
        if (idx[p] !== undefined && monto !== 0) v[String(idx[p])] = monto;
      }
      return { n, v };
    })
    .filter((e) => Object.keys(e.v).length > 0);
}

function leerHonorarios(wb, meses) {
  const ws = wb.Sheets["Honorario"];
  const avisos = [];
  const vacio = { honMes: { brutos: meses.map(() => 0), retenido: meses.map(() => 0), pagado: meses.map(() => 0), boletas: meses.map(() => 0) }, honTop: [] };
  if (!ws) return { ...vacio, avisos };
  const H = encabezados(ws);
  const req = ["Rut", "Nombre o Razón Social", "Brutos", "Retenido", "Pagado", "Año mes"];
  const falta = req.filter((c) => H[c] === undefined);
  if (falta.length) { avisos.push(`Honorario: faltan columnas ${falta.join(", ")}.`); return { ...vacio, avisos }; }
  const filas = XLSX.utils.sheet_to_json(ws, { header: 1, range: 1, blankrows: false });
  const brutos = {}, retenido = {}, pagado = {}, boletas = {};
  const porPersona = {};
  for (const r of filas) {
    const periodo = norm(r[H["Año mes"]]);
    if (!periodo) continue;
    if (H["Estado"] !== undefined && norm(r[H["Estado"]]) && norm(r[H["Estado"]]).toUpperCase() !== "VIGENTE") continue;
    const b = numero(r[H["Brutos"]]), ret = numero(r[H["Retenido"]]), pag = numero(r[H["Pagado"]]);
    brutos[periodo] = (brutos[periodo] ?? 0) + b;
    retenido[periodo] = (retenido[periodo] ?? 0) + ret;
    pagado[periodo] = (pagado[periodo] ?? 0) + pag;
    boletas[periodo] = (boletas[periodo] ?? 0) + 1;
    const nombre = norm(r[H["Nombre o Razón Social"]]) || "(sin nombre)";
    porPersona[nombre] ??= {};
    porPersona[nombre][periodo] = (porPersona[nombre][periodo] ?? 0) + b;
  }
  [brutos, retenido, pagado].forEach((serie) =>
    fueraDeEje(serie, meses).forEach((p) => avisos.push(`Honorario: hay boletas en ${p}, fuera del rango que muestra el portal.`))
  );
  return {
    honMes: {
      brutos: sobreEje(brutos, meses), retenido: sobreEje(retenido, meses),
      pagado: sobreEje(pagado, meses), boletas: sobreEje(boletas, meses),
    },
    honTop: aFormatoRanking(porPersona, meses),
    avisos,
  };
}

/** Encabezados reales de la hoja Remuneraciones (verificado contra el Excel de
 *  Artzuchel — no coincidían con los que se buscaban antes, "Rut cliente"/"Año
 *  mes"/"Monto Liquido"/"Previred"/"Impuesto Unico"/"Monto total", que no
 *  existen en la plantilla real: la hoja NUNCA se pudo leer para ninguna
 *  empresa, siempre quedaba "vacía" en silencio — trabajadores, líquido
 *  pagado y costo total empresa daban 0 para todos los clientes reales.
 *  "Costo total empresa" = líquido (ALCANCE LIQUIDO) + SII + Previred (columnas
 *  SII y PREVIRED, lo que la empresa entera al SII y a Previred por ese
 *  trabajador ese mes) — no hay una columna "Monto total" separada. */
function leerRemuneraciones(wb, meses) {
  const ws = wb.Sheets["Remuneraciones"];
  const avisos = [];
  const vacio = { remun: { liquido: meses.map(() => 0), previred: meses.map(() => 0), impUnico: meses.map(() => 0), total: meses.map(() => 0), personas: meses.map(() => 0) }, trabajadores: 0 };
  if (!ws) return { ...vacio, avisos };
  const H = encabezados(ws);
  const req = ["AÑO-MES", "R.U.T.", "ALCANCE LIQUIDO:", "SII", "PREVIRED", "IMPUESTO UNICO"];
  const falta = req.filter((c) => H[c] === undefined);
  if (falta.length) { avisos.push(`Remuneraciones: faltan columnas ${falta.join(", ")}.`); return { ...vacio, avisos }; }
  const filas = XLSX.utils.sheet_to_json(ws, { header: 1, range: 1, blankrows: false });
  const liquido = {}, previred = {}, impUnico = {}, total = {};
  const personasPorPeriodo = {};
  const rutsVistos = new Set();
  for (const r of filas) {
    const periodo = claveDeMes(r[H["AÑO-MES"]]) || norm(r[H["AÑO-MES"]]);
    if (!periodo) continue;
    const rut = normRut(r[H["R.U.T."]]);
    if (rut) { rutsVistos.add(rut); (personasPorPeriodo[periodo] ??= new Set()).add(rut); }
    const z = numero(r[H["ALCANCE LIQUIDO:"]]);
    const sii = numero(r[H["SII"]]);
    const previredMes = numero(r[H["PREVIRED"]]);
    liquido[periodo] = (liquido[periodo] ?? 0) + z;
    previred[periodo] = (previred[periodo] ?? 0) + previredMes;
    impUnico[periodo] = (impUnico[periodo] ?? 0) + numero(r[H["IMPUESTO UNICO"]]);
    total[periodo] = (total[periodo] ?? 0) + z + sii + previredMes;
  }
  const personas = {};
  for (const [p, set] of Object.entries(personasPorPeriodo)) personas[p] = set.size;
  return {
    remun: {
      liquido: sobreEje(liquido, meses), previred: sobreEje(previred, meses),
      impUnico: sobreEje(impUnico, meses), total: sobreEje(total, meses),
      personas: sobreEje(personas, meses),
    },
    trabajadores: rutsVistos.size,
    avisos,
  };
}

/* ---------- validaciones globales ---------- */

function validar({ ficha, res, controles, balErrores, balAvisos, avisos }) {
  const errores = [...balErrores];
  const todasAvisos = [...avisos, ...balAvisos];

  const ing = suma(Object.fromEntries((res.ingresos || []).map((v, i) => [i, v])));
  const mb = suma(controles.margenBruto);
  if (mb > ing + 1) {
    errores.push(
      `Margen bruto de control ($${mb.toLocaleString("es-CL")}) supera a los ingresos ` +
      `($${ing.toLocaleString("es-CL")}). Revisar el signo de Costo de ventas.`
    );
  }

  ["email", "clienteDesde", "contacto", "giro"].forEach((k) => {
    if (!ficha[k]) todasAvisos.push(`La ficha de Empresa no trae "${k}".`);
  });

  return { errores, avisos: todasAvisos };
}

/* ---------- orquestación: workbook -> resultado listo para escribir ---------- */

/**
 * Procesa un workbook ya leído (XLSX.read) contra el eje de meses del portal.
 * No toca Firestore ni Auth — devuelve todo lo necesario para que el llamador
 * decida qué escribir y cómo reportar el resultado.
 */
export function procesarWorkbook(wb, meses) {
  const lineas = [];
  const ficha = leerEmpresa(wb);
  if (!ficha.rut) {
    return {
      ficha, ok: false, errores: ["La hoja Empresa no trae RUT."], avisos: [],
      lineas: ["ERROR   La hoja Empresa no trae RUT."],
    };
  }

  const { res, controles, avisos: avRes } = leerResultados(wb, meses);
  const { bal, avisos: avBal, errores: errBal } = leerBalance(wb, meses, ficha.plan);
  const { out: f29, avisos: avF29 } = leerGrillaSimple(wb, "F29", F29_MAP, meses, 2, 3, 8);
  const { out: iva, avisos: avIva } = leerGrillaSimple(wb, "IVA", IVA_MAP, meses, 2, 3, 9, IVA_DEDUCCION);
  const { out: previred, avisos: avPrev } = leerGrillaSimple(wb, "Previred", PREVIRED_MAP, meses, 2, 3, 10);
  const honorarios = leerHonorarios(wb, meses);
  const { honMes, avisos: avHon } = honorarios;
  let { honTop } = honorarios;
  const { remun, trabajadores, avisos: avRemun } = leerRemuneraciones(wb, meses);

  const provRes = leerLibro(wb.Sheets["Proveedores"], { colTipoDoc: "Tipo Doc", colPeriodo: "Año Mes", colNombre: "Razon Social", colMonto: "Neto + Exento" });
  const cliRes = leerLibro(wb.Sheets["Clientes"], { colTipoDoc: "Tipo Doc", colPeriodo: "Año Mes", colNombre: "Nombre", colMonto: "Neto + Exento" });
  let prov = aFormatoRanking(provRes.porEntidad, meses);
  let cli = aFormatoRanking(cliRes.porEntidad, meses);

  const codigosDoc = new Set();
  const wsCod = wb.Sheets["Codigos"];
  if (wsCod) XLSX.utils.sheet_to_json(wsCod, { header: 1, range: 1 }).forEach((r) => r[0] != null && codigosDoc.add(String(r[0])));
  const tiposNoDocumentados = new Set(
    [...(provRes.tiposVistos ?? []), ...(cliRes.tiposVistos ?? [])].filter((t) => t && !codigosDoc.has(t))
  );

  // El contador puede traer contabilidad de antes de "Cliente desde" en el
  // Excel (por ejemplo, para tener el archivo completo aunque Delucco no le
  // haya llevado la contabilidad desde el principio) — el portal nunca debe
  // mostrarla. En vez de bloquear el import, se recorta acá mismo, para
  // TODAS las hojas con datos mensuales, y queda como aviso (no error).
  // Un teléfono chileno normalizado queda en "56" + 9 dígitos (11 en total).
  // Si no calza, se guarda igual (mejor tener un dato imperfecto que ninguno)
  // pero queda como aviso — Deluquito por WhatsApp no va a poder identificar
  // a esta empresa hasta que el contador corrija el número en el Excel.
  const avisosTelefono = [];
  if (ficha.telefonoCrudo && !/^56\d{9}$/.test(ficha.telefono)) {
    avisosTelefono.push(
      `El teléfono de contacto ("${ficha.telefonoCrudo}") no quedó en el formato esperado ` +
      `(56 + 9 dígitos) — revisa "Nimero de Contacto" en la hoja Empresa.`
    );
  }

  const avisosDesde = [];
  const idxDesde = idxClienteDesde(ficha.clienteDesde, meses);
  if (idxDesde > 0) {
    const mesesIgnorados = mesesConDatosPrevios([res, bal, f29, iva, previred, remun, honMes], meses, idxDesde);
    if (mesesIgnorados.length) {
      avisosDesde.push(
        `Se ignoró la contabilidad de ${mesesIgnorados.join(", ")} (antes de "Cliente desde", ` +
        `${ficha.clienteDesde}): el portal solo muestra desde esa fecha en adelante.`
      );
    }
    truncarSeries(res, idxDesde);
    truncarSeries(bal, idxDesde);
    truncarSeries(f29, idxDesde);
    truncarSeries(iva, idxDesde);
    truncarSeries(previred, idxDesde);
    truncarSeries(remun, idxDesde);
    truncarSeries(honMes, idxDesde);
    controles.margenBruto = truncarSerieObjeto(controles.margenBruto, meses, idxDesde);
    controles.ebitda = truncarSerieObjeto(controles.ebitda, meses, idxDesde);
    controles.utilidad = truncarSerieObjeto(controles.utilidad, meses, idxDesde);
    prov = truncarRanking(prov, idxDesde);
    cli = truncarRanking(cli, idxDesde);
    honTop = truncarRanking(honTop, idxDesde);
  }

  const { errores, avisos } = validar({
    ficha, res, controles, balErrores: errBal, balAvisos: avBal,
    avisos: [...avRes, ...avF29, ...avIva, ...avPrev, ...avHon, ...avRemun, ...provRes.avisos, ...cliRes.avisos, ...avisosDesde, ...avisosTelefono],
  });

  lineas.push(`${ficha.razonSocial || "(sin razón social)"}  ·  ${ficha.rut}`);
  lineas.push(`Plan ${ficha.plan} · ${ficha.estadoPago} · ${trabajadores} trabajadores con RUT en Remuneraciones`);
  errores.forEach((e) => lineas.push(`ERROR   ${e}`));
  avisos.forEach((a) => lineas.push(`aviso   ${a}`));
  if (tiposNoDocumentados.size) lineas.push(`aviso   Tipo(s) de documento sin registrar en la hoja Codigos: ${[...tiposNoDocumentados].join(", ")} (se sumaron igual, como el resto).`);
  if (!errores.length && !avisos.length && !tiposNoDocumentados.size) lineas.push("Sin observaciones.");

  const ingTot = suma(Object.fromEntries(res.ingresos.map((v, i) => [i, v])));
  const cosTot = suma(Object.fromEntries(res.costoVentas.map((v, i) => [i, v])));
  lineas.push(
    `Ingresos $${ingTot.toLocaleString("es-CL")}  ·  Costo ventas ($${cosTot.toLocaleString("es-CL")})  ·  ` +
    `Proveedores ${prov.length}  ·  Clientes ${cli.length}  ·  Boletas honorarios ${honMes.boletas.reduce((a, b) => a + b, 0)}`
  );

  return {
    ficha, ok: errores.length === 0, errores, avisos, tiposNoDocumentados, lineas,
    trabajadores, res, bal, prov, cli, f29, iva, previred, remun, honMes, honTop,
  };
}

/** Campos de empresas/{rut} que sí vienen del Excel y se reemplazan en cada
 *  importación; todo lo demás de la ficha previa se conserva. */
const CAMPOS_CONTABLES = new Set(["res", "bal", "prov", "cli", "f29", "iva", "previred", "remun", "honMes", "honTop"]);

/** Arma el documento final de empresas/{rut} a partir de lo que devolvió
 *  procesarWorkbook() y del documento previo (si existía). */
export function construirEmpresaData(r, previa) {
  return {
    // Todo lo que NO es contabilidad de la ficha previa se conserva tal cual:
    // el importador escribe con set() sin merge, y campos que fijan otras
    // partes del sistema (autocobro, tarjeta, flowCustomerId, cicloSuscripcion,
    // ultimoCicloPagado, ultimoPlanCobrado, transferenciaEnRevision, …) se
    // perderían en cada reimportación del Excel. Van primero para que los
    // campos explícitos de más abajo tengan la última palabra.
    ...(previa ? Object.fromEntries(Object.entries(previa).filter(([k]) => !CAMPOS_CONTABLES.has(k))) : {}),
    razonSocial: r.ficha.razonSocial,
    giro: r.ficha.giro,
    contacto: r.ficha.contacto,
    email: r.ficha.email,
    // A diferencia de estadoPago/proximoCobro (que se congelan tras la primera
    // importación porque el sistema de pagos los actualiza por su cuenta), el
    // teléfono no lo escribe nada más que este importador — se refresca en
    // cada reimportación igual que razonSocial/giro/email. Si esta vez el
    // Excel no trae uno válido, se conserva el que ya había en vez de borrarlo.
    telefono: r.ficha.telefono || (previa ? previa.telefono ?? "" : ""),
    plan: r.ficha.plan,
    // "Estado pago" del Excel, igual que "Fecha de cobro inicial" más abajo,
    // solo se usa para la primera importación — una vez creada la empresa, el
    // webhook de Flow es quien marca "pagada" de verdad tras un cobro
    // confirmado. Si se siguiera copiando del Excel en cada reimportación,
    // subir la planilla con el estado viejo (por ejemplo para actualizar otro
    // dato cualquiera) le pisaría a una empresa que ya pagó electrónicamente.
    estadoPago: previa ? previa.estadoPago : r.ficha.estadoPago,
    trabajadores: r.trabajadores,
    // Mismo criterio: "Fecha de cobro inicial" del Excel solo se usa para la
    // primera importación de una empresa nueva — una vez creada, la fecha real
    // la calcula y avanza el sistema de pagos (proximoCobroTras, en cada cobro
    // confirmado). Reimportar debe conservar lo que ya tiene, no lo del Excel.
    proximoCobro: previa ? previa.proximoCobro : r.ficha.proximoCobro,
    clienteDesde: r.ficha.clienteDesde,
    debeCambiarClave: previa ? previa.debeCambiarClave !== false : true,
    // Igual criterio que debeCambiarClave: reimportar el Excel de una empresa
    // no debe reactivarle el acceso solo porque el contador subió un archivo
    // nuevo — pausar/reactivar es una decisión aparte (panel de admin), que
    // no tiene ninguna relación con la contabilidad del mes.
    accesoSuspendido: previa ? (previa.accesoSuspendido ?? false) : false,
    res: r.res, bal: r.bal, prov: r.prov, cli: r.cli, f29: r.f29, iva: r.iva,
    previred: r.previred, remun: r.remun, honMes: r.honMes, honTop: r.honTop,
  };
}

/** Ficha vacía (todo en 0) para crear una empresa a mano desde el panel de
 *  administración, sin pasar por un Excel — misma forma exacta que
 *  construyen leerResultados/leerGrillaSimple/leerHonorarios/
 *  leerRemuneraciones cuando la hoja correspondiente no existe, para que el
 *  portal (que espera esa forma siempre) no tenga que distinguir "empresa
 *  sin Excel todavía" como un caso especial. */
export function empresaVacia(meses) {
  const vaciar = (mapa) => Object.fromEntries(Object.values(mapa).map((campo) => [campo, meses.map(() => 0)]));
  return {
    res: vaciar(RES_MAP),
    bal: null,
    f29: vaciar(F29_MAP),
    iva: vaciar(IVA_MAP),
    previred: vaciar(PREVIRED_MAP),
    remun: {
      liquido: meses.map(() => 0), previred: meses.map(() => 0),
      impUnico: meses.map(() => 0), total: meses.map(() => 0), personas: meses.map(() => 0),
    },
    honMes: {
      brutos: meses.map(() => 0), retenido: meses.map(() => 0),
      pagado: meses.map(() => 0), boletas: meses.map(() => 0),
    },
    prov: [], cli: [], honTop: [],
  };
}

/** Lee meta/config; si no existe, la bootstrapea con la ventana ya validada. */
export async function obtenerMeses(db) {
  const snap = await db.doc("meta/config").get();
  if (snap.exists) return snap.data().meses || MESES_BOOTSTRAP;
  await db.doc("meta/config").set({ meses: MESES_BOOTSTRAP });
  return MESES_BOOTSTRAP;
}

/** Crea el usuario de Auth + el mapeo usuarios/{uid} para una empresa nueva.
 *  Si el correo ya tiene usuario (reimport tras un fallo a medio camino), lo
 *  reutiliza en vez de fallar. El rut queda además como custom claim del
 *  token de Auth — storage.rules lo usa para validar a qué carpeta de
 *  certificados puede escribir cada empresa, sin tener que leer Firestore. */
export async function aprovisionarUsuario(authAdmin, db, rut, email) {
  let user;
  try {
    user = await authAdmin.getUserByEmail(email);
    return { uid: user.uid, claveTemporal: null };
  } catch (e) {
    if (e.code !== "auth/user-not-found") throw e;
  }
  const claveTemporal = generarClaveTemporal();
  user = await authAdmin.createUser({ email, password: claveTemporal, displayName: rut });
  await authAdmin.setCustomUserClaims(user.uid, { rut });
  await db.doc(`usuarios/${user.uid}`).set({ rut });
  return { uid: user.uid, claveTemporal };
}
