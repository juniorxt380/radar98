# Radar 98

Servidor Node (sin Express, solo módulos de Node) que:

- sirve el frontend ya construido en `dist/`;
- hace de proxy en `/gamma/markets` hacia `https://gamma-api.polymarket.com/markets` con `User-Agent: Mozilla/5.0 (compatible; Radar98/1.0)` y `Accept: application/json`;
- lee los **asks reales** (mejor ask SÍ y NO) de la CLOB de Polymarket y los expone en `GET /api/markets`;
- cada 2 segundos (configurable con `TRACK_INTERVAL_MS`) lee los asks frescos de la CLOB en el servidor y guarda el **historial de huecos de arbitraje** en SQLite;
- expone ese historial y el **análisis de latencia** (duración de cada hueco, tiempo mediano de reacción disponible, huecos por día, conclusión) en `GET /api/history` y en la vista **Historial** de la app;
- `node latencia.mjs` escribe ese análisis en `LATENCIA.md`.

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

El navegador usa `GET /api/markets` (mismo origen, caché de 10 s; si el rastreador tiene una lectura de menos de 10 s, devuelve esa) y solo recurre a Gamma / otros proxies si ese endpoint falla. El escaneo del navegador sigue siendo cada 30 s.

### Rastreador del servidor

- Lee los libros de la CLOB cada `TRACK_INTERVAL_MS` milisegundos (por defecto **2000**; mínimo 500). No usa la caché de 10 s: cada lectura pide `POST /books` nuevo. La lista de mercados de Gamma (los `clobTokenIds`) se renueva cada `GAMMA_TTL_MS` (por defecto 60000); si Gamma falla se sigue con la lista anterior.
- Las lecturas no se solapan: la siguiente se programa cuando termina la anterior. Si una lectura tarda más que el intervalo, la siguiente espera 250 ms y no se lanza otra en paralelo. Si falla, espera el doble cada vez (hasta 60 s).
- Con 100 mercados de Gamma son 2 peticiones `/books` por lectura, unas 2 por segundo, y cada respuesta tarda unos 250 ms.

En cada lectura el servidor aplica esto a cada mercado:

- sin hueco abierto y suma < 1.00: crea una fila (apertura, evento, mercado, suma, margen = (1 − suma) × 100, suma mínima);
- con hueco abierto y suma < 1.00: actualiza la suma mínima si bajó y la última lectura vista;
- con hueco abierto y suma ≥ 1.00: guarda la hora de cierre y la duración (en milisegundos);
- cada lectura dentro de un hueco (incluida la que lo cierra) se guarda en `gap_samples`;
- si el mercado deja de aparecer en la respuesta, su hueco sigue abierto.

La detección corre en el servidor, así que se registra aunque nadie tenga la página abierta.

### Vista Historial

En la barra superior, **Historial** muestra:

- la **conclusión** calculada con los datos (ver Análisis de latencia);
- un resumen: huecos detectados, **tiempo mediano de reacción disponible**, duración promedio y máxima, y el mercado que más veces abrió hueco;
- el bloque **Primer hueco real** (apertura exacta en ISO con milisegundos y zona −05:00, cierre, duración, suma mínima) o el aviso de que aún no se capturó ninguno;
- **Huecos por día** (día en hora de Bogotá): cantidad, cerrados, duración promedio y mediana;
- una tabla con Evento, Mercado, Suma mínima, Duración (s) y Hora de apertura (con milisegundos). Clic en **Duración (s)** ordena de mayor a menor y otra vez de menor a mayor. Por debajo de 100 s la duración se muestra con decimales.

Los huecos abiertos salen en verde con su tiempo transcurrido hasta ahora; el promedio y el máximo los incluyen, la mediana y la tabla por día no.

### Análisis de latencia

- **Apertura**: `opened_at` es el instante (ms) en que empezó la lectura que vio la suma < 1.00; `opened_received_at`, el instante en que llegó la respuesta de la CLOB. Igual para el cierre (`closed_at`, `closed_received_at`).
- **Duración** = `closed_at − opened_at`, en ms (`duration_ms`). `duration_seconds` se conserva como entero por compatibilidad.
- **Tiempo mediano de reacción disponible** = mediana de las duraciones de los huecos **cerrados**. Los abiertos no entran.
- **Huecos por día**: agrupados por día de apertura en America/Bogota (UTC−5). El promedio y la mediana de cada día usan solo huecos cerrados.
- **Conclusión**. Criterio de "huecos de menos de 30 s de forma consistente": al menos 5 huecos cerrados, **mediana < 30 s** y **≥ 80 %** de los cerrados < 30 s. Estados:
  - `pending`: no hay huecos cerrados; no se concluye nada;
  - `preliminary`: menos de 5 cerrados; se muestra hacia dónde apuntan, sin concluir;
  - `telegram_insufficient`: se cumple el criterio → **el aviso por Telegram no alcanza y se necesita ejecución automática**;
  - `not_met`: hay datos suficientes y no se cumple el criterio.
- **Resolución**: cada duración tiene una incertidumbre de aproximadamente un intervalo de muestreo (~2 s por defecto), porque la apertura y el cierre reales ocurren entre dos lecturas. Un hueco que abre y cierra entre dos lecturas no se ve. Las filas guardadas con la versión anterior (muestreo de 30 s y caché de 10 s) no sirven para medir huecos de menos de 30 s.

