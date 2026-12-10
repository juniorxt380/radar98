# Radar 98

Servidor Node (sin Express, solo módulos de Node) que:

- sirve el frontend ya construido en `dist/`;
- hace de proxy en `/gamma/markets` hacia `https://gamma-api.polymarket.com/markets` con `User-Agent: Mozilla/5.0 (compatible; Radar98/1.0)` y `Accept: application/json`;
- lee los **asks reales** (mejor ask SÍ y NO) de la CLOB de Polymarket y los expone en `GET /api/markets`;
- cada 2 segundos (configurable con `TRACK_INTERVAL_MS`) lee los asks frescos de la CLOB en el servidor y guarda el **historial de huecos de arbitraje** en SQLite;
- expone ese historial y el **análisis de latencia** (duración de cada hueco, tiempo mediano de reacción disponible, huecos por día, conclusión) en `GET /api/history` y en la vista **Historial** de la app;
- **simula** la ejecución automática del arbitraje mint/merge (solo cálculo y registro, **sin órdenes reales, sin wallets, sin llamadas nuevas a la CLOB**) y la muestra en Historial como **Simulación de ejecución**;
- tiene un **ejecutor en modo de prueba** (`executor.mjs`) que compra las dos patas en la CLOB cuando la suma baja del umbral, **apagado por defecto**: solo publica órdenes con `LIVE_EXECUTION=1` y credenciales en variables de entorno; si no, registra intentos `dry-run` o `bloqueado` sin red (ver **Ejecución real (modo de prueba)**);
- `node latencia.mjs` escribe ese análisis en `LATENCIA.md`.

No hay token ni chat ID de Telegram en este proyecto. Se pegan en Ajustes, en el navegador. Tampoco hay llaves privadas ni API keys de Polymarket: van solo en variables de entorno del servidor.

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

**Estado actual: pendiente.** En una observación de 12 minutos con lecturas cada 2 s (10 de diciembre de 2026, ver `LATENCIA.md`) no apareció ningún hueco real: la suma mínima de asks fue 1.001. Para regenerar el informe con la base de producción: `node latencia.mjs "" LATENCIA.md` con `TURSO_URL` y `TURSO_AUTH_TOKEN` definidas (o `node latencia.mjs /data/radar98.sqlite LATENCIA.md` con volumen).

### API

`GET /api/markets` devuelve `{ markets: [{ id, question, event, category, yesAsk, noAsk, sum, margin, url, updatedAt, yesToken, noToken, version, yesBook, noBook }], stats, source: "clob-best-ask" }`. `yesBook`/`noBook` son datos públicos del libro de cada pata (`ask`, `askSize`, `tickSize`, `minOrderSize`, `negRisk`, `version`) que usa el ejecutor.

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

### Base de datos (Turso, con fallback)

El servidor elige la base al arrancar (`storage.mjs`), en este orden:

1. **`TURSO_URL` definida → Turso** (SQLite en la nube) con el cliente `@libsql/client` y el token `TURSO_AUTH_TOKEN`. Es la opción para Railway sin volumen: el historial, las simulaciones, los ajustes y los intentos del ejecutor sobreviven a reinicios y redespliegues. Log: `Almacenamiento: TURSO libsql://… (persistente; esquema creado/migrado al arrancar)`.
2. **Turso no responde al arrancar** (red caída, URL mal escrita, token inválido o vencido, o la migración falla; tiempo máximo `TURSO_TIMEOUT_MS`, por defecto 8000 ms) → **SQLite EN MEMORIA**, con este log y el motivo (nunca el token):
   `Turso no responde: usando SQLite EN MEMORIA, los datos se pierden al reiniciar (destino libsql://…; motivo: …)`.
   La app sigue funcionando, pero **todo lo de esa ejecución se pierde al reiniciar**. No cae al archivo local a propósito, para que el fallo se note. La API (`storage.mode = "memory"`, `storage.fallbackReason`) y la vista Historial lo indican. Se vuelve a intentar Turso en el siguiente arranque (reinicia el servicio cuando Turso vuelva).
3. **`TURSO_URL` no definida** → comportamiento anterior (`dbpath.mjs`): `DATABASE_PATH`; si no, `/data/radar98.sqlite` si hay volumen; si no, SQLite en memoria. El log dice `TURSO_URL no definida → …`.

