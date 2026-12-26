import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    server: {
      // Core's import cycles only resolve under Node's own ESM loader.
      deps: { external: [/packages\/core\/dist\//] },
    },
  },
});
