import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
const gammaProxy = {
  "/gamma": {
    target: "https://gamma-api.polymarket.com",
    changeOrigin: true,
    rewrite: (path: string) => path.replace(/^\/gamma/, ""),
  },
};
export default defineConfig({
  plugins: [react()],
  server: { port: 5173, proxy: gammaProxy },
  preview: { port: 5173, proxy: gammaProxy },
});
