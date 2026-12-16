// src/services/archive-origins.ts
// Remembers where archived messages came from so restore returns them to origin.

import { defaultStore, removeStoreKeysWithPrefix, type KeyValueStore } from './storage'

const ARCHIVE_ORIGINS_PREFIX = 'momai_emails_v1_archive_origins_'

function originsKey(accountId: string): string {
  return `${ARCHIVE_ORIGINS_PREFIX}${accountId}`
}

function readOrigins(store: KeyValueStore, accountId: string): Record<string, string> {
  try {
    const raw = store.getItem(originsKey(accountId))
    if (!raw) return {}
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === 'object' ? parsed : {}
  } catch {
    return {}
  }
}

function writeOrigins(store: KeyValueStore, accountId: string, origins: Record<string, string>): void {
  try {
    const entries = Object.entries(origins).slice(-200)
    const raw = JSON.stringify(Object.fromEntries(entries))
    store.setItem(originsKey(accountId), raw)
  } catch {}
}

/**
 * Test helper: removes only archive-origin entries, preserving every other
 * key in storage (never calls a global clear).
 */
export function clearAllArchiveOriginsForTests(store: KeyValueStore = defaultStore()): void {
  removeStoreKeysWithPrefix(store, ARCHIVE_ORIGINS_PREFIX)
}

export function archiveMessageKey(messageId?: string | null, fallbackId?: string | null): string | null {
  const key = (messageId || fallbackId || '').trim()
  return key ? key : null
}

export function setArchiveOrigin(
  accountId: string,
  messageKey: string,
  originFolder: string,
  store: KeyValueStore = defaultStore()
): void {
  if (!accountId || !messageKey || !originFolder) return
  const origins = readOrigins(store, accountId)
  origins[messageKey] = originFolder
  writeOrigins(store, accountId, origins)
}

export function getArchiveOrigin(
  accountId: string,
  messageKey: string,
  store: KeyValueStore = defaultStore()
): string | null {
  if (!accountId || !messageKey) return null
  return readOrigins(store, accountId)[messageKey] ?? null
}

export function clearArchiveOrigin(
  accountId: string,
  messageKey: string,
  store: KeyValueStore = defaultStore()
): void {
  if (!accountId || !messageKey) return
  const origins = readOrigins(store, accountId)
  if (!(messageKey in origins)) return
  delete origins[messageKey]
  writeOrigins(store, accountId, origins)
}