**Si Turso se cae después de arrancar** no se cambia de motor en caliente (no se replica a memoria). Cada operación que falla queda en el log como `[almacenamiento] Turso: la operación falló y NO se guardó (motivo)` (como máximo una línea cada 30 s, con el conteo de las omitidas), se cuenta en `storage.health` (`failures`, `lastError`, `lastErrorAt`, `lastOkAt`) de `/api/history`, `/api/simulations` y `/api/executor`, y el error llega a quien llamó: el rastreador registra `[historial] escaneo falló: Turso: …` y reintenta con backoff; las rutas de la API responden 500. Las lecturas de la CLOB de ese rato **no se guardan**, así que un hueco que abra y cierre mientras Turso está caído no queda en el historial. Cuando Turso vuelve, el log dice `Turso responde otra vez`. El ejecutor falla cerrado: sin poder leer el kill switch ni registrar el intento no envía nada, y si la base falla justo después de publicar órdenes (modo live) activa un freno en memoria que bloquea todos los intentos siguientes hasta reiniciar y revisar.

**Esquema.** Al arrancar se crean o migran **todas** las tablas con `CREATE TABLE IF NOT EXISTS` y `ALTER TABLE ADD COLUMN`, contra la base que indiquen las variables (también una base de Turso vacía): no hay que correr SQL a mano.

- Tabla `gap_history`: `id`, `market_id`, `event`, `market`, `sum`, `margin`, `min_sum`, `opened_at`, `closed_at`, `duration_seconds`, `duration_ms`, `opened_received_at`, `closed_received_at`, `last_seen_at`, `last_seen_sum`, `prev_sample_at`, `sample_interval_ms`, `samples`, `close_sum`. Una base vieja se migra sin perder filas (y `duration_ms` se rellena con `closed_at − opened_at`).
- Tabla `gap_samples`: `gap_id`, `at`, `received_at`, `sum`, `yes_ask`, `no_ask` (una fila por lectura dentro de cada hueco).
- Tablas `execution_simulations` y `simulation_settings` (ver Simulación de ejecución).
- Tablas `execution_attempts` y `executor_state` (ver Ejecución real).
- Índices parciales para los huecos y episodios abiertos: cada lectura del rastreador (cada 2 s) hace una consulta de huecos abiertos y, solo si hay cambios, un lote de escritura atómico. No hay una consulta por mercado, así que Turso no recorre tablas enteras en cada lectura. Sí lo hacen `/api/history` y `/api/simulations` (resúmenes sobre todas las filas) cada vez que se abren o refrescan: tenlo en cuenta con los límites de lecturas de filas de tu plan de Turso.

**Latencia de la simulación con Turso.** El "envío simulado" se marca después de registrar el intento en la base (igual que antes). Con Turso ese registro viaja por la red, así que `latency_ms` incluye el viaje de ida y vuelta a Turso (decenas de ms según la región), no solo el cálculo.

#### Crear la base en Turso y conectarla en Railway

El repo **no** trae ninguna URL ni token. Pasos generales (CLI de Turso; también se puede hacer desde el panel web de Turso):

1. Crea una cuenta en Turso (plan gratuito) e instala la CLI: `turso auth signup` / `turso auth login`.
2. Crea la base, idealmente en una región cercana a la de Railway: `turso db create radar98`.
3. Copia la URL: `turso db show radar98 --url` (tiene la forma `libsql://<base>-<organización>.turso.io`).
4. Crea un token de la base: `turso db tokens create radar98`.
5. En Railway → servicio radar98 → **Variables**, crea:
   - `TURSO_URL` = la URL del paso 3;
   - `TURSO_AUTH_TOKEN` = el token del paso 4 (es un secreto: solo en Railway, nunca en el repo ni en `.env` versionado).
   - Opcional: `TURSO_TIMEOUT_MS` (por defecto 8000).
6. Railway redespliega al guardar las variables. En los deploy logs debe salir `Almacenamiento: TURSO libsql://…`. Si sale `Turso no responde: …`, revisa el motivo, la URL y el token.

No hace falta crear tablas: el servidor crea el esquema al arrancar. Con Turso ya no hace falta el volumen `/data` ni `DATABASE_PATH`.

Desarrollo local sin Turso: `DATABASE_PATH=data/radar98.sqlite npm start` (archivo) o sin variables (memoria). También funciona `TURSO_URL=file:data/turso-local.db` (mismo cliente libsql sobre un archivo local, sin la nube) o un `sqld` local (`TURSO_URL=http://127.0.0.1:8080`).

