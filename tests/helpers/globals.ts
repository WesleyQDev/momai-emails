import type { MomAISDK } from 'momai:sdk'

type GlobalWithSdk = typeof globalThis & { MomAISDK?: MomAISDK }

export function getGlobalSdk(): MomAISDK | undefined {
  return (globalThis as GlobalWithSdk).MomAISDK
}

export function setGlobalSdk(sdk: Partial<MomAISDK> | undefined): void {
  Object.defineProperty(globalThis, 'MomAISDK', {
    value: sdk,
    configurable: true,
    writable: true
  })
}

export function setGlobalLocale(locale: string): void {
  setGlobalSdk({ i18n: { getLocale: () => locale, onLocaleChange: () => () => {} } })
}
