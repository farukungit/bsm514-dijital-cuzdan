import { defineConfig } from 'vitest/config';

// Çalışan sisteme karşı koşar; testler paylaşılan bakiyelere dokunduğu için sıralı yürütülür.
export default defineConfig({
  test: {
    include: ['tests/e2e/**/*.e2e.test.ts'],
    environment: 'node',
    testTimeout: 30_000,
    hookTimeout: 30_000,
    fileParallelism: false,
    sequence: { concurrent: false },
  },
});