**Alternativa sin Turso:** volumen de Railway en `/data` + `DATABASE_PATH=/data/radar98.sqlite` (sin `TURSO_URL`). El repo no crea el volumen: `railway.json` no puede declarar volúmenes. Hay que crearlo en el panel o con `railway volume add --mount-path /data`.

`DISABLE_TRACKER=1` apaga el escaneo del servidor (útil solo para pruebas). `TRACK_INTERVAL_MS` (por defecto 2000) y `GAMMA_TTL_MS` (por defecto 60000) ajustan el rastreador.

## Simulación de ejecución

Módulo `simulation.mjs`. **No firma órdenes, no usa wallets ni llaves y no hace peticiones de red**: corre en el servidor sobre las lecturas de la CLOB que el rastreador ya obtiene cada 2 s y solo calcula y escribe en SQLite. No es la ejecución real: esa es el módulo aparte `executor.mjs` (ver **Ejecución real (modo de prueba)**).

**Por defecto está DESACTIVADA.** Se activa en **Ajustes → Simulación de ejecución** (pestaña Radar). Ese ajuste se guarda en el **servidor** (`GET/POST /api/simulation-settings`, tabla `simulation_settings`), no en el navegador, así que la simulación corre aunque la página esté cerrada. Sin Turso ni volumen se guarda en memoria y se pierde al reiniciar (vuelve a desactivada). Ajustes: activada (sí/no, por defecto no), **umbral de simulación** (por defecto **0.96**, entre 0 y 1; es distinto del umbral de visualización 1.00 del Radar) y **presupuesto por simulación** B (por defecto **100** USDC; es un ajuste del servidor, independiente del campo "Stake máximo" del navegador).

**Detección.** Se simula cuando la suma de asks de un mercado es **menor** que el umbral de simulación (con la simulación activada).

**Regla anti-duplicados.** Una simulación por apertura de hueco bajo el umbral: mientras el mercado siga con suma < umbral no se vuelve a simular; cuando una lectura lo devuelve a suma ≥ umbral se rearma (también con la simulación desactivada), y la próxima vez que baje se simula otra vez. El estado está en la columna `episode_open`, así que sobrevive a un reinicio si hay disco.

**Stake óptimo de dos lados.** Misma cantidad `q` de tokens SÍ y NO (para que cada par se una por 1 USDC):

```
q        = B / (askSí + askNo)
stake SÍ = q · askSí        stake NO = q · askNo        (stake SÍ + stake NO = B)
comisión = 0.02 · askSí · (1 − askSí) · q  +  0.02 · askNo · (1 − askNo) · q
ganancia neta = q · 1 − (stake SÍ + stake NO) − comisión
```

**0.02 es la tasa (fee rate)**, no un porcentaje fijo del monto: la fórmula por pata `tasa · p · (1 − p) · tokens` es la misma de `src/lib/simulator.ts`. Este módulo **no** usa el reparto 50/50 de `simulator.ts` (que da cantidades distintas de tokens). Como la ganancia crece linealmente con el stake, el stake óptimo es el presupuesto completo B; lo que se optimiza es el reparto entre patas. Si la ganancia neta no es positiva, la simulación se registra igual y se marca (`profitable = 0`, fila resaltada y "(no positiva)").

**Latencia.** Tres timestamps en ms por simulación: `detected_at` (detección = llegada de la lectura de la CLOB al escáner; `reading_at` guarda además el inicio de esa lectura), `calculated_at` (justo después de calcular los stakes) y `sent_at` ("envío simulado", justo después de registrar el intento en SQLite, sin red). `latency_ms = sent_at − detected_at`. **No hay demora artificial** (`simulated_delay_ms = 0`): la latencia es solo la del proceso (típicamente 0–3 ms) y no incluye firma, red ni confirmación, que una ejecución real sumaría.

**Vista Historial → "Simulación de ejecución"**: hora de detección, mercado, suma detectada, stake SÍ y NO, tokens por pata, ganancia neta tras comisión 0.02 y latencia total en ms; los tres timestamps salen al pasar el cursor. Si no hay simulaciones, lo dice. Las filas con `is_test = 1` (datos de prueba inyectados en pruebas, nunca por el servidor) llevan la etiqueta "dato de prueba".

`GET /api/simulations` devuelve `{ settings, feeRate, simulatedDelayMs, summary, rows, storage }`. `POST /api/simulation-settings` acepta JSON (`Content-Type: application/json`) con `enabled`, `threshold`, `maxStake`; valida y responde 400 si son inválidos. Como el resto del servidor, no tiene autenticación: cualquiera con acceso a la URL puede cambiarlo.

