import path from 'node:path';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: {
    alias: {
      '@nyabase/common': path.resolve(import.meta.dirname, '../common/src/index.ts'),
      '@': path.resolve(import.meta.dirname, './src'),
    },
    extensionAlias: {
      '.js': ['.tsx', '.ts', '.js'],
    },
  },
  test: {
    projects: [
      {
        extends: true,
        test: {
          name: 'node',
          environment: 'node',
          include: ['src/**/*.test.ts'],
          exclude: ['dist/**', 'src/components/layout/**/*.test.tsx'],
        },
      },
      {
        extends: true,
        test: {
          name: 'jsdom',
          environment: 'jsdom',
          include: [
            'src/components/layout/**/*.test.tsx',
            'src/components/refs/**/*.test.tsx',
            'src/components/performance/**/*.test.tsx',
            'src/components/ui/**/*.test.tsx',
            'src/components/container-scripts/**/*.test.tsx',
            'src/components/inspection/**/*.test.tsx',
          ],
          exclude: ['dist/**'],
        },
      },
    ],
  },
});
