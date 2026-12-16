# Portal de clientes — Delucco

Portal donde los clientes de un estudio de contabilidad/auditoría revisan su contabilidad
mensual (balances, F29/IVA, KPIs) sin depender de que el contador les envíe un Excel cada mes.

> Repo de **portafolio**: es un snapshot saneado del proyecto real en producción
> (`portal.delucco.cl`). Se quitaron datos de clientes, notas internas de desarrollo y
> credenciales; el código y la arquitectura son los reales.

## Stack

- **Frontend:** React + Vite, todo en `src/PortalDelucco.jsx` (UI, estilos, lógica de cliente).
- **Backend:** Firebase — Auth (login por RUT), Firestore (datos por empresa, reglas de
  seguridad por RUT en `firestore.rules`), Cloud Functions (`functions/index.js`).
- **Importación de datos:** los contadores suben un `.xlsx` a una carpeta compartida de
  Google Drive; una Cloud Function (`googleapis` + Google Drive API) la detecta, valida y
  escribe en Firestore automáticamente. También hay un importador de línea de comandos
  (`scripts/importar-excel.mjs`) para probar el mismo flujo contra el emulador local.
- **Pagos:** integración con Flow (pasarela de pago chilena) para las suscripciones.
- **IA:** "Deluquito", un asistente conversacional (Vercel AI SDK + Gemini) que responde
  sobre la contabilidad de la empresa que está logueada, con el mismo aislamiento por RUT
  que el resto del portal.
- **Conector MCP:** `functions/mcp/` implementa un servidor MCP con OAuth para que un
  cliente pueda consultar su propia contabilidad directamente desde Claude.

## Seguridad / multi-tenant

Cada empresa solo ve sus propios datos: las Firestore Security Rules (`firestore.rules`)
filtran por RUT a partir del custom claim del usuario autenticado, no por lógica de
aplicación. El build de producción no contiene ninguna contabilidad embebida — todo se lee
desde Firestore después del login.

## Correr en local

```bash
npm install
cp .env.example .env   # completa los VITE_FIREBASE_* de tu propio proyecto Firebase

npm run emuladores     # Auth + Firestore local, en otra terminal (necesita Java)
npm run dev
```

Con `VITE_USE_EMULATOR=true` (el default de `.env.example`) el login apunta al emulador
local, no a un proyecto real. Las credenciales de Firebase del cliente (`VITE_FIREBASE_*`)
no son secretas — quedan en el bundle público igual; lo que protege los datos son las
Security Rules.

## Qué no incluye este repo

Credenciales, datos reales de clientes, y las notas internas de desarrollo del proyecto
original (quedaron fuera a propósito, no son relevantes para leer el código).
