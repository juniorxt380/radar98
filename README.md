# Radar 98

Servidor Node (sin Express, solo módulos de Node) que:

- sirve el frontend ya construido en `dist/`;
- hace de proxy en `/gamma/markets` hacia `https://gamma-api.polymarket.com/markets` con `User-Agent: Mozilla/5.0 (compatible; Radar98/1.0)` y `Accept: application/json`;
- lee los **asks reales** (mejor ask SÍ y NO) de la CLOB de Polymarket y los expone en `GET /api/markets`;
- cada 30 segundos revisa los mercados en el servidor y guarda el **historial de huecos de arbitraje** en SQLite;
- expone ese historial en `GET /api/history` y en la vista **Historial** de la app.

No hay token ni chat ID de Telegram en este proyecto. Se pegan en Ajustes, en el navegador.

## Requisitos

Node 22.13 o superior (usa el módulo integrado `node:sqlite`). `package.json` lo declara en `engines`, así Railway elige una versión compatible.

## Historial de huecos

Un hueco se abre cuando la suma SÍ + NO de un mercado es **menor que 1.00** y se cierra cuando vuelve a **1.00 o más**.

### Precios: asks reales de la CLOB

`outcomePrices` de Gamma son precios medios complementarios (SÍ + NO = 1.00 siempre), así que **no** se usan como asks. En cambio:

1. El servidor consulta `https://gamma-api.polymarket.com/markets?limit=200&active=true&closed=false` y toma `clobTokenIds` (SÍ, NO).
2. Pide los libros con `POST https://clob.polymarket.com/books` (cuerpo `[{"token_id":"..."}]`, en lotes de 100 tokens, hasta 4 en paralelo).
3. `yesAsk` / `noAsk` = menor precio de `asks` de cada token; `suma = yesAsk + noAsk`. Se omiten mercados sin libro, sin asks o con precio ≤ 0 o ≥ 1.

El navegador usa `GET /api/markets` (mismo origen, caché de 10 s) y solo recurre a Gamma / otros proxies si ese endpoint falla.

Cada 30 s el servidor aplica esto a cada mercado:

- sin hueco abierto y suma < 1.00: crea una fila (apertura, evento, mercado, suma, margen = (1 − suma) × 100, suma mínima);
- con hueco abierto y suma < 1.00: actualiza la suma mínima si bajó;
- con hueco abierto y suma ≥ 1.00: guarda la hora de cierre y la duración en segundos;
- si el mercado deja de aparecer en la respuesta, su hueco sigue abierto.

La detección corre en el servidor, así que se registra aunque nadie tenga la página abierta.

### Vista Historial

En la barra superior, **Historial** muestra:

- un resumen: huecos detectados, duración promedio, duración máxima y el mercado que más veces abrió hueco;
- una tabla con Evento, Mercado, Suma mínima, Duración (s) y Hora de apertura. Clic en **Duración (s)** ordena de mayor a menor y otra vez de menor a mayor.

Los huecos abiertos salen en verde con su tiempo transcurrido hasta ahora; el promedio y el máximo los incluyen.

### API

`GET /api/markets` devuelve `{ markets: [{ id, question, event, category, yesAsk, noAsk, sum, margin, url, updatedAt }], stats, source: "clob-best-ask" }`.

`GET /api/history` devuelve:

```json
{
  "summary": { "totalGaps": 0, "openGaps": 0, "avgDurationSeconds": 0, "maxDurationSeconds": 0, "topMarket": null },
  "rows": [ { "id": 1, "marketId": "...", "event": "...", "market": "...", "sum": 0.99, "margin": 1, "minSum": 0.98,
              "openedAt": 1700000000000, "closedAt": null, "open": true, "durationSeconds": 42 } ],
  "generatedAt": 1700000000000
}
```

Las horas van en milisegundos desde 1970 (UTC).

### Base de datos

- Archivo SQLite en la ruta de `DATABASE_PATH`. Si no está definida: `/data/radar98.sqlite` cuando `/data` existe y se puede escribir; si no, `data/radar98.sqlite` junto a `server.mjs`.
- Tabla `gap_history`: `id`, `market_id`, `event`, `market`, `sum`, `margin`, `min_sum`, `opened_at`, `closed_at`, `duration_seconds`.
- El archivo se conserva entre reinicios del mismo disco.

**Importante en Railway:** el disco del servicio se borra en cada redeploy. Para que el historial sobreviva:

1. En el servicio, agrega un **Volume** con mount path `/data`.
2. Agrega la variable `DATABASE_PATH=/data/radar98.sqlite`.

Sin volumen, el historial empieza vacío después de cada deploy.

El repo no crea el volumen: `railway.json` no puede declarar volúmenes (Railway no lo soporta en Config as Code). Hay que crearlo en el panel o con `railway volume add --mount-path /data`.

`DISABLE_TRACKER=1` apaga el escaneo del servidor (útil solo para pruebas).

## GitHub

1. Descomprime este zip.
2. Sube el contenido de la carpeta `radar98/` al repositorio `radar98` de GitHub (rama `main`).

## Railway

1. Crea un proyecto desde el repositorio de GitHub `radar98`.
2. Deja el start command en `npm start` (también está en `railway.json`).
3. Railway asigna `PORT` solo. El servidor escucha en `0.0.0.0`.
4. Agrega el volumen y `DATABASE_PATH` como arriba si quieres conservar el historial.
5. Genera el dominio público HTTPS del servicio y ábrelo. El umbral por defecto es 1.00 y el escaneo se repite cada 30 segundos.

## Desarrollo local

```bash
npm install
npm run build   # regenera dist/
npm start       # http://localhost:5173
npm test        # pruebas de la máquina de estados (base en memoria)
```
