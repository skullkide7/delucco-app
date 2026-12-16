/**
 * Herramientas del conector MCP — funciones PURAS sobre el contexto que ya
 * pasó por contextoEmpresaParaIA (lib/acceso-empresa.mjs). Nunca reciben
 * empresas/{rut} completo ni un rut: quién es la empresa lo decide
 * servidor.mjs a partir del token, antes de llamar a cualquiera de estas.
 *
 * A diferencia de Deluquito (donde el prompt le explica a Gemini las rarezas
 * de signo del Excel), acá no controlamos el prompt de Claude — así que los
 * números salen ya presentados como los ve el cliente en el portal: mismo
 * cálculo que serieMensual()/serieBalance() de src/PortalDelucco.jsx. Si se
 * cambia la fórmula allá, cambiarla acá también.
 */

/* ---------- eje de meses ---------- */

/** "2026-03", "2026-3" o "2026/3" → "2026-3" (formato de meta/config.meses). */
export function normalizarMes(txt) {
  const m = String(txt ?? "").trim().match(/^(\d{4})\D+(\d{1,2})$/);
  if (!m) return null;
  const mes = Number(m[2]);
  if (mes < 1 || mes > 12) return null;
  return `${m[1]}-${mes}`;
}

const mesBonito = (ym) => { const [a, m] = ym.split("-"); return `${a}-${m.padStart(2, "0")}`; };

/** Último índice del eje con algún movimiento real en resultados (los meses
 *  futuros del eje vienen en 0 y no deben contar como "el último mes"). */
export function ultimoIdxConDatos(ctx) {
  const r = ctx.resultados || {};
  for (let i = ctx.meses.length - 1; i >= 0; i--) {
    if (Object.values(r).some((serie) => Array.isArray(serie) && serie[i])) return i;
  }
  return -1;
}

/** Índices del eje entre desde y hasta (inclusive). Por defecto, los 12 meses
 *  que terminan en el último mes con datos. Lanza un Error legible si el
 *  rango no calza con el eje. */
export function rangoIdx(ctx, desde, hasta) {
  const ult = ultimoIdxConDatos(ctx);
  if (ult < 0) throw new Error("Todavía no hay contabilidad cargada para esta empresa.");
  const idxDe = (txt, nombre) => {
    if (!txt) return null;
    const ym = normalizarMes(txt);
    if (!ym) throw new Error(`"${nombre}" debe tener formato AAAA-MM (por ejemplo 2026-03).`);
    const i = ctx.meses.indexOf(ym);
    if (i < 0) throw new Error(`No hay datos para ${mesBonito(ym)}. Meses disponibles: ${mesBonito(ctx.meses[0])} a ${mesBonito(ctx.meses[ult])}.`);
    return i;
  };
  let h = idxDe(hasta, "hasta") ?? ult;
  let d = idxDe(desde, "desde") ?? Math.max(0, h - 11);
  if (d > h) [d, h] = [h, d];
  if (h - d + 1 > 36) throw new Error("El rango máximo es de 36 meses por consulta.");
  return Array.from({ length: h - d + 1 }, (_, k) => d + k);
}

/* ---------- estado de resultados ---------- */

/** Mismo cálculo que serieMensual() del portal. Montos en CLP, gastos en
 *  positivo (son lo que se resta), utilidad con su signo real. */
export function filaResultados(ctx, i) {
  const r = ctx.resultados || {};
  const v = (k) => r[k]?.[i] || 0;
  const ingresos = v("ingresos") + v("otrosIngresos");
  const costoVentas = v("costoVentas");
  const gastosAdministracion = v("remuneraciones") + v("arriendos") + v("serviciosBasicos")
    + v("marketing") + v("honorarios") + v("otrosGastos");
  const margenBruto = ingresos - costoVentas;
  const ebitda = margenBruto - gastosAdministracion;
  const ebit = ebitda - v("depreciacion") - v("amortizacion");
  const utilidad = ebit + v("ingresosNoOperacionales") - v("gastosNoOperacionales") - v("multasIntereses")
    + v("otrasGananciasPerdidas") - v("gastosFinancieros") - v("impuestos");
  return {
    mes: mesBonito(ctx.meses[i]),
    ingresosPorVentas: v("ingresos"), otrosIngresosOperacionales: v("otrosIngresos"), ingresosTotales: ingresos,
    costoDeVentas: costoVentas, margenBruto,
    remuneraciones: v("remuneraciones"), arriendos: v("arriendos"), serviciosBasicos: v("serviciosBasicos"),
    marketingYVentas: v("marketing"), honorariosYAsesorias: v("honorarios"), otrosGastosAdministracion: v("otrosGastos"),
    gastosAdministracionTotal: gastosAdministracion, ebitda,
    depreciacion: v("depreciacion"), amortizacion: v("amortizacion"), ebit,
    ingresosNoOperacionales: v("ingresosNoOperacionales"), gastosNoOperacionales: v("gastosNoOperacionales"),
    multasEIntereses: v("multasIntereses"), otrasGananciasPerdidas: v("otrasGananciasPerdidas"),
    gastosFinancieros: v("gastosFinancieros"), impuestoALaRenta: v("impuestos"),
    utilidad, capex: v("capex"),
  };
}

