import { defineConfig } from 'tsup';

export default defineConfig({
  entry: ['src/index.ts'],
  format: ['esm'],
  bundle: true,
  dts: false,
  splitting: false,
  sourcemap: true,
  clean: true,
  minify: false,
  target: 'node22',
  outDir: 'dist',
  platform: 'node',
  outExtension: () => ({
    js: '.mjs',
  }),
  // Dependências ficam em node_modules (Baileys traz WASM e binários opcionais como o sharp).
  skipNodeModulesBundle: true,
});
