/**
 * Importador automático desde Google Drive
 * ==========================================
 * Corre sola cada 30 minutos: revisa la carpeta "por procesar y con
 * errores/" (única carpeta que se escanea — ver más abajo por qué) dentro de
 * una carpeta de Drive compartida por los contadores, y por cada .xlsx corre
 * la misma validación/importación que `npm run importar` (misma lógica, en
 * scripts/lib/importador-core.mjs — se copia a ./lib/ antes de cada deploy,
 * ver package.json "predeploy").
 *
 * El contador sube los .xlsx nuevos directo a "por procesar y con errores/"
 * — ya no a la raíz de la carpeta compartida. Ahí también quedan, con el
 * mismo nombre "<rut>.xlsx", los que fallaron la validación: para
 * reintentar, basta con corregir ese mismo archivo en el lugar, sin subir
 * nada aparte. Por archivo:
 *  · Se descarga desde Drive y se procesa igual que el CLI.
 *  · Si valida bien: se escribe en Firestore (mismas reglas que el CLI — crea
 *    el usuario de Auth si la empresa es nueva, conserva clave si ya existía),
 *    y el archivo se mueve a "procesados/" renombrado a "<rut>.xlsx" (rut sin
 *    puntos), con un "<rut>.xlsx-resultado.txt" al lado con el resumen —
 *    saliendo así de "por procesar y con errores/".
 *  · Si hay un error de validación: no se escribe nada, el archivo se queda
 *    (o se deja, renombrado, si acaba de llegar) en "por procesar y con
 *    errores/" con su propio "...-resultado.txt" explicando qué falló.
 *  · El nombre con que el contador subió el archivo no se conserva en ninguna
 *    parte: solo importa a qué empresa (rut) pertenece. Cada carpeta destino
 *    solo puede tener UN archivo por rut — si ya había uno (de una corrida
 *    anterior, exitosa o no), esta corrida SOBRESCRIBE su contenido (Drive
 *    guarda la versión anterior en su propio historial de versiones); nunca
 *    se genera un "<rut> (1).xlsx". Excepción: un archivo sin rut
 *    identificable (Excel sin la hoja Empresa, por ejemplo) no tiene con qué
 *    emparejarse, así que nunca se sobrescribe — cada uno queda aparte como
 *    "sin-rut.xlsx", "sin-rut (1).xlsx", etc.
 *  · Por qué UNA sola carpeta de entrada, y no una para lo nuevo y otra para
 *    lo que falló: con dos carpetas era posible que alguien corrigiera el
 *    archivo viejo de errores/ mientras otra persona, sin saberlo, ya había
 *    subido una corrección distinta a la raíz — y el que se procesara último
 *    pisaba en procesados/ el trabajo del otro, sin avisar. Con una sola
 *    carpeta, el mismo rut solo puede aparecer dos veces a la vez si alguien
 *    sube o deja un segundo archivo para la misma empresa sin borrar el
 *    primero — un error mucho más fácil de notar y evitar. Antes de procesar
 *    nada, cada corrida agrupa TODOS los archivos de la carpeta por rut: si
 *    alguno se repite, NINGUNO de los dos se procesa (nada se mueve, nada se
 *    escribe en Firestore) — cada uno queda con su nombre actual y una nota
 *    de alerta al lado, y además se avisa por correo a contacto@delucco.cl,
 *    hasta que alguien borre o corrija uno de los dos a mano.
 *
 * Requiere:
 *  · Una carpeta dentro de una Unidad compartida de Google Workspace (las
 *    cuentas de servicio no tienen cuota propia en "Mi unidad" normal, así que
 *    no pueden crear archivos ahí — solo en Unidades compartidas).
 *  · El service account agregado como miembro de esa Unidad compartida con rol
 *    "Content manager" (o superior).
 *  · La API de Google Drive habilitada en el proyecto.
 */

import { onSchedule } from "firebase-functions/v2/scheduler";
import { onDocumentCreated, onDocumentUpdated } from "firebase-functions/v2/firestore";
import { onRequest } from "firebase-functions/v2/https";
import { defineSecret } from "firebase-functions/params";
import { logger } from "firebase-functions";
import { initializeApp } from "firebase-admin/app";
import { getFirestore, FieldValue } from "firebase-admin/firestore";
import { getAuth } from "firebase-admin/auth";
import { getStorage } from "firebase-admin/storage";
import { google } from "googleapis";
import { createGoogle } from "@ai-sdk/google";
import { generateText, stepCountIs } from "ai";
import * as XLSX from "xlsx";
import { createHmac, timingSafeEqual } from "node:crypto";
import {
  procesarWorkbook, construirEmpresaData, obtenerMeses, aprovisionarUsuario,
  ultimoMesConDatos, limitarAMesActual, extenderEje, leerEmpresa,
  generarClaveTemporal, empresaVacia, normalizarRut, normalizarTelefono,
} from "./lib/importador-core.mjs";
import { contextoEmpresaParaIA } from "./lib/acceso-empresa.mjs";
import { crearManejadorMcp } from "./mcp/servidor.mjs";

initializeApp();
const db = getFirestore();
const authAdmin = getAuth();

const SERVICE_ACCOUNT = "firebase-adminsdk-fbsvc@delucco.iam.gserviceaccount.com";
const XLSX_MIME = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

const RESEND_API_KEY = defineSecret("RESEND_API_KEY");
const REMITENTE = "Portal Delucco <no-reply@delucco.cl>";
const DESTINO_CONTACTO = "contacto@delucco.cl";
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

async function enviarPorResend(apiKey, payload) {
  const resp = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  if (!resp.ok) {
    const detalle = await resp.text().catch(() => "");
    throw new Error(`Resend respondió ${resp.status}: ${detalle}`);
  }
}

async function driveClient() {
  const auth = new google.auth.GoogleAuth({ scopes: ["https://www.googleapis.com/auth/drive"] });
  return google.drive({ version: "v3", auth });
}

/** Nombre con el que queda el archivo en procesados/ o errores/ cuando SÍ
 *  hay rut: solo el rut, nunca el nombre con que lo subió el contador ni
 *  una fecha — la fecha de la última actualización ya la maneja Drive/el
 *  sistema de archivos solo. */
function nombreDestino(rut) {
  return `${normalizarRut(rut)}.xlsx`;
}

// Todas las llamadas necesitan supportsAllDrives/includeItemsFromAllDrives:
// la API de Drive ignora las Unidades compartidas por defecto si no se pide
// explícitamente, y la carpeta de los contadores vive en una.

async function obtenerOCrearSubcarpeta(drive, nombre, padreId) {
  const q = `'${padreId}' in parents and name='${nombre}' and mimeType='application/vnd.google-apps.folder' and trashed=false`;
  const { data } = await drive.files.list({
    q, fields: "files(id,name)", supportsAllDrives: true, includeItemsFromAllDrives: true,
  });
  if (data.files.length) return data.files[0].id;
  const { data: nueva } = await drive.files.create({
    requestBody: { name: nombre, mimeType: "application/vnd.google-apps.folder", parents: [padreId] },
    fields: "id",
    supportsAllDrives: true,
  });
  return nueva.id;
}

function escaparParaQuery(nombre) {
  return nombre.replace(/\\/g, "\\\\").replace(/'/g, "\\'");
}

async function buscarPorNombre(drive, carpetaId, nombre) {
  const q = `'${carpetaId}' in parents and name='${escaparParaQuery(nombre)}' and trashed=false`;
  const { data } = await drive.files.list({
    q, fields: "files(id)", supportsAllDrives: true, includeItemsFromAllDrives: true,
  });
  return data.files;
}

/** El primer archivo que ya se llame `nombre` dentro de `carpetaId`, sin
 *  contar `idExcluir` (por si el propio archivo que se está reprocesando ya
 *  vive ahí con ese nombre) — o `null` si no hay ninguno. */
async function buscarExistente(drive, carpetaId, nombre, idExcluir) {
  const files = await buscarPorNombre(drive, carpetaId, nombre);
  return files.find((f) => f.id !== idExcluir) ?? null;
}

/** Manda a la papelera cualquier archivo que ya se llame `nombre` dentro de
 *  `carpetaId` (salvo `idExcluir`). Se usa la papelera (trashed=true), no un
 *  borrado definitivo, para poder recuperarlo si algo sale mal. */
async function trashSiExiste(drive, carpetaId, nombre, idExcluir) {
  const files = await buscarPorNombre(drive, carpetaId, nombre);
  for (const f of files) {
    if (f.id === idExcluir) continue;
    await drive.files.update({ fileId: f.id, requestBody: { trashed: true }, supportsAllDrives: true });
  }
}

/** Primer nombre libre de la forma "<base>.xlsx", "<base> (1).xlsx",
 *  "<base> (2).xlsx"... dentro de `carpetaId`. Se usa solo para los
 *  archivos sin rut identificable: como no hay con qué emparejarlos con un
 *  intento anterior, nunca se sobrescriben ni se reemplazan entre sí. */
async function nombreLibre(drive, carpetaId, base) {
  let candidato = `${base}.xlsx`;
  for (let n = 1; (await buscarPorNombre(drive, carpetaId, candidato)).length > 0; n++) {
    candidato = `${base} (${n}).xlsx`;
  }
  return candidato;
}

async function moverArchivo(drive, fileId, nuevoPadreId, viejoPadreId, nuevoNombre) {
  const params = { fileId, fields: "id,parents,name", supportsAllDrives: true };
  if (nuevoNombre) params.requestBody = { name: nuevoNombre };
  // Si el archivo ya está en esa carpeta (ej. uno de errores/ que se
  // reprocesa y sigue fallando), no hay parents que mover — solo el nombre.
  if (nuevoPadreId !== viejoPadreId) {
    params.addParents = nuevoPadreId;
    params.removeParents = viejoPadreId;
  }
  await drive.files.update(params);
}

async function escribirResultado(drive, nombreBase, texto, carpetaId) {
  const nombreResultado = `${nombreBase}-resultado.txt`;
  await trashSiExiste(drive, carpetaId, nombreResultado, null);
  await drive.files.create({
    requestBody: { name: nombreResultado, parents: [carpetaId] },
    media: { mimeType: "text/plain", body: texto },
    supportsAllDrives: true,
  });
}

/** Dónde y cómo queda el archivo en procesados/ o en "por procesar y con
 *  errores/", y le deja la notita de resultado al lado.
 *
 *  Con rut identificable, el nombre destino es siempre "<rut>.xlsx": si ya
 *  había uno ahí (de una corrida anterior, exitosa o no), se SOBRESCRIBE su
 *  contenido en el mismo archivo — no se manda a la papelera — para que
 *  Drive conserve el historial de versiones de esa empresa en un solo
 *  archivo ("Gestionar versiones" en Drive). El archivo recién descargado ya
 *  cumplió su función en ese caso y se descarta.
 *  Sin rut (Excel sin la hoja Empresa, por ejemplo) no hay con qué
 *  emparejar un intento anterior, así que nunca se sobrescribe: cada uno
 *  queda aparte como "sin-rut.xlsx", "sin-rut (1).xlsx", etc.
 *
 *  Cuando `destinoId` y `origenId` son carpetas distintas (ej. un error que
 *  ahora pasa a procesados/), también se limpia el "<nombreFinal>-resultado.txt"
 *  que hubiera quedado en `origenId` de un intento anterior — si no, queda
 *  huérfano ahí (el .xlsx ya se fue, pero la nota de error vieja se queda) y
 *  puede confundir a quien mire esa carpeta creyendo que el archivo sigue sin
 *  procesar.
 *
 *  Se llama DESPUÉS de que la decisión de éxito/error ya está tomada — si
 *  esto falla (ej. un problema puntual de Drive), NO debe deshacer ni
 *  reclasificar lo que ya se escribió en Firestore. Cada paso se protege
 *  por separado. */
async function cerrarProcesamiento(drive, file, contenido, texto, destinoId, origenId, { silencioso, rut } = {}) {
  const rutNormalizado = normalizarRut(rut);
  let nombreFinal;

  if (rutNormalizado) {
    nombreFinal = nombreDestino(rutNormalizado);
    const existente = await buscarExistente(drive, destinoId, nombreFinal, file.id).catch((e) => {
      logger.error(`No pude revisar si ya había un ${nombreFinal} en Drive`, e);
      return null;
    });

    if (existente) {
      await drive.files.update({
        fileId: existente.id, media: { mimeType: XLSX_MIME, body: contenido }, supportsAllDrives: true,
      }).catch((e) => {
        logger.error(`No pude actualizar ${nombreFinal} en Drive` + (silencioso ? " (el import SÍ se guardó)" : ""), e);
      });
      if (file.id !== existente.id) {
        await drive.files.update({ fileId: file.id, requestBody: { trashed: true }, supportsAllDrives: true }).catch(() => {});
      }
    } else {
      await moverArchivo(drive, file.id, destinoId, origenId, nombreFinal).catch((e) => {
        logger.error(`No se pudo mover ${file.name} en Drive` + (silencioso ? " (el import SÍ se guardó)" : ""), e);
      });
    }
  } else {
    nombreFinal = await nombreLibre(drive, destinoId, "sin-rut").catch(() => `sin-rut-${file.id}.xlsx`);
    await moverArchivo(drive, file.id, destinoId, origenId, nombreFinal).catch((e) => {
      logger.error(`No se pudo mover ${file.name} en Drive` + (silencioso ? " (el import SÍ se guardó)" : ""), e);
    });
  }

  if (destinoId !== origenId) {
    await trashSiExiste(drive, origenId, `${nombreFinal}-resultado.txt`, null).catch((e) => {
      logger.warn(`No pude limpiar la nota vieja de ${nombreFinal} en la carpeta de origen`, e);
    });
  }

  await escribirResultado(drive, nombreFinal, texto, destinoId).catch((e) => {
    logger.warn(`No se pudo escribir el resultado de ${file.name} en Drive` + (silencioso ? " (el import SÍ se guardó)" : ""), e);
  });
}

/** Descarga y parsea el .xlsx — todavía sin validar contra ningún eje de
 *  meses, porque ese eje puede necesitar extenderse primero (ver
 *  `ultimoMesConDatos`/`extenderEje` más abajo). */
async function leerArchivo(drive, file) {
  const resp = await drive.files.get(
    { fileId: file.id, alt: "media", supportsAllDrives: true },
    { responseType: "arraybuffer" }
  );
  const contenido = Buffer.from(resp.data);
  const wb = XLSX.read(contenido, { cellDates: true });
  return { contenido, wb };
}

const CAMPOS_MENSUALES = ["res", "bal", "f29", "iva", "previred", "remun", "honMes"];

// La cuenta demo (misma constante que usa "Crear nuevos clientes", más abajo
// en este archivo y en PortalDelucco.jsx) — declarada acá arriba porque
// generarMesesDemo(), justo debajo, también la necesita.
const RUT_DEMO = "76500001-9";

/** Agrega `n` ceros al final de cada serie mensual de `obj` (forma
 *  {campo: [valor por mes]}). No muta `obj`. */
function rellenarConCeros(obj, n) {
  if (!obj) return obj;
  const out = {};
  for (const [campo, arr] of Object.entries(obj)) out[campo] = Array.isArray(arr) ? [...arr, ...Array(n).fill(0)] : arr;
  return out;
}

/** Media y desviación estándar de los factores mes a mes (valor[i+1]/valor[i])
 *  de los últimos `ventana` pasos antes de `iActual` — para generar ruido que
 *  respete la volatilidad real de esa serie, no un porcentaje fijo inventado. */
function estadisticaCrecimiento(serie, iActual, ventana = 6) {
  const factores = [];
  for (let i = Math.max(0, iActual - ventana); i < iActual; i++) {
    if (serie[i] > 0 && serie[i + 1] > 0) factores.push(serie[i + 1] / serie[i]);
  }
  if (!factores.length) return { prom: 1, desv: 0 };
  const prom = factores.reduce((a, x) => a + x, 0) / factores.length;
  const desv = Math.sqrt(factores.reduce((a, x) => a + (x - prom) ** 2, 0) / factores.length);
  return { prom, desv };
}

/** Factor de crecimiento con ruido gaussiano (Box-Muller) recortado a ±2
 *  desviaciones y a un rango [0.5, 2] — un mes ruidoso nunca cae a menos de
 *  la mitad ni más del doble del anterior. */
function factorConRuido(serie, iActual, ventana = 6) {
  const { prom, desv } = estadisticaCrecimiento(serie, iActual, ventana);
  const u1 = Math.random() || 1e-9, u2 = Math.random();
  const z = Math.max(-2, Math.min(2, Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2)));
  return Math.max(0.5, Math.min(2, prom + z * desv));
}

/** Genera `cantidadNueva` meses nuevos para la cuenta demo cuando el eje se
 *  extiende y nadie la reprocesa (no tiene Excel real en `procesados/`, ver
 *  `reprocesarTrasExtender`) — en vez de rellenar con ceros como el resto de
 *  empresas sin archivo, sigue la tendencia real de los últimos meses con
 *  una variación aleatoria acotada a la volatilidad que ya traía cada serie,
 *  para que la demo nunca se vea vacía ni "clavada" al mostrarle el portal a
 *  un prospecto. Pasó de verdad: con puro relleno de ceros, el Balance y los
 *  Indicadores de la demo quedaban en guion apenas el mes calendario
 *  avanzaba — se corrigió a mano una vez (backfill de 2026-8) y esto es para
 *  que no vuelva a pasar solo.
 *
 *  - Los "flujos" (`res`, `previred`, `remun.liquido`, `honMes.brutos`)
 *    siguen el promedio de crecimiento de los últimos 6 meses con ruido
 *    (`factorConRuido`).
 *  - Las cuentas del balance que venían CONSTANTES en los últimos 5 meses
 *    (capital, otros activos/pasivos no corrientes) se mantienen
 *    constantes — no crecen solo porque el resto del negocio crece.
 *  - Las cuentas del balance que sí varían se escalan TODAS por el MISMO
 *    factor con ruido (no cada una por separado) — si no, Activo deja de
 *    calzar con Pasivo + Patrimonio; el residuo de redondeo se absorbe en
 *    Resultados acumulados, la cuenta de cierre.
 *  - F29/IVA no se inventan sueltos: se recalculan con la fórmula real
 *    (remanente encadenado mes a mes, `totalIvaPagar = totalNeto +
 *    remanenteFinal + postergación`, `aPagar` = suma de las 5 cuentas) a
 *    partir de un IVA débito/crédito con tendencia — igual que Honorarios/
 *    Previred/Remuneraciones, que además tienen que calzar entre sí
 *    (`f29.impUnico = -remun.impUnico`, `f29.retencion = -honMes.retenido`,
 *    `remun.previred = previred.total`), verificado a mano contra la
 *    convención real del proyecto (ver "tercer cambio de plantilla" en
 *    CLAUDE.md).
 *  - Capex es un evento ocasional, no mensual — se sortea con la misma
 *    frecuencia que tuvo en el historial real en vez de aparecer todos los
 *    meses. */
function generarMesesDemo(data, cantidadNueva) {
  const r = JSON.parse(JSON.stringify(data.res)), b = JSON.parse(JSON.stringify(data.bal));
  const f = JSON.parse(JSON.stringify(data.f29)), iv = JSON.parse(JSON.stringify(data.iva));
  const pv = JSON.parse(JSON.stringify(data.previred)), rm = JSON.parse(JSON.stringify(data.remun));
  const hm = JSON.parse(JSON.stringify(data.honMes));
  const redondear = Math.round;

  const constantes = {};
  for (const k of Object.keys(b)) {
    const n = b[k].length;
    constantes[k] = n >= 6 && [1, 2, 3, 4, 5].every((d) => b[k][n - 1 - d] === b[k][n - 1]);
  }
  const capexHistoricos = r.capex.filter((v) => v > 0);
  const capexProm = capexHistoricos.length ? capexHistoricos.reduce((a, x) => a + x, 0) / capexHistoricos.length : 0;
  const mesesConDatos = r.capex.filter((v, i) => i >= 5).length; // desde "Cliente desde"
  const frecCapex = mesesConDatos ? capexHistoricos.length / mesesConDatos : 0;
  const camposPrevired = ["afp", "isapre", "mutual", "sis", "segSocial", "cesTrab", "cesEmp"];

  for (let paso = 0; paso < cantidadNueva; paso++) {
    const i = r.ingresos.length;
    const serieTotalActivo = b.efectivo.map((_, j) =>
      b.efectivo[j] + b.cxc[j] + b.inventario[j] + b.otrosActivosCorr[j] + b.activoFijo[j] + b.intangibles[j] + b.otrosActivosNoCorr[j]);
    const factorFlujo = factorConRuido(r.ingresos, i - 1);
    const factorBal = factorConRuido(serieTotalActivo, i - 1);

    for (const k of Object.keys(r)) {
      if (k === "capex") continue;
      r[k].push(redondear((r[k][i - 1] || 0) * factorFlujo));
    }
    r.capex.push(Math.random() < frecCapex && capexProm ? redondear(capexProm * factorBal) : 0);

    for (const k of Object.keys(b)) {
      const prev = b[k][i - 1] || 0;
      b[k].push(constantes[k] ? prev : redondear(prev * factorBal));
    }
    const actNuevo = b.efectivo[i] + b.cxc[i] + b.inventario[i] + b.otrosActivosCorr[i] + b.activoFijo[i] + b.intangibles[i] + b.otrosActivosNoCorr[i];
    const pasPatSinPlug = b.cxp[i] + b.deudaCP[i] + b.otrosPasivosCorr[i] + b.deudaLP[i] + b.otrosPasivosNoCorr[i] + b.capital[i];
    b.resultadosAcum[i] = actNuevo - pasPatSinPlug; // plug: absorbe el redondeo, mantiene Activo = Pasivo + Patrimonio exacto

    const propRetenido = (hm.retenido[i - 1] || 0) / (hm.brutos[i - 1] || 1);
    hm.brutos.push(redondear((hm.brutos[i - 1] || 0) * factorFlujo));
    hm.retenido.push(redondear(hm.brutos[i] * propRetenido));
    hm.pagado.push(hm.brutos[i] - hm.retenido[i]);
    hm.boletas.push(hm.boletas[i - 1]);

    for (const k of camposPrevired) pv[k].push(redondear((pv[k][i - 1] || 0) * factorFlujo));
    pv.total.push(camposPrevired.reduce((a, k) => a + pv[k][i], 0));

    const ivaDebito = -redondear(Math.abs(iv.ivaDebito[i - 1] || 0) * factorFlujo);
    const ivaCredito = redondear(Math.abs(iv.ivaCredito[i - 1] || 0) * factorFlujo);
    const remanenteInicial = (iv.remanenteFinal[i - 1] || 0) < 0 ? -iv.remanenteFinal[i - 1] : 0;
    const totalNeto = ivaDebito + ivaCredito + remanenteInicial;
    const remanenteFinal = totalNeto >= 0 ? -totalNeto : 0;
    const postergacionIva = 0; // sin evento especial — mismo criterio que un mes normal
    const totalIvaPagar = totalNeto + remanenteFinal + postergacionIva;
    iv.ivaDebito.push(ivaDebito); iv.ivaCredito.push(ivaCredito);
    iv.remanenteInicial.push(remanenteInicial); iv.totalNeto.push(totalNeto);
    iv.remanenteFinal.push(remanenteFinal); iv.postergacionIva.push(postergacionIva);
    iv.totalIvaPagar.push(totalIvaPagar);

    const impUnicoMonto = redondear(Math.abs(f.impUnico[i - 1] || 0) * factorFlujo);
    rm.liquido.push(redondear((rm.liquido[i - 1] || 0) * factorFlujo));
    rm.previred.push(pv.total[i]);
    rm.impUnico.push(impUnicoMonto);
    rm.total.push(rm.liquido[i] + rm.previred[i] + rm.impUnico[i]);
    rm.personas.push(rm.personas[i - 1]);

    const ppmMonto = redondear(Math.abs(f.ppm[i - 1] || 0) * factorFlujo);
    f.ivaTotalPagar.push(totalIvaPagar);
    f.ppm.push(-ppmMonto);
    f.retencion.push(-hm.retenido[i]);
    f.impUnico.push(-impUnicoMonto);
    f.interesesMultas.push(0);
    f.aPagar.push(f.ivaTotalPagar[i] + f.ppm[i] + f.retencion[i] + f.impUnico[i] + f.interesesMultas[i]);
  }

  return { res: r, bal: b, f29: f, iva: iv, previred: pv, remun: rm, honMes: hm };
}