**Estado actual: pendiente.** En una observación de 12 minutos con lecturas cada 2 s (10 de diciembre de 2026, ver `LATENCIA.md`) no apareció ningún hueco real: la suma mínima de asks fue 1.001. Para regenerar el informe con la base de producción: `node latencia.mjs /data/radar98.sqlite LATENCIA.md`.

### API

`GET /api/markets` devuelve `{ markets: [{ id, question, event, category, yesAsk, noAsk, sum, margin, url, updatedAt }], stats, source: "clob-best-ask" }`.

`GET /api/history` devuelve:

```json
{
  "summary": { "totalGaps": 0, "openGaps": 0, "avgDurationSeconds": 0, "maxDurationSeconds": 0, "topMarket": null,
               "closedGaps": 0, "medianReactionSeconds": null, "avgClosedDurationSeconds": null },
  "byDay": [ { "day": "2026-12-10", "count": 3, "closedCount": 2, "openCount": 1, "avgDurationSeconds": 6.05, "medianDurationSeconds": 6.05 } ],
  "firstGap": null,
  "conclusion": { "status": "pending", "text": "...", "criterion": "...", "closedCount": 0, "under30Count": 0, "under30Share": null, "medianSeconds": null },
  "sampling": { "intervalMs": 2000, "uncertaintySeconds": 2, "note": "...", "timezone": "America/Bogota" },
  "tracker": { "enabled": true, "intervalMs": 2000, "gammaTtlMs": 60000, "ticks": 0, "lastTickAt": null, "lastDurationMs": null, "lastError": null },
  "rows": [ { "id": 1, "marketId": "...", "event": "...", "market": "...", "sum": 0.99, "margin": 1, "minSum": 0.98,
              "openedAt": 1700000000000, "closedAt": null, "open": true, "durationSeconds": 42.317,
              "durationMs": 42317, "openedAtIso": "2023-11-14T17:13:20.000-05:00", "closedAtIso": null,
              "openedReceivedAt": 1700000000240, "closedReceivedAt": null, "lastSeenAt": 1700000040000,
              "prevSampleAt": 1699999998000, "sampleIntervalMs": 2000, "samples": 21, "closeSum": null, "seenOpenSeconds": 40 } ],
  "generatedAt": 1700000000000
}
```

Las horas van en milisegundos desde 1970 (UTC); los campos `*Iso` están en hora de Bogotá (−05:00). `durationSeconds` ahora tiene decimales (precisión de ms). `firstGap` es la fila más antigua (mismo formato que `rows`).

### Base de datos

- Archivo SQLite en la ruta de `DATABASE_PATH`. Si no está definida: `/data/radar98.sqlite` cuando `/data` existe y se puede escribir; si no, `data/radar98.sqlite` junto a `server.mjs`.
- Tabla `gap_history`: `id`, `market_id`, `event`, `market`, `sum`, `margin`, `min_sum`, `opened_at`, `closed_at`, `duration_seconds`, y desde esta versión `duration_ms`, `opened_received_at`, `closed_received_at`, `last_seen_at`, `last_seen_sum`, `prev_sample_at`, `sample_interval_ms`, `samples`, `close_sum`. Al arrancar, una base vieja se migra con `ALTER TABLE ADD COLUMN` sin perder filas (y `duration_ms` se rellena con `closed_at − opened_at`).
- Tabla `gap_samples`: `gap_id`, `at`, `received_at`, `sum`, `yes_ask`, `no_ask` (una fila por lectura dentro de cada hueco).
- El archivo se conserva entre reinicios del mismo disco.

**Importante en Railway:** el disco del servicio se borra en cada redeploy. Para que el historial sobreviva:

1. En el servicio, agrega un **Volume** con mount path `/data`.
2. Agrega la variable `DATABASE_PATH=/data/radar98.sqlite`.

Sin volumen, el historial empieza vacío después de cada deploy.

El repo no crea el volumen: `railway.json` no puede declarar volúmenes (Railway no lo soporta en Config as Code). Hay que crearlo en el panel o con `railway volume add --mount-path /data`.

`DISABLE_TRACKER=1` apaga el escaneo del servidor (útil solo para pruebas). `TRACK_INTERVAL_MS` (por defecto 2000) y `GAMMA_TTL_MS` (por defecto 60000) ajustan el rastreador.

## GitHub

1. Descomprime este zip.
2. Sube el contenido de la carpeta `radar98/` al repositorio `radar98` de GitHub (rama `main`).

## Railway

1. Crea un proyecto desde el repositorio de GitHub `radar98`.
2. Deja el start command en `npm start` (también está en `railway.json`).
3. Railway asigna `PORT` solo. El servidor escucha en `0.0.0.0`.
4. Agrega el volumen y `DATABASE_PATH` como arriba si quieres conservar el historial.
5. Genera el dominio público HTTPS del servicio y ábrelo. El umbral por defecto es 1.00; el navegador escanea cada 30 segundos y el rastreador del servidor cada 2 segundos.

## Desarrollo local

```bash
npm install
npm run build   # regenera dist/
npm start       # http://localhost:5173
npm test        # máquina de estados, mediana, días, migración y regla de conclusión
node latencia.mjs data/radar98.sqlite LATENCIA.md   # informe de latencia desde una base
```