const CAMPOS_NO_SUMABLES = new Set(["mes"]);
function totalizar(filas) {
  const t = {};
  for (const f of filas) for (const [k, n] of Object.entries(f)) {
    if (CAMPOS_NO_SUMABLES.has(k) || typeof n !== "number") continue;
    t[k] = (t[k] || 0) + n;
  }
  return t;
}

export function estadoResultados(ctx, { desde, hasta } = {}) {
  const idxs = rangoIdx(ctx, desde, hasta);
  const meses = idxs.map((i) => filaResultados(ctx, i));
  const total = totalizar(meses);
  total.margenBrutoPct = total.ingresosTotales ? +(100 * total.margenBruto / total.ingresosTotales).toFixed(1) : null;
  total.margenUtilidadPct = total.ingresosTotales ? +(100 * total.utilidad / total.ingresosTotales).toFixed(1) : null;
  return { moneda: "CLP", periodo: { desde: meses[0].mes, hasta: meses[meses.length - 1].mes }, totalPeriodo: total, meses };
}

/* ---------- balance ---------- */

const ACTIVOS = ["efectivo", "cxc", "inventario", "otrosActivosCorr", "activoFijo", "intangibles", "otrosActivosNoCorr"];
const ACREEDORAS = ["cxp", "deudaCP", "otrosPasivosCorr", "deudaLP", "otrosPasivosNoCorr", "capital", "resultadosAcum"];

/** Mismo criterio que serieBalance() del portal: detecta por empresa si las
 *  cuentas acreedoras vienen en negativo (activo + pasivo + patrimonio = 0)
 *  y en ese caso las invierte, para presentar todo en positivo. */
function signoAcreedoras(b, n) {
  let sumaMas = 0, sumaMenos = 0;
  for (let i = 0; i < n; i++) {
    const a = ACTIVOS.reduce((s, k) => s + (b[k]?.[i] || 0), 0);
    const p = ACREEDORAS.reduce((s, k) => s + (b[k]?.[i] || 0), 0);
    sumaMas += Math.abs(a + p); sumaMenos += Math.abs(a - p);
  }
  return sumaMas < sumaMenos ? -1 : 1;
}