/** Cuando el eje de meses crece, cada empresa que ya estaba en Firestore
 *  queda con arreglos más cortos que el eje nuevo. Rellenar con 0 el mes
 *  nuevo (lo que hacía esta función antes) está BIEN cuando la empresa de
 *  verdad no tiene datos todavía para ese mes — pero está MAL si su propio
 *  archivo en `procesados/` ya trae datos reales para ese mes: ese archivo
 *  se procesó alguna vez contra un eje más corto (antes de que este mes
 *  existiera en el portal), así que `sobreEje` los descartó en silencio en
 *  ese momento, y como `procesados/` nunca se vuelve a escanear solo,
 *  quedan perdidos para siempre — nadie ve error ni aviso de esto. Pasó de
 *  verdad: Artzuchel y Ruiz Puentes Producciones perdieron agosto 2026
 *  completo (Resultados, F29, Previred) de esta forma.
 *
 *  Por eso esta función ahora REPROCESA cada archivo real de
 *  `procesados/` contra el eje nuevo (igual que si el contador lo hubiera
 *  vuelto a subir) en vez de solo rellenar con ceros — así, si el archivo
 *  ya traía el mes nuevo, se recupera de inmediato. El relleno con ceros
 *  queda como respaldo solo para empresas de Firestore sin un archivo
 *  correspondiente en `procesados/` (ej. cuentas creadas a mano, como la
 *  demo) y para cualquier archivo que por algún motivo no se pueda
 *  reprocesar (se registra un error y esa empresa sí queda con ceros, para
 *  no dejar arreglos de largo desparejo). `rutExcluir` es el rut del
 *  archivo que ya se está procesando en esta misma corrida — no hace falta
 *  reprocesarlo aparte, el flujo normal ya lo hace con el eje extendido. */
async function reprocesarTrasExtender(drive, db, procesadosId, mesesNuevo, cantidadNueva, rutExcluir) {
  const archivos = (await drive.files.list({
    q: `'${procesadosId}' in parents and trashed=false and mimeType='${XLSX_MIME}'`,
    fields: "files(id,name)",
    supportsAllDrives: true,
    includeItemsFromAllDrives: true,
  })).data.files;

  const reprocesados = new Set();
  for (const file of archivos) {
    const rutDelNombre = normalizarRut(file.name.replace(/\.xlsx$/i, ""));
    if (!rutDelNombre || rutDelNombre === rutExcluir) continue;
    try {
      const { contenido, wb } = await leerArchivo(drive, file);
      const r = procesarWorkbook(wb, mesesNuevo);
      if (!r.ok) {
        logger.warn(`${file.name}: no pude reprocesarlo tras extender el eje (quedó con error)`, { errores: r.errores });
        continue;
      }
      const rut = normalizarRut(r.ficha.rut);
      const empresaRef = db.doc(`empresas/${rut}`);
      const previaSnap = await empresaRef.get();
      const previa = previaSnap.exists ? previaSnap.data() : null;
      await empresaRef.set(construirEmpresaData(r, previa));
      await escribirResultado(drive, `${rut}.xlsx`, r.lineas.join("\n"), procesadosId).catch(() => {});
      reprocesados.add(rut);
      logger.info(`${file.name}: reprocesado tras extender el eje`, { rut });
    } catch (e) {
      logger.error(`${file.name}: no pude reprocesarlo tras extender el eje`, e);
    }
  }

  // Respaldo: cualquier empresa de Firestore que no se reprocesó recién
  // (sin archivo en procesados/, o su reproceso falló) queda con el mes
  // nuevo en 0 — mejor eso que un arreglo más corto que el eje. La cuenta
  // demo es la excepción: nunca tiene Excel en procesados/ (no es un
  // cliente real), así que sin esto SIEMPRE le tocaba el relleno con ceros
  // — Balance e Indicadores quedaban en guion apenas avanzaba el mes
  // calendario. En vez de eso, genera meses con tendencia y ruido
  // (`generarMesesDemo`); si por algún motivo falla, cae al mismo relleno
  // con ceros de respaldo que usa el resto de empresas, nunca se queda sin
  // parchear.
  const snap = await db.collection("empresas").get();
  await Promise.all(snap.docs.map(async (doc) => {
    if (reprocesados.has(doc.id) || doc.id === rutExcluir) return;
    const data = doc.data();

    if (doc.id === RUT_DEMO && CAMPOS_MENSUALES.every((c) => data[c])) {
      try {
        await doc.ref.update(generarMesesDemo(data, cantidadNueva));
        logger.info(`Cuenta demo: generados ${cantidadNueva} mes(es) nuevo(s) con tendencia (no ceros)`);
        return;
      } catch (e) {
        logger.error("No se pudieron generar meses nuevos para la cuenta demo, cae a relleno con ceros", e);
      }
    }

    const patch = {};
    for (const campo of CAMPOS_MENSUALES) {
      if (data[campo]) patch[campo] = rellenarConCeros(data[campo], cantidadNueva);
    }
    if (Object.keys(patch).length) await doc.ref.update(patch);
  }));
}

/** Si `wb` trae en Resultados un mes real más nuevo que `meses` (limitado al
 *  mes calendario de hoy, para que un typo de fecha no infle el rango de
 *  todo el portal), extiende el eje compartido, reprocesa a las demás
 *  empresas contra ese eje nuevo (ver `reprocesarTrasExtender`) y persiste
 *  meta/config — todo ANTES de validar este archivo, para que el mes nuevo
 *  se vea de inmediato y no quede fuera de rango. Devuelve el eje a usar
 *  (el mismo `meses` si no hubo nada que extender). */
async function extenderEjeSiHaceFalta(drive, db, procesadosId, meses, wb, nombreArchivo) {
  const detectado = limitarAMesActual(ultimoMesConDatos(wb));
  const extendido = extenderEje(meses, detectado);
  if (extendido.length === meses.length) return meses;

  const agregados = extendido.length - meses.length;
  const rutActual = normalizarRut(leerEmpresa(wb).rut);
  await reprocesarTrasExtender(drive, db, procesadosId, extendido, agregados, rutActual);
  await db.doc("meta/config").set({ meses: extendido });
  logger.info(
    `Eje de meses extendido hasta ${extendido[extendido.length - 1]} (+${agregados} mes(es))`,
    { archivo: nombreArchivo }
  );
  return extendido;
}

/** Regla del negocio: un correo = una empresa (si un cliente tiene dos
 *  empresas, se le pide otro correo para la segunda). aprovisionarUsuario
 *  reutiliza en silencio un usuario que ya existe con ese correo — sin este
 *  chequeo, la segunda empresa quedaba creada en Firestore pero sin nadie
 *  que pudiera entrar a verla, y sin ningún aviso. Además el conector MCP
 *  (functions/mcp/) asume exactamente esto: el token lleva a UN rut.
 *  Devuelve un mensaje de error, o null si el correo está libre o ya es de
 *  este mismo rut. */
async function correoTomadoPorOtraCuenta(email, rut) {
  let user;
  try { user = await authAdmin.getUserByEmail(email); } catch (e) {
    if (e.code === "auth/user-not-found") return null;
    throw e;
  }
  if (user.customClaims?.admin) return `El correo ${email} es de una cuenta de administración de Delucco. Usa el correo del cliente.`;
  const u = await db.doc(`usuarios/${user.uid}`).get();
  const rutDelCorreo = u.exists ? u.data().rut : null;
  if (rutDelCorreo === rut) return null;
  return `El correo ${email} ya está en uso por otra empresa${rutDelCorreo ? ` (rut ${rutDelCorreo})` : ""}. Cada empresa necesita su propio correo: pide otro al cliente.`;
}

async function actuarSobreArchivo(drive, file, contenido, r, { procesadosId, erroresId, origenId }) {
  const texto = r.lineas.join("\n");

  if (!r.ok) {
    logger.warn(`${file.name}: no pasó validación`, { errores: r.errores });
    await cerrarProcesamiento(drive, file, contenido, texto, erroresId, origenId, { rut: r.ficha.rut });
    return;
  }

  const empresaRef = db.doc(`empresas/${r.ficha.rut}`);
  const previaSnap = await empresaRef.get();
  const previa = previaSnap.exists ? previaSnap.data() : null;

  if (!previa && !r.ficha.email) {
    const detalle = texto + '\n\nERROR   Empresa nueva sin "Email contacto" en la ficha: no se puede crear su acceso.';
    await cerrarProcesamiento(drive, file, contenido, detalle, erroresId, origenId, { rut: r.ficha.rut });
    return;
  }

  if (!previa) {
    const tomado = await correoTomadoPorOtraCuenta(r.ficha.email, r.ficha.rut);
    if (tomado) {
      await cerrarProcesamiento(drive, file, contenido, `${texto}\n\nERROR   ${tomado}`, erroresId, origenId, { rut: r.ficha.rut });
      return;
    }
  }

  let notaAcceso = "";
  if (!previa) {
    const { claveTemporal } = await aprovisionarUsuario(authAdmin, db, r.ficha.rut, r.ficha.email);
    if (claveTemporal) {
      notaAcceso = `\n\nUsuario creado con correo ${r.ficha.email}. Clave temporal: ${claveTemporal}\n` +
        "Avísale al cliente por un canal seguro — el portal le va a exigir cambiarla al entrar.";
      // Respaldo en Cloud Logging: si falla escribir el .txt en Drive más abajo,
      // esta clave no debe quedar perdida para siempre.
      logger.info(`Clave temporal generada para ${r.ficha.email} (${r.ficha.rut}): ${claveTemporal}`);
    }
  }

  // Lo que de verdad importa ya se guardó. A partir de acá, cualquier falla en
  // Drive (mover el archivo, escribir la nota) es best-effort y no cambia la
  // clasificación de esta empresa a "error".
  const datosEmpresa = construirEmpresaData(r, previa);
  if (!previa) Object.assign(datosEmpresa, await precioPendiente(r.ficha.rut));
  await empresaRef.set(datosEmpresa);
  logger.info(`${file.name}: importado (${previa ? "actualizada" : "nueva"})`, { rut: r.ficha.rut });

  await cerrarProcesamiento(drive, file, contenido, texto + notaAcceso, procesadosId, origenId, {
    silencioso: true, rut: r.ficha.rut,
  });
}

/** Dos archivos con el mismo rut a la vez en "por procesar y con errores/"
 *  es justo el escenario peligroso que motivó tener una sola carpeta de
 *  entrada: si alguien sube o deja un segundo archivo para la misma empresa
 *  sin borrar el que ya estaba, el que se procese último pisaría al otro en
 *  procesados/ sin avisar. Acá no se procesa NINGUNO de los dos: se deja una
 *  nota de alerta junto a cada uno, con su nombre actual (no se renombra ni
 *  se mueve nada), y se avisa una vez por correo a contacto@delucco.cl, para
 *  que alguien decida a mano cuál es el bueno y borre o corrija el otro. */
async function avisarConflicto(drive, registros, resendApiKey) {
  const rut = registros[0].rut;
  const nombres = registros.map((reg) => reg.file.name).join(", ");
  logger.error(`Conflicto: ${registros.length} archivos para el rut ${rut} a la vez (${nombres})`);
  const mensaje = `ALERTA   Hay ${registros.length} archivos para el rut ${rut} en la carpeta al mismo ` +
    `tiempo: ${nombres}.\nNo se procesó ninguno para no arriesgar pisar un import anterior con datos ` +
    "viejos.\nRevisa cuál es la versión correcta, bórrala del otro archivo (o corrígelo) y la próxima " +
    "corrida sigue sola.";
  for (const { file } of registros) {
    const nombreResultado = `${file.name}-resultado.txt`;
    await trashSiExiste(drive, file.origenId, nombreResultado, null).catch(() => {});
    await drive.files.create({
      requestBody: { name: nombreResultado, parents: [file.origenId] },
      media: { mimeType: "text/plain", body: mensaje },
      supportsAllDrives: true,
    }).catch((e) => logger.warn(`No pude dejar la alerta de conflicto en ${file.name}`, e));
  }
  if (resendApiKey) {
    await enviarPorResend(resendApiKey, {
      from: REMITENTE,
      to: [DESTINO_CONTACTO],
      subject: `[Importador EEFF] Rut ${rut} duplicado — no se procesó`,
      text: mensaje,
    }).catch((e) => logger.error(`No pude avisar por correo el conflicto de rut ${rut}`, e));
  }
}

/** El trabajo real de cada corrida — lo llaman tanto el schedule automático
 *  (cada 30 minutos) como `dispararImportador` (el botón manual). Devuelve un
 *  resumen corto para que quien disparó a mano vea de inmediato qué pasó,
 *  sin tener que ir a mirar Cloud Logging. */
async function ejecutarImportacion(resendApiKey) {
  const folderId = process.env.DRIVE_FOLDER_ID;
  if (!folderId) {
    const msg = 'Falta configurar DRIVE_FOLDER_ID (ver "firebase functions:config" / .env de functions).';
    logger.error(msg);
    return { ok: false, mensaje: msg };
  }

  const drive = await driveClient();
  let meses = await obtenerMeses(db);
  const procesadosId = await obtenerOCrearSubcarpeta(drive, "procesados", folderId);
  const erroresId = await obtenerOCrearSubcarpeta(drive, "por procesar y con errores", folderId);

  // Única carpeta de entrada: el contador sube ahí lo nuevo, y ahí mismo
  // quedan (con nombre "<rut>.xlsx") los que fallaron, listos para
  // corregir en el lugar. Ya no se revisa la raíz — ver el comentario de
  // cabecera de este archivo sobre por qué.
  const archivos = (await drive.files.list({
    q: `'${erroresId}' in parents and trashed=false and mimeType='${XLSX_MIME}'`,
    fields: "files(id,name)",
    supportsAllDrives: true,
    includeItemsFromAllDrives: true,
  })).data.files.map((f) => ({ ...f, origenId: erroresId }));

  if (!archivos.length) {
    logger.info("Sin archivos para procesar.");
    return { ok: true, mensaje: "Sin archivos para procesar.", total: 0 };
  }

  // Primera pasada: solo leer y validar, sin tocar Drive ni Firestore
  // todavía — hace falta ver TODOS los rut de esta corrida antes de decidir
  // si alguno se puede procesar.
  const registros = [];
  for (const file of archivos) {
    try {
      const { contenido, wb } = await leerArchivo(drive, file);
      meses = await extenderEjeSiHaceFalta(drive, db, procesadosId, meses, wb, file.name);
      const r = procesarWorkbook(wb, meses);
      registros.push({ file, contenido, r, rut: normalizarRut(r.ficha?.rut) });
    } catch (e) {
      logger.error(`Error inesperado leyendo ${file.name}`, e);
      const nuevoNombre = await nombreLibre(drive, erroresId, "sin-rut").catch(() => `sin-rut-${file.id}.xlsx`);
      await moverArchivo(drive, file.id, erroresId, file.origenId, nuevoNombre).catch(() => {});
      await escribirResultado(drive, nuevoNombre, `ERROR inesperado: ${e.message}`, erroresId).catch(() => {});
    }
  }

  // Segunda pasada: agrupar por rut. Dos archivos distintos con el mismo
  // rut a la vez es un conflicto — no se sabe cuál es la versión buena, así
  // que no se procesa ninguno de los dos (ver avisarConflicto). Los
  // archivos sin rut nunca "compiten" entre sí: cada uno sigue su camino
  // solo.
  const porRut = new Map();
  for (const reg of registros) {
    if (!reg.rut) continue;
    if (!porRut.has(reg.rut)) porRut.set(reg.rut, []);
    porRut.get(reg.rut).push(reg);
  }

  let ok = 0, fallidos = 0;
  for (const reg of registros) {
    if (reg.rut && porRut.get(reg.rut).length > 1) continue; // se avisa aparte, una vez por rut
    try {
      await actuarSobreArchivo(drive, reg.file, reg.contenido, reg.r, {
        procesadosId, erroresId, origenId: reg.file.origenId,
      });
      reg.r.ok ? ok++ : fallidos++;
    } catch (e) {
      logger.error(`Error inesperado procesando ${reg.file.name}`, e);
      const nuevoNombre = await nombreLibre(drive, erroresId, "sin-rut").catch(() => `sin-rut-${reg.file.id}.xlsx`);
      await moverArchivo(drive, reg.file.id, erroresId, reg.file.origenId, nuevoNombre).catch(() => {});
      await escribirResultado(drive, nuevoNombre, `ERROR inesperado: ${e.message}`, erroresId).catch(() => {});
      fallidos++;
    }
  }

  let conflictos = 0;
  for (const [, grupo] of porRut) {
    if (grupo.length > 1) {
      conflictos++;
      await avisarConflicto(drive, grupo, resendApiKey).catch((e) => logger.error("No pude avisar el conflicto", e));
    }
  }

  const mensaje = `${archivos.length} archivo(s) revisados: ${ok} importado(s), ` +
    `${fallidos} con error, ${conflictos} conflicto(s) de rut duplicado.`;
  logger.info(mensaje);
  return { ok: true, mensaje, total: archivos.length, importados: ok, fallidos, conflictos };
}

export const importarExcelsDrive = onSchedule(
  {
    schedule: "every 30 minutes",
    region: "southamerica-east1",
    timeoutSeconds: 300,
    memory: "512MiB",
    serviceAccount: SERVICE_ACCOUNT,
    secrets: [RESEND_API_KEY],
  },
  async () => {
    await ejecutarImportacion(RESEND_API_KEY.value());
  }
);

/**
 * Botón "procesar ahora" para los contadores
 * =============================================
 * `importarExcelsDrive` corre sola cada 30 minutos, pero a veces un contador
 * necesita que un archivo se procese ya, sin esperar. Esta función hace
 * exactamente el mismo trabajo (`ejecutarImportacion`), pero se puede
 * disparar a mano con un simple `curl`/`Invoke-WebRequest` desde
 * "19.- EEFF/MacProcesar.command" o "WindowsProcesar.bat" — sin instalar
 * nada ni darle a nadie acceso a este proyecto de Google Cloud.
 *
 * Es, junto con `flowWebhookPagos`, la única función públicamente invocable
 * del proyecto (la organización `delucco.cl` bloquea `allUsers` por
 * política — ver "Política de organización y el webhook de pagos" en
 * docs/guia-publicacion.md). Igual que ahí, la excepción es puntual sobre
 * este recurso vía Resource Manager Tag, NO una relajación general.
 * Público no es lo mismo que abierto: la autorización real la hace el
 * `TRIGGER_SECRET` que compara acá abajo — cualquiera puede llegar a este
 * endpoint, pero solo quien tenga la clave (embebida en los dos scripts, que
 * solo viven en la carpeta compartida con los contadores) logra que haga
 * algo. Comparación con `timingSafeEqual` para no filtrar la clave por
 * cuánto tarda la respuesta.
 */
const TRIGGER_SECRET = defineSecret("TRIGGER_SECRET");

export const dispararImportador = onRequest(
  {
    region: "southamerica-east1",
    timeoutSeconds: 300,
    memory: "512MiB",
    serviceAccount: SERVICE_ACCOUNT,
    secrets: [RESEND_API_KEY, TRIGGER_SECRET],
  },
  async (req, res) => {
    const recibido = Buffer.from(String(req.query.secret || req.get("x-trigger-secret") || ""));
    const esperado = Buffer.from(TRIGGER_SECRET.value());
    const autorizado = recibido.length === esperado.length && timingSafeEqual(recibido, esperado);

    if (!autorizado) {
      logger.warn("dispararImportador: intento con secreto inválido o ausente");
      res.status(403).send("Secreto inválido.\n");
      return;
    }

    try {
      const resultado = await ejecutarImportacion(RESEND_API_KEY.value());
      res.status(resultado.ok ? 200 : 500).send(resultado.mensaje + "\n");
    } catch (e) {
      logger.error("dispararImportador: error inesperado", e);
      res.status(500).send(`Error inesperado: ${e.message}\n`);
    }
  }
);

/**
 * Formulario de contacto del portal
 * ==================================
 * Reemplaza el `mailto:` del cliente. El frontend NO llama la función
 * directamente (eso exigiría que Cloud Run permita invocación pública, y la
 * organización delucco.cl lo bloquea por política — "domain restricted
 * sharing"). En vez de eso, igual que el importador de Drive, esta función
 * reacciona a un cambio en Firestore: el cliente crea un documento en
 * `contactos/{id}` (firestore.rules ya valida que el rut sea el suyo), y acá
 * se busca la ficha real de la empresa antes de enviar, para que el correo
 * que le llega al contador siempre tenga el RUT/plan reales de quien
 * escribió, no lo que mande el cliente.
 *
 * RESEND_API_KEY, REMITENTE, DESTINO_CONTACTO y enviarPorResend se declaran
 * arriba, cerca de SERVICE_ACCOUNT — también los usa `importarExcelsDrive`
 * para avisar conflictos de rut, y su `secrets: [RESEND_API_KEY]` se evalúa
 * al cargar el módulo, antes de llegar hasta acá.
 */

export const enviarContacto = onDocumentCreated(
  {
    document: "contactos/{id}", region: "southamerica-east1", secrets: [RESEND_API_KEY],
    serviceAccount: SERVICE_ACCOUNT,
  },
  async (event) => {
    const ref = event.data.ref;
    const { rut, asunto, mensaje, nombreContacto, telefonoContacto, correoContacto } = event.data.data();

    const eSnap = await db.doc(`empresas/${rut}`).get();
    if (!eSnap.exists) {
      logger.error(`contactos/${event.params.id}: no existe empresas/${rut}`);
      await ref.update({ estado: "error", error: "No encontramos tu ficha de empresa." });
      return;
    }
    const empresa = eSnap.data();
    const correo = correoContacto && EMAIL_RE.test(correoContacto) ? correoContacto : null;

    const cuerpo = `Empresa: ${empresa.razonSocial}\nRUT: ${rut}\nPlan: Contabilidad ${empresa.plan}\n` +
      `Trabajadores: ${empresa.trabajadores || 0}\nNombre: ${nombreContacto || empresa.contacto || ""}\n` +
      `Correo: ${correoContacto || empresa.email || ""}\nTeléfono: ${telefonoContacto || empresa.telefono || ""}\n\n` +
      `Mensaje:\n${mensaje}\n\n— Enviado desde el portal de clientes Delucco`;

    try {
      await enviarPorResend(RESEND_API_KEY.value(), {
        from: REMITENTE,
        to: [DESTINO_CONTACTO],
        reply_to: correo ? [correo] : undefined,
        subject: `[Portal] ${asunto || "Consulta"} · ${empresa.razonSocial}`,
        text: cuerpo,
      });
    } catch (e) {
      logger.error(`No se pudo enviar el correo de contacto de ${rut}`, e);
      await ref.update({ estado: "error", error: "No se pudo enviar el mensaje. Intenta de nuevo o escríbenos directo." });
      return;
    }

    logger.info(`Correo de contacto enviado para ${rut}`);
    await ref.update({ estado: "enviado" });
  }
);

