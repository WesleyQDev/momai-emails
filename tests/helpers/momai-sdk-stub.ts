// Fallback module for the host-provided `momai:sdk` specifier in Vitest.
// Individual tests still override it with vi.mock('momai:sdk', ...); this
// stub only guarantees the specifier resolves under the jsdom environment,
// where Vite's import analysis otherwise tries to resolve the virtual module.

const unexpected = (method: string) => async () => {
  throw new Error(`momai:sdk stub: unexpected api.${method} call`)
}

const sdk = {
  api: {
    get: unexpected('get'),
    post: unexpected('post'),
    put: unexpected('put'),
    delete: unexpected('delete')
  },
  registry: {
    registerRenderer: () => {}
  },
  notifications: {
    send: async () => {}
  },
  badge: {
    set: () => {},
    clear: () => {}
  },
  clipboard: {
    read: async () => ({ ok: false }),
    writeImage: async () => ({ ok: false })
  },
  i18n: {
    getLocale: () => 'pt-BR',
    onLocaleChange: () => () => {}
  },
  ui: {
    overlayRoot: () => null
  },
  share: {
    open: async () => ({ ok: false }),
    close: () => {},
    getProviders: () => []
  }
}

export default sdk
