// Test helper: emulates the Electron OS keychain IPC used by
// secure-storage-bridge.ts. Restore the returned function in afterEach.

interface FakeKeychainOptions {
  rejectDecrypt?: (rawCipher: string) => boolean
  failEncrypt?: boolean
}

function installFakeKeychain(options: FakeKeychainOptions = {}): () => void {
  const hadVitest = Object.prototype.hasOwnProperty.call(process.env, 'VITEST')
  const previousVitest = process.env.VITEST
  const hadSend = Object.prototype.hasOwnProperty.call(process as any, 'send')
  const originalSend = (process as any).send
  const hadFetch = Object.prototype.hasOwnProperty.call(globalThis, 'fetch')
  const originalFetch = (globalThis as any).fetch

  // Vitest installs its own process 'message' listener that expects serialized
  // IPC buffers, so call only the bridge listener directly instead of emitting.
  const deliver = (msg: any) => {
    for (const listener of process.listeners('message')) {
      const source = String(listener)
      if (!source.includes('secure-storage:')) continue
      try {
        ;(listener as any)(msg)
      } catch {}
    }
  }

  const respond = (msg: any) => {
    if (msg.type === 'secure-storage:encrypt') {
      if (options.failEncrypt) {
        deliver({
          type: 'secure-storage:encrypt-result',
          requestId: msg.requestId,
          ack: { ok: false }
        })
        return
      }
      const encrypted = Buffer.from(String(msg.payload?.plain ?? ''), 'utf8').toString('base64')
      deliver({
        type: 'secure-storage:encrypt-result',
        requestId: msg.requestId,
        ack: { ok: true, encrypted }
      })
      return
    }
    if (msg.type === 'secure-storage:decrypt') {
      const raw = String(msg.payload?.encryptedBase64 ?? '')
      if (options.rejectDecrypt?.(raw)) {
        deliver({
          type: 'secure-storage:decrypt-result',
          requestId: msg.requestId,
          ack: { ok: false }
        })
        return
      }
      let plain = ''
      try {
        plain = Buffer.from(raw, 'base64').toString('utf8')
      } catch {
        plain = ''
      }
      deliver({
        type: 'secure-storage:decrypt-result',
        requestId: msg.requestId,
        ack: { ok: true, plain }
      })
    }
  }

  const fakeSend = (msg: any) => {
    if (
      msg &&
      typeof msg === 'object' &&
      (msg.type === 'secure-storage:encrypt' || msg.type === 'secure-storage:decrypt')
    ) {
      queueMicrotask(() => respond(msg))
      return true
    }
    if (typeof originalSend === 'function') return originalSend.call(process, msg)
    return true
  }

  process.env.VITEST = ''
  ;(process as any).send = fakeSend
  // Keep avatar lookups offline while VITEST is temporarily cleared.
  ;(globalThis as any).fetch = async () => ({
    ok: false,
    status: 404,
    headers: { get: () => 'text/plain' }
  })

  return () => {
    if (hadVitest) process.env.VITEST = previousVitest
    else delete process.env.VITEST
    if (hadSend) (process as any).send = originalSend
    else delete (process as any).send
    if (hadFetch) (globalThis as any).fetch = originalFetch
    else delete (globalThis as any).fetch
  }
}

function encryptLegacyForTest(plain: string): string {
  const crypto = require('node:crypto')
  const seed = process.env.COMPUTERNAME || process.env.HOSTNAME || process.env.USERNAME || 'momai-default-key-seed'
  const key = crypto.createHash('sha256').update(`momai-emails-salt-${seed}`).digest()
  const iv = crypto.randomBytes(12)
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv)
  const data = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()])
  const tag = cipher.getAuthTag()
  return `aes:${Buffer.concat([iv, tag, data]).toString('base64')}`
}

module.exports = { installFakeKeychain, encryptLegacyForTest }