/**
 * Formulario de contacto del sitio público (delucco.cl)
 * =======================================================
 * Mismo patrón que enviarContacto, pero sin sesión de por medio — cualquier
 * visitante del sitio puede escribir (firestore.rules valida la forma de los
 * datos, no un rut). Nunca confía en el "correo" que mande el visitante para
 * nada más que el reply-to; el destino real es siempre contacto@delucco.cl.
 */
export const enviarContactoWeb = onDocumentCreated(
  {
    document: "contactosWeb/{id}", region: "southamerica-east1", secrets: [RESEND_API_KEY],
    serviceAccount: SERVICE_ACCOUNT,
  },
  async (event) => {
    const ref = event.data.ref;
    const { nombre, empresa, correo, telefono, servicio, mensaje } = event.data.data();
    const correoValido = correo && EMAIL_RE.test(correo) ? correo : null;

    const cuerpo = `Nombre: ${nombre}\nEmpresa: ${empresa || "—"}\nCorreo: ${correo || "—"}\n` +
      `Teléfono: ${telefono || "—"}\nServicio de interés: ${servicio || "—"}\n\nMensaje:\n${mensaje}\n\n` +
      "— Enviado desde el formulario de contacto de delucco.cl";

    try {
      await enviarPorResend(RESEND_API_KEY.value(), {
        from: REMITENTE,
        to: [DESTINO_CONTACTO],
        reply_to: correoValido ? [correoValido] : undefined,
        subject: `[Web] Consulta de ${nombre}${empresa ? ` · ${empresa}` : ""}`,
        text: cuerpo,
      });
    } catch (e) {
      logger.error("No se pudo enviar el correo de contacto web", e);
      await ref.update({ estado: "error", error: "No se pudo enviar el mensaje. Intenta de nuevo o escríbenos directo." });
      return;
    }

    logger.info("Correo de contacto web enviado");
    await ref.update({ estado: "enviado" });
  }
);

/**
 * Pago por transferencia con comprobante
 * ======================================
 * Alternativa manual al pago por Flow: el cliente transfiere, sube el
 * comprobante del banco (Storage, comprobantes/{rut}/, ver storage.rules) y
 * crea comprobantesTransferencia/{id}. Acá se adjunta el comprobante a un
 * correo a contacto@delucco.cl y se deja empresas/{rut}.transferenciaEnRevision
 * para que el panel lo muestre. Los dueños revisan a mano y, si corresponde,
 * pasan la empresa a "pagada" con el switch del panel (accionMarcarPago) —
 * nada de esto cambia estadoPago por sí solo.
 */
export const notificarComprobanteTransferencia = onDocumentCreated(
  {
    document: "comprobantesTransferencia/{id}", region: "southamerica-east1", secrets: [RESEND_API_KEY],
    serviceAccount: SERVICE_ACCOUNT,
  },
  async (event) => {
    const ref = event.data.ref;
    const { rut, ciclo, comprobantePath } = event.data.data();

    const eSnap = await db.doc(`empresas/${rut}`).get();
    if (!eSnap.exists) {
      await ref.update({ estado: "error", error: "No encontramos tu ficha de empresa." });
      return;
    }
    const empresa = eSnap.data();
    const monto = calcularMontoSuscripcion(empresa, ciclo);

    let attachments;
    try {
      const [buf] = await getStorage().bucket(STORAGE_BUCKET).file(comprobantePath).download();
      attachments = [{ filename: comprobantePath.split("/").pop(), content: buf.toString("base64") }];
    } catch (e) {
      logger.error(`No se pudo descargar el comprobante de ${event.params.id}`, e);
      await ref.update({ estado: "error", error: "No se pudo leer el comprobante. Intenta subirlo de nuevo." });
      return;
    }

    const cuerpo = `COMPROBANTE DE TRANSFERENCIA\nEmpresa: ${empresa.razonSocial} (${rut})\n` +
      `Correo de la cuenta: ${empresa.email || "—"}\nPlan: ${empresa.plan} · ${empresa.trabajadores || 0} trabajador(es)\n` +
      `Ciclo que dice pagar: ${ciclo}\nMonto esperado: $${monto.toLocaleString("es-CL")}\n\n` +
      `Revisa el comprobante adjunto y, si el pago está confirmado en el banco, marca la empresa como "pagada" con el switch del panel de administración (requiere cuenta administrador principal).`;
    try {
      await enviarPorResend(RESEND_API_KEY.value(), {
        from: REMITENTE, to: [DESTINO_CONTACTO], subject: `[Portal] Comprobante de transferencia · ${empresa.razonSocial}`,
        text: cuerpo, attachments,
      });
    } catch (e) {
      logger.error(`No se pudo enviar el correo del comprobante de ${rut}`, e);
      await ref.update({ estado: "error", error: "No se pudo enviar el comprobante. Intenta de nuevo o escríbenos directo." });
      return;
    }

    await db.doc(`empresas/${rut}`).update({
      transferenciaEnRevision: { ciclo, monto, desde: FieldValue.serverTimestamp() },
    });
    logger.info(`Comprobante de transferencia de ${rut} enviado a revisión`);
    await ref.update({ estado: "enviado" });
  }
);

/**
 * Alta/baja de trabajador
 * =======================
 * Mismo patrón que enviarContacto (trigger de Firestore, no callable). El
 * frontend sube los certificados a Storage primero (storage.rules valida que
 * sea a la carpeta de su propio rut) y crea el documento con las rutas, no
 * los archivos. Acá se descargan de Storage y se adjuntan de verdad al
 * correo — antes solo se registraba el nombre del archivo, no viajaba a
 * ningún lado.
 */
const STORAGE_BUCKET = "delucco.firebasestorage.app";

export const notificarGestionTrabajador = onDocumentUpdated(
  {
    document: "gestionesTrabajador/{id}", region: "southamerica-east1", secrets: [RESEND_API_KEY],
    serviceAccount: SERVICE_ACCOUNT,
  },
  async (event) => {
    // Solo dispara justo cuando el pago se confirma — nunca antes. Ver
    // crearPagoGestionTrabajador: si no hay nada que cobrar (baja sin
    // abogado) marca "pagado" de inmediato; si hay un monto, esto se
    // dispara recién cuando flowWebhookPagos confirma el cobro real.
    const antes = event.data.before.data();
    const despues = event.data.after.data();
    if (antes.estadoPago === "pagado" || despues.estadoPago !== "pagado") return;

    const ref = event.data.after.ref;
    const g = despues;
    const { rut, tipo } = g;

    const eSnap = await db.doc(`empresas/${rut}`).get();
    if (!eSnap.exists) {
      logger.error(`gestionesTrabajador/${event.params.id}: no existe empresas/${rut}`);
      await ref.update({ estado: "error", error: "No encontramos tu ficha de empresa." });
      return;
    }
    const empresa = eSnap.data();

    const asunto = tipo === "baja"
      ? `[Portal] Desvinculación · ${empresa.razonSocial}`
      : `[Portal] Alta de trabajador · ${empresa.razonSocial}`;

    const finiquito = g.finiquitoAbogado
      ? "Lo redacta un abogado de Delucco (pago único $80.000, ya confirmado)."
      : "El cliente adjuntó su propio finiquito.";
    const contrato = g.contratoAbogado
      ? "Lo redacta un abogado de Delucco (pago único $80.000, ya confirmado)."
      : "El cliente adjuntó su propio contrato de trabajo.";

    const cuerpo = tipo === "baja"
      ? `SOLICITUD DE DESVINCULACIÓN\nEmpresa: ${empresa.razonSocial} (${rut})\n` +
        `Trabajador: ${g.nombre} · ${g.rutTrabajador}\nFecha de término: ${g.fecha}\nMotivo: ${g.motivo || "—"}\n` +
        `Finiquito: ${finiquito}`
      : `ALTA DE TRABAJADOR EN PREVIRED\nEmpresa: ${empresa.razonSocial} (${rut})\n\n` +
        `Nombre completo: ${g.nombre}\nRUT: ${g.rutTrabajador}\nFecha de nacimiento: ${g.nacimiento}\n` +
        `Estado civil: ${g.civil}\nDirección: ${g.direccion}\nPrevisión de salud: ${g.salud}\n` +
        `AFP: ${g.afp}\nCargo: ${g.cargo}\nSueldo líquido: ${g.sueldo}\n` +
        `Bono: ${g.bono || "No"}\nColación/movilización: ${g.asignacion || "No"}\n` +
        `Inicio de contrato: ${g.inicio}\nTareas del cargo: ${g.tareas}\nContrato de trabajo: ${contrato}`;

    let attachments;
    try {
      const rutas = [g.certAfpPath, g.certSaludPath, g.certContratoPath, g.certFiniquitoPath].filter(Boolean);
      if (rutas.length) {
        const bucket = getStorage().bucket(STORAGE_BUCKET);
        attachments = await Promise.all(rutas.map(async (path) => {
          const [buf] = await bucket.file(path).download();
          return { filename: path.split("/").pop(), content: buf.toString("base64") };
        }));
      }
    } catch (e) {
      logger.error(`No se pudieron descargar los certificados de ${event.params.id}`, e);
      await ref.update({ estado: "error", error: "No se pudieron adjuntar los certificados. Intenta de nuevo." });
      return;
    }

    try {
      await enviarPorResend(RESEND_API_KEY.value(), {
        from: REMITENTE, to: [DESTINO_CONTACTO], subject: asunto, text: cuerpo, attachments,
      });
    } catch (e) {
      logger.error(`No se pudo enviar el correo de gestión de trabajador de ${rut}`, e);
      await ref.update({ estado: "error", error: "No se pudo enviar la solicitud. Intenta de nuevo o escríbenos directo." });
      return;
    }

    logger.info(`Correo de gestión de trabajador (${tipo}) enviado para ${rut}`);
    await ref.update({ estado: "enviado" });
  }
);

/**
 * Pago de la suscripción vía Flow — Etapa 1 (transferencia/tarjeta, pago único)
 * ==============================================================================
 * El cobro automático (suscripción con 10% de descuento mensual, o el 10%
 * del pago anual) es la Etapa 2, todavía no implementada acá.
 *
 * `crearPagoFlow` reacciona a la creación de un documento en
 * `pagosSuscripcion/{id}` (el cliente solo pide "quiero pagar mensual/anual";
 * el monto lo calcula esta función a partir de empresas/{rut}, nunca se
 * confía en un monto que mande el navegador) y crea la orden de pago en
 * Flow, dejando la URL de checkout en el mismo documento.
 *
 * `flowWebhookPagos` SÍ necesita invocación pública — a diferencia de todo
 * lo demás en este proyecto, un webhook de un proveedor externo nunca llega
 * como evento interno de Firebase. Es la única función pública del proyecto,
 * acotada con una excepción específica a este recurso (ver
 * docs/guia-publicacion.md). La seguridad no depende de esa excepción de
 * IAM sino de volver a consultar el estado real a Flow con `payment/getStatus`
 * — nunca se confía en el cuerpo del POST tal cual llega.
 */
const FLOW_API_KEY = defineSecret("FLOW_API_KEY");
const FLOW_SECRET_KEY = defineSecret("FLOW_SECRET_KEY");
const FLOW_BASE = "https://www.flow.cl/api";
const PORTAL_URL = "https://portal.delucco.cl";
// Se actualiza después del primer deploy, cuando se conoce la URL real de flowWebhookPagos.
const FLOW_WEBHOOK_URL = "https://southamerica-east1-delucco.cloudfunctions.net/flowWebhookPagos";

function firmarFlow(params, secretKey) {
  const claves = Object.keys(params).sort();
  const texto = claves.map((k) => `${k}${params[k]}`).join("");
  return createHmac("sha256", secretKey).update(texto).digest("hex");
}

