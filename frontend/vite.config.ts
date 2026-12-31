import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

// base 用相对路径：构建期不写死部署前缀，同一份产物挂哪都能跑。
export default defineConfig({
  base: "./",
  plugins: [react(), tailwindcss()],
  server: {
    host: "127.0.0.1",
    port: 5173,
    proxy: {
      // 后端调试通道会校验 Host 必须是回环、Origin 必须同源（防 DNS rebinding / CSRF）。
      // vite 代理默认不改 Host（changeOrigin: false），浏览器带过来的 localhost:5173
      // 原样传给后端，两者都通过；改成 true 会把 Host 写成 127.0.0.1:8787 而被 403。
      "/api": "http://127.0.0.1:8787",
      "/ws": { target: "ws://127.0.0.1:8787", ws: true },
    },
  },
  build: {
    outDir: "dist",
    emptyOutDir: true,
  },
});
