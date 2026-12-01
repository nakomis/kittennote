import { fileURLToPath } from 'node:url';
import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig, type Plugin } from 'vite';

/**
 * Self-contained bundle of the editor for the Apple apps' WKWebView.
 * Relative asset paths (base './'), no auth, no API calls. Output: web/dist-editor/.
 */
/**
 * WKWebView refuses `<script type="module">` (and `crossorigin` fetches) from file:// URLs, so emit
 * a classic deferred script instead. The bundle is a single IIFE, so nothing else is needed.
 */
const classicScript: Plugin = {
  name: 'kittennote-classic-script',
  transformIndexHtml: {
    order: 'post',
    handler: (html) =>
      html
        .replace(/<script type="module" crossorigin/g, '<script defer')
        .replace(/ crossorigin/g, ''),
  },
};

export default defineConfig({
  base: './',
  publicDir: false,
  plugins: [react(), tailwindcss(), classicScript],
  resolve: {
    alias: { '@': fileURLToPath(new URL('./src', import.meta.url)) },
  },
  build: {
    outDir: 'dist-editor',
    emptyOutDir: true,
    assetsInlineLimit: 100_000_000,
    cssCodeSplit: false,
    rollupOptions: {
      input: fileURLToPath(new URL('./editor-embed.html', import.meta.url)),
      output: { format: 'iife', inlineDynamicImports: true },
    },
  },
});
