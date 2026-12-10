import http from "node:http";
import https from "node:https";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.dirname(fileURLToPath(import.meta.url));
const dist = path.join(root, "dist");
const port = Number(process.env.PORT || 5173);
const gammaHost = process.env.GAMMA_HOST || "gamma-api.polymarket.com";

const mime = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".map": "application/json",
  ".woff2": "font/woff2",
};

function send(res, status, body, headers = {}) {
  res.writeHead(status, headers);
  res.end(body);
}

function proxyGamma(req, res) {
  const incoming = new URL(req.url || "/", "http://localhost");
  const targetPath = incoming.pathname.replace(/^\/gamma/, "") + incoming.search;
  const upstream = https.request(
    {
      hostname: gammaHost,
      path: targetPath || "/",
      method: "GET",
      headers: {
        "User-Agent": "Mozilla/5.0 (compatible; Radar98/1.0)",
        Accept: "application/json",
      },
    },
    (up) => {
      const chunks = [];
      up.on("data", (c) => chunks.push(c));
      up.on("end", () => {
        const body = Buffer.concat(chunks);
        send(res, up.statusCode || 502, body, {
          "Content-Type": up.headers["content-type"] || "application/json; charset=utf-8",
          "Cache-Control": "no-store",
        });
      });
    },
  );
  upstream.setTimeout(20000, () => upstream.destroy(new Error("upstream timeout")));
  upstream.on("error", (err) => {
    send(res, 502, JSON.stringify({ error: "proxy_failed", detail: String(err.message || err) }), {
      "Content-Type": "application/json; charset=utf-8",
    });
  });
  upstream.end();
}

function safeFile(urlPath) {
  const decoded = decodeURIComponent(urlPath.split("?")[0]);
  const rel = decoded === "/" ? "/index.html" : decoded;
  const file = path.normalize(path.join(dist, rel));
  if (!file.startsWith(dist)) return null;
  return file;
}

const server = http.createServer((req, res) => {
  const url = req.url || "/";
  if (url === "/gamma" || url.startsWith("/gamma/") || url.startsWith("/gamma?")) {
    proxyGamma(req, res);
    return;
  }
  const file = safeFile(url);
  if (!file) {
    send(res, 400, "Bad request");
    return;
  }
  fs.stat(file, (err, st) => {
    const target = !err && st.isFile() ? file : path.join(dist, "index.html");
    fs.readFile(target, (readErr, data) => {
      if (readErr) {
        send(res, 404, "Not found");
        return;
      }
      send(res, 200, data, { "Content-Type": mime[path.extname(target)] || "application/octet-stream" });
    });
  });
});

server.listen(port, "0.0.0.0", () => {
  console.log(`Radar 98 listening on ${port}`);
});
