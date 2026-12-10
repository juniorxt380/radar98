# Radar 98

Servidor Node que sirve el frontend ya construido en `dist/` y el proxy `/gamma/markets`.
El proxy reenvía a `https://gamma-api.polymarket.com/markets` con los headers `User-Agent` y `Accept: application/json`.
No hay token ni chat ID de Telegram en este proyecto. Se pegan en Ajustes, en el navegador.

## GitHub

1. Descomprime este zip.
2. Sube el contenido de la carpeta `radar98/` al repositorio `radar98` de GitHub.

## Railway

1. En Railway, crea un proyecto desde el repositorio de GitHub `radar98`.
2. Deja el start command en `npm start` (también está en `railway.json`).
3. Railway asigna `PORT` solo. El servidor escucha en `0.0.0.0`.
4. Genera el dominio público HTTPS del servicio.
5. Abre esa URL. El umbral por defecto es 1.00 y el escaneo se repite cada 30 segundos.
6. En Ajustes, pega el token del bot de Telegram y el chat ID, y activa las alertas.

## Local

1. `npm install`
2. `npm start`
3. Abre http://localhost:5173