## Ejecución real (modo de prueba) — apagada por defecto

Módulo `executor.mjs`. Es un modo aparte de la simulación (la simulación sigue igual). Corre en el servidor sobre las mismas lecturas del rastreador.

### Qué hace realmente

Cuando la suma de los mejores asks SÍ + NO de un mercado baja del umbral (`EXEC_THRESHOLD`, por defecto **0.96**), **compra las dos patas**: una orden **BUY del token SÍ** y una orden **BUY del token NO**, con la **misma cantidad de tokens q**, al precio del mejor ask, tipo **FOK** (Fill or Kill: cada orden se llena entera o no se llena).

- Stake, igual que la simulación: `q = presupuesto / (askSí + askNo)`, `stake SÍ = q · askSí`, `stake NO = q · askNo`. El presupuesto es el menor entre el **tope por operación** (`EXEC_MAX_STAKE_USD`) y la liquidez disponible en el mejor ask de la pata más corta. q se redondea **hacia abajo** a 2 decimales (precisión de tamaño de la CLOB), así que el total nunca supera el tope. Si q queda por debajo del `min_order_size` del libro, el intento queda **bloqueado**.
- **No hace ningún "mint" on-chain.** "Mint" (split) en Polymarket es convertir colateral en un par SÍ + NO llamando al contrato; este módulo **no** lo llama. Comprar 1 SÍ + 1 NO por menos de 1 da un par completo que se puede **unir (merge)** por 1 pUSD/USDC o conservar hasta la resolución. **El merge tampoco lo hace este módulo**: queda manual.
- No hace ventas, no cancela órdenes, no mueve fondos ni aprueba contratos.
- Solo mercados CTF (los libros sin `version: "v2"`). Los mercados Polymarket Protocol V2 quedan **bloqueados**. Wallets soportadas: EOA (`POLY_SIGNATURE_TYPE=0`, por defecto), Proxy (1) y Safe (2, con `POLY_FUNDER_ADDRESS`). Deposit Wallet (3) no está soportada (requiere envoltura ERC-7739).

### Atomicidad: las dos patas NO van en una sola transacción

En la CLOB de Polymarket las órdenes **se firman off-chain (EIP-712) y se publican por HTTP**; el emparejamiento lo hace la CLOB y la liquidación on-chain ocurre después, por cada operación. **Dos órdenes no quedan dentro de una transacción on-chain atómica.** Por eso:

- El módulo publica las dos patas **juntas en un solo `POST /orders`** (el endpoint de lote de la CLOB), lo más cerca posible en el tiempo.
- Aun así, **cada orden del lote se procesa por separado**: una puede llenarse y la otra no. Ese caso se registra como **`parcial`**, con **exposición abierta** (`exposure_open = 1`), cuenta como pérdida el **peor caso** (el stake de la pata que entró) y **activa el kill switch**: no hay más ejecuciones hasta revisión manual.
- Un error de red, un 5xx, una respuesta inesperada o un `delayed` también dejan el resultado **desconocido**: se trata igual (exposición abierta + kill switch).
- "Si la transacción revierte, solo se pierde el gas" **no aplica** a este flujo: el riesgo real no es un revert, es quedar con **una sola pata** comprada. Con órdenes de la CLOB la liquidación la envía el operador; el módulo no envía transacciones propias.

Lo que dice la documentación pública de Polymarket (consultada el 10 de diciembre de 2026):