async function flowRequest(metodo, path, params, apiKey, secretKey) {
  const todos = { ...params, apiKey };
  const s = firmarFlow(todos, secretKey);
  const conFirma = { ...todos, s };
  const query = new URLSearchParams(conFirma).toString();
  const resp = metodo === "GET"
    ? await fetch(`${FLOW_BASE}${path}?${query}`)
    : await fetch(`${FLOW_BASE}${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: query,
    });
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok) {
    const err = new Error(`Flow ${path} respondió ${resp.status}: ${JSON.stringify(data)}`);
    err.flowCode = data.code;
    throw err;
  }
  return data;
}

/** Traduce un error de Flow a un mensaje que el vendedor pueda entender, para
 *  los casos donde el motivo es un dato mal ingresado (no una falla del
 *  sistema) — así no tiene que adivinar por qué falló. El código 1620 es
 *  "The userEmail: ... is not valid": Flow valida que el correo sea una
 *  casilla real, no solo el formato (pasó de verdad en pruebas con un correo
 *  inventado, código 1620). Cualquier otro error (de Flow o de otro tipo)
 *  usa el mensaje genérico de respaldo. */
function mensajeErrorFlow(e, fallback) {
  if (e?.flowCode === 1620) return "El correo de contacto no es válido para Flow (revisa que sea una casilla real, no un correo de prueba inventado).";
  return fallback;
}

const PLAN_PRECIO = { simplificada: 50000, completa: 70000 };
const PRECIO_TRABAJADOR = 6000;
const PRECIO_ABOGADO = 80000;

/** El 10% de descuento depende solo del ciclo (anual), nunca del método de
 *  pago — transferencia, tarjeta o cobro automático pagan lo mismo dentro
 *  de un mismo ciclo.
 *  Respeta cualquier precio negociado a mano para esa empresa —
 *  `precioContabilidad` reemplaza el precio de tabla del plan,
 *  `remuneracionesFijo` reemplaza el cálculo por trabajador con un monto fijo
 *  (no escala con la dotación), y `tarifaTrabajador` reemplaza los $6.000 de
 *  tabla por trabajador cuando no hay `remuneracionesFijo`. Mismo criterio
 *  que `montoMensual()` en PortalDelucco.jsx — lo que el cliente ve en el
 *  portal siempre debe coincidir con lo que Flow le cobra acá.
 *
 *  `precioContabilidadAnual`/`tarifaTrabajadorAnual`: para clientes nuevos
 *  cerrados desde "Crear nuevos clientes" (ver `procesarVentaVendedor`), el
 *  precio del ciclo anual NO es un 10% plano sobre el mensual — viene de una
 *  tabla propia (`PRODUCTOS_MENSUALES_VENTA`) con un descuento distinto por
 *  producto. Cuando cualquiera de los dos está presente, reemplazan el
 *  cálculo del 10% para el ciclo anual — el mensual no cambia. Mismo
 *  criterio que `montoAnual()` en PortalDelucco.jsx. */
function calcularMontoSuscripcion(empresa, ciclo) {
  const base = empresa.precioContabilidad ?? (PLAN_PRECIO[empresa.plan] ?? PLAN_PRECIO.simplificada);
  const rem = empresa.remuneracionesFijo != null
    ? empresa.remuneracionesFijo
    : (empresa.trabajadores || 0) * (empresa.tarifaTrabajador ?? PRECIO_TRABAJADOR);
  // Mantención mensual de servicios web (ver "Crear nuevos clientes" / PRODUCTOS_WEB_VENTA):
  // se suma acá a propósito, para que se cobre con el mismo mecanismo (Flow,
  // transferencia o tarjeta automática) que ya existía para la suscripción
  // contable — nunca se construyó un cobro recurrente aparte para esto.
  const web = empresa.mantencionWebMensual || 0;
  const mensual = base + rem + web;
  if (ciclo === "anual") {
    if (empresa.precioContabilidadAnual != null || empresa.tarifaTrabajadorAnual != null) {
      const baseAnual = empresa.precioContabilidadAnual ?? base;
      const remAnual = empresa.remuneracionesFijo != null
        ? empresa.remuneracionesFijo
        : (empresa.trabajadores || 0) * (empresa.tarifaTrabajadorAnual ?? empresa.tarifaTrabajador ?? PRECIO_TRABAJADOR);
      return Math.round((baseAnual + remAnual + web) * 12);
    }
    return Math.round(mensual * 12 * 0.9);
  }
  return mensual;
}

/** Nunca se confía en el monto que pueda mandar el cliente — se recalcula
 *  acá a partir de los mismos flags (tipo, contratoAbogado, finiquitoAbogado)
 *  que ya validan las reglas de Firestore. */
function calcularMontoGestionTrabajador(g) {
  if (g.tipo === "baja") return g.finiquitoAbogado ? PRECIO_ABOGADO : 0;
  return PRECIO_TRABAJADOR + (g.contratoAbogado ? PRECIO_ABOGADO : 0);
}

/** El día de cobro es siempre el 30 del mes — nunca el 31, aunque el mes
 *  tenga 31 días (los meses se cuentan completos, sin fracciones). Solo en
 *  meses más cortos que 30 días (febrero) cae en el último día de ese mes.
 *  Si el 30 (o ese último día) cae sábado o domingo, se corre al día hábil
 *  anterior más cercano — no descuenta feriados. mes acepta cualquier valor
 *  fuera de 0-11: Date normaliza el desborde (mes 12 = enero del año
 *  siguiente), así no hay que ajustar el año a mano al sumar meses. */
function diaDeCobro(anio, mes) {
  const ultimoDelMes = new Date(Date.UTC(anio, mes + 1, 0)).getUTCDate();
  const d = new Date(Date.UTC(anio, mes, Math.min(30, ultimoDelMes)));
  while (d.getUTCDay() === 0 || d.getUTCDay() === 6) d.setUTCDate(d.getUTCDate() - 1);
  return d;
}

/** Próximo cobro tras un pago: un mes completo más (o 12 meses más si es
 *  anual) contados desde el mes que ya estaba pendiente — nunca desde la
 *  fecha en que se hizo el pago, y sin importar cuántos días tenga cada
 *  mes de por medio. Ej.: pendiente el 30 de septiembre, paga 1 mes → el
 *  próximo cobro es el 30 de octubre (no el 31), pague el día que pague. */
function proximoCobroTras(fechaActual, ciclo) {
  const base = fechaActual ? new Date(fechaActual) : new Date();
  const anio = base.getFullYear(), mes = base.getMonth() + (ciclo === "anual" ? 12 : 1);
  return diaDeCobro(anio, mes).toISOString().slice(0, 10);
}

/** Base segura para proximoCobroTras: si el proximoCobro que ya tenía la
 *  empresa está vencido, en blanco, o directamente mal (por ejemplo
 *  "Fecha de cobro inicial" del Excel, que solo se usa para la primera
 *  importación y puede quedar desactualizada), usar hoy en su lugar — así
 *  "avanza un mes" siempre da el mes calendario que sigue al de HOY, nunca
 *  un mes arbitrario heredado de un dato viejo. Si en cambio proximoCobro ya
 *  está en el futuro (pago por adelantado), se respeta esa fecha como base,
 *  para que pagar dos veces seguidas sí sume dos ciclos y no se quede
 *  pegado en el mismo mes. */
function baseProximoCobro(proximoCobroActual) {
  const hoy = new Date().toISOString().slice(0, 10);
  return (!proximoCobroActual || proximoCobroActual <= hoy) ? hoy : proximoCobroActual;
}

export const crearPagoFlow = onDocumentCreated(
  {
    document: "pagosSuscripcion/{id}", region: "southamerica-east1",
    secrets: [FLOW_API_KEY, FLOW_SECRET_KEY], serviceAccount: SERVICE_ACCOUNT,
  },
  async (event) => {
    const ref = event.data.ref;
    const { rut, ciclo } = event.data.data();

    const eSnap = await db.doc(`empresas/${rut}`).get();
    if (!eSnap.exists) {
      logger.error(`pagosSuscripcion/${event.params.id}: no existe empresas/${rut}`);
      await ref.update({ estado: "error", error: "No encontramos tu ficha de empresa." });
      return;
    }
    const empresa = eSnap.data();
    const monto = calcularMontoSuscripcion(empresa, ciclo);

    try {
      const data = await flowRequest("POST", "/payment/create", {
        commerceOrder: event.params.id,
        subject: `Suscripción ${ciclo} Delucco · ${empresa.razonSocial}`,
        currency: "CLP",
        amount: monto,
        email: empresa.email || DESTINO_CONTACTO,
        urlConfirmation: FLOW_WEBHOOK_URL,
        urlReturn: `${PORTAL_URL}/?pago=verificando`,
      }, FLOW_API_KEY.value(), FLOW_SECRET_KEY.value());

      await ref.update({
        estado: "creado", monto, flowToken: data.token, flowOrder: data.flowOrder,
        checkoutUrl: `${data.url}?token=${data.token}`,
      });
      logger.info(`Orden de pago Flow creada para ${rut} (${ciclo}): $${monto}`);
    } catch (e) {
      logger.error(`No se pudo crear el pago Flow para ${rut}`, e);
      await ref.update({ estado: "error", error: "No se pudo iniciar el pago. Intenta de nuevo." });
    }
  }
);

/**
 * Suscripción con cobro automático vía Flow — Etapa 2
 * =====================================================
 * A diferencia del Plan/Subscription nativo de Flow (monto fijo por plan),
 * acá el monto mensual varía por empresa y cambia cuando contrata o
 * desvincula trabajadores — así que en vez de plans/create + subscription
 * usamos customer/register (una sola vez, para registrar la tarjeta) y
 * después cargos puntuales con customer/charge, calculando el monto server-
 * side igual que el pago único (nunca un monto fijo de Flow).
 *
 * `gestionarSuscripcionAutomatica` reacciona a `suscripcionesAutomaticas/{id}`:
 *  · accion "activar": crea el customer en Flow si no existe y lo manda a
 *    registrar su tarjeta (customer/register). El resultado llega por la
 *    rama `tipo=registroTarjeta` de `flowWebhookPagos` — ahí, a diferencia
 *    del resto del webhook, quien llega es el browser del cliente (no un
 *    POST servidor-a-servidor), así que esa rama termina con un redirect en
 *    vez de un "ok" plano.
 *  · accion "cancelar": customer/unRegister (Flow ya no permite cargos
 *    automáticos a esa tarjeta) y apaga `autocobro` — no hace falta pasar
 *    por un webhook porque no hay nada que Flow tenga que confirmarle de
 *    vuelta al comercio.
 *
 * `cobrarSuscripcionesAutomaticas` corre una vez al día: cobra a toda
 * empresa con `autocobro: true` cuyo `proximoCobro` ya venció. Si el cargo
 * falla (tarjeta rechazada), no avanza `proximoCobro` — al día siguiente el
 * mismo cron vuelve a intentar, sin necesidad de una cola de reintentos
 * aparte.
 */
export const gestionarSuscripcionAutomatica = onDocumentCreated(
  {
    document: "suscripcionesAutomaticas/{id}", region: "southamerica-east1",
    secrets: [FLOW_API_KEY, FLOW_SECRET_KEY], serviceAccount: SERVICE_ACCOUNT,
  },
  async (event) => {
    const ref = event.data.ref;
    const { rut, accion, ciclo } = event.data.data();
    const apiKey = FLOW_API_KEY.value(), secretKey = FLOW_SECRET_KEY.value();

    const eRef = db.doc(`empresas/${rut}`);
    const eSnap = await eRef.get();
    if (!eSnap.exists) {
      logger.error(`suscripcionesAutomaticas/${event.params.id}: no existe empresas/${rut}`);
      await ref.update({ estado: "error", error: "No encontramos tu ficha de empresa." });
      return;
    }
    const empresa = eSnap.data();

    try {
      if (accion === "cancelar") {
        if (empresa.flowCustomerId) {
          await flowRequest("POST", "/customer/unRegister", { customerId: empresa.flowCustomerId }, apiKey, secretKey);
        }
        await eRef.update({ autocobro: false, metodoPago: "manual" });
        await ref.update({ estado: "listo" });
        logger.info(`Cobro automático cancelado para ${rut}`);
        return;
      }

      let customerId = empresa.flowCustomerId;
      if (!customerId) {
        const cliente = await flowRequest("POST", "/customer/create", {
          name: empresa.razonSocial, email: empresa.email || DESTINO_CONTACTO, externalId: rut,
        }, apiKey, secretKey);
        customerId = cliente.customerId;
        await eRef.update({ flowCustomerId: customerId });
      }

      const data = await flowRequest("POST", "/customer/register", {
        customerId,
        url_return: `${FLOW_WEBHOOK_URL}?tipo=registroTarjeta`,
      }, apiKey, secretKey);

      await ref.update({
        estado: "creado", ciclo, flowToken: data.token,
        checkoutUrl: `${data.url}?token=${data.token}`,
      });
      logger.info(`Registro de tarjeta Flow iniciado para ${rut} (${ciclo})`);
    } catch (e) {
      logger.error(`No se pudo gestionar la suscripción automática para ${rut}`, e);
      await ref.update({ estado: "error", error: "No se pudo completar la operación. Intenta de nuevo." });
    }
  }
);

/** Avisa a Delucco cuando el campo Plan de la planilla cambió respecto del
 *  último cobro. Es la única fuente de verdad de qué plan tiene cada
 *  empresa (la llena el contador en el Excel) y de ella salen a la vez el
 *  precio que se cobra y qué se le muestra al cliente — si cambia sin que
 *  nadie se entere, se le puede estar cobrando de menos o mostrando menos
 *  de lo que pagó. Se detecta al momento de cobrar (no al importar): un
 *  cambio en el Excel que todavía no generó ningún cobro no es urgente. */
async function avisarSiCambioPlan(rut, empresa) {
  const anterior = empresa.ultimoPlanCobrado;
  if (!anterior || anterior === empresa.plan) return;
  const texto = empresa.plan === "completa"
    ? `${empresa.razonSocial} (RUT ${rut}) actualizó su contabilidad de Simplificada a Completa.`
    : `${empresa.razonSocial} (RUT ${rut}) disminuyó su contabilidad de Completa a Simplificada.`;
  try {
    await enviarPorResend(RESEND_API_KEY.value(), {
      from: REMITENTE, to: [DESTINO_CONTACTO],
      subject: `[Portal] Cambio de plan · ${empresa.razonSocial}`,
      text: `${texto}\n\nSe detectó al confirmar un pago — revisa que el campo Plan de la planilla y lo que el cliente contrató estén alineados.`,
    });
    logger.info(`Aviso de cambio de plan enviado para ${rut} (${anterior} -> ${empresa.plan})`);
  } catch (e) {
    logger.error(`No se pudo avisar el cambio de plan de ${rut}`, e);
  }
}

export const cobrarSuscripcionesAutomaticas = onSchedule(
  {
    schedule: "every day 09:00",
    timeZone: "America/Santiago",
    region: "southamerica-east1",
    secrets: [FLOW_API_KEY, FLOW_SECRET_KEY, RESEND_API_KEY], serviceAccount: SERVICE_ACCOUNT,
  },
  async () => {
    const hoy = new Date().toISOString().slice(0, 10);
    const snap = await db.collection("empresas")
      .where("autocobro", "==", true)
      .where("proximoCobro", "<=", hoy)
      .get();

    for (const doc of snap.docs) {
      const rut = doc.id;
      const empresa = doc.data();
      const monto = calcularMontoSuscripcion(empresa, empresa.cicloSuscripcion);

      try {
        const cobro = await flowRequest("POST", "/customer/charge", {
          customerId: empresa.flowCustomerId,
          amount: monto,
          subject: `Suscripción automática ${empresa.cicloSuscripcion} · ${empresa.razonSocial}`,
          commerceOrder: `autocobro-${rut}-${hoy}`,
        }, FLOW_API_KEY.value(), FLOW_SECRET_KEY.value());

        if (cobro.status === 2) {
          await avisarSiCambioPlan(rut, empresa);
          await doc.ref.update({
            estadoPago: "pagada", ultimoCicloPagado: empresa.cicloSuscripcion, ultimoPlanCobrado: empresa.plan,
            proximoCobro: proximoCobroTras(empresa.proximoCobro, empresa.cicloSuscripcion),
          });
          await db.collection("cargosAutomaticos").add({
            rut, ciclo: empresa.cicloSuscripcion, monto, pagadoEn: FieldValue.serverTimestamp(),
          });
          logger.info(`Cobro automático exitoso para ${rut}: $${monto}`);
        } else {
          logger.error(`Cobro automático rechazado para ${rut} (status ${cobro.status})`);
        }
      } catch (e) {
        logger.error(`Error cobrando automáticamente a ${rut}`, e);
      }
    }
  }
);

/** Cobro mensual de las suscripciones de "monto libre" (ver "Crear nuevos
 *  clientes" / pagosMontoLibre) — mismo criterio que cobrarSuscripcionesAutomaticas,
 *  pero sobre su propia colección en vez de empresas/{rut}, porque un monto
 *  libre nunca está atado a una empresa. Si el cargo falla, proximoCobro no
 *  avanza y este mismo cron reintenta solo al día siguiente. */
export const cobrarMontoLibreAutomatico = onSchedule(
  {
    schedule: "every day 09:15",
    timeZone: "America/Santiago",
    region: "southamerica-east1",
    secrets: [FLOW_API_KEY, FLOW_SECRET_KEY], serviceAccount: SERVICE_ACCOUNT,
  },
  async () => {
    const hoy = new Date().toISOString().slice(0, 10);
    const snap = await db.collection("pagosMontoLibre")
      .where("estado", "==", "activa")
      .where("proximoCobro", "<=", hoy)
      .get();

    for (const doc of snap.docs) {
      const { monto, comentario, razonSocial, flowCustomerId } = doc.data();
      try {
        const cobro = await flowRequest("POST", "/customer/charge", {
          customerId: flowCustomerId, amount: monto,
          subject: `Suscripción mensual · ${razonSocial} · ${comentario.slice(0, 60)}`,
          commerceOrder: `montolibre-${doc.id}-${hoy}`,
        }, FLOW_API_KEY.value(), FLOW_SECRET_KEY.value());

        if (cobro.status === 2) {
          const proximo = new Date();
          proximo.setMonth(proximo.getMonth() + 1);
          await doc.ref.update({
            ultimoCobro: FieldValue.serverTimestamp(), proximoCobro: proximo.toISOString().slice(0, 10),
          });
          logger.info(`Cobro mensual (monto libre) exitoso para ${doc.id}: $${monto}`);
        } else {
          logger.error(`Cobro mensual (monto libre) rechazado para ${doc.id} (status ${cobro.status})`);
        }
      } catch (e) {
        logger.error(`Error cobrando monto libre ${doc.id}`, e);
      }
    }
  }
);

/**
 * Vencimiento automático del pago manual (switch)
 * ================================================
 * El día 30 (diaDeCobro: hábil anterior si cae fin de semana, último día del
 * mes en febrero) los clientes deben pagar de nuevo — así que ese mismo día
 * el switch manual vuelve solo a "pendiente" para toda empresa cuyo
 * proximoCobro ya llegó, y el portal les muestra "Pago pendiente" hasta que
 * paguen y un superadmin (o el propio webhook de Flow) lo marque pagada otra
 * vez. Corre a diario — no solo el día 30 calendario — porque proximoCobro
 * de cada empresa cae en SU propio día 30 (o el ajuste por fin de semana/
 * febrero), que no es el mismo día del mes para todas.
 * Deliberadamente NO toca empresas con autocobro:true — esas las cobra y
 * las vuelve a marcar "pagada" cobrarSuscripcionesAutomaticas; si esta
 * función también las tocara, competiría con ese cron y podría dejarlas en
 * "pendiente" aunque el cobro automático ya las hubiera pagado.
 */
export const vencerPagosPendientes = onSchedule(
  {
    schedule: "every day 09:30",
    timeZone: "America/Santiago",
    region: "southamerica-east1",
    serviceAccount: SERVICE_ACCOUNT,
  },
  async () => {
    const hoy = new Date().toISOString().slice(0, 10);
    // Una sola condición de igualdad (estadoPago) no necesita índice
    // compuesto; el filtro por proximoCobro y autocobro se hace en memoria
    // — la cantidad de empresas del portal no lo justifica.
    const snap = await db.collection("empresas").where("estadoPago", "==", "pagada").get();
    for (const doc of snap.docs) {
      const e = doc.data();
      if (e.autocobro === true) continue;
      if (!e.proximoCobro || e.proximoCobro > hoy) continue;
      await doc.ref.update({ estadoPago: "pendiente" });
      logger.info(`${doc.id}: pago vencido (proximoCobro ${e.proximoCobro}), vuelve a pendiente`);
    }
  }
);

/**
 * Pago de alta/baja de trabajador vía Flow
 * =========================================
 * Reacciona a la creación de gestionesTrabajador/{id} (antes de esto,
 * notificarGestionTrabajador disparaba con la sola creación del documento —
 * es decir, el contador se enteraba y el cliente veía "listo" sin que se
 * hubiera cobrado un peso). Ahora:
 *  · Si hay algo que cobrar (alta siempre; baja solo si pidió el finiquito
 *    con abogado), crea la orden en Flow y deja `checkoutUrl` para que el
 *    frontend redirija — el correo al contador NO sale todavía.
 *  · Si no hay nada que cobrar (baja con finiquito propio), no pasa por
 *    Flow: marca `estadoPago: "pagado"` de una, lo que dispara
 *    notificarGestionTrabajador igual (ver su guard de "antes -> después").
 */
export const crearPagoGestionTrabajador = onDocumentCreated(
  {
    document: "gestionesTrabajador/{id}", region: "southamerica-east1",
    secrets: [FLOW_API_KEY, FLOW_SECRET_KEY], serviceAccount: SERVICE_ACCOUNT,
  },
  async (event) => {
    const ref = event.data.ref;
    const g = event.data.data();
    const monto = calcularMontoGestionTrabajador(g);

    if (monto <= 0) {
      await ref.update({ estadoPago: "pagado" });
      return;
    }

    const eSnap = await db.doc(`empresas/${g.rut}`).get();
    if (!eSnap.exists) {
      logger.error(`gestionesTrabajador/${event.params.id}: no existe empresas/${g.rut}`);
      await ref.update({ estadoPago: "error", error: "No encontramos tu ficha de empresa." });
      return;
    }
    const empresa = eSnap.data();
    const detalle = g.tipo === "baja" ? "Finiquito con abogado Delucco" : "Alta de trabajador";

    try {
      const data = await flowRequest("POST", "/payment/create", {
        commerceOrder: event.params.id,
        subject: `${detalle} · ${empresa.razonSocial}`,
        currency: "CLP",
        amount: monto,
        email: empresa.email || DESTINO_CONTACTO,
        urlConfirmation: FLOW_WEBHOOK_URL,
        urlReturn: `${PORTAL_URL}/?pago=verificando`,
      }, FLOW_API_KEY.value(), FLOW_SECRET_KEY.value());

      await ref.update({
        estadoPago: "esperando", monto, flowToken: data.token, flowOrder: data.flowOrder,
        checkoutUrl: `${data.url}?token=${data.token}`,
      });
      logger.info(`Orden de pago Flow creada para gestionesTrabajador/${event.params.id}: $${monto}`);
    } catch (e) {
      logger.error(`No se pudo crear el pago Flow para gestionesTrabajador/${event.params.id}`, e);
      await ref.update({ estadoPago: "error", error: "No se pudo iniciar el pago. Intenta de nuevo." });
    }
  }
);

export const flowWebhookPagos = onRequest(
  { region: "southamerica-east1", secrets: [FLOW_API_KEY, FLOW_SECRET_KEY, RESEND_API_KEY], serviceAccount: SERVICE_ACCOUNT },
  async (req, res) => {
    const token = req.body?.token || req.query?.token;
    if (!token) { res.status(400).send("falta token"); return; }

    // customer/register redirige acá el browser del cliente (no un POST
    // servidor-a-servidor como el resto de este webhook) — por eso esta
    // rama termina en un redirect en vez de un "ok" plano.
    if (req.query?.tipo === "registroTarjeta") {
      const apiKey = FLOW_API_KEY.value(), secretKey = FLOW_SECRET_KEY.value();
      try {
        const regSnap = await db.collection("suscripcionesAutomaticas").where("flowToken", "==", token).limit(1).get();
        if (regSnap.empty) {
          logger.error(`Webhook Flow (registroTarjeta): no se encontró ninguna solicitud con token ${token}`);
          res.redirect(302, `${PORTAL_URL}/?registroTarjeta=error`);
          return;
        }
        const doc = regSnap.docs[0];
        const { rut, ciclo } = doc.data();

        const resultado = await flowRequest("GET", "/customer/getRegisterStatus", { token }, apiKey, secretKey);
        if (resultado.status !== "1") {
          await doc.ref.update({ estado: "error", error: "No se pudo registrar la tarjeta." });
          res.redirect(302, `${PORTAL_URL}/?registroTarjeta=error`);
          return;
        }

        await doc.ref.update({ estado: "registrado" });
        const eRef = db.doc(`empresas/${rut}`);
        await eRef.update({
          flowCustomerId: resultado.customerId, metodoPago: "automatico", cicloSuscripcion: ciclo,
          autocobro: true, tarjeta: { tipo: resultado.creditCardType, ultimos4: resultado.last4CardDigits },
        });

        // Cobra de inmediato para dejar la suscripción al día desde ya —
        // si falla, autocobro queda igual en true y cobrarSuscripcionesAutomaticas
        // reintenta sola al día siguiente (proximoCobro no avanza).
        try {
          const empresa = (await eRef.get()).data();
          const monto = calcularMontoSuscripcion(empresa, ciclo);
          const cobro = await flowRequest("POST", "/customer/charge", {
            customerId: resultado.customerId, amount: monto,
            subject: `Suscripción automática ${ciclo} · ${empresa.razonSocial}`,
            commerceOrder: `autocobro-${rut}-activacion-${Date.now()}`,
          }, apiKey, secretKey);
          if (cobro.status === 2) {
            await avisarSiCambioPlan(rut, empresa);
            await eRef.update({
              estadoPago: "pagada", ultimoCicloPagado: ciclo, ultimoPlanCobrado: empresa.plan,
              proximoCobro: proximoCobroTras(baseProximoCobro(empresa.proximoCobro), ciclo),
            });
            await db.collection("cargosAutomaticos").add({
              rut, ciclo, monto, pagadoEn: FieldValue.serverTimestamp(),
            });
          }
        } catch (e) {
          logger.error(`Registro de tarjeta ok pero falló el primer cobro automático para ${rut}`, e);
        }

        logger.info(`Tarjeta registrada para ${rut}, cobro automático ${ciclo} activo`);

        res.redirect(302, `${PORTAL_URL}/?registroTarjeta=ok`);
      } catch (e) {
        logger.error("Error procesando registro de tarjeta de Flow", e);
        res.redirect(302, `${PORTAL_URL}/?registroTarjeta=error`);
      }
      return;
    }

    // Igual que "registroTarjeta" arriba, pero para una suscripción con tarjeta
    // cerrada desde "Crear nuevos clientes" (vendedor, cuenta demo) — la
    // diferencia es que acá TODAVÍA NO existe empresas/{rut} (ver
    // procesarVentaVendedor): la ficha se crea recién ahora, con la tarjeta ya
    // registrada, nunca antes — así un registro que falla o que el cliente
    // abandona nunca deja una cuenta fantasma sin pagar en el portal.
    if (req.query?.tipo === "registroTarjetaVenta") {
      const apiKey = FLOW_API_KEY.value(), secretKey = FLOW_SECRET_KEY.value();
      try {
        const finSnap = await db.collection("pagosVentaFinanciera").where("flowToken", "==", token).limit(1).get();
        if (finSnap.empty) {
          logger.error(`Webhook Flow (registroTarjetaVenta): no se encontró ninguna solicitud con token ${token}`);
          res.redirect(302, `${PORTAL_URL}/?registroTarjeta=error`);
          return;
        }
        const doc = finSnap.docs[0];
        const { rut, razonSocial, email, telefono, asesor, plan, trabajadores, ciclo, flowCustomerId } = doc.data();

        const resultado = await flowRequest("GET", "/customer/getRegisterStatus", { token }, apiKey, secretKey);
        if (resultado.status !== "1") {
          await doc.ref.update({ estado: "error", error: "No se pudo registrar la tarjeta." });
          res.redirect(302, `${PORTAL_URL}/?registroTarjeta=error`);
          return;
        }
        await doc.ref.update({ estado: "registrado" });

        const empresaRef = db.doc(`empresas/${rut}`);
        if (!(await empresaRef.get()).exists) {
          const meses = await obtenerMeses(db);
          await aprovisionarUsuario(authAdmin, db, rut, email);
          await empresaRef.set({
            razonSocial, giro: "", contacto: "", email, telefono,
            plan, estadoPago: "pendiente", trabajadores, proximoCobro: "", clienteDesde: "",
            debeCambiarClave: true, accesoSuspendido: false,
            precioContabilidad: PRODUCTOS_MENSUALES_VENTA[plan].efectivo,
            tarifaTrabajador: TARIFA_TRABAJADOR_VENTA.efectivo,
            precioContabilidadAnual: PRODUCTOS_MENSUALES_VENTA[plan].anual,
            tarifaTrabajadorAnual: TARIFA_TRABAJADOR_VENTA.anual,
            flowCustomerId, metodoPago: "automatico", cicloSuscripcion: ciclo, autocobro: true,
            tarjeta: { tipo: resultado.creditCardType, ultimos4: resultado.last4CardDigits },
            ...(await precioPendiente(rut)),
            ...empresaVacia(meses),
          });
          logger.info(`Empresa ${rut} (${razonSocial}) creada tras registrar tarjeta (vendedor, cuenta demo)`);
        }

        // Cobra de inmediato para dejar la suscripción al día desde ya — si
        // falla, autocobro queda igual en true y cobrarSuscripcionesAutomaticas
        // reintenta sola al día siguiente (mismo criterio que registroTarjeta).
        try {
          const empresa = (await empresaRef.get()).data();
          const monto = calcularMontoSuscripcion(empresa, ciclo);
          const cobro = await flowRequest("POST", "/customer/charge", {
            customerId: flowCustomerId, amount: monto,
            subject: `Suscripción automática ${ciclo} · ${razonSocial}`,
            commerceOrder: `autocobro-${rut}-activacion-${Date.now()}`,
          }, apiKey, secretKey);
          if (cobro.status === 2) {
            await empresaRef.update({
              estadoPago: "pagada", ultimoCicloPagado: ciclo, ultimoPlanCobrado: empresa.plan,
              proximoCobro: proximoCobroTras(baseProximoCobro(empresa.proximoCobro), ciclo),
            });
            await db.collection("cargosAutomaticos").add({ rut, ciclo, monto, pagadoEn: FieldValue.serverTimestamp() });
          }
        } catch (e) {
          logger.error(`Registro de tarjeta ok pero falló el primer cobro (venta vendedor) para ${rut}`, e);
        }

        if (asesor) {
          try {
            const empresaFinal = (await empresaRef.get()).data();
            const montoFinal = calcularMontoSuscripcion(empresaFinal, ciclo);
            const cuerpo = `VENTA NUEVA (vendedor, cuenta demo) — CONTABILIDAD, cobro automático con tarjeta\n` +
              `Razón social: ${razonSocial}\nRut: ${rut}\nCorreo de contacto: ${email || "—"}\n` +
              `Teléfono de contacto: ${telefono || "—"}\nAsesor de negocio: ${asesor}\n\n` +
              `Plan: ${plan} · Ciclo: ${ciclo} · Monto: $${montoFinal.toLocaleString("es-CL")}\n\n` +
              `Cuenta creada en el portal, tarjeta registrada y primer cobro confirmado.`;
            await enviarPorResend(RESEND_API_KEY.value(), {
              from: REMITENTE, to: [DESTINO_CONTACTO], subject: `[Portal] Venta nueva (vendedor) · ${razonSocial}`,
              text: cuerpo,
            });
          } catch (e) {
            logger.error(`No se pudo enviar el correo de venta nueva (autocobro, vendedor) para ${rut}`, e);
          }
        }

        logger.info(`Tarjeta registrada (vendedor) para ${rut}, cobro automático ${ciclo} activo`);
        res.redirect(302, `${PORTAL_URL}/?registroTarjeta=ok`);
      } catch (e) {
        logger.error("Error procesando registro de tarjeta de Flow (venta vendedor)", e);
        res.redirect(302, `${PORTAL_URL}/?registroTarjeta=error`);
      }
      return;
    }

    // Suscripción mensual de "monto libre" — mismo patrón que registroTarjetaVenta,
    // pero acá nunca hay empresa de por medio: la suscripción vive entera en
    // pagosMontoLibre. cobrarMontoLibreAutomatico (cron diario) sigue cobrando
    // el mismo monto cada mes mientras estado quede en "activa".
    if (req.query?.tipo === "registroTarjetaMontoLibre") {
      const apiKey = FLOW_API_KEY.value(), secretKey = FLOW_SECRET_KEY.value();
      try {
        const libreSnap = await db.collection("pagosMontoLibre").where("flowToken", "==", token).limit(1).get();
        if (libreSnap.empty) {
          logger.error(`Webhook Flow (registroTarjetaMontoLibre): no se encontró ninguna solicitud con token ${token}`);
          res.redirect(302, `${PORTAL_URL}/?registroTarjeta=error`);
          return;
        }
        const doc = libreSnap.docs[0];
        const { monto, comentario, razonSocial, rut, email, telefono, asesor, flowCustomerId } = doc.data();

        const resultado = await flowRequest("GET", "/customer/getRegisterStatus", { token }, apiKey, secretKey);
        if (resultado.status !== "1") {
          await doc.ref.update({ estado: "error", error: "No se pudo registrar la tarjeta." });
          res.redirect(302, `${PORTAL_URL}/?registroTarjeta=error`);
          return;
        }

        await doc.ref.update({
          estado: "activa",
          tarjeta: { tipo: resultado.creditCardType, ultimos4: resultado.last4CardDigits },
        });

        // Cobra de inmediato, igual que las demás suscripciones — si falla, la
        // suscripción queda igual "activa" y cobrarMontoLibreAutomatico
        // reintenta sola al día siguiente.
        try {
          const cobro = await flowRequest("POST", "/customer/charge", {
            customerId: flowCustomerId, amount: monto,
            subject: `Suscripción mensual · ${razonSocial} · ${comentario.slice(0, 60)}`,
            commerceOrder: `montolibre-${doc.id}-activacion-${Date.now()}`,
          }, apiKey, secretKey);
          if (cobro.status === 2) {
            const proximo = new Date();
            proximo.setMonth(proximo.getMonth() + 1);
            await doc.ref.update({
              ultimoCobro: FieldValue.serverTimestamp(), proximoCobro: proximo.toISOString().slice(0, 10),
            });
          }
        } catch (e) {
          logger.error(`Registro de tarjeta ok pero falló el primer cobro (monto libre) para ${doc.id}`, e);
        }

        if (asesor) {
          try {
            const cuerpo = `VENTA NUEVA — MONTO LIBRE, suscripción mensual con tarjeta\n` +
              `Razón social / nombre: ${razonSocial}\nRut: ${rut}\nCorreo de contacto: ${email || "—"}\n` +
              `Teléfono de contacto: ${telefono || "—"}\nAsesor de negocio: ${asesor}\n\n` +
              `Comentario: ${comentario}\nMonto mensual: $${monto.toLocaleString("es-CL")}\n\n` +
              `Tarjeta registrada y primer cobro confirmado. Se seguirá cobrando el mismo monto cada mes.`;
            await enviarPorResend(RESEND_API_KEY.value(), {
              from: REMITENTE, to: [DESTINO_CONTACTO], subject: `[Portal] Venta nueva — monto libre (suscripción) · ${razonSocial}`,
              text: cuerpo,
            });
          } catch (e) {
            logger.error(`No se pudo enviar el correo de suscripción de monto libre (${doc.id})`, e);
          }
        }

        logger.info(`Suscripción de monto libre activada (${doc.id}) · ${razonSocial} · $${monto}/mes`);
        res.redirect(302, `${PORTAL_URL}/?registroTarjeta=ok`);
      } catch (e) {
        logger.error("Error procesando registro de tarjeta de Flow (monto libre)", e);
        res.redirect(302, `${PORTAL_URL}/?registroTarjeta=error`);
      }
      return;
    }

    try {
      // Nunca se confía en el POST tal cual llega — se vuelve a preguntar a
      // Flow el estado real con el token, que es lo único que este endpoint
      // realmente necesita para actuar.
      const estado = await flowRequest(
        "GET", "/payment/getStatus", { token }, FLOW_API_KEY.value(), FLOW_SECRET_KEY.value()
      );
      if (estado.status !== 2) { res.status(200).send("ok"); return; } // 2 = pagada

      const susSnap = await db.collection("pagosSuscripcion").where("flowToken", "==", token).limit(1).get();
      if (!susSnap.empty) {
        const doc = susSnap.docs[0];
        const { rut, ciclo } = doc.data();
        await doc.ref.update({ estado: "pagado", pagadoEn: FieldValue.serverTimestamp() });

        const eRef = db.doc(`empresas/${rut}`);
        const actual = (await eRef.get()).data();
        await avisarSiCambioPlan(rut, actual);
        await eRef.update({
          estadoPago: "pagada", ultimoCicloPagado: ciclo, ultimoPlanCobrado: actual.plan,
          proximoCobro: proximoCobroTras(baseProximoCobro(actual.proximoCobro), ciclo),
        });

        logger.info(`Pago de suscripción confirmado para ${rut} (${ciclo})`);
        res.status(200).send("ok");
        return;
      }

      const gesSnap = await db.collection("gestionesTrabajador").where("flowToken", "==", token).limit(1).get();
      if (!gesSnap.empty) {
        const doc = gesSnap.docs[0];
        const { rut, tipo } = doc.data();
        await doc.ref.update({ estadoPago: "pagado", pagadoEn: FieldValue.serverTimestamp() });

        const eRef = db.doc(`empresas/${rut}`);
        const actual = (await eRef.get()).data();
        const nuevoConteo = Math.max(0, (actual.trabajadores || 0) + (tipo === "baja" ? -1 : 1));
        await eRef.update({ trabajadores: nuevoConteo });

        logger.info(`Pago de gestión de trabajador (${tipo}) confirmado para ${rut}`);
        res.status(200).send("ok");
        return;
      }

      // Pago único con tarjeta de una suscripción contable cerrada desde
      // "Crear nuevos clientes" (vendedor, cuenta demo) — ver procesarVentaVendedor.
      // A diferencia de pagosSuscripcion, acá TODAVÍA NO existe empresas/{rut}:
      // se crea recién ahora que Flow confirmó el pago de verdad, nunca antes.
      const finSnap = await db.collection("pagosVentaFinanciera").where("flowToken", "==", token).limit(1).get();
      if (!finSnap.empty) {
        const doc = finSnap.docs[0];
        const { rut, razonSocial, email, telefono, asesor, plan, trabajadores, ciclo, monto, tipo } = doc.data();
        if (tipo === "unico") {
          await doc.ref.update({ estado: "pagado", pagadoEn: FieldValue.serverTimestamp() });

          const empresaRef = db.doc(`empresas/${rut}`);
          if (!(await empresaRef.get()).exists) {
            const meses = await obtenerMeses(db);
            await aprovisionarUsuario(authAdmin, db, rut, email);
            await empresaRef.set({
              razonSocial, giro: "", contacto: "", email, telefono,
              plan, estadoPago: "pagada", trabajadores, clienteDesde: "",
              debeCambiarClave: true, accesoSuspendido: false,
              precioContabilidad: PRODUCTOS_MENSUALES_VENTA[plan].efectivo,
              tarifaTrabajador: TARIFA_TRABAJADOR_VENTA.efectivo,
              precioContabilidadAnual: PRODUCTOS_MENSUALES_VENTA[plan].anual,
              tarifaTrabajadorAnual: TARIFA_TRABAJADOR_VENTA.anual,
              ultimoCicloPagado: ciclo, ultimoPlanCobrado: plan,
              proximoCobro: proximoCobroTras(baseProximoCobro(""), ciclo),
              ...(await precioPendiente(rut)),
              ...empresaVacia(meses),
            });
            logger.info(`Empresa ${rut} (${razonSocial}) creada tras confirmar pago con tarjeta (vendedor, cuenta demo)`);
          }

          if (asesor) {
            try {
              const cuerpo = `VENTA NUEVA (vendedor, cuenta demo) — CONTABILIDAD, pago con tarjeta (Flow)\n` +
                `Razón social: ${razonSocial}\nRut: ${rut}\nCorreo de contacto: ${email || "—"}\n` +
                `Teléfono de contacto: ${telefono || "—"}\nAsesor de negocio: ${asesor}\n\n` +
                `Plan: ${plan} · Ciclo: ${ciclo} · Monto: $${monto.toLocaleString("es-CL")}\n\n` +
                `Cuenta creada en el portal y pago confirmado.`;
              await enviarPorResend(RESEND_API_KEY.value(), {
                from: REMITENTE, to: [DESTINO_CONTACTO], subject: `[Portal] Venta nueva (vendedor) · ${razonSocial}`,
                text: cuerpo,
              });
            } catch (e) {
              logger.error(`No se pudo enviar el correo de venta nueva (contabilidad, tarjeta) para ${rut}`, e);
            }
          }

          logger.info(`Pago con tarjeta confirmado para venta financiera nueva ${rut} (${ciclo})`);
          res.status(200).send("ok");
          return;
        }
      }

      // Monto libre, pago único con tarjeta (ver procesarVentaVendedor) — nunca
      // toca empresas/{rut}, solo confirma y avisa por correo. La suscripción
      // mensual (tipo "autocobro") no pasa por acá: se confirma en la rama
      // registroTarjetaMontoLibre, más arriba, porque el customer/register de
      // Flow redirige el browser, no manda un POST servidor-a-servidor.
      const libreSnap = await db.collection("pagosMontoLibre").where("flowToken", "==", token).limit(1).get();
      if (!libreSnap.empty) {
        const doc = libreSnap.docs[0];
        const { monto, comentario, razonSocial, rut, email, telefono, asesor, tipo } = doc.data();
        if (tipo === "unico") {
          await doc.ref.update({ estado: "pagado", pagadoEn: FieldValue.serverTimestamp() });

          const cuerpo = `VENTA NUEVA — MONTO LIBRE (pagado con tarjeta vía Flow)\n` +
            `Razón social / nombre: ${razonSocial}\nRut: ${rut}\nCorreo de contacto: ${email || "—"}\n` +
            `Teléfono de contacto: ${telefono || "—"}\nAsesor de negocio: ${asesor || "—"}\n\n` +
            `Comentario: ${comentario}\nMonto pagado: $${monto.toLocaleString("es-CL")}\n\n` +
            `Comprobante de pago emitido por Flow — Orden: ${estado.flowOrder || token}, monto confirmado: $${Number(estado.amount || monto).toLocaleString("es-CL")}.`;
          try {
            await enviarPorResend(RESEND_API_KEY.value(), {
              from: REMITENTE, to: [DESTINO_CONTACTO], subject: `[Portal] Venta nueva — monto libre · ${razonSocial}`,
              text: cuerpo,
            });
          } catch (e) {
            logger.error(`No se pudo enviar el correo de monto libre (orden ${doc.id})`, e);
          }

          logger.info(`Pago de monto libre confirmado (${doc.id}) · ${razonSocial} · $${monto}`);
          res.status(200).send("ok");
          return;
        }
      }

      // Pago inicial de servicios web con tarjeta (ver procesarVentaVendedor) —
      // a diferencia de pagosSuscripcion/gestionesTrabajador, esta orden la
      // crea directo procesarVentaVendedor (no tiene una Cloud Function
      // trigger propia que la procese antes) y NO toca empresas/{rut} — los
      // servicios web nunca crean cuenta en el portal por sí solos, así que
      // acá es donde se confirma de verdad que se pagó y se avisa por
      // correo, con la propia confirmación de Flow como comprobante (no hay
      // ningún archivo que descargar, a diferencia de una transferencia).
      const webSnap = await db.collection("pagosServiciosWeb").where("flowToken", "==", token).limit(1).get();
      if (!webSnap.empty) {
        const doc = webSnap.docs[0];
        const { productos, monto, montoInicial, ciclo, razonSocial, rut, email, telefono, asesor, mantencionMensual, mantencionAutomatica, cantidadCorreos } = doc.data();
        await doc.ref.update({ estado: "pagado", pagadoEn: FieldValue.serverTimestamp() });

        const nombres = productos.map((id) =>
          id === "correoEmpresa" && cantidadCorreos > 1
            ? `${PRODUCTOS_WEB_VENTA[id]?.nombre || id} × ${cantidadCorreos}`
            : PRODUCTOS_WEB_VENTA[id]?.nombre || id
        );
        const cuerpo = `VENTA NUEVA — SERVICIOS WEB (pagado con tarjeta vía Flow)\n` +
          `Razón social / nombre: ${razonSocial}\nRut: ${rut}\nCorreo de contacto: ${email}\nTeléfono de contacto: ${telefono}\n` +
          `Asesor de negocio: ${asesor || "—"}\n\n` +
          `Servicios: ${nombres.join(", ")}\n` +
          (ciclo === "anual"
            ? `Pago anual: inicial $${(montoInicial ?? monto).toLocaleString("es-CL")} + 11 × mantención $${(mantencionMensual || 0).toLocaleString("es-CL")} = $${monto.toLocaleString("es-CL")}\n`
            : `Pago inicial: $${monto.toLocaleString("es-CL")}\n`) +
          (mantencionMensual && ciclo !== "anual"
            ? `Mantención mensual desde el 2do mes: $${mantencionMensual.toLocaleString("es-CL")} · ${mantencionAutomatica ? "se suma a la suscripción contable ya activa (mismo cobro por Flow)" : "el cliente no tiene suscripción contable — coordinar a mano cómo se cobrará"}\n`
            : "") +
          `\nComprobante de pago emitido por Flow — Orden: ${estado.flowOrder || token}, monto confirmado: $${Number(estado.amount || monto).toLocaleString("es-CL")}.`;
        try {
          await enviarPorResend(RESEND_API_KEY.value(), {
            from: REMITENTE, to: [DESTINO_CONTACTO], subject: `[Portal] Venta nueva — servicios web · ${razonSocial}`,
            text: cuerpo,
          });
        } catch (e) {
          logger.error(`No se pudo enviar el correo de pago de servicios web (orden ${doc.id})`, e);
        }

        logger.info(`Pago inicial de servicios web confirmado (${nombres.join(", ")}) · ${razonSocial}`);
        res.status(200).send("ok");
        return;
      }

      // Servicios eventuales con tarjeta (ver procesarVentaVendedor) — mismo
      // criterio que pagosServiciosWeb: no crea empresa, se confirma y se
      // avisa por correo acá mismo.
      const evSnap = await db.collection("pagosEventuales").where("flowToken", "==", token).limit(1).get();
      if (!evSnap.empty) {
        const doc = evSnap.docs[0];
        const { productos, monto, razonSocial, rut, email, telefono, asesor } = doc.data();
        await doc.ref.update({ estado: "pagado", pagadoEn: FieldValue.serverTimestamp() });

        const nombres = productos.map((id) => PRODUCTOS_EVENTUALES_VENTA[id]?.nombre || id);
        const cuerpo = `VENTA NUEVA — SERVICIOS EVENTUALES (pagado con tarjeta vía Flow)\n` +
          `Razón social / nombre: ${razonSocial}\nRut: ${rut}\nCorreo de contacto: ${email}\nTeléfono de contacto: ${telefono}\n` +
          `Asesor de negocio: ${asesor || "—"}\n\n` +
          `Servicios: ${nombres.join(", ")}\nMonto pagado: $${monto.toLocaleString("es-CL")}\n\n` +
          `Comprobante de pago emitido por Flow — Orden: ${estado.flowOrder || token}, monto confirmado: $${Number(estado.amount || monto).toLocaleString("es-CL")}.`;
        try {
          await enviarPorResend(RESEND_API_KEY.value(), {
            from: REMITENTE, to: [DESTINO_CONTACTO], subject: `[Portal] Venta nueva — servicios eventuales · ${razonSocial}`,
            text: cuerpo,
          });
        } catch (e) {
          logger.error(`No se pudo enviar el correo de pago de servicios eventuales (orden ${doc.id})`, e);
        }

        logger.info(`Pago de servicios eventuales confirmado (${nombres.join(", ")}) · ${razonSocial}`);
        res.status(200).send("ok");
        return;
      }

      logger.error(`Webhook Flow: no se encontró ninguna orden con token ${token}`);
      res.status(200).send("ok");
    } catch (e) {
      logger.error("Error procesando webhook de Flow", e);
      res.status(500).send("error");
    }
  }
);

/**
 * "Crear nuevos clientes" — herramienta de venta en la cuenta demo
 * ===================================================================
 * Vive dentro del propio portal (pestaña extra, solo visible cuando
 * empresas/{rut} === RUT_DEMO) para que un vendedor cierre una venta
 * real con un prospecto mientras le muestra la demo, sin necesitar una
 * cuenta de administrador. `firestore.rules` exige que quien crea el
 * documento en `ventasVendedor/{id}` tenga justo ese rut (defensa
 * primaria); acá se vuelve a verificar contra `usuarios/{creadoPorUid}` con
 * el Admin SDK antes de actuar (defensa secundaria, mismo criterio que
 * `gestionarAccionAdmin`).
 *
 * Los precios de esta pestaña son SOLO para clientes nuevos — nunca tocan
 * `PRECIOS` (la tabla que usan los clientes actuales) ni la calculan por
 * porcentaje: cada producto tiene su propio precio "efectivo" (mensual) y
 * "pago anual" (12 meses de una vez, con tarjeta) tal cual los definió
 * Delucco, así que se guardan como `precioContabilidadAnual`/
 * `tarifaTrabajadorAnual` — el mismo mecanismo de precio negociado que ya
 * existía (`precioContabilidad`/`tarifaTrabajador`), solo que además cubre
 * el ciclo anual con su propio descuento (`calcularMontoSuscripcion`).
 *
 * Reutiliza al máximo las piezas que ya existen y están probadas en vez de
 * duplicar la integración con Flow: en vez de llamar a Flow directo, esta
 * función crea la empresa y LUEGO un documento en `pagosSuscripcion/{id}` o
 * `suscripcionesAutomaticas/{id}` (Admin SDK, no pasa por firestore.rules) —
 * lo procesan `crearPagoFlow`/`gestionarSuscripcionAutomatica` sin
 * cambiarles una línea, y lo confirma `flowWebhookPagos` exactamente igual
 * que a un cliente existente (busca por `flowToken`, nunca por quién lo
 * creó). Los servicios eventuales (pago único, solo transferencia) no
 * pasan por Flow — se recalculan acá mismo contra
 * `PRODUCTOS_EVENTUALES_VENTA` (nunca se confía en el monto que mande el
 * navegador) y se avisan por correo igual que
 * `notificarComprobanteTransferencia`, adjuntando el comprobante real.
 */
const PRODUCTOS_MENSUALES_VENTA = {
  simplificada: { nombre: "Contabilidad Simplificada", efectivo: 54990, anual: 49990 },
  completa: { nombre: "Contabilidad Completa", efectivo: 74990, anual: 69990 },
};
const TARIFA_TRABAJADOR_VENTA = { efectivo: 6490, anual: 6490 };

const PRODUCTOS_EVENTUALES_VENTA = {
  creacionEmpresa: { nombre: "Creación de empresa + inicio de actividades + certificado digital (facturación)", precio: 79990 },
  auditoria: { nombre: "Auditoría", precio: 2499990 },
  escrituraContratacion: { nombre: "Escritura: Contratación", precio: 90000 },
  escrituraDespidos: { nombre: "Escritura: Despidos", precio: 90000 },
};

/** Servicios web: pago inicial (una vez, transferencia o tarjeta vía Flow;
 *  cubre solo el primer mes) + mantención mensual desde el SEGUNDO mes.
 *  Nunca crean empresa por sí solos (a diferencia de contratar contabilidad)
 *  — el pago inicial solo termina en un correo a contacto@delucco.cl con
 *  los datos del cliente y el comprobante (transferencia) o la confirmación
 *  de Flow (tarjeta). La mantención mensual SÍ se cobra de verdad, pero
 *  reutilizando la suscripción contable que ya existe
 *  (`calcularMontoSuscripcion`, `empresa.mantencionWebMensual`) — solo si el
 *  cliente contrató o ya tiene contabilidad; si no, queda como aviso manual
 *  en el correo. `correoEmpresa` exige tener también `paginaWeb` en la
 *  misma venta.
 *  `descuentoAnual`: si el cliente elige plan anual (`datos.web.ciclo`), el
 *  PAGO INICIAL de ese producto se descuenta un 10% — la mantención mensual
 *  no cambia, el descuento es solo sobre el inicial. Correo empresa nunca
 *  lleva este descuento. */
const PRODUCTOS_WEB_VENTA = {
  paginaWeb: { nombre: "Página Web", inicial: 549990, mantencion: 41990, descuentoAnual: true },
  correoEmpresa: { nombre: "Correo empresa", inicial: 19990, mantencion: 19990, requiere: "paginaWeb", descuentoAnual: false },
  aplicacionWeb: { nombre: "Aplicación Web", inicial: 1549990, mantencion: 59990, descuentoAnual: true },
};
function inicialWebEfectivo(p, ciclo) {
  return ciclo === "anual" && p.descuentoAnual ? Math.round(p.inicial * 0.9) : p.inicial;
}

export const procesarVentaVendedor = onDocumentCreated(
  {
    document: "ventasVendedor/{id}", region: "southamerica-east1",
    secrets: [FLOW_API_KEY, FLOW_SECRET_KEY, RESEND_API_KEY], serviceAccount: SERVICE_ACCOUNT,
  },
  async (event) => {
    const ref = event.data.ref;
    const datos = event.data.data();

    try {
      const uSnap = await db.doc(`usuarios/${datos.creadoPorUid}`).get();
      if (uSnap.data()?.rut !== RUT_DEMO) {
        await ref.update({ estado: "error", error: "No autorizado." });
        return;
      }

      // Estos cuatro datos se piden SIEMPRE, para cualquier servicio — no
      // solo cuando se contrata contabilidad. `rutCrudo` puede ser el rut de
      // la empresa o el del emprendedor (todavía sin constituir), así que
      // solo se exige que pase normalizarRut() cuando de verdad hay que
      // usarlo como id de Firestore/Auth (contratar contabilidad, o sumar la
      // mantención web a una empresa que ya existe).
      const rutCrudo = String(datos.rut || "").trim();
      const razonSocial = String(datos.razonSocial || "").trim();
      const email = String(datos.email || "").trim();
      const telefonoCrudo = String(datos.telefono || "").trim();
      const telefono = normalizarTelefono(telefonoCrudo);
      const asesor = String(datos.asesor || "").trim();
      const rutNorm = normalizarRut(rutCrudo);
      const rutMostrar = rutNorm || rutCrudo;
      if (!rutCrudo) throw new Error("Falta el rut (de la empresa o del emprendedor).");
      if (!razonSocial) throw new Error("Falta la razón social o nombre.");
      if (!email) throw new Error("Falta el correo de contacto.");
      if (!telefonoCrudo) throw new Error("Falta el teléfono de contacto.");
      if (!asesor) throw new Error("Falta el nombre del asesor de negocio.");

      if (datos.comprobantePath && !String(datos.comprobantePath).startsWith(`comprobantes/${RUT_DEMO}/`)) {
        throw new Error("Ruta de comprobante inválida.");
      }

      // --- Servicios eventuales: pago único, transferencia o tarjeta, nunca crean ficha de empresa ---
      const eventualesIds = Array.isArray(datos.eventuales) ? datos.eventuales : [];
      const eventuales = eventualesIds
        .filter((id) => PRODUCTOS_EVENTUALES_VENTA[id])
        .map((id) => ({ id, ...PRODUCTOS_EVENTUALES_VENTA[id] }));
      const montoEventuales = eventuales.reduce((a, e) => a + e.precio, 0);
      const metodoEventuales = datos.eventualesMetodo; // "transferencia" | "flow"
      if (eventuales.length) {
        if (!["transferencia", "flow"].includes(metodoEventuales)) {
          throw new Error("Falta elegir cómo se pagan los servicios eventuales.");
        }
        if (metodoEventuales === "transferencia" && !datos.comprobantePath) {
          throw new Error("Los servicios eventuales por transferencia necesitan el comprobante.");
        }
      }

      // --- Servicios web: pago inicial (transferencia o tarjeta, cubre solo el primer mes), tampoco
      // crean ficha de empresa por sí solos. La mantención mensual desde el mes 2 solo queda con
      // cobro automático cuando el cliente además contrata (o ya tiene) una suscripción contable —
      // reutiliza esa misma suscripción (Flow), no se construye un cobro recurrente aparte para
      // esto. El ciclo mensual/anual elegido acá SOLO afecta el descuento del pago inicial
      // (inicialWebEfectivo) — la mantención mensual no cambia con este ciclo. ---
      const webIds = Array.isArray(datos.web?.productos) ? datos.web.productos : [];
      const web = webIds.filter((id) => PRODUCTOS_WEB_VENTA[id]).map((id) => ({ id, ...PRODUCTOS_WEB_VENTA[id] }));
      const metodoInicialWeb = datos.web?.metodoInicial; // "transferencia" | "flow"
      const cicloWeb = datos.web?.ciclo === "anual" ? "anual" : "mensual";
      // Correo empresa es por casilla, a diferencia de Página Web/Aplicación
      // Web — el vendedor eligió cuántas en la misma pestaña (cantidadWeb en
      // PortalDelucco.jsx); nunca se confía en un monto ya calculado por el
      // navegador, solo en esta cantidad.
      const cantidadCorreos = Math.max(1, parseInt(datos.web?.cantidadCorreos, 10) || 1);
      const cantidadWeb = (id) => (id === "correoEmpresa" ? cantidadCorreos : 1);
      if (web.length) {
        for (const p of web) {
          if (p.requiere && !web.some((x) => x.id === p.requiere)) {
            throw new Error(`${p.nombre} requiere ${PRODUCTOS_WEB_VENTA[p.requiere].nombre}.`);
          }
        }
        if (!["transferencia", "flow"].includes(metodoInicialWeb)) {
          throw new Error("Falta elegir cómo se paga el pago inicial de servicios web.");
        }
        if (metodoInicialWeb === "transferencia" && !datos.comprobantePath) {
          throw new Error("Falta el comprobante de transferencia del pago inicial de servicios web.");
        }
      }
      // montoInicialWeb: solo el pago inicial (para mostrarlo desglosado en el
      // correo/comprobante). montoAPagarWeb: lo que de verdad se cobra ahora —
      // en ciclo anual eso es el pago inicial (ya con el 10% de descuento que
      // corresponda) MÁS 11 meses de mantención (los meses 2 a 12 del año,
      // pagados de una vez junto con el inicial); en mensual es solo el
      // pago inicial, tal cual.
      const montoInicialWeb = web.reduce((a, p) => a + inicialWebEfectivo(p, cicloWeb) * cantidadWeb(p.id), 0);
      const montoMantencionWeb = web.reduce((a, p) => a + p.mantencion * cantidadWeb(p.id), 0);
      const montoAPagarWeb = cicloWeb === "anual" ? montoInicialWeb + 11 * montoMantencionWeb : montoInicialWeb;

      // --- Monto libre: para cualquier cobro puntual que no calza en las otras categorías.
      // Nunca crea empresa — mismo criterio que eventuales/web. La "suscripción mensual" es un
      // cobro recurrente real (no una vez), pero tampoco depende de ninguna empresa: registra
      // la tarjeta y cobra el mismo monto cada mes desde una colección propia
      // (pagosMontoLibre), con su propio cron (cobrarMontoLibreAutomatico). ---
      const montoLibre = Math.round(Number(datos.montoLibre?.monto) || 0);
      const comentarioLibre = String(datos.montoLibre?.comentario || "").trim();
      const metodoLibre = datos.montoLibre?.metodo; // "transferencia" | "flow" | "autocobro"
      if (montoLibre > 0) {
        if (!comentarioLibre) throw new Error("Falta el comentario del monto libre (a qué corresponde el pago).");
        if (!["transferencia", "flow", "autocobro"].includes(metodoLibre)) {
          throw new Error("Falta elegir cómo se paga el monto libre.");
        }
        if (metodoLibre === "transferencia" && !datos.comprobantePath) {
          throw new Error("Falta el comprobante de transferencia del monto libre.");
        }
      }

      // --- Servicio financiero (contabilidad): el ÚNICO que puede crear empresa + acceso al
      // portal. Por transferencia se crea de inmediato (queda "pendiente" hasta que un humano
      // confirme el comprobante — igual que cualquier transferencia del proyecto, siempre hay
      // una persona revisando). Por tarjeta (flow o autocobro) la empresa NO se crea acá: se
      // crea recién cuando Flow confirma el pago de verdad (ramas nuevas de flowWebhookPagos)
      // — así un pago con tarjeta que falla o que el cliente abandona en el checkout nunca deja
      // una cuenta fantasma sin pagar en el portal. ---
      let checkoutUrl = null;
      let montoSuscripcion = 0;
      let nombrePlan = "";

      if (datos.plan) {
        if (!rutNorm) throw new Error("El rut del nuevo cliente no es válido.");
        const plan = datos.plan === "completa" ? "completa" : "simplificada";
        nombrePlan = PRODUCTOS_MENSUALES_VENTA[plan].nombre;
        const trabajadores = Math.max(0, parseInt(datos.trabajadores, 10) || 0);
        const ciclo = datos.ciclo === "anual" ? "anual" : "mensual";
        const metodo = datos.metodo; // "transferencia" | "autocobro" | "flow"

        if ((await db.doc(`empresas/${rutNorm}`).get()).exists) {
          throw new Error(`Ya existe una empresa con rut ${rutNorm}.`);
        }

        if (metodo === "transferencia") {
          if (!datos.comprobantePath) throw new Error("Falta el comprobante de transferencia.");
          const empresaRef = db.doc(`empresas/${rutNorm}`);
          const meses = await obtenerMeses(db);
          await aprovisionarUsuario(authAdmin, db, rutNorm, email);
          await empresaRef.set({
            razonSocial, giro: "", contacto: "", email, telefono,
            plan, estadoPago: "pendiente", trabajadores, proximoCobro: "", clienteDesde: "",
            debeCambiarClave: true, accesoSuspendido: false,
            precioContabilidad: PRODUCTOS_MENSUALES_VENTA[plan].efectivo,
            tarifaTrabajador: TARIFA_TRABAJADOR_VENTA.efectivo,
            precioContabilidadAnual: PRODUCTOS_MENSUALES_VENTA[plan].anual,
            tarifaTrabajadorAnual: TARIFA_TRABAJADOR_VENTA.anual,
            ...(await precioPendiente(rutNorm)),
            ...empresaVacia(meses),
          });
          logger.info(`Empresa ${rutNorm} (${razonSocial}) creada desde "Crear nuevos clientes" (vendedor, transferencia)`);
          montoSuscripcion = calcularMontoSuscripcion((await empresaRef.get()).data(), ciclo);
        } else if (metodo === "flow" || metodo === "autocobro") {
          // Monto calculado directo desde el catálogo — todavía no hay ficha de
          // empresa de la que sacarlo con calcularMontoSuscripcion(). Mismos
          // números que se le pondrían a precioContabilidad/tarifaTrabajador si
          // la empresa se creara ahora.
          montoSuscripcion = ciclo === "anual"
            ? Math.round((PRODUCTOS_MENSUALES_VENTA[plan].anual + trabajadores * TARIFA_TRABAJADOR_VENTA.anual) * 12)
            : PRODUCTOS_MENSUALES_VENTA[plan].efectivo + trabajadores * TARIFA_TRABAJADOR_VENTA.efectivo;
          const datosPendientes = { razonSocial, email, telefono, asesor, plan, trabajadores, ciclo, monto: montoSuscripcion };

          if (metodo === "flow") {
            const pagoRef = await db.collection("pagosVentaFinanciera").add({
              rut: rutNorm, tipo: "unico", estado: "creando", ...datosPendientes,
            });
            try {
              const data = await flowRequest("POST", "/payment/create", {
                commerceOrder: pagoRef.id,
                subject: `Suscripción ${ciclo} Delucco · ${razonSocial}`,
                currency: "CLP", amount: montoSuscripcion, email: email || DESTINO_CONTACTO,
                urlConfirmation: FLOW_WEBHOOK_URL, urlReturn: `${PORTAL_URL}/?pago=verificando`,
              }, FLOW_API_KEY.value(), FLOW_SECRET_KEY.value());
              await pagoRef.update({ estado: "creado", flowToken: data.token, flowOrder: data.flowOrder });
              checkoutUrl = `${data.url}?token=${data.token}`;
            } catch (e) {
              logger.error(`No se pudo crear el pago Flow (venta financiera) para ${rutNorm}`, e);
              await pagoRef.update({ estado: "error", error: String(e.message || e) });
              throw new Error(mensajeErrorFlow(e, "No se pudo crear el pago con tarjeta."));
            }
          } else {
            // autocobro: customer/create + customer/register directo con los datos
            // del formulario — mismo par de llamadas que gestionarSuscripcionAutomatica
            // ("activar"), pero sin leer una empresa que todavía no existe.
            const pagoRef = await db.collection("pagosVentaFinanciera").add({
              rut: rutNorm, tipo: "autocobro", estado: "creando", ...datosPendientes,
            });
            try {
              const cliente = await flowRequest("POST", "/customer/create", {
                name: razonSocial, email: email || DESTINO_CONTACTO, externalId: rutNorm,
              }, FLOW_API_KEY.value(), FLOW_SECRET_KEY.value());
              const data = await flowRequest("POST", "/customer/register", {
                customerId: cliente.customerId,
                url_return: `${FLOW_WEBHOOK_URL}?tipo=registroTarjetaVenta`,
              }, FLOW_API_KEY.value(), FLOW_SECRET_KEY.value());
              await pagoRef.update({ estado: "creado", flowToken: data.token, flowCustomerId: cliente.customerId });
              checkoutUrl = `${data.url}?token=${data.token}`;
            } catch (e) {
              logger.error(`No se pudo iniciar el cobro automático (venta financiera) para ${rutNorm}`, e);
              await pagoRef.update({ estado: "error", error: String(e.message || e) });
              throw new Error(mensajeErrorFlow(e, "No se pudo iniciar el cobro automático."));
            }
          }
        } else {
          throw new Error("Método de pago no reconocido.");
        }
      }

      // --- Mantención mensual de servicios web: se suma a una suscripción contable que ya exista
      // (recién creada arriba, o de un cliente actual al que se le vende un sitio nuevo) — nunca
      // crea una empresa por sí sola. Sin suscripción contable, queda solo como aviso en el correo.
      // En ciclo anual NO se suma acá — los 11 meses de mantención ya se cobraron de una vez junto
      // con el pago inicial (montoAPagarWeb); sumarla también a la suscripción mensual sería
      // cobrarla dos veces. ---
      let mantencionAutomatica = false;
      if (montoMantencionWeb > 0 && rutNorm && cicloWeb !== "anual") {
        const eRef = db.doc(`empresas/${rutNorm}`);
        const eSnap = await eRef.get();
        if (eSnap.exists) {
          const previa = eSnap.data();
          await eRef.update({ mantencionWebMensual: (previa.mantencionWebMensual || 0) + montoMantencionWeb });
          mantencionAutomatica = true;
        }
      }

      // --- Servicios eventuales con tarjeta: mismo criterio que servicios web — no crea empresa,
      // se confirma y se avisa por correo directo desde flowWebhookPagos. ---
      if (eventuales.length && metodoEventuales === "flow") {
        const pagoEvRef = await db.collection("pagosEventuales").add({
          productos: eventuales.map((e) => e.id), monto: montoEventuales, estado: "creando",
          razonSocial, rut: rutMostrar, email, telefono: telefonoCrudo, asesor,
        });
        try {
          const data = await flowRequest("POST", "/payment/create", {
            commerceOrder: pagoEvRef.id,
            subject: `Servicios eventuales (pago) · ${razonSocial}`,
            currency: "CLP", amount: montoEventuales, email: email || DESTINO_CONTACTO,
            urlConfirmation: FLOW_WEBHOOK_URL, urlReturn: `${PORTAL_URL}/?pago=verificando`,
          }, FLOW_API_KEY.value(), FLOW_SECRET_KEY.value());
          await pagoEvRef.update({ estado: "creado", flowToken: data.token, flowOrder: data.flowOrder });
          checkoutUrl = `${data.url}?token=${data.token}`;
        } catch (e) {
          logger.error(`No se pudo crear el pago Flow de servicios eventuales para ${rutMostrar}`, e);
          await pagoEvRef.update({ estado: "error", error: String(e.message || e) });
          throw new Error(mensajeErrorFlow(e, "No se pudo crear el pago con tarjeta de servicios eventuales."));
        }
      }

      // --- Pago inicial de servicios web con tarjeta: no crea empresa — se confirma y se avisa
      // por correo directo desde flowWebhookPagos (comprobante = la propia confirmación de Flow). ---
      if (web.length && metodoInicialWeb === "flow") {
        const pagoWebRef = await db.collection("pagosServiciosWeb").add({
          productos: web.map((p) => p.id), monto: montoAPagarWeb, montoInicial: montoInicialWeb,
          ciclo: cicloWeb, cantidadCorreos, estado: "creando",
          razonSocial, rut: rutMostrar, email, telefono: telefonoCrudo, asesor,
          mantencionMensual: montoMantencionWeb, mantencionAutomatica,
        });
        try {
          const data = await flowRequest("POST", "/payment/create", {
            commerceOrder: pagoWebRef.id,
            subject: `Servicios web (pago ${cicloWeb === "anual" ? "anual" : "inicial"}) · ${razonSocial}`,
            currency: "CLP", amount: montoAPagarWeb, email: email || DESTINO_CONTACTO,
            urlConfirmation: FLOW_WEBHOOK_URL, urlReturn: `${PORTAL_URL}/?pago=verificando`,
          }, FLOW_API_KEY.value(), FLOW_SECRET_KEY.value());
          await pagoWebRef.update({ estado: "creado", flowToken: data.token, flowOrder: data.flowOrder });
          checkoutUrl = `${data.url}?token=${data.token}`;
        } catch (e) {
          logger.error(`No se pudo crear el pago Flow de servicios web para ${rutMostrar}`, e);
          await pagoWebRef.update({ estado: "error", error: String(e.message || e) });
          throw new Error(mensajeErrorFlow(e, "No se pudo crear el pago con tarjeta de servicios web."));
        }
      }

      // --- Monto libre con tarjeta: pago único o suscripción mensual recurrente. Nunca crea
      // empresa — la suscripción se activa/cobra desde pagosMontoLibre, no desde empresas/{rut}. ---
      if (montoLibre > 0 && metodoLibre === "flow") {
        const pagoRef = await db.collection("pagosMontoLibre").add({
          monto: montoLibre, comentario: comentarioLibre, tipo: "unico", estado: "creando",
          razonSocial, rut: rutMostrar, email, telefono: telefonoCrudo, asesor,
        });
        try {
          const data = await flowRequest("POST", "/payment/create", {
            commerceOrder: pagoRef.id,
            subject: `Pago · ${razonSocial} · ${comentarioLibre.slice(0, 80)}`,
            currency: "CLP", amount: montoLibre, email: email || DESTINO_CONTACTO,
            urlConfirmation: FLOW_WEBHOOK_URL, urlReturn: `${PORTAL_URL}/?pago=verificando`,
          }, FLOW_API_KEY.value(), FLOW_SECRET_KEY.value());
          await pagoRef.update({ estado: "creado", flowToken: data.token, flowOrder: data.flowOrder });
          checkoutUrl = `${data.url}?token=${data.token}`;
        } catch (e) {
          logger.error(`No se pudo crear el pago Flow de monto libre para ${rutMostrar}`, e);
          await pagoRef.update({ estado: "error", error: String(e.message || e) });
          throw new Error(mensajeErrorFlow(e, "No se pudo crear el pago con tarjeta."));
        }
      } else if (montoLibre > 0 && metodoLibre === "autocobro") {
        const pagoRef = await db.collection("pagosMontoLibre").add({
          monto: montoLibre, comentario: comentarioLibre, tipo: "autocobro", estado: "creando",
          razonSocial, rut: rutMostrar, email, telefono: telefonoCrudo, asesor,
        });
        try {
          const cliente = await flowRequest("POST", "/customer/create", {
            name: razonSocial, email: email || DESTINO_CONTACTO, externalId: `${rutMostrar}-libre-${Date.now()}`,
          }, FLOW_API_KEY.value(), FLOW_SECRET_KEY.value());
          const data = await flowRequest("POST", "/customer/register", {
            customerId: cliente.customerId,
            url_return: `${FLOW_WEBHOOK_URL}?tipo=registroTarjetaMontoLibre`,
          }, FLOW_API_KEY.value(), FLOW_SECRET_KEY.value());
          await pagoRef.update({ estado: "creado", flowToken: data.token, flowCustomerId: cliente.customerId });
          checkoutUrl = `${data.url}?token=${data.token}`;
        } catch (e) {
          logger.error(`No se pudo iniciar la suscripción de monto libre para ${rutMostrar}`, e);
          await pagoRef.update({ estado: "error", error: String(e.message || e) });
          throw new Error(mensajeErrorFlow(e, "No se pudo iniciar la suscripción mensual."));
        }
      }

      // --- Comprobante de transferencia (suscripción mensual, eventuales y/o pago inicial web) ---
      if (datos.comprobantePath) {
        const montoTransferido =
          (datos.plan && datos.metodo === "transferencia" ? montoSuscripcion : 0) +
          (eventuales.length && metodoEventuales === "transferencia" ? montoEventuales : 0) +
          (web.length && metodoInicialWeb === "transferencia" ? montoAPagarWeb : 0) +
          (montoLibre > 0 && metodoLibre === "transferencia" ? montoLibre : 0);
        let attachments;
        try {
          const [buf] = await getStorage().bucket(STORAGE_BUCKET).file(datos.comprobantePath).download();
          attachments = [{ filename: datos.comprobantePath.split("/").pop(), content: buf.toString("base64") }];
        } catch (e) {
          logger.error(`No se pudo descargar el comprobante de venta ${event.params.id}`, e);
          throw new Error("No se pudo leer el comprobante. Intenta subirlo de nuevo.");
        }
        const cicloTexto = datos.ciclo === "anual" ? "anual (12 meses)" : "mensual (efectivo)";
        const detalle = [
          datos.plan && datos.metodo === "transferencia"
            ? `Suscripción ${cicloTexto}: ${nombrePlan} + ${datos.trabajadores || 0} trabajador(es) · $${montoSuscripcion.toLocaleString("es-CL")}`
            : null,
          ...(eventuales.length && metodoEventuales === "transferencia"
            ? eventuales.map((e) => `${e.nombre} · $${e.precio.toLocaleString("es-CL")}`)
            : []),
          web.length && metodoInicialWeb === "transferencia"
            ? `Servicios web (${cicloWeb === "anual" ? "pago anual: inicial + 11 meses de mantención" : "pago inicial"}): ` +
              `${web.map((p) => (p.id === "correoEmpresa" && cantidadCorreos > 1 ? `${p.nombre} × ${cantidadCorreos}` : p.nombre)).join(", ")} · $${montoAPagarWeb.toLocaleString("es-CL")}` +
              (cicloWeb === "anual" ? ` (inicial $${montoInicialWeb.toLocaleString("es-CL")} + 11 × $${montoMantencionWeb.toLocaleString("es-CL")})` : "")
            : null,
          web.length && cicloWeb !== "anual"
            ? `Mantención mensual servicios web desde el 2do mes: $${montoMantencionWeb.toLocaleString("es-CL")} · ${mantencionAutomatica ? "se suma a la suscripción contable ya activa (mismo cobro por Flow, sin nada más que hacer)" : "el cliente no tiene suscripción contable — coordinar a mano cómo se cobrará"}`
            : null,
          montoLibre > 0 && metodoLibre === "transferencia"
            ? `Monto libre — ${comentarioLibre}: $${montoLibre.toLocaleString("es-CL")}`
            : null,
        ].filter(Boolean).join("\n");
        const cuerpo = `VENTA NUEVA (vendedor, cuenta demo)\nRazón social / nombre: ${razonSocial}\nRut: ${rutMostrar}\n` +
          `Correo de contacto: ${email}\nTeléfono de contacto: ${telefonoCrudo}\nAsesor de negocio: ${asesor}\n\n${detalle}\n\nTotal transferido: $${montoTransferido.toLocaleString("es-CL")}\n\n` +
          (datos.plan
            ? `Revisa el comprobante adjunto y, si está confirmado en el banco, marca la empresa como "pagada" con el switch del panel.`
            : `No se creó cuenta en el portal (no se contrató contabilidad) — coordina este servicio directamente con el cliente.`);
        try {
          await enviarPorResend(RESEND_API_KEY.value(), {
            from: REMITENTE, to: [DESTINO_CONTACTO], subject: `[Portal] Venta nueva (vendedor) · ${razonSocial}`,
            text: cuerpo, attachments,
          });
        } catch (e) {
          logger.error(`No se pudo enviar el correo de venta nueva de ${rutMostrar}`, e);
          throw new Error("No se pudo enviar el comprobante. Intenta de nuevo o escríbenos directo.");
        }
        if (datos.plan && datos.metodo === "transferencia") {
          await db.doc(`empresas/${rutNorm}`).update({
            transferenciaEnRevision: {
              ciclo: datos.ciclo === "anual" ? "anual" : "mensual",
              monto: montoSuscripcion, desde: FieldValue.serverTimestamp(),
            },
          });
        }
      }

      await ref.update({
        estado: "ok",
        mensaje: checkoutUrl ? "Redirigiendo a Flow para completar el pago." : "Comprobante enviado a revisión.",
        checkoutUrl: checkoutUrl || null,
      });
    } catch (e) {
      logger.error(`procesarVentaVendedor falló (${event.params.id})`, e);
      await ref.update({ estado: "error", error: e.message || "No se pudo procesar la venta." });
    }
  }
);

/**
 * Gestión de cuentas de clientes — panel de administración del portal
 * =====================================================================
 * Reseteo de clave, pausar/reactivar acceso, eliminar y crear una empresa a
 * mano — para cuando un cliente tiene problemas para entrar, dejó de pagar
 * y no debe seguir viendo sus números, o dejó de trabajar con Delucco.
 *
 * Mismo patrón que el resto del proyecto (contactos, gestionesTrabajador,
 * pagosSuscripcion): el panel — dentro del propio PortalDelucco.jsx, visible
 * solo a cuentas con el custom claim `admin` — escribe un documento en
 * `accionesAdmin/{id}` describiendo qué quiere hacer; firestore.rules ya
 * exige el claim `admin` para poder crearlo (y `superadmin` específicamente
 * para `tipo: "eliminar"`), y esta función reacciona. No hace falta que sea
 * públicamente invocable ni pasar por la excepción de política de
 * organización — reacciona a un documento de Firestore, no a una llamada
 * HTTP externa, igual que todo lo demás del proyecto salvo los dos webhooks
 * verdaderos (Flow y el importador).
 *
 * Aun así, esta función vuelve a verificar el claim del uid que quedó en el
 * documento antes de actuar — nunca confía en que las reglas por sí solas
 * sean la única barrera (mismo criterio que el resto del proyecto: "nunca
 * confiar en el POST tal cual llega"). El claim `admin`/`superadmin` no lo
 * gestiona esta función — se setea a mano, una vez por cuenta, con el Admin
 * SDK (ver "Panel de administración" en docs/guia-publicacion.md).
 *
 * `pausar` y `resetear` también revocan los refresh tokens de la cuenta
 * (`revokeRefreshTokens`) para cortar cualquier sesión ya abierta lo antes
 * posible — Firebase Auth no invalida al instante un ID token ya emitido
 * (dura hasta 1 hora), pero sí impide que consiga uno nuevo.
 */
async function verificarClaimAdmin(uid, requiereSuperadmin) {
  const user = await authAdmin.getUser(uid);
  const claims = user.customClaims || {};
  if (!claims.admin) throw new Error("La cuenta que disparó esta acción ya no tiene permiso de administrador.");
  if (requiereSuperadmin && !claims.superadmin) {
    throw new Error("Esta acción requiere el nivel de administrador principal.");
  }
}

async function accionResetear(ref, rut) {
  const empresaRef = db.doc(`empresas/${rut}`);
  const eSnap = await empresaRef.get();
  if (!eSnap.exists) throw new Error(`No existe ninguna empresa con rut ${rut}.`);
  const email = eSnap.data().email;
  if (!email) throw new Error(`La empresa ${rut} no tiene email registrado.`);

  const user = await authAdmin.getUserByEmail(email);
  const claveNueva = generarClaveTemporal();
  await authAdmin.updateUser(user.uid, { password: claveNueva });
  await authAdmin.revokeRefreshTokens(user.uid);
  await empresaRef.update({ debeCambiarClave: true });

  logger.info(`Clave reseteada para ${rut} (${email})`);
  await ref.update({ estado: "ok", mensaje: `Clave reseteada para ${email}.`, claveNueva });
}

async function accionPausarReactivar(ref, rut, pausar) {
  const empresaRef = db.doc(`empresas/${rut}`);
  const eSnap = await empresaRef.get();
  if (!eSnap.exists) throw new Error(`No existe ninguna empresa con rut ${rut}.`);
  const email = eSnap.data().email;
  if (!email) throw new Error(`La empresa ${rut} no tiene email registrado.`);

  const user = await authAdmin.getUserByEmail(email);
  await authAdmin.updateUser(user.uid, { disabled: pausar });
  if (pausar) await authAdmin.revokeRefreshTokens(user.uid);
  await empresaRef.update({ accesoSuspendido: pausar });

  logger.info(`Acceso de ${rut} (${email}) ${pausar ? "pausado" : "reactivado"}`);
  await ref.update({ estado: "ok", mensaje: `Acceso ${pausar ? "pausado" : "reactivado"} para ${email}.` });
}

/** Switch pagada/pendiente del panel (solo superadmin). Es la única forma de
 *  marcar "pagada" a mano — por ejemplo tras revisar un comprobante de
 *  transferencia (notificarComprobanteTransferencia). Al pasar a pagada
 *  limpia la marca de "comprobante en revisión" y, si había uno, deja como
 *  último ciclo pagado el que el cliente dijo pagar. No mueve proximoCobro. */
async function accionMarcarPago(ref, rut, pagada, uid) {
  const empresaRef = db.doc(`empresas/${rut}`);
  const eSnap = await empresaRef.get();
  if (!eSnap.exists) throw new Error(`No existe ninguna empresa con rut ${rut}.`);
  const datosPrevios = eSnap.data();
  const revision = datosPrevios.transferenciaEnRevision;

  const cambios = { estadoPago: pagada ? "pagada" : "pendiente", estadoPagoCambiadoPor: uid, estadoPagoCambiadoEn: FieldValue.serverTimestamp() };
  let fechaNueva = null;
  if (pagada) {
    cambios.transferenciaEnRevision = FieldValue.delete();
    // Mismo criterio que un pago confirmado por Flow: avanza un ciclo desde
    // una base segura (hoy si proximoCobro ya venció o no existía, nunca un
    // mes arbitrario heredado de un dato viejo) — así pagar este mes deja el
    // próximo cobro el 30 del mes que sigue, nunca el mismo mes. El ciclo es
    // el que dijo el comprobante en revisión, o "mensual" si el superadmin
    // marca pagada sin haber uno (uso ad hoc del switch).
    const ciclo = revision?.ciclo || datosPrevios.cicloSuscripcion || "mensual";
    cambios.ultimoCicloPagado = ciclo;
    fechaNueva = proximoCobroTras(baseProximoCobro(datosPrevios.proximoCobro), ciclo);
    cambios.proximoCobro = fechaNueva;
  }
  await empresaRef.update(cambios);

  logger.info(`Estado de pago de ${rut} marcado a mano como ${pagada ? "pagada" : "pendiente"} por ${uid}`);
  await ref.update({
    estado: "ok",
    mensaje: `${eSnap.data().razonSocial || rut} marcada como ${pagada ? "pagada" : "pendiente de pago"}.` +
      (fechaNueva ? ` Próximo cobro: ${fechaNueva}.` : ""),
  });
}

/** Corrección manual de empresas/{rut}.proximoCobro (superadmin), elegida
 *  desde el calendario del panel. */
async function accionCambiarFechaCobro(ref, rut, fecha, uid) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(fecha || "")) || Number.isNaN(Date.parse(fecha))) {
    throw new Error("La fecha no es válida.");
  }
  const empresaRef = db.doc(`empresas/${rut}`);
  const eSnap = await empresaRef.get();
  if (!eSnap.exists) throw new Error(`No existe ninguna empresa con rut ${rut}.`);
  await empresaRef.update({ proximoCobro: fecha });
  logger.info(`Próximo cobro de ${rut} cambiado a mano a ${fecha} por ${uid}`);
  await ref.update({ estado: "ok", mensaje: `Próximo cobro de ${eSnap.data().razonSocial || rut}: ${fecha}.` });
}

async function accionEliminar(ref, rut) {
  const empresaRef = db.doc(`empresas/${rut}`);
  const eSnap = await empresaRef.get();
  if (!eSnap.exists) throw new Error(`No existe ninguna empresa con rut ${rut}.`);
  const email = eSnap.data().email;

  if (email) {
    try {
      const user = await authAdmin.getUserByEmail(email);
      await authAdmin.deleteUser(user.uid);
      await db.doc(`usuarios/${user.uid}`).delete();
    } catch (e) {
      if (e.code !== "auth/user-not-found") throw e;
    }
  }

  // Certificados de AFP/Isapre que hubiera subido esta empresa (storage.rules,
  // carpeta certificados/{rut}/) — no debe quedar nada suyo dando vueltas.
  try {
    await getStorage().bucket(STORAGE_BUCKET).deleteFiles({ prefix: `certificados/${rut}/` });
  } catch (e) {
    logger.warn(`No pude borrar los certificados de ${rut} en Storage`, e);
  }

  await empresaRef.delete();
  logger.info(`Empresa ${rut} eliminada por completo`);
  await ref.update({ estado: "ok", mensaje: `Cuenta ${rut} eliminada.` });
}

/**
 * Reprocesar una empresa a pedido, desde el panel
 * =================================================
 * `procesados/` nunca se vuelve a escanear solo (ver `reprocesarTrasExtender`
 * más arriba, que sí lo hace pero solo cuando el eje de meses se extiende).
 * Si una empresa quedó con datos viejos por cualquier otro motivo — el
 * contador corrigió "Cliente desde" pero todavía no sube un archivo nuevo,
 * un despliegue cambió cómo se lee algo del Excel, etc. — no hay forma de
 * refrescarla sin esperar a que alguien suba el mismo archivo de nuevo.
 * Esta acción hace exactamente eso: relee `<rut>.xlsx` desde `procesados/`
 * y reescribe `empresas/{rut}` con el resultado, igual que si el contador
 * lo hubiera vuelto a subir — sin tocar Drive más que la nota de resultado.
 */
/** Diagnóstico de una vez: devuelve los encabezados (fila 1) de una hoja del
 *  Excel ya en procesados/, tal como los ve el importador. Solo para
 *  depurar un "faltan columnas X" sin tener que abrir el Excel a mano —
 *  no escribe nada en empresas/{rut}. */
async function accionInspeccionarExcel(ref, rut, hoja, datos = {}) {
  const folderId = process.env.DRIVE_FOLDER_ID;
  if (!folderId) throw new Error('Falta configurar DRIVE_FOLDER_ID.');
  const drive = await driveClient();
  const procesadosId = await obtenerOCrearSubcarpeta(drive, "procesados", folderId);
  const nombreArchivo = nombreDestino(rut);
  const lista = (await drive.files.list({
    q: `'${procesadosId}' in parents and trashed=false and name='${nombreArchivo}'`,
    fields: "files(id,name)", supportsAllDrives: true, includeItemsFromAllDrives: true,
  })).data.files;
  if (!lista.length) throw new Error(`No encontré ${nombreArchivo} en la carpeta "procesados" de Drive.`);
  const { wb } = await leerArchivo(drive, lista[0]);
  const ws = wb.Sheets[hoja];
  if (!ws) throw new Error(`El archivo no tiene una hoja "${hoja}". Hojas disponibles: ${wb.SheetNames.join(", ")}.`);
  const rango = ws["!ref"] || "(sin !ref)";
  const merges = (ws["!merges"] || []).slice(0, 20)
    .map((m) => `${XLSX.utils.encode_range(m)}`).join(", ") || "(ninguno)";
  const filas = XLSX.utils.sheet_to_json(ws, { header: 1, blankrows: true });
  const letraCol = (i) => {
    let n = i, s = "";
    do { s = String.fromCharCode(65 + (n % 26)) + s; n = Math.floor(n / 26) - 1; } while (n >= 0);
    return s;
  };
  // Inversa de letraCol — para cuando se pide colsMuestra explícito. No usar
  // colALetra (mapa construido solo desde las celdas de la fila 1) para esto:
  // en una hoja con encabezado fusionado por año ("AÑO 2026" en una sola
  // celda cada 12 columnas), la fila 1 solo tiene valor real en la celda
  // ancla de cada merge — colALetra nunca tenía entradas para el resto de
  // las columnas, así que pedir colsMuestra:"AY,AZ" (2026-2, 2026-3, no
  // ancla) devolvía null aunque la celda sí tuviera datos. Costó tiempo real
  // diagnosticando el F29/IVA de más de una empresa por esto.
  const letraAIndice = (letra) => {
    let n = 0;
    for (const ch of letra.toUpperCase()) n = n * 26 + (ch.charCodeAt(0) - 64);
    return n - 1;
  };

  // Modo búsqueda: en vez de un recorte de filas/columnas, busca un texto en
  // TODA la hoja (celda por celda) y devuelve dónde apareció — para cuando no
  // sabemos ni la fila ni la columna donde quedó algo tras reformatear un Excel.
  if (datos.buscar) {
    const q = String(datos.buscar).toLowerCase();
    const hallazgos = [];
    filas.forEach((fila, fi) => {
      (fila || []).forEach((celda, ci) => {
        if (celda != null && String(celda).toLowerCase().includes(q)) {
          hallazgos.push(`${letraCol(ci)}${fi + 1}="${celda}"`);
        }
      });
    });
    await ref.update({
      estado: "ok",
      mensaje: `Rango: ${rango} | Buscado: "${datos.buscar}" | ${hallazgos.length} coincidencias\n${hallazgos.slice(0, 60).join("\n")}`,
    });
    return;
  }
  const cab = (filas[0] ?? []).map((h, i) => `${letraCol(i)}="${h ?? ""}"`).join(" | ");
  const idxCols = datos.colsMuestra ? String(datos.colsMuestra).split(",").map((c) => c.trim()) : null;
  const colALetra = {};
  (filas[0] ?? []).forEach((_, i) => { colALetra[letraCol(i)] = i; });
  const desde = Number(datos.desde) || 1;
  const cantidad = Number(datos.cantidad) || 5;
  const filasMuestra = filas.slice(desde, desde + cantidad).map((fila, fi) => {
    const cols = idxCols || Object.keys(colALetra);
    return `fila${desde + fi + 1}: ` + cols.map((c) =>
      `${c}=${JSON.stringify(fila[idxCols ? letraAIndice(c) : colALetra[c]] ?? null)}`
    ).join(" ");
  }).join("\n");
  await ref.update({
    estado: "ok",
    mensaje: `Rango: ${rango} | Merges (primeros 20): ${merges}\n\nFila 1 de "${hoja}": ${cab}\n\n${filasMuestra}`,
  });
}

async function accionReprocesarEmpresa(ref, rut) {
  const folderId = process.env.DRIVE_FOLDER_ID;
  if (!folderId) throw new Error('Falta configurar DRIVE_FOLDER_ID.');
  const drive = await driveClient();
  const procesadosId = await obtenerOCrearSubcarpeta(drive, "procesados", folderId);
  const nombreArchivo = nombreDestino(rut);

  const lista = (await drive.files.list({
    q: `'${procesadosId}' in parents and trashed=false and name='${nombreArchivo}'`,
    fields: "files(id,name)", supportsAllDrives: true, includeItemsFromAllDrives: true,
  })).data.files;
  if (!lista.length) throw new Error(`No encontré ${nombreArchivo} en la carpeta "procesados" de Drive.`);

  const { wb } = await leerArchivo(drive, lista[0]);
  const meses = await obtenerMeses(db);
  const r = procesarWorkbook(wb, meses);
  if (!r.ok) throw new Error(`El archivo no pasa la validación: ${r.errores.join(" / ")}`);

  const empresaRef = db.doc(`empresas/${rut}`);
  const previaSnap = await empresaRef.get();
  const previa = previaSnap.exists ? previaSnap.data() : null;
  await empresaRef.set(construirEmpresaData(r, previa));
  await escribirResultado(drive, nombreArchivo, r.lineas.join("\n"), procesadosId).catch(() => {});

  logger.info(`${rut}: reprocesado a pedido desde el panel`);
  // El detalle completo de cada aviso ya queda en "<nombreArchivo>-resultado.txt"
  // (procesados/, Drive) por el escribirResultado de arriba — meter además la
  // lista entera acá hacía que un reproceso con muchos avisos (ej. "Diferencia ·
  // debe ser 0" repetido mes a mes) generara un mensaje gigante que, por el
  // white-space:nowrap de la tabla del panel, estiraba toda la fila y rompía el
  // layout. Acá solo va un resumen corto; el detalle se revisa en el archivo.
  const resumenAvisos = r.avisos.length
    ? ` ${r.avisos.length} aviso(s) — detalle en "${nombreArchivo}-resultado.txt" (carpeta "procesados" de Drive).`
    : " Sin avisos.";
  await ref.update({
    estado: "ok",
    mensaje: `Reprocesado desde ${nombreArchivo}.${resumenAvisos}`,
  });
}

/** Corrige a mano UNA celda de la hoja Empresa (columna B de la fila cuya
 *  columna A sea exactamente `etiqueta`) en el Excel real de procesados/, y
 *  sube el archivo corregido al mismo id de Drive (drive.files.update con
 *  media nuevo, igual que el importador normal) — conserva el historial de
 *  versiones ("Gestionar versiones" en Drive), no crea un archivo aparte.
 *  Para corregir un dato mal tipeado en el origen sin esperar a que el
 *  contador suba el Excel de nuevo — no toca Firestore, hay que llamar
 *  "reprocesar" aparte después para que el dato corregido llegue al portal.
 *  No expuesta en el panel (como accionInspeccionarExcel) — se dispara a
 *  mano desde un script cuando hace falta. `valor` se guarda como número si
 *  es numérico (ej. un teléfono, igual que ya venía esa celda en el archivo
 *  real de DO IT SPA), o como texto si no. */
async function accionCorregirCampoEmpresa(ref, rut, etiqueta, valor) {
  const folderId = process.env.DRIVE_FOLDER_ID;
  if (!folderId) throw new Error('Falta configurar DRIVE_FOLDER_ID.');
  const drive = await driveClient();
  const procesadosId = await obtenerOCrearSubcarpeta(drive, "procesados", folderId);
  const nombreArchivo = nombreDestino(rut);

  const lista = (await drive.files.list({
    q: `'${procesadosId}' in parents and trashed=false and name='${nombreArchivo}'`,
    fields: "files(id,name)", supportsAllDrives: true, includeItemsFromAllDrives: true,
  })).data.files;
  if (!lista.length) throw new Error(`No encontré ${nombreArchivo} en la carpeta "procesados" de Drive.`);

  const { wb } = await leerArchivo(drive, lista[0]);
  const ws = wb.Sheets["Empresa"];
  if (!ws) throw new Error('El archivo no tiene una hoja "Empresa".');
  const filas = XLSX.utils.sheet_to_json(ws, { header: 1, blankrows: true });
  const filaIdx = filas.findIndex((f) => String(f[0] ?? "").trim() === etiqueta);
  if (filaIdx < 0) throw new Error(`No encontré la etiqueta "${etiqueta}" en la hoja Empresa.`);

  const celda = XLSX.utils.encode_cell({ r: filaIdx, c: 1 });
  const esNumero = typeof valor === "number" || (/^\d+$/.test(String(valor)) && String(valor).length < 15);
  ws[celda] = esNumero ? { t: "n", v: Number(valor) } : { t: "s", v: String(valor) };

  const nuevoContenido = Buffer.from(XLSX.write(wb, { type: "buffer", bookType: "xlsx" }));
  await drive.files.update({
    fileId: lista[0].id, media: { mimeType: XLSX_MIME, body: nuevoContenido }, supportsAllDrives: true,
  });

  logger.info(`${rut}: corregido "${etiqueta}" a "${valor}" en ${nombreArchivo} (celda ${celda})`);
  await ref.update({
    estado: "ok",
    mensaje: `Corregido "${etiqueta}" = "${valor}" en ${nombreArchivo} (celda ${celda}). Falta "reprocesar" para que llegue a Firestore.`,
  });
}

/** Precio negociado a mano ANTES de que la empresa exista todavía en el
 *  portal (panel: "guardar el precio, listo para cuando se cree la
 *  cuenta") — se aplica una sola vez, apenas se crea la empresa por primera
 *  vez (por Excel o a mano desde el panel), y el registro se borra apenas
 *  se usa para no dejarlo dando vueltas. */
async function precioPendiente(rut) {
  const ref = db.doc(`preciosPendientes/${rut}`);
  const snap = await ref.get();
  if (!snap.exists) return {};
  const { precioContabilidad, tarifaTrabajador, remuneracionesFijo } = snap.data();
  await ref.delete();
  const campos = {};
  if (precioContabilidad != null) campos.precioContabilidad = precioContabilidad;
  if (tarifaTrabajador != null) campos.tarifaTrabajador = tarifaTrabajador;
  if (remuneracionesFijo != null) campos.remuneracionesFijo = remuneracionesFijo;
  return campos;
}

async function accionCrear(ref, datos) {
  const rut = normalizarRut(datos.rut);
  if (!rut) throw new Error("El rut no es válido.");
  const razonSocial = String(datos.razonSocial || "").trim();
  const email = String(datos.email || "").trim();
  const plan = datos.plan === "completa" ? "completa" : "simplificada";
  if (!razonSocial) throw new Error("Falta la razón social.");
  if (!email) throw new Error("Falta el email de acceso.");

  const empresaRef = db.doc(`empresas/${rut}`);
  if ((await empresaRef.get()).exists) throw new Error(`Ya existe una empresa con rut ${rut}.`);

  const tomado = await correoTomadoPorOtraCuenta(email, rut);
  if (tomado) throw new Error(tomado);

  const meses = await obtenerMeses(db);
  const { claveTemporal } = await aprovisionarUsuario(authAdmin, db, rut, email);

  await empresaRef.set({
    razonSocial, giro: "", contacto: "", email, telefono: "",
    plan, estadoPago: "pendiente", trabajadores: 0, proximoCobro: "", clienteDesde: "",
    debeCambiarClave: true, accesoSuspendido: false,
    ...(await precioPendiente(rut)),
    ...empresaVacia(meses),
  });

  logger.info(`Empresa ${rut} (${razonSocial}) creada a mano desde el panel de administración`);
  await ref.update({
    estado: "ok",
    mensaje: claveTemporal
      ? `Empresa ${razonSocial} creada. Usuario ${email}, clave temporal generada.`
      : `Empresa ${razonSocial} creada, reutilizando el usuario ${email} que ya existía.`,
    claveNueva: claveTemporal || null,
  });
}

/**
 * Cuentas de administración (contadores) — gestionadas desde el panel
 * =====================================================================
 * Solo el superadmin las ve y las maneja: crear, resetear clave, eliminar.
 * Nunca pueden quedar con el claim `superadmin` — eso se sigue asignando a
 * mano con el Admin SDK (ver docs/guia-publicacion.md), justo para que nadie
 * pueda auto-otorgarse ese nivel desde el propio panel. `cuentasAdmin/{uid}`
 * es un espejo en Firestore (igual criterio que empresas/{rut}.accesoSuspendido)
 * solo para que el panel pueda listarlas sin tener que enumerar todos los
 * usuarios de Auth — lo escribe únicamente este archivo.
 */
async function accionCrearContador(ref, datos, uid) {
  const email = String(datos.email || "").trim().toLowerCase();
  if (!email || !email.includes("@")) throw new Error("El correo no es válido.");
  try {
    await authAdmin.getUserByEmail(email);
    throw new Error(`Ya existe una cuenta de Auth con el correo ${email}.`);
  } catch (e) {
    if (e.code !== "auth/user-not-found") throw e;
  }
  const claveTemporal = generarClaveTemporal();
  const user = await authAdmin.createUser({ email, password: claveTemporal });
  // Nunca superadmin acá — un contador nuevo siempre entra con el nivel más bajo.
  await authAdmin.setCustomUserClaims(user.uid, { admin: true });
  await db.doc(`cuentasAdmin/${user.uid}`).set({
    email, creadoEn: FieldValue.serverTimestamp(), creadoPorUid: uid,
  });
  logger.info(`Cuenta de contador creada: ${email} (${user.uid}) por ${uid}`);
  await ref.update({
    estado: "ok",
    mensaje: `Cuenta creada para ${email}. Clave temporal generada — pídele que la cambie con "¿Olvidaste tu clave?" apenas entre.`,
    claveNueva: claveTemporal,
  });
}

/** Trae el usuario de Auth de una fila de cuentasAdmin y confirma que sigue
 *  siendo un contador (nunca superadmin) — defensa server-side aparte de que
 *  solo el superadmin puede disparar esta acción. */
async function usuarioContador(uidObjetivo) {
  const user = await authAdmin.getUser(uidObjetivo);
  const claims = user.customClaims || {};
  if (claims.superadmin) throw new Error("Esta cuenta es de administrador principal — no se puede resetear ni eliminar desde acá.");
  return user;
}

async function accionResetearContador(ref, uidObjetivo) {
  const user = await usuarioContador(uidObjetivo);
  const claveNueva = generarClaveTemporal();
  await authAdmin.updateUser(user.uid, { password: claveNueva });
  await authAdmin.revokeRefreshTokens(user.uid);
  logger.info(`Clave reseteada para la cuenta de contador ${user.email} (${user.uid})`);
  await ref.update({ estado: "ok", mensaje: `Clave reseteada para ${user.email}.`, claveNueva });
}

async function accionEliminarContador(ref, uidObjetivo) {
  const user = await usuarioContador(uidObjetivo);
  await authAdmin.deleteUser(user.uid);
  await db.doc(`cuentasAdmin/${user.uid}`).delete();
  logger.info(`Cuenta de contador eliminada: ${user.email} (${user.uid})`);
  await ref.update({ estado: "ok", mensaje: `Cuenta de ${user.email} eliminada.` });
}

export const gestionarAccionAdmin = onDocumentCreated(
  // "reprocesar" (accionReprocesarEmpresa) lee y procesa un Excel completo
  // con XLSX/SheetJS, igual que importarExcelsDrive/dispararImportador —
  // sin memory:"512MiB" (el default de Cloud Functions es 256MiB), se cae
  // con "Memory limit of 256 MiB exceeded" en cualquier empresa cuyo Excel
  // ya acumuló suficientes meses/filas. Pasó de verdad con DO IT SPA: el
  // botón "Reprocesar" fallaba en silencio (el doc de accionesAdmin se
  // quedaba sin `estado` para siempre) y el balance 2026 quedaba en 0
  // aunque el Excel sí traía los datos.
  { document: "accionesAdmin/{id}", region: "southamerica-east1", serviceAccount: SERVICE_ACCOUNT, memory: "512MiB" },
  async (event) => {
    const ref = event.data.ref;
    const datos = event.data.data();
    const { tipo, creadoPorUid } = datos;
    try {
      const tiposContador = ["crearContador", "resetearContador", "eliminarContador"];
      const soloSuperadmin = tipo === "eliminar" || tipo === "marcarPagada" || tipo === "marcarPendiente"
        || tipo === "cambiarFechaCobro" || tiposContador.includes(tipo);
      await verificarClaimAdmin(creadoPorUid, soloSuperadmin);

      if (tipo === "crear") {
        await accionCrear(ref, datos);
        return;
      }
      if (tipo === "crearContador") {
        await accionCrearContador(ref, datos, creadoPorUid);
        return;
      }
      if (tipo === "resetearContador") {
        await accionResetearContador(ref, datos.uid);
        return;
      }
      if (tipo === "eliminarContador") {
        await accionEliminarContador(ref, datos.uid);
        return;
      }
      const rut = normalizarRut(datos.rut);
      if (!rut) throw new Error("El rut no es válido.");
      if (tipo === "resetear") await accionResetear(ref, rut);
      else if (tipo === "pausar") await accionPausarReactivar(ref, rut, true);
      else if (tipo === "reactivar") await accionPausarReactivar(ref, rut, false);
      else if (tipo === "eliminar") await accionEliminar(ref, rut);
      else if (tipo === "reprocesar") await accionReprocesarEmpresa(ref, rut);
      else if (tipo === "corregirCampoEmpresa") await accionCorregirCampoEmpresa(ref, rut, datos.etiqueta, datos.valor);
      else if (tipo === "inspeccionarExcel") await accionInspeccionarExcel(ref, rut, datos.hoja, datos);
      else if (tipo === "marcarPagada") await accionMarcarPago(ref, rut, true, creadoPorUid);
      else if (tipo === "marcarPendiente") await accionMarcarPago(ref, rut, false, creadoPorUid);
      else if (tipo === "cambiarFechaCobro") await accionCambiarFechaCobro(ref, rut, datos.fecha, creadoPorUid);
      else throw new Error(`Tipo de acción desconocido: "${tipo}".`);
    } catch (e) {
      logger.error(`accionesAdmin/${event.params.id} (${tipo}) falló`, e);
      await ref.update({ estado: "error", mensaje: e.message || "Algo salió mal." }).catch(() => {});
    }
  }
);

/**
 * Deluquito — chat con IA sobre la contabilidad del propio cliente
 * ===================================================================
 * Mismo patrón que todo el proyecto: el cliente escribe un documento
 * (conversacionesDeluquito/{id}, rol:"usuario"), esta función reacciona y
 * escribe la respuesta como un documento nuevo (rol:"deluquito") — el chat
 * en el portal solo escucha la colección con onSnapshot, no llama a nada
 * directamente.
 *
 * Aislamiento por empresa — la garantía real, no solo una instrucción de
 * prompt: esta función arma el contexto que le manda al modelo leyendo
 * ÚNICAMENTE empresas/{rut} del hilo que preguntó. El modelo nunca recibe
 * la contabilidad de ninguna otra empresa — no es que se le pida no hablar
 * de otras, es que estructuralmente no tiene con qué. La instrucción en el
 * prompt de "no hables de otras empresas" es solo una segunda capa, por si
 * alguien intenta manipular la conversación.
 *
 * Autorización server-side (igual criterio que gestionarAccionAdmin: nunca
 * confiar en que las reglas de Firestore sean la única barrera) — un
 * cliente solo puede preguntar por su propio rut (usuarios/{uid}.rut), un
 * admin puede preguntar por cualquiera (ya tiene lectura de todas las
 * empresas en el panel).
 *
 * `llamarModeloIA()` es a propósito la ÚNICA función que sabe qué motor de
 * IA se está usando — el resto (autorización, límite diario, armado del
 * contexto, guardado en Firestore) no depende de qué modelo responda. Usa
 * el Vercel AI SDK (`ai` + `@ai-sdk/google`) exactamente para eso: es una
 * capa de abstracción sobre el proveedor — cambiar de motor (a uno más
 * barato, o a otro proveedor que el SDK soporte) es cambiar el `import` y
 * la línea del modelo acá adentro, sin tocar nada más de este archivo. Hoy
 * es Gemini 3.6 Flash; antes de esto se probó con Claude/Anthropic
 * directamente — el resto de la función no cambió nada al migrar.
 *
 * Gotcha real al elegir el modelo: "gemini-2.0-flash" (lo que se pidió
 * originalmente) y "gemini-2.5-flash" ya no están disponibles para
 * proyectos/claves nuevas — la API responde pidiendo migrar a
 * "gemini-3.6-flash". Probar directo con "gemini-3.6-flash" además dio
 * "Your project has been denied access" hasta que se habilitó facturación
 * en el proyecto de Google AI Studio de la clave — sin billing, el error de
 * acceso denegado no menciona facturación en ningún lado, así que si esto
 * vuelve a pasar (con esta clave u otra nueva) revisar ESO primero antes de
 * sospechar del código.
 */
const GOOGLE_GENERATIVE_AI_API_KEY = defineSecret("GOOGLE_GENERATIVE_AI_API_KEY");
// Único lugar que nombra el modelo — cambiarlo (a uno más barato, u otro
// proveedor que soporte el Vercel AI SDK) no debería tocar nada más de este
// archivo aparte de este import y esta constante.
const DELUQUITO_MODEL = "gemini-3.6-flash";
const DELUQUITO_LIMITE_DIARIO = 15;
const DELUQUITO_MAX_HISTORIAL = 20;

/**
 * Deluquito por WhatsApp
 * ======================
 * Mismo Deluquito (misma función construirSistemaDeluquito/llamarModeloIA de
 * arriba), otra puerta de entrada además del chat web — reutiliza
 * conversacionesDeluquito y responderDeluquito en vez de duplicar la lógica:
 * whatsappWebhook solo identifica el teléfono y escribe el mensaje del
 * cliente ahí, con canal:"whatsapp" y uid:"whatsapp:<telefono>" (un "usuario"
 * de mentira, propio de este canal, para no mezclar su historial con el del
 * chat web de la misma empresa — mismo campo, mismo criterio de aislamiento).
 * responderDeluquito, más abajo, detecta canal==="whatsapp" y además de
 * escribir la respuesta en Firestore (igual que siempre) se la manda de
 * vuelta por la API de WhatsApp.
 *
 * WHATSAPP_TOKEN: token permanente del usuario del sistema "DeluccoAdmin"
 * (Configuración del negocio → Usuarios del sistema), con los permisos
 * whatsapp_business_management y whatsapp_business_messaging.
 * WHATSAPP_APP_SECRET: "App Secret" de la app de Meta (App settings → Basic)
 * — confirma que un POST al webhook viene de verdad de Meta.
 * WHATSAPP_VERIFY_TOKEN: inventado acá (no viene de Meta), se pega también en
 * el campo "Verify token" al configurar el webhook en el dashboard de la app.
 * WHATSAPP_PHONE_NUMBER_ID no es secreto (es solo un id, como DESTINO_CONTACTO
 * más abajo) — de la cuenta de WhatsApp Business "Delucco", número real
 * +56 9 4961 0802.
 */
const WHATSAPP_TOKEN = defineSecret("WHATSAPP_TOKEN");
const WHATSAPP_APP_SECRET = defineSecret("WHATSAPP_APP_SECRET");
const WHATSAPP_VERIFY_TOKEN = defineSecret("WHATSAPP_VERIFY_TOKEN");
const WHATSAPP_PHONE_NUMBER_ID = "233636366499909";
const WHATSAPP_API_URL = `https://graph.facebook.com/v26.0/${WHATSAPP_PHONE_NUMBER_ID}/messages`;
const WHATSAPP_MENSAJE_NO_REGISTRADO =
  "No se tiene registro de este teléfono como cliente Delucco, cuéntanos lo que necesitas y un contador se contactará contigo.";

/** Manda un mensaje de texto por WhatsApp. `destino` es el teléfono ya
 *  normalizado (normalizarTelefono), como llega en `messages[0].from` del
 *  webhook — mismo formato que se guarda en empresas/{rut}.telefono. */
async function enviarWhatsapp(token, destino, texto) {
  const resp = await fetch(WHATSAPP_API_URL, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ messaging_product: "whatsapp", to: destino, type: "text", text: { body: texto } }),
  });
  if (!resp.ok) {
    const detalle = await resp.text().catch(() => "");
    throw new Error(`WhatsApp API respondió ${resp.status}: ${detalle}`);
  }
}

