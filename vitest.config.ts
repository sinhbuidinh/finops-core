import { defineConfig } from 'vitest/config';

export default defineConfig(({ mode }) => ({
  // Resolves the path aliases declared in tsconfig.json, including the ones
  // added by `nest g library`. Requires Vite 8, which ships this option.
  resolve: { tsconfigPaths: true },
  test: {
    globals: true,
    root: './',
    include:
      mode === 'coverage'
        ? ['**/*.spec.ts', 'test/**/*.e2e-spec.ts']
        : ['**/*.spec.ts'],
    // PostgreSQL integration suites apply migrations to the same test database.
    fileParallelism: false,
    coverage: {
      include: process.env.COVERAGE_FILES
        ? (JSON.parse(process.env.COVERAGE_FILES) as string[])
        : undefined,
      exclude: ['**/*.spec.ts', '**/*.e2e-spec.ts'],
      ...(process.env.COVERAGE_FILES
        ? {
            thresholds: {
              perFile: true,
              lines: 80,
              branches: 70,
              functions: 80,
            },
          }
        : {}),
    },
  },
}));