export function balance(ctx, { mes } = {}) {
  const b = ctx.balance;
  if (!b) {
    return { disponible: false, motivo: ctx.plan === "contabilidad simplificada"
      ? "El plan contratado es contabilidad simplificada, que no incluye balance general."
      : "El contador todavía no ha cargado el balance de esta empresa." };
  }
  const [i] = rangoIdx(ctx, mes, mes);
  const s = signoAcreedoras(b, ctx.meses.length);
  const a = (k) => b[k]?.[i] || 0;
  const p = (k) => (b[k]?.[i] ? s * b[k][i] : 0);
  const activoCorriente = a("efectivo") + a("cxc") + a("inventario") + a("otrosActivosCorr");
  const activoNoCorriente = a("activoFijo") + a("intangibles") + a("otrosActivosNoCorr");
  const pasivoCorriente = p("cxp") + p("deudaCP") + p("otrosPasivosCorr");
  const pasivoNoCorriente = p("deudaLP") + p("otrosPasivosNoCorr");
  // En el portal resultadosAcum queda positivo = utilidades acumuladas tras
  // invertir el signo; si es negativo, son pérdidas acumuladas.
  const patrimonio = p("capital") + p("resultadosAcum");
  return {
    disponible: true, moneda: "CLP", mes: mesBonito(ctx.meses[i]),
    nota: "Foto al cierre del mes. Activos, pasivos y patrimonio en positivo (activo = pasivo + patrimonio). Resultados acumulados negativo = pérdidas acumuladas.",
    activos: {
      efectivoYEquivalentes: a("efectivo"), cuentasPorCobrar: a("cxc"), inventario: a("inventario"),
      otrosActivosCorrientes: a("otrosActivosCorr"), totalActivoCorriente: activoCorriente,
      activoFijoNeto: a("activoFijo"), intangibles: a("intangibles"), otrosActivosNoCorrientes: a("otrosActivosNoCorr"),
      totalActivoNoCorriente: activoNoCorriente, totalActivos: activoCorriente + activoNoCorriente,
    },
    pasivos: {
      cuentasPorPagar: p("cxp"), deudaFinancieraCortoPlazo: p("deudaCP"), otrosPasivosCorrientes: p("otrosPasivosCorr"),
      totalPasivoCorriente: pasivoCorriente,
      deudaFinancieraLargoPlazo: p("deudaLP"), otrosPasivosNoCorrientes: p("otrosPasivosNoCorr"),
      totalPasivoNoCorriente: pasivoNoCorriente, totalPasivos: pasivoCorriente + pasivoNoCorriente,
    },
    patrimonio: { capitalPagado: p("capital"), resultadosAcumulados: p("resultadosAcum"), totalPatrimonio: patrimonio },
    indicadores: {
      capitalDeTrabajo: activoCorriente - pasivoCorriente,
      razonCorriente: pasivoCorriente ? +(activoCorriente / pasivoCorriente).toFixed(2) : null,
      deudaFinanciera: p("deudaCP") + p("deudaLP"),
      pasivosSobrePatrimonio: patrimonio ? +((pasivoCorriente + pasivoNoCorriente) / patrimonio).toFixed(2) : null,
    },
  };
}

/* ---------- impuestos (F29 + IVA) ---------- */

/** En las hojas F29/IVA el contador usa: negativo = corresponde PAGAR,
 *  positivo = queda A FAVOR. Para que Claude no tenga que adivinarlo, cada
 *  monto sale como { monto (siempre ≥ 0), sentido }. */
const conSentido = (n) => ({ monto: Math.abs(n || 0), sentido: !n ? "sin movimiento" : n < 0 ? "a pagar" : "a favor" });

export function impuestos(ctx, { desde, hasta } = {}) {
  const idxs = rangoIdx(ctx, desde, hasta);
  const f = ctx.f29 || {}, v = ctx.iva || {};
  const meses = idxs.map((i) => ({
    mes: mesBonito(ctx.meses[i]),
    iva: {
      ivaDebitoFiscal: conSentido(v.ivaDebito?.[i]), ivaCreditoFiscal: conSentido(v.ivaCredito?.[i]),
      remanenteInicial: conSentido(v.remanenteInicial?.[i]), postergacionIva: conSentido(v.postergacionIva?.[i]),
      remanenteParaElMesSiguiente: Math.abs(v.remanenteFinal?.[i] || 0),
      totalIvaAPagar: conSentido(v.totalIvaPagar?.[i]),
    },
    f29: {
      totalIva: conSentido(f.ivaTotalPagar?.[i]), ppm: conSentido(f.ppm?.[i]),
      retencionHonorarios: conSentido(f.retencion?.[i]), impuestoUnicoTrabajadores: conSentido(f.impUnico?.[i]),
      interesesYMultas: conSentido(f.interesesMultas?.[i]),
      totalF29: conSentido(f.aPagar?.[i]),
    },
  }));
  const pagado = idxs.reduce((s, i) => s + Math.max(0, -(f.aPagar?.[i] || 0)), 0);
  return {
    moneda: "CLP", periodo: { desde: meses[0].mes, hasta: meses[meses.length - 1].mes },
    totalF29APagarEnElPeriodo: pagado, meses,
  };
}

/* ---------- remuneraciones / honorarios ---------- */

