// IPC storage bridge for the MomAI E-mails persistent worker.
//
// Accounts and notification preferences go through host-owned SQLite over IPC
// (isolated per dev mode) instead of JSON files inside the extension folder.
// Legacy files stay as a one-time import source and as the fallback for unit
// tests without an IPC channel.

interface CodedError extends Error {
  code: string
}

function codedError(code: string, message: string): CodedError {
  const err = new Error(message) as CodedError
  err.code = code
  return err
}

interface StorageResponseMessage {
  type?: string
  requestId?: string
  result?: {
    ok?: boolean
    errorCode?: string
    error?: string
    value?: unknown
  }
}

type StorageMethod = (...args: unknown[]) => Promise<unknown>

interface IpcEmailsStorageOptions {
  send: (message: Record<string, unknown>) => void
  onResponse: (handler: (msg: unknown) => void) => void
  storageDir: string
  timeoutMs?: number
}

interface PendingEntry {
  resolve: (value: unknown) => void
  reject: (reason?: unknown) => void
  timer: ReturnType<typeof setTimeout>
}

function createIpcEmailsStorage({
  send,
  onResponse,
  storageDir,
  timeoutMs = 30000
}: IpcEmailsStorageOptions) {
  let seq = 0
  const pending = new Map<string, PendingEntry>()

  onResponse((msg) => {
    if (!msg || typeof msg !== 'object') return
    const response = msg as StorageResponseMessage
    if (response.type !== 'storage-response' || !response.requestId) return
    const entry = pending.get(response.requestId)
    if (!entry) return
    pending.delete(response.requestId)
    clearTimeout(entry.timer)
    const result = response.result || {}
    if (result.ok === false) {
      entry.reject(codedError(result.errorCode || 'storage_error', result.error || 'storage request failed'))
      return
    }
    entry.resolve(result.value)
  })

  function call(method: string, args: unknown[]): Promise<unknown> {
    return new Promise((resolve, reject) => {
      const requestId = 'emails-' + Date.now() + '.' + seq++
      const timer = setTimeout(() => {
        pending.delete(requestId)
        reject(new Error('storage IPC timeout: ' + method))
      }, timeoutMs)
      if (typeof timer.unref === 'function') timer.unref()
      pending.set(requestId, { resolve, reject, timer })
      try {
        send({ type: 'storage-request', requestId, method, args, extensionId: 'momai-emails' })
      } catch (err) {
        pending.delete(requestId)
        clearTimeout(timer)
        reject(err instanceof Error ? err : new Error(String(err)))
      }
    })
  }

  function area(prefix: string, methods: readonly string[]): Record<string, StorageMethod> {
    return Object.fromEntries(
      methods.map((name) => [name, (...args: unknown[]) => call(prefix + '.' + name, args)])
    ) as Record<string, StorageMethod>
  }

  const storageMethods = area('storage', ['get', 'set', 'getMany', 'setMany', 'delete', 'listKeys', 'migrate'])
  return {
    storage: {
      storageDir,
      get: storageMethods.get,
      set: async (key: string, value: unknown, opts?: unknown): Promise<void> => {
        await call('storage.set', opts === undefined ? [key, value] : [key, value, opts])
      },
      getMany: storageMethods.getMany,
      setMany: storageMethods.setMany,
      delete: async (key: string, opts?: unknown): Promise<void> => {
        await call('storage.delete', opts === undefined ? [key] : [key, opts])
      },
      listKeys: storageMethods.listKeys,
      migrate: storageMethods.migrate
    },
    collections: area('collections', ['insert', 'list', 'count', 'search', 'remove', 'clear', 'upsert', 'upsertMany']),
    sessionFiles: area('sessionFiles', ['write', 'read', 'list', 'remove'])
  }
}

module.exports = {
  createIpcEmailsStorage
}