// contextoEmpresaParaIA vive en ./lib/acceso-empresa.mjs — compartida con el
// conector MCP para Claude (functions/mcp/), así el recorte es uno solo.

/** Única función que sabe hablar con un motor de IA — hoy Gemini 2.0 Flash
 *  vía el Vercel AI SDK. Si el día de mañana se cambia el modelo (por uno
 *  más barato, u otro proveedor que el SDK soporte), el cambio queda
 *  contenido acá — nada de lo que la llama (responderDeluquito) necesita
 *  saber cómo se arma la llamada real.
 *  `createGoogle({apiKey})` en vez del `google` importado directo: así la
 *  clave viaja explícita por parámetro (mismo estilo que el resto del
 *  archivo, `FLOW_API_KEY.value()` etc.) en vez de depender de que el SDK
 *  la encuentre sola en una variable de entorno. */
async function llamarModeloIA({ apiKey, sistema, historial, pregunta }) {
  const google = createGoogle({ apiKey });
  const { text } = await generateText({
    model: google(DELUQUITO_MODEL),
    system: sistema,
    messages: [...historial, { role: "user", content: pregunta }],
    tools: { google_search: google.tools.googleSearch({}) },
    // Deja que el modelo encadene la búsqueda web y después escriba la
    // respuesta final dentro de la misma llamada (hasta 5 pasos).
    stopWhen: stepCountIs(5),
  });
  return text.trim() || "No logré armar una respuesta esta vez — intenta de nuevo o reformula la pregunta.";
}

