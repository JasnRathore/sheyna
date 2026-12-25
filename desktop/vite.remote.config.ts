import { existsSync, renameSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

const outDir = fileURLToPath(new URL("../dist/remote-web/desktop", import.meta.url));

export default defineConfig({
  base: "/desktop/",
  plugins: [
    react(),
    tailwindcss(),
    {
      name: "rename-remote-entry",
      closeBundle() {
        const from = path.join(outDir, "web.html");
        const to = path.join(outDir, "index.html");
        if (existsSync(from)) renameSync(from, to);
      },
    },
  ],
  resolve: { alias: { "@": fileURLToPath(new URL("./src", import.meta.url)) } },
  build: {
    outDir,
    emptyOutDir: false,
    rollupOptions: { input: fileURLToPath(new URL("./web.html", import.meta.url)) },
  },
  clearScreen: false,
});
