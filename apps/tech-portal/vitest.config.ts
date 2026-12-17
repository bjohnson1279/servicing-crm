import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // Include all test files under src/**/*.test.tsx
    include: ['src/**/*.test.{ts,tsx}'],
    globals: true,
    environment: 'jsdom',
    setupFiles: ['./setup.ts'],
    pool: 'forks',
    fileParallelism: false,
    coverage: {
      provider: 'v8',
      include: ['src/**/*.{ts,tsx}'],
      exclude: ['src/**/*.test.{ts,tsx}', 'src/main.tsx', 'src/**/*.d.ts'],
      reporter: ['text-summary', 'json-summary'],
      // Floors at the current level so coverage can only go up. Raise them as tests land.
      thresholds: { lines: 94, branches: 87, functions: 84, statements: 88 },
    },
  },
});