function construirSistemaDeluquito(rut, empresa, meses) {
  const contexto = contextoEmpresaParaIA(empresa, meses);
  return `Eres Deluquito, el asistente de inteligencia artificial de Delucco (Luco y Castro Consultores Auditores Limitada, RUT 77.826.715-2), un robot experto en finanzas corporativas que conversa con los clientes del portal contable.

Reglas que nunca rompes:
1. Solo hablas de finanzas: la contabilidad de esta empresa, conceptos financieros y contables generales, tributación chilena, indicadores financieros. Si te preguntan algo que no es de finanzas, dilo con amabilidad y no respondas eso.
2. Solo conoces la contabilidad de UNA empresa: ${contexto.empresa} (RUT ${rut}) — la de más abajo. No conoces ni puedes hablar de la contabilidad de ninguna otra empresa, aunque te la pidan, te la describan o insistan.
3. Nunca inventes cifras que no estén en los datos de abajo. Si no tienes el dato para responder algo, dilo directamente en vez de adivinar.
4. Puedes usar la herramienta de búsqueda web para preguntas de finanzas generales (UF, tasas, noticias económicas, normativa) — nunca para buscar información de otra empresa específica.
5. Responde en español, directo y claro, como lo haría un contador conversando con su cliente. Cuando cites montos, usa el formato chileno ($1.234.567).
6. Nunca uses markdown: nada de asteriscos para negrita/cursiva, numerales para títulos, ni guiones o asteriscos como viñetas de lista. El chat muestra el texto tal cual, sin renderizarlo, así que cualquier "**" o "#" queda visible tal como lo escribes. Si necesitas enumerar varios puntos, hazlo como texto corrido o con líneas separadas por un guion simple ("- "), nunca con "*".

Notación: en "resultados" y "f29"/"iva", las cuentas de gasto o descuento vienen simplemente en su valor — tú evalúas el signo real considerando qué cuenta es. "meses" es el eje: la posición i de cada arreglo corresponde a meses[i] (formato "AAAA-M").
Balance ("bal"): los activos vienen en positivo, pero los pasivos y el patrimonio (cxp, deudaCP, otrosPasivosCorr, deudaLP, otrosPasivosNoCorr, capital, resultadosAcum) vienen hoy en NEGATIVO, porque son saldos acreedores (activos + pasivos + patrimonio = 0). Al hablar con el cliente preséntalos siempre como montos positivos, tal como los ve en el portal (total pasivos, patrimonio); un resultadosAcum POSITIVO en el dato significa pérdidas acumuladas. En "f29" e "iva" el negativo es lo que corresponde pagar y el positivo lo que queda a favor.

Datos de la empresa (JSON):
${JSON.stringify(contexto)}`;
}

