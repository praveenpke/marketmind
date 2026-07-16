import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// The API + WebSocket server (packages/server) listens on 5174 by default.
const SERVER = "http://localhost:5174";

export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    proxy: {
      "/api": SERVER,
      "/ws": { target: SERVER.replace("http", "ws"), ws: true },
    },
  },
});
