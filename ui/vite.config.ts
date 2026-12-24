import path from "node:path";
import { fileURLToPath } from "node:url";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig, type Plugin } from "vite";

const uiRoot = path.dirname(fileURLToPath(import.meta.url));

/**
 * Strips legacy .woff and .ttf fallbacks from KaTeX CSS so only modern .woff2 math fonts
 * are bundled (~254 KB instead of ~1.05 MB). WebView2 and Android Chrome 8.0+ natively support woff2.
 */
function katexWoff2OnlyPlugin(): Plugin {
  return {
    name: "catlink-katex-woff2-only",
    enforce: "pre",
    transform(code, id) {
      const cleanId = id.split("?")[0].replace(/\\/g, "/");
      if (!cleanId.includes("katex/dist/katex")) return null;
      if (!cleanId.endsWith(".css")) return null;
      const stripped = code
        .replace(/,\s*url\([^)]+\.woff\)\s*format\(["']woff["']\)/g, "")
        .replace(/,\s*url\([^)]+\.ttf\)\s*format\(["']truetype["']\)/g, "");
      return { code: stripped, map: null };
    },
  };
}

export default defineConfig({
  root: uiRoot,
  base: "./",
  publicDir: path.resolve(uiRoot, "public"),
  clearScreen: false,
  envPrefix: ["VITE_", "TAURI_ENV_"],
  plugins: [katexWoff2OnlyPlugin(), react(), tailwindcss()],
  resolve: {
    alias: {
      "@": path.resolve(uiRoot, "src"),
    },
  },
  server: {
    port: 1422,
    strictPort: true,
    host: "localhost",
  },
  preview: {
    port: 1422,
    strictPort: true,
  },
  build: {
    outDir: path.resolve(uiRoot, "dist"),
    emptyOutDir: true,
    assetsInlineLimit: (filePath) => (filePath.toLowerCase().endsWith(".woff2") ? 0 : 4096),
    target: ["es2022", "chrome105", "safari15"],
    minify: "esbuild",
    cssMinify: true,
    sourcemap: false,
    reportCompressedSize: true,
    chunkSizeWarningLimit: 260,
    rollupOptions: {
      input: {
        index: path.resolve(uiRoot, "index.html"),
        "markdown-reader": path.resolve(uiRoot, "markdown-reader.html"),
      },
      output: {
        manualChunks(id) {
          if (
            id.includes("node_modules/react/") ||
            id.includes("node_modules/react-dom/") ||
            id.includes("node_modules/scheduler/")
          ) {
            return "vendor-react";
          }
          if (id.includes("node_modules/@tauri-apps/")) {
            return "vendor-tauri";
          }
          if (id.includes("node_modules/lucide-react/")) {
            return "vendor-icons";
          }
          if (id.includes("node_modules/@xterm/")) {
            return "vendor-xterm";
          }
          if (id.includes("node_modules/katex/")) {
            return "vendor-katex";
          }
          return undefined;
        },
        entryFileNames: "assets/[name]-[hash].js",
        chunkFileNames: "assets/[name]-[hash].js",
        assetFileNames: "assets/[name]-[hash][extname]",
      },
    },
  },
});