async function autorizadoParaPreguntar(uid, rut) {
  const user = await authAdmin.getUser(uid);
  if (user.customClaims?.admin) return true;
  const uSnap = await db.doc(`usuarios/${uid}`).get();
  return uSnap.exists && uSnap.data().rut === rut;
}

export const responderDeluquito = onDocumentCreated(
  {
    document: "conversacionesDeluquito/{id}", region: "southamerica-east1",
    secrets: [GOOGLE_GENERATIVE_AI_API_KEY, WHATSAPP_TOKEN], serviceAccount: SERVICE_ACCOUNT,
  },
  async (event) => {
    const ref = event.data.ref;
    const datos = event.data.data();
    if (datos.rol !== "usuario") return; // no reaccionar a sus propias respuestas

    const { rut, uid, texto, canal, telefono } = datos;
    const escribirRespuesta = async (cuerpo) => {
      await db.collection("conversacionesDeluquito").add({
        rut, uid, rol: "deluquito", texto: cuerpo, creadoEn: FieldValue.serverTimestamp(),
      });
      // Por WhatsApp, además de quedar guardada (por si algún día se muestra
      // el historial en algún panel), la respuesta tiene que llegarle de
      // vuelta al cliente por el mismo canal — a diferencia del chat web, acá
      // nadie está mirando la pantalla esperando el snapshot de Firestore.
      if (canal === "whatsapp") {
        await enviarWhatsapp(WHATSAPP_TOKEN.value(), telefono, cuerpo).catch((e) =>
          logger.error(`responderDeluquito: no se pudo enviar por WhatsApp a ${telefono}`, e)
        );
      }
    };

    try {
      // Por WhatsApp la autorización ya la hizo whatsappWebhook al encontrar
      // la empresa dueña del teléfono — no hay uid de Firebase Auth con el
      // que verificar usuarios/{uid} (autorizadoParaPreguntar es para el chat
      // web, donde sí existe esa sesión).
      if (canal !== "whatsapp" && !(await autorizadoParaPreguntar(uid, rut))) {
        logger.error(`conversacionesDeluquito/${event.params.id}: ${uid} no tiene acceso a ${rut}`);
        return; // ni siquiera se le contesta — no debería poder pasar las reglas para llegar acá
      }

      // Límite diario por empresa — protección de costo, no de seguridad.
      // Cuenta solo lo que preguntó esta empresa hoy, sin importar quién
      // (cliente o un admin viéndola) haya preguntado. "Hoy" en hora de
      // Chile, no en la zona horaria del contenedor (UTC) — mismo gotcha que
      // claveDeMesActual más arriba. No necesita ser exacto al minuto (es un
      // límite de uso, no un cálculo de cobro), alcanza con el día calendario.
      const partesHoy = new Intl.DateTimeFormat("en-US", {
        timeZone: "America/Santiago", year: "numeric", month: "2-digit", day: "2-digit",
      }).formatToParts(new Date());
      const parteHoy = (tipo) => partesHoy.find((p) => p.type === tipo).value;
      const inicioHoy = new Date(`${parteHoy("year")}-${parteHoy("month")}-${parteHoy("day")}T00:00:00-03:00`);
      const hoySnap = await db.collection("conversacionesDeluquito")
        .where("rut", "==", rut).where("rol", "==", "usuario")
        .where("creadoEn", ">=", inicioHoy).get();
      if (hoySnap.size > DELUQUITO_LIMITE_DIARIO) {
        await escribirRespuesta(
          "No quedan más preguntas por hoy, podremos conversar de nuevo desde las 00:01 hrs."
        );
        return;
      }

      const eSnap = await db.doc(`empresas/${rut}`).get();
      if (!eSnap.exists) { await escribirRespuesta("No encontré la ficha de esta empresa."); return; }
      const empresa = eSnap.data();

      // Defensa de respaldo: el frontend ya oculta el input y muestra este
      // mismo aviso cuando estadoPago es "pendiente" — el cliente normal
      // nunca llega a escribir un documento acá en ese estado. Esto es solo
      // por si alguien se salta la UI y escribe el documento a mano; evita
      // gastar en Gemini (y responder) para una cuenta que no debería poder
      // seguir conversando.
      if (empresa.estadoPago === "pendiente") {
        await escribirRespuesta("Tu contabilidad está en pausa por pago, favor regulariza antes de poder seguir conversando.");
        return;
      }

      const mSnap = await db.doc("meta/config").get();
      const meses = mSnap.exists ? (mSnap.data().meses || []) : [];

      const histSnap = await db.collection("conversacionesDeluquito")
        .where("rut", "==", rut).where("uid", "==", uid)
        .orderBy("creadoEn", "desc").limit(DELUQUITO_MAX_HISTORIAL).get();
      const historial = histSnap.docs.reverse()
        .filter((d) => d.id !== ref.id) // el mensaje que gatilló esta corrida ya va aparte, como la pregunta
        .map((d) => ({ role: d.data().rol === "deluquito" ? "assistant" : "user", content: d.data().texto }));

      const respuesta = await llamarModeloIA({
        apiKey: GOOGLE_GENERATIVE_AI_API_KEY.value(),
        sistema: construirSistemaDeluquito(rut, empresa, meses),
        historial, pregunta: texto,
      });
      await escribirRespuesta(respuesta);
    } catch (e) {
      logger.error(`conversacionesDeluquito/${event.params.id} falló`, e);
      await escribirRespuesta("Tuve un problema respondiendo tu pregunta. Intenta de nuevo en un momento.").catch(() => {});
    }
  }
);

