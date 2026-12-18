import { fileURLToPath } from 'node:url'

const here = relative => fileURLToPath(new URL(relative, import.meta.url))

// Use the workspace's existing Vite installation, without loading mobile or Next runtime settings.
const config = {
  base: './',
  envDir: false,
  publicDir: false,
  esbuild: { jsx: 'automatic' },
  css: { postcss: here('../') },
  resolve: {
    alias: {
      '@/lib/artifact-preview': here('./offline.ts'),
      '@/lib/api': here('./offline.ts'),
      '@/lib/highlighter': here('./offline.ts'),
      '@': here('../src').replace(/\/$/, ''),
    },
  },
  build: {
    outDir: here('../out/demo'),
    emptyOutDir: true,
    modulePreload: false,
    // Keep the React runtime cacheable across changes to shared UI components.
    rollupOptions: { output: { manualChunks: { react: ['react', 'react-dom/client'] } } },
  },
  plugins: [{
    name: 'demo-browser-boundary',
    enforce: 'pre',
    transform(source, id) {
      // This entire entry is client-side, so the React Server Components directive is redundant.
      const directive = /^(?:["']use strict["'];?\s*)?["']use client["']/
      if (/\.m?[jt]sx?$/.test(id) && directive.test(source)) {
        return { code: source.replace(directive, line => line.replace(/["']use client["']/, '            ')), map: null }
      }
    },
    load(id) {
      if (/\/(src\/(?:db|server)\/|src\/lib\/api\.ts|node_modules\/(?:better-sqlite3|@anthropic-ai|@openai|openai)\/)/.test(id)) {
        this.error('Demo imported a server-only module: ' + id)
      }
    },
  }],
}

export default config
