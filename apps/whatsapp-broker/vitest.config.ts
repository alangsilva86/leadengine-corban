import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['test/**/*.test.ts'],
    // Nenhum teste abre conexão real com o WhatsApp: o Baileys é sempre substituído por fakes.
    restoreMocks: true,
    testTimeout: 10_000,
  },
});