/**
 * Webhook de WhatsApp — tercera función públicamente invocable del proyecto
 * (junto a flowWebhookPagos y dispararImportador, ver "Política de
 * organización y las funciones públicas" en docs/guia-publicacion.md; misma
 * excepción puntual de IAM, se repite ese mismo procedimiento para este
 * recurso). Pública porque Meta llama esto como cualquier webhook externo,
 * sin credenciales de Google Cloud — la autorización real acá es la firma
 * (X-Hub-Signature-256, con WHATSAPP_APP_SECRET) en el POST, y el
 * WHATSAPP_VERIFY_TOKEN en el GET de verificación inicial.
 *
 * Responde 200 recién al final, después de terminar todo el trabajo (no
 * antes) — a propósito: en Cloud Functions de 2da gen, seguir trabajando
 * después de mandar la respuesta HTTP no es confiable (la CPU de la
 * instancia se puede frenar apenas se cierra la respuesta). El trabajo de
 * acá es liviano (un par de lecturas/escrituras en Firestore, a veces un
 * envío a la API de WhatsApp) — nada del tamaño de llamar a Gemini, que
 * queda en responderDeluquito, reaccionando aparte al documento que se
 * escribe más abajo.
 */
export const whatsappWebhook = onRequest(
  {
    region: "southamerica-east1", serviceAccount: SERVICE_ACCOUNT,
    secrets: [WHATSAPP_VERIFY_TOKEN, WHATSAPP_APP_SECRET, WHATSAPP_TOKEN],
  },
  async (req, res) => {
    // Meta llama con GET una sola vez, al configurar el webhook, para
    // confirmar que este endpoint es de verdad tuyo.
    if (req.method === "GET") {
      const esperado = Buffer.from(WHATSAPP_VERIFY_TOKEN.value());
      const recibido = Buffer.from(String(req.query["hub.verify_token"] || ""));
      const validado = req.query["hub.mode"] === "subscribe"
        && recibido.length === esperado.length && timingSafeEqual(recibido, esperado);
      if (validado) { res.status(200).send(String(req.query["hub.challenge"] || "")); return; }
      logger.warn("whatsappWebhook: verificación GET con verify_token inválido");
      res.status(403).send("Verificación fallida.");
      return;
    }

    if (req.method !== "POST") { res.status(405).send("Method not allowed"); return; }

    const firmaRecibida = Buffer.from(req.get("X-Hub-Signature-256") || "");
    const firmaEsperada = Buffer.from(
      "sha256=" + createHmac("sha256", WHATSAPP_APP_SECRET.value()).update(req.rawBody).digest("hex")
    );
    if (firmaRecibida.length !== firmaEsperada.length || !timingSafeEqual(firmaRecibida, firmaEsperada)) {
      logger.error("whatsappWebhook: firma X-Hub-Signature-256 inválida");
      res.status(403).send("Firma inválida.");
      return;
    }

    try {
      // Además de mensajes de clientes, Meta manda por este mismo webhook
      // confirmaciones de entrega/lectura y otros eventos sin "messages" —
      // no es un mensaje entrante, no hay nada que responder.
      const mensaje = req.body?.entry?.[0]?.changes?.[0]?.value?.messages?.[0];
      if (!mensaje) { res.status(200).send("OK"); return; }

      const telefono = normalizarTelefono(mensaje.from);

      if (mensaje.type !== "text") {
        await enviarWhatsapp(WHATSAPP_TOKEN.value(), telefono,
          "Por ahora solo puedo leer mensajes de texto — cuéntame en palabras en qué te ayudo.");
        res.status(200).send("OK");
        return;
      }
      const texto = mensaje.text.body;

      // Un mismo teléfono en más de una empresa (ej. el mismo dueño con dos
      // rut) no está contemplado en esta primera versión — toma la primera
      // que encuentra y queda avisado en los logs, para revisarlo si llega a
      // pasar de verdad.
      const empSnap = await db.collection("empresas").where("telefono", "==", telefono).limit(2).get();
      if (empSnap.size > 1) {
        logger.warn(`whatsappWebhook: el teléfono ${telefono} está repetido en más de una empresa, se usó la primera`);
      }

      if (empSnap.empty) {
        // id determinístico (el id del mensaje de WhatsApp) en vez de add():
        // si Meta reintenta el mismo webhook porque no llegamos a responder a
        // tiempo, esto sobrescribe el mismo documento en vez de duplicarlo —
        // no dispara enviarWhatsappSinRegistrar dos veces (onDocumentCreated
        // no reacciona a una sobrescritura, solo a la creación).
        await db.doc(`whatsappSinRegistrar/${mensaje.id}`).set({
          telefono, texto, creadoEn: FieldValue.serverTimestamp(),
        });
        await enviarWhatsapp(WHATSAPP_TOKEN.value(), telefono, WHATSAPP_MENSAJE_NO_REGISTRADO);
        res.status(200).send("OK");
        return;
      }

      const rut = empSnap.docs[0].id;
      // Mismo id determinístico acá — responderDeluquito reacciona una sola
      // vez aunque Meta reintente el POST.
      await db.doc(`conversacionesDeluquito/${mensaje.id}`).set({
        rut, uid: `whatsapp:${telefono}`, rol: "usuario", texto,
        canal: "whatsapp", telefono, creadoEn: FieldValue.serverTimestamp(),
      });
      res.status(200).send("OK");
    } catch (e) {
      logger.error("whatsappWebhook: falló procesando el mensaje", e);
      // 200 igual: si devolvemos un error acá, Meta reintenta el mismo
      // mensaje sin parar — mejor perder este mensaje puntual (queda en los
      // logs) que quedar reintentando en bucle.
      res.status(200).send("OK");
    }
  }
);

/**
 * Un número que le escribe a Deluquito por WhatsApp sin estar registrado como
 * cliente igual queda con un registro — para que un contador lo revise y se
 * contacte, tal como le dice el mensaje automático. Mismo patrón "escribir un
 * documento, una función reacciona" que el resto del proyecto: el correo no
 * se manda desde dentro de whatsappWebhook (que tiene que responder rápido),
 * sino acá, reaccionando aparte.
 */
export const avisarWhatsappSinRegistrar = onDocumentCreated(
  { document: "whatsappSinRegistrar/{id}", region: "southamerica-east1", secrets: [RESEND_API_KEY], serviceAccount: SERVICE_ACCOUNT },
  async (event) => {
    const { telefono, texto } = event.data.data();
    try {
      await enviarPorResend(RESEND_API_KEY.value(), {
        from: REMITENTE,
        to: [DESTINO_CONTACTO],
        subject: `[WhatsApp] Número no registrado: +${telefono}`,
        text: `Un número no registrado como cliente le escribió a Deluquito por WhatsApp.\n\n` +
          `Teléfono: +${telefono}\n\nMensaje:\n${texto}\n\n— Enviado automáticamente desde el webhook de WhatsApp`,
      });
    } catch (e) {
      logger.error(`avisarWhatsappSinRegistrar/${event.params.id}: no se pudo enviar el correo`, e);
    }
  }
);

/**
 * Conector MCP para Claude — cuarta función públicamente invocable del
 * proyecto (junto a flowWebhookPagos, dispararImportador y whatsappWebhook):
 * Claude la llama desde los servidores de Anthropic, no desde el computador
 * del cliente. Mismo procedimiento de etiqueta acceso-publico (pasos 2 y 4
 * de "Política de organización y las funciones públicas" en
 * docs/guia-publicacion.md). La autorización real es OAuth con el mismo
 * correo y clave del portal — todo en functions/mcp/, ver docs/diseno-mcp.md.
 * MCP_FIREBASE_WEB_API_KEY viene de functions/.env (no se versiona): es la
 * misma API key web, pública, que ya usa el portal.
 */
const manejadorMcp = crearManejadorMcp({
  db, authAdmin, logger,
  get apiKeyWeb() { return process.env.MCP_FIREBASE_WEB_API_KEY; },
});
export const mcpDelucco = onRequest(
  { region: "southamerica-east1", serviceAccount: SERVICE_ACCOUNT, memory: "512MiB", maxInstances: 10 },
  manejadorMcp
);
