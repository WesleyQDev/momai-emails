import { describe, expect, it } from 'vitest'
import { PROVIDERS, detectProviderFromEmail, type ProviderId } from '../src/services/providers'
interface WorkerProvidersModule {
  PROVIDERS: Record<string, unknown>
  detectProviderFromEmail: (email: string) => string
}
const workerModule = require('../providers-data.ts') as WorkerProvidersModule & {
  default?: WorkerProvidersModule
}

// providers-data.ts is the CommonJS worker copy of the UI presets; depending
// on interop it arrives as the module itself or under `default`.
const worker: WorkerProvidersModule = workerModule.PROVIDERS
  ? workerModule
  : workerModule.default ?? workerModule

const PROVIDER_IDS: ProviderId[] = ['gmail', 'outlook', 'hotmail', 'yahoo', 'custom']

describe('provider presets parity (UI vs worker)', () => {
  it('declares the same provider ids on both sides', () => {
    expect(Object.keys(worker.PROVIDERS).sort()).toEqual([...PROVIDER_IDS].sort())
    expect(Object.keys(PROVIDERS).sort()).toEqual([...PROVIDER_IDS].sort())
  })

  it.each(PROVIDER_IDS)('keeps the %s preset identical to the worker copy', (id) => {
    expect(PROVIDERS[id]).toEqual(worker.PROVIDERS[id])
  })

  it('detects the same provider from an email domain on both sides', () => {
    const cases: Array<[string, ProviderId]> = [
      ['user@gmail.com', 'gmail'],
      ['user@googlemail.com', 'gmail'],
      ['user@outlook.com', 'outlook'],
      ['user@live.com', 'outlook'],
      ['user@msn.com', 'outlook'],
      ['user@hotmail.com', 'hotmail'],
      ['user@yahoo.com', 'yahoo'],
      ['user@yahoo.com.br', 'yahoo'],
      ['user@ymail.com', 'yahoo'],
      ['user@fakegmail.com', 'custom'],
      ['user@notgmail.com.bad', 'custom'],
      ['user@hotmail.com.evil.test', 'custom'],
      ['user@sub.yahoo.com', 'custom'],
      ['user@EXAMPLE.org', 'custom'],
      ['USER@GMAIL.COM', 'gmail'],
      ['not-an-email', 'custom'],
      ['', 'custom']
    ]
    for (const [email, expected] of cases) {
      expect(detectProviderFromEmail(email), email).toBe(expected)
      expect(worker.detectProviderFromEmail(email), email).toBe(expected)
    }
  })
})