- *Place Orders* (https://docs.polymarket.com/developers/CLOB/orders/create-order-batch): "The API is inherently two-step: signing happens locally and submission is a separate HTTP request." Sobre el lote: "`postOrders` accepts between 1 and 15 signed orders per call. Each entry in `responses` can independently be accepted or rejected, so check `ok` on every entry rather than assuming the whole batch succeeded or failed together." Y: "Settlement happens asynchronously after an order matches". Tipos: "Fill or Kill (FOK) — Fills the entire order immediately or does not fill any of it."
- *Post multiple orders* (https://docs.polymarket.com/api-reference/trade/post-multiple-orders): `POST /orders`, "Creates multiple new orders in the order book. Orders are processed in parallel. Maximum 15 orders per request." Respuesta: un elemento por orden con `success`, `orderID`, `status` (`live`, `matched`, `delayed`) y `errorMsg`.
- *Authentication* (https://docs.polymarket.com/developers/CLOB/authentication): L2 = cabeceras `POLY_ADDRESS`, `POLY_SIGNATURE`, `POLY_TIMESTAMP`, `POLY_API_KEY`, `POLY_PASSPHRASE`; la firma es HMAC-SHA256 con el `secret` (base64) sobre `timestamp + método + ruta + cuerpo`, en base64 url-safe. Las API keys se crean o derivan con una firma L1 (EIP-712 `ClobAuth`) de la wallet en `POST /auth/api-key` o `GET /auth/derive-api-key`. **Este proyecto no crea ni deriva keys**: se generan fuera y se cargan como variables.
- El dominio EIP-712 de las órdenes es `Polymarket CTF Exchange`, chain 137, versión `"2"`, contrato `0xE111180000d2663C0091e4f400237545B87B996B` (CTF) o `0xe2222d279d744050d28e00520010520000310F59` (neg risk), según la misma página *Place Orders*.
- La documentación no menciona ningún modo "todo o nada" para un lote de varias órdenes.
- La misma página avisa que desde el 14 de diciembre de 2026 (NEX) `POST /order` deja de incluir `transactionsHashes` porque la liquidación ocurre después de la respuesta. El módulo no depende de esos hashes.

### Modos y cómo queda apagado

| Situación | Resultado |
| --- | --- |
| Sin variables (por defecto) | **dry-run**: calcula, registra el intento y **no publica**. |
| `LIVE_EXECUTION` distinto de `1` (`true`, `yes`, `0`, vacío…) con credenciales | **dry-run**: además **firma localmente** las dos órdenes si hay clave; la firma se descarta y no sale del proceso. |
| `LIVE_EXECUTION=1` y falta cualquier credencial (o la clave tiene formato inválido) | **bloqueado**: no firma ni publica. |
| `LIVE_EXECUTION=1` y las cuatro credenciales presentes | **live**: firma y publica las dos patas en un `POST /orders`. |
| `EXEC_KILL_SWITCH=1` o kill switch activo en la base | **bloqueado**. |
| `EXECUTOR_DISABLED=1` | El ejecutor no evalúa nada. |

Un redeploy **no** publica órdenes por sí solo: solo `LIVE_EXECUTION=1` (exactamente `1`) junto con las credenciales lo permite, y se controla **solo** desde variables de entorno del servidor. La UI no tiene ningún botón para activarlo.

### Variables de entorno (solo nombres; los valores van en Railway, nunca en el repo)

| Variable | Uso | Por defecto |
| --- | --- | --- |
| `LIVE_EXECUTION` | `1` habilita la publicación real. Cualquier otro valor = dry-run. | sin definir (dry-run) |
| `POLY_PRIVATE_KEY` | Clave privada de la **wallet de prueba** (firma EIP-712). Secreta. | — |
| `POLY_API_KEY` | API key de la CLOB. Secreta. | — |
| `POLY_API_SECRET` | Secret de la CLOB (base64). Secreta. | — |
| `POLY_API_PASSPHRASE` | Passphrase de la CLOB. Secreta. | — |
| `POLY_SIGNATURE_TYPE` | 0 EOA, 1 Proxy, 2 Safe. | 0 |
| `POLY_FUNDER_ADDRESS` | Dirección (pública) de la Proxy/Safe que tiene los fondos. Obligatoria con tipo 1 o 2. | — |
| `EXEC_THRESHOLD` | Umbral: se actúa con suma de asks **<** este valor (0–1]. | 0.96 |
| `EXEC_MAX_STAKE_USD` | Tope de stake total por operación (las dos patas). Máximo aceptado 1000; un valor inválido vuelve al defecto. | 5 |
| `EXEC_MAX_LOSS_USD` | Pérdida acumulada máxima (peor caso) antes del kill switch. | 10 |
| `EXEC_KILL_SWITCH` | `1` bloquea todo. | — |
| `EXECUTOR_DISABLED` | `1` apaga el ejecutor. | — |

Las credenciales se leen **solo** de `process.env` en el momento de firmar o enviar. No se guardan en la base, no salen en `/api/executor` (solo `true`/`false` por variable), ni en logs (el log de arranque solo nombra las que faltan). Los mensajes de error se redactan antes de guardarse.

Para probar en real con saldo mínimo: wallet de prueba **dedicada** con poco pUSD/USDC en Polygon, sus API keys, `EXEC_MAX_STAKE_USD` y `EXEC_MAX_LOSS_USD` bajos y, al final, `LIVE_EXECUTION=1`. No encontré en la documentación una CLOB de testnet: `clob.polymarket.com` opera sobre Polygon mainnet (chain 137), así que "modo de prueba" significa wallet dedicada con saldo mínimo y topes bajos.

### Frenos

- **Tope de stake por operación** (`EXEC_MAX_STAKE_USD`): el total de las dos patas nunca lo supera; además lo limita la liquidez del mejor ask.
- **Kill switch por pérdida máxima** (`EXEC_MAX_LOSS_USD`): la pérdida acumulada es la suma de `loss_usd` (peor caso: stake de la pata que quedó sola, o los dos stakes si el resultado es desconocido). Se bloquea un intento si la pérdida acumulada más el peor caso de esa operación superaría el máximo, y se **activa** el kill switch si la acumulada llega al máximo.
- **Kill switch por exposición**: una pata parcial, un resultado desconocido o un envío interrumpido por un reinicio (`in_flight = 1` al arrancar) lo activan.
- Un solo intento por apertura de hueco y por mercado (se rearma cuando la suma vuelve a ser ≥ umbral), y nunca dos lecturas procesándose a la vez.
- Se bloquea también si la ganancia neta estimada (comisión 0.02 · p · (1 − p) por pata, como la simulación) no es positiva, si faltan datos del libro o si el precio no cae en el tick.

Rearme del kill switch, **solo** por consola en el servicio (no hay endpoint HTTP). Los scripts usan la misma base que el servidor (Turso si `TURSO_URL` está definida; si la base queda en memoria, no hacen nada):

```bash
npm run executor:status                                   # muestra kill switch, pérdida acumulada y exposiciones
node scripts/executor-reset.mjs --confirm "revisé la cuenta"   # marca exposiciones como revisadas y apaga el kill switch
```

El rearme no borra la pérdida acumulada.

### Registro de cada intento

Tabla `execution_attempts` (misma base: Turso o SQLite local): `created_at`, mercado (`market_id`, `event`, `market`, `yes_token`, `no_token`), `yes_ask`, `no_ask`, `sum`, `threshold`, `max_stake`, `budget`, `tokens`, `stake_yes`, `stake_no`, `fee_est`, `net_profit_est`, `mode` (`dry-run`/`live`), `status` (**`bloqueado`, `dry-run`, `enviado`, `parcial`, `fallido`**), `reason`, `signed`, `yes_order_id`, `no_order_id`, `yes_result`, `no_result`, `loss_usd`, `exposure_open`, `in_flight`, `detected_at`, `calculated_at`, `sent_at`, `finished_at`, `latency_ms`. Sin secretos ni firmas. Tabla `executor_state`: estado del kill switch.

`GET /api/executor` (solo lectura; `POST` responde 405) devuelve `{ config, killSwitch, summary, rows, storage }`. La vista Historial muestra la sección **"Ejecución real (modo de prueba)"** en solo lectura, con un aviso de si la ejecución real está apagada.

## GitHub

1. Descomprime este zip.
2. Sube el contenido de la carpeta `radar98/` al repositorio `radar98` de GitHub (rama `main`).

## Railway

1. Crea un proyecto desde el repositorio de GitHub `radar98`.
2. Deja el start command en `npm start` (también está en `railway.json`).
3. Railway asigna `PORT` solo. El servidor escucha en `0.0.0.0`.
4. Para conservar el historial, crea las variables `TURSO_URL` y `TURSO_AUTH_TOKEN` (ver "Crear la base en Turso y conectarla en Railway"). Sin ellas (y sin volumen) todo queda en memoria y se pierde al reiniciar.
5. Genera el dominio público HTTPS del servicio y ábrelo. El umbral por defecto es 1.00; el navegador escanea cada 30 segundos y el rastreador del servidor cada 2 segundos.

## Desarrollo local

```bash
npm install
npm run build   # regenera dist/
npm start       # http://localhost:5173
npm test        # historial, simulación, ejecutor y almacenamiento (prioridad Turso/archivo/memoria, fallback, token fuera de los logs). Sin red externa.
RADAR98_TEST_DB=libsql-file npm test   # las mismas pruebas sobre @libsql/client en modo file: (mismo cliente que Turso, sin la nube)
RADAR98_TEST_DB=libsql-url RADAR98_TEST_LIBSQL_URL=http://127.0.0.1:8080 RADAR98_TEST_LIBSQL_TOKEN=… npm test   # contra un sqld local (borra sus tablas)
node latencia.mjs data/radar98.sqlite LATENCIA.md   # informe de latencia desde un archivo
node latencia.mjs "" LATENCIA.md                    # desde la base del servidor (Turso si TURSO_URL está definida)
```