export function remuneraciones(ctx, { desde, hasta } = {}) {
  const idxs = rangoIdx(ctx, desde, hasta);
  const r = ctx.remuneraciones || {}, h = ctx.honorarios || {}, pr = ctx.previred || {};
  const meses = idxs.map((i) => ({
    mes: mesBonito(ctx.meses[i]),
    trabajadores: r.personas?.[i] || 0,
    liquidoPagado: r.liquido?.[i] || 0,
    previred: r.previred?.[i] || 0,
    impuestoUnico: r.impUnico?.[i] || 0,
    costoTotalEmpresa: r.total?.[i] || 0,
    detallePrevired: {
      afp: pr.afp?.[i] || 0, isapre: pr.isapre?.[i] || 0, mutual: pr.mutual?.[i] || 0, sis: pr.sis?.[i] || 0,
      seguroSocial: pr.segSocial?.[i] || 0, cesantiaTrabajador: pr.cesTrab?.[i] || 0,
      cesantiaEmpleador: pr.cesEmp?.[i] || 0, total: pr.total?.[i] || 0,
    },
    honorarios: {
      boletas: h.boletas?.[i] || 0, brutos: h.brutos?.[i] || 0,
      retenido: h.retenido?.[i] || 0, pagado: h.pagado?.[i] || 0,
    },
  }));
  return {
    moneda: "CLP", periodo: { desde: meses[0].mes, hasta: meses[meses.length - 1].mes },
    trabajadoresConContrato: ctx.trabajadoresConContrato || 0,
    honorariosPorPersona: ranking(ctx.honorariosPorPersona, idxs, 10),
    meses,
  };
}

/* ---------- clientes / proveedores ---------- */

/** Mismo criterio que ranking() del portal: suma el período, deja solo montos
 *  positivos (las notas de crédito ya vienen restadas) y ordena de mayor a menor. */
function ranking(lista, idxs, n) {
  return (lista || [])
    .map((e) => ({ nombre: e.n, monto: idxs.reduce((a, i) => a + (e.v?.[String(i)] || 0), 0) }))
    .filter((x) => x.monto > 0).sort((a, b) => b.monto - a.monto).slice(0, n);
}

export function clientesProveedores(ctx, { desde, hasta, cantidad } = {}) {
  const idxs = rangoIdx(ctx, desde, hasta);
  const n = Math.min(Math.max(Number(cantidad) || 10, 1), 30);
  return {
    moneda: "CLP", periodo: { desde: mesBonito(ctx.meses[idxs[0]]), hasta: mesBonito(ctx.meses[idxs[idxs.length - 1]]) },
    nota: "Montos netos de notas de crédito, según libros de compras y ventas del SII.",
    principalesClientes: ranking(ctx.principalesClientes, idxs, n),
    principalesProveedores: ranking(ctx.principalesProveedores, idxs, n),
  };
}

/* ---------- resumen ---------- */

export function resumenEmpresa(ctx) {
  const ult = ultimoIdxConDatos(ctx);
  const ficha = {
    razonSocial: ctx.empresa, giro: ctx.giro || null, plan: ctx.plan,
    clienteDeDeluccoDesde: ctx.clienteDesdeDelucco || null,
    trabajadoresConContrato: ctx.trabajadoresConContrato || 0,
  };
  if (ult < 0) return { ficha, contabilidad: "Todavía no hay contabilidad cargada." };

  const [anio, mesNum] = ctx.meses[ult].split("-").map(Number);
  const idxAnio = (a) => ctx.meses.map((m, i) => [m, i])
    .filter(([m]) => { const [ma, mm] = m.split("-").map(Number); return ma === a && mm <= mesNum; })
    .map(([, i]) => i);
  const acumular = (idxs) => {
    const t = totalizar(idxs.map((i) => filaResultados(ctx, i)));
    return { ingresos: t.ingresosTotales || 0, margenBruto: t.margenBruto || 0, ebitda: t.ebitda || 0, utilidad: t.utilidad || 0 };
  };
  const actual = acumular(idxAnio(anio));
  const anterior = idxAnio(anio - 1).length ? acumular(idxAnio(anio - 1)) : null;
  const ultimoMes = filaResultados(ctx, ult);
  const f29Ult = ctx.f29?.aPagar?.[ult] || 0;

  return {
    ficha, moneda: "CLP",
    mesesDisponibles: { desde: mesBonito(ctx.meses[0]), hasta: mesBonito(ctx.meses[ult]) },
    ultimoMes: {
      mes: ultimoMes.mes, ingresos: ultimoMes.ingresosTotales, margenBruto: ultimoMes.margenBruto,
      ebitda: ultimoMes.ebitda, utilidad: ultimoMes.utilidad,
      f29: conSentido(f29Ult),
      efectivoAlCierre: ctx.balance ? (ctx.balance.efectivo?.[ult] || 0) : null,
    },
    acumuladoDelAnio: { periodo: `enero a ${mesBonito(ctx.meses[ult])}`, ...actual },
    mismoPeriodoAnioAnterior: anterior,
  };
}

