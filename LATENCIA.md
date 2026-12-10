# Latencia de los huecos de Radar 98

Generado: 2026-12-10T00:51:56.441-05:00 (hora de Bogotá, UTC-5) · fuente: base SQLite local de observación (no la de producción)

Un hueco es una lectura con suma de mejores asks de la CLOB (SÍ + NO) **menor que 1.00**. Se cierra con la primera lectura con suma **≥ 1.00**.

## Conclusión

**Estado: `pending`.** Pendiente: aún no hay huecos reales cerrados (suma de asks < 1.00 que haya vuelto a ≥ 1.00). No se puede concluir nada sobre su duración.

Criterio: consistente = al menos 5 huecos cerrados, mediana < 30 s y ≥ 80 % de los cerrados < 30 s.

## Resumen

- Huecos registrados: 0 (cerrados 0, abiertos 0)
- Tiempo mediano de reacción disponible (mediana de duraciones de huecos cerrados; los abiertos no entran): sin datos
- Duración promedio de huecos cerrados: sin datos

## Primer hueco real

Aún no se capturó un hueco real.

## Huecos por día (America/Bogota)

Sin huecos todavía.

## Observación en vivo

Del 2026-12-10 00:39:08.412 al 00:51:06.834 (hora de Bogotá, UTC-5) se hicieron 360 lecturas de la CLOB cada 2000 ms (intervalo real 2000–2003 ms, sin errores). En cada lectura se cotizaron 72 mercados con asks reales. La respuesta de la CLOB tardó en promedio 256 ms (máximo 881 ms). La suma mínima de asks fue 1.001 en las 360 lecturas: **no apareció ningún hueco real** (suma < 1.00). Hay que volver a generar este informe con la base de producción (`node latencia.mjs /data/radar98.sqlite LATENCIA.md`) cuando el historial capture huecos.

## Resolución y limitaciones

- El servidor lee los libros de la CLOB cada `TRACK_INTERVAL_MS` = 2000 ms (sin la caché de 10 s; la lista de mercados de Gamma se renueva cada 60 s). Nunca hay dos lecturas a la vez: si una tarda más que el intervalo, la siguiente espera.
- La duración medida tiene una incertidumbre de aproximadamente un intervalo de muestreo (~2.0 s): la apertura real ocurrió entre la lectura anterior y la de apertura, y el cierre real entre la última lectura < 1.00 y la de cierre.
- Un hueco que abre y cierra entre dos lecturas no se ve. Si los huecos reales duran menos que el intervalo, el historial los subestima o no los registra.
- Filas registradas con la versión anterior (muestreo de 30 s, caché de 10 s) tienen una incertidumbre de hasta ~40 s; no sirven para medir huecos de menos de 30 s.
- `opened_at` / `closed_at` son el instante de inicio de la lectura; `opened_received_at` / `closed_received_at`, el instante en que llegó la respuesta de la CLOB. Cada lectura dentro de un hueco queda en `gap_samples`.
