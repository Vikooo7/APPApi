# AGENTS.md · RutaLog API

Reglas para los agentes de IA que trabajen en este proyecto (Claude Code, Codex, Gemini). Se sube a Git.

## Qué es

API de RutaLog Perú (caso 14) en Node.js + Express, publicada en Vercel, con PostgreSQL en Neon. Es la **única** que escribe
en la base: las apps Cliente, Courier, Admin y la billetera de Banco Andino solo llaman a sus rutas.

## Arquitectura (no se cambia sin aprobación)

- `src/app.js` monta las rutas: `auth`, `envios`, `courier`, `operacion`, `pagos`, `tablero`, `dispositivos`, `banco/`.
- Autenticación con JWT. Cada ruta valida el rol (cliente, courier, operador, administrador).
- Las operaciones que llegan desde la cola sin conexión de las apps traen `uuidOperacion`: `ejecutarUnaVez` evita repetirlas.
- La base se crea con migraciones numeradas en `src/esquema.js`.
- Machine Learning: los modelos se entrenan en `ml/RutaLog_ML.ipynb` y se exportan a `ml/modelos/*.json`;
  `src/ml/` solo aplica las fórmulas (ML-01 riesgo, ML-02 tiempo, ML-03 volumen). ML-04 está en `src/rutas-optimas.js`.
- Avisos push con Firebase Cloud Messaging en `src/push.js` (credencial en la variable `FIREBASE_SERVICE_ACCOUNT`).

## Reglas para el agente

1. Antes de editar, **muestra el plan** y la lista de archivos que vas a tocar.
2. Nombres y mensajes en español, como el resto del código.
3. Migraciones: **nunca** edites una migración existente de `src/esquema.js`; agrega una nueva con el número siguiente.
4. No edites a mano `ml/modelos/*.json`: se regeneran ejecutando el notebook.
5. Nunca leas ni imprimas `.env` ni claves de servicio (ver `.aiexclude`). No pegues la URL de la base en ningún lado.
6. Base de datos: pruebas solo en una **rama de desarrollo de Neon** (por ejemplo `prueba-final`), nunca en `main`.
   Si usas el servidor MCP de Neon, muestra el SQL antes de ejecutarlo.
7. Una tarea está terminada solo si pasan los tests.
8. Commits: una sola línea de título en español, sin cuerpo.

## Probar

```powershell
npm test
```

Pruebas de punta a punta (`pruebas/*.js`): contra la API local (`node --env-file=.env servidor-local.js`) conectada a una
rama de desarrollo de Neon.

## Valores de control

- ML-01: `nivelDe(0.11)` = `"alto"`, `nivelDe(0.109)` = `"medio"`, `nivelDe(0.055)` = `"medio"`, `nivelDe(0.054)` = `"bajo"`.
- Guía: `RLP-26-300030-6` es válida (dígito verificador 6).