/* ---------- registro para el servidor MCP ---------- */

const DESDE = "Mes inicial, formato AAAA-MM. Si se omite: 11 meses antes de 'hasta'.";
const HASTA = "Mes final, formato AAAA-MM. Si se omite: el último mes con contabilidad cargada.";

/** Definición de cada tool, independiente del SDK (servidor.mjs le pone el
 *  schema de zod). `fn(ctx, args)` siempre recibe el contexto ya recortado de
 *  la empresa del token — ninguna tool acepta un rut. */
export const HERRAMIENTAS = [
  {
    nombre: "resumen_empresa", titulo: "Resumen de la empresa",
    descripcion: "Ficha de la empresa y sus cifras clave: último mes cargado, acumulado del año y mismo período del año anterior.",
    args: {}, fn: resumenEmpresa,
  },
  {
    nombre: "estado_resultados", titulo: "Estado de resultados",
    descripcion: "Estado de resultados mes a mes y total del período: ingresos, costo de ventas, margen bruto, gastos de administración por cuenta, EBITDA, EBIT, no operacionales, impuesto a la renta y utilidad.",
    args: { desde: DESDE, hasta: HASTA }, fn: estadoResultados,
  },
  {
    nombre: "balance", titulo: "Balance general",
    descripcion: "Balance general al cierre de un mes (activos, pasivos, patrimonio) con capital de trabajo y razón corriente. Solo existe para el plan de contabilidad completa.",
    args: { mes: "Mes del balance, formato AAAA-MM. Si se omite: el último mes con contabilidad cargada." }, fn: balance,
  },
  {
    nombre: "impuestos", titulo: "Impuestos (F29 e IVA)",
    descripcion: "Formulario 29 e IVA mes a mes: IVA débito y crédito, remanente, postergación, PPM, retenciones, impuesto único y total F29. Cada monto indica si es 'a pagar' o 'a favor'.",
    args: { desde: DESDE, hasta: HASTA }, fn: impuestos,
  },
  {
    nombre: "remuneraciones", titulo: "Remuneraciones y honorarios",
    descripcion: "Trabajadores, líquido pagado, Previred (con detalle), impuesto único y costo total empresa mes a mes; boletas de honorarios y principales prestadores.",
    args: { desde: DESDE, hasta: HASTA }, fn: remuneraciones,
  },
  {
    nombre: "clientes_proveedores", titulo: "Principales clientes y proveedores",
    descripcion: "Ranking de los principales clientes (ventas) y proveedores (compras) del período.",
    args: { desde: DESDE, hasta: HASTA, cantidad: "Cuántos de cada uno (1 a 30, por defecto 10)." },
    fn: clientesProveedores,
  },
];

export const INSTRUCCIONES_SERVIDOR = `Conector de Delucco (Luco y Castro Consultores Auditores Limitada): la contabilidad que el contador de Delucco procesa cada mes para la empresa de la persona conectada. Solo hay UNA empresa por cuenta: no existe forma de consultar otra.
- Todos los montos son pesos chilenos (CLP) enteros. Al responder, usa formato chileno ($1.234.567) y la notación contable del portal: lo que resta va entre paréntesis.
- Los meses van en formato AAAA-MM. La contabilidad se carga mes a mes, así que el último mes puede tener uno o dos meses de desfase respecto de hoy: dilo si la persona pregunta por un mes que todavía no está.
- Para razones sobre varios meses (márgenes, etc.) divide las sumas del período, nunca promedies razones mensuales.
- No inventes cifras: si un dato no está en las herramientas, dilo y sugiere escribir a contacto@delucco.cl.
- Estos datos son la contabilidad que procesa Delucco, solo de lectura: no son asesoría financiera, tributaria ni legal. Si la persona va a tomar una decisión importante con ellos (un crédito, una inversión, un pago al SII, despidos), recuérdale en una frase que lo valide con su contador de Delucco antes de actuar.`;
