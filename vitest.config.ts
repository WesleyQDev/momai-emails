import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vitest/config'

export default defineConfig({
  resolve: {
    dedupe: ['react', 'react-dom'],
    alias: {
      react: fileURLToPath(new URL('./node_modules/react', import.meta.url)),
      'react-dom': fileURLToPath(new URL('./node_modules/react-dom', import.meta.url)),
      // Host virtual module: resolve to a typed fallback in tests so the
      // jsdom environment can transform modules that import it and tests can
      // still override it with vi.mock('momai:sdk', ...).
      'momai:sdk': fileURLToPath(new URL('./tests/helpers/momai-sdk-stub.ts', import.meta.url))
    }
  },
  test: {
    // Every test starts with a clean call history and without leaked spies.
    clearMocks: true,
    restoreMocks: true
  }
})
