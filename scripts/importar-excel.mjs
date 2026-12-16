/**
 * Importador de planillas Delucco (CLI)
 * =======================================
 * Lee el .xlsx que carga el contador, lo valida y escribe (o actualiza) la
 * empresa correspondiente en Firestore: empresas/{rut}. Si la empresa es nueva,
 * además crea su usuario en Firebase Auth (con el correo de la ficha) y el
 * mapeo usuarios/{uid} -> {rut} que usan las Security Rules.
 *
 *   npm run importar datos/empresa-ejemplo.xlsx
 *   npm run importar                              (toma todos los .xlsx de datos/)
 *   npm run importar -- --dry-run datos/x.xlsx     (valida e imprime, no escribe)
 *
 * Necesita credenciales del Admin SDK para el proyecto de Firebase — una de:
 *  · FIRESTORE_EMULATOR_HOST + FIREBASE_AUTH_EMULATOR_HOST (Local Emulator Suite,
 *    para desarrollo — no toca el proyecto real).
 *  · `gcloud auth application-default login`, con una cuenta que tenga rol
 *    Owner/Editor en el proyecto (ej. contacto@delucco.cl). No hace falta una
 *    service account key — la organización delucco.cl las tiene bloqueadas por
 *    política, y de todos modos son menos seguras que esto.
 *
 * Alternativa con service account key (si el proyecto SÍ las permite):
 *    GOOGLE_APPLICATION_CREDENTIALS=/ruta/a/la/key.json
 *
 * La lógica de lectura/validación del Excel vive en scripts/lib/importador-core.mjs
 * — la comparte con functions/src/importador.js (la Cloud Function que revisa la
 * carpeta de Drive de los contadores). Este archivo solo es la parte de "leer de
 * datos/ en disco, imprimir por consola, y escribir en Firestore".
 */

import * as XLSX from "xlsx";
import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { initializeApp, applicationDefault } from "firebase-admin/app";
import { getFirestore } from "firebase-admin/firestore";
import { getAuth } from "firebase-admin/auth";
import {
  MESES_BOOTSTRAP, procesarWorkbook, construirEmpresaData,
  obtenerMeses, aprovisionarUsuario,
} from "./lib/importador-core.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const RAIZ = path.join(__dirname, "..");
const DATOS_DIR = path.join(RAIZ, "datos");
const PROJECT_ID = process.env.FIREBASE_PROJECT_ID || "delucco";

/* ---------- argumentos ---------- */
const argv = process.argv.slice(2);
const dryRun = argv.includes("--dry-run");
const archivos = argv.filter((a) => a !== "--dry-run");
const rutas = archivos.length
  ? archivos
  : readdirSync(DATOS_DIR).filter((f) => f.endsWith(".xlsx")).map((f) => path.join(DATOS_DIR, f));

if (!rutas.length) {
  console.error("Uso: npm run importar [--dry-run] <archivo.xlsx> [archivo2.xlsx ...]");
  console.error(`(sin argumentos, toma todos los .xlsx de ${path.relative(RAIZ, DATOS_DIR)}/)`);
  process.exit(1);
}

/* ---------- Firebase Admin ---------- */
const usandoEmulador = !!process.env.FIRESTORE_EMULATOR_HOST;
if (!dryRun) {
  // applicationDefault() sirve tanto para `gcloud auth application-default login`
  // (una persona con rol en el proyecto) como para GOOGLE_APPLICATION_CREDENTIALS
  // apuntando a una key, si el proyecto las permite.
  initializeApp(usandoEmulador ? { projectId: PROJECT_ID } : { credential: applicationDefault(), projectId: PROJECT_ID });
}
const db = () => getFirestore();
const authAdmin = () => getAuth();

/* ---------- ejecución ---------- */

(async () => {
  const meses = dryRun ? MESES_BOOTSTRAP : await obtenerMeses(db());
  let huboError = false;
  const resumen = [];

  for (const ruta of rutas) {
    console.log(`\n──── ${path.basename(ruta)} ────`);
    const wb = XLSX.read(readFileSync(ruta), { cellDates: true });
    const r = procesarWorkbook(wb, meses);

    r.lineas.forEach((l) => console.log(`  ${l}`));

    if (!r.ok) { huboError = true; continue; }
    if (dryRun) { resumen.push({ rut: r.ficha.rut, razonSocial: r.ficha.razonSocial }); continue; }

    const empresaRef = db().doc(`empresas/${r.ficha.rut}`);
    const previaSnap = await empresaRef.get();
    const previa = previaSnap.exists ? previaSnap.data() : null;

    if (!previa && !r.ficha.email) {
      console.log("  ERROR   Empresa nueva sin \"Email contacto\" en la ficha: no se puede crear su acceso. Se omite.");
      huboError = true;
      continue;
    }

    let claveTemporal = null;
    if (!previa) {
      ({ claveTemporal } = await aprovisionarUsuario(authAdmin(), db(), r.ficha.rut, r.ficha.email));
    }

    await empresaRef.set(construirEmpresaData(r, previa));

    resumen.push({ rut: r.ficha.rut, razonSocial: r.ficha.razonSocial, email: r.ficha.email, nuevo: !previa, claveTemporal });
  }

  if (huboError) {
    console.log("\nHubo errores. Las empresas con error no se escribieron.\n");
    process.exit(1);
  }
  if (!resumen.length) {
    console.log("\nNada para escribir.\n");
    process.exit(0);
  }
  if (dryRun) {
    console.log("\n--dry-run: validación OK, no se escribió nada en Firestore.\n");
    process.exit(0);
  }

  console.log("\nActualizado Firestore:");
  resumen.forEach((r) => {
    console.log(`  ${r.nuevo ? "+ nueva" : "· actualizada"}  ${r.razonSocial} (${r.rut})`);
    if (r.claveTemporal) {
      console.log(`      Usuario creado con correo ${r.email}. Clave temporal: ${r.claveTemporal}`);
      console.log("      Avísale al cliente por un canal seguro — el portal le va a exigir cambiarla al entrar.");
    }
  });
  console.log("");
})();
