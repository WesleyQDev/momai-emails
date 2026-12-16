// Typed view of the CommonJS worker modules used by integration-style tests.
// The runtime files are loaded with require() (like the host worker does), so
// these interfaces document only the surface each test touches.

export interface FakeKeychainOptions {
  rejectDecrypt?: (rawCipher: string) => boolean
  failEncrypt?: boolean
}

export interface AccountRecord {
  id: string
  email: string
  active?: boolean
  provider?: string
  password?: string
  name?: string
  avatar?: string | null
  imap?: { host: string; port: number; secure: boolean; user?: string }
  smtp?: { host: string; port: number; secure: boolean; requireTLS?: boolean; user?: string }
  [key: string]: unknown
}

export interface AddAccountInput {
  id?: string
  name?: string
  email: string
  password?: string
  provider?: string
  rememberPassword?: boolean
  allowPrivateHost?: boolean
  imap?: { host?: string; port?: number; secure?: boolean; user?: string; requireTLS?: boolean }
  smtp?: { host?: string; port?: number; secure?: boolean; user?: string; requireTLS?: boolean }
}

export interface AddAccountResult {
  ok: boolean
  error?: string
  persisted?: boolean
  account: AccountRecord
}

export interface NotificationPrefs {
  primaryOnly: boolean
  notificationsEnabled: boolean
  notificationsAudioEnabled: boolean
  unreadWindowHours: number
}

export interface NewEmailEvent {
  accountId: string
  email: { uid: number; subject?: string; from?: { name: string; address: string } }
  totalUnread: number
}

export interface AccountManagerApi {
  accounts: Map<string, AccountRecord>
  accountsLoaded: boolean
  activeAccountId: string | null
  rememberedPasswords: Map<string, string>
  lastSeenUids: Map<string, number>
  unreadCounts: Map<string, number>
  quotaCooldownUntil: Map<string, number>
  networkCooldownUntil: Map<string, number>
  pollInterval: ReturnType<typeof setInterval> | null
  immediateCheckTimer: ReturnType<typeof setTimeout> | null
  startBackgroundPoller(): void
  scheduleImmediateCheck(delayMs: number): void
  checkAllAccountsForNewEmails(): Promise<void>
  primeAccount(accountId: string, account: AccountRecord): Promise<void>
  observeFetchedInboxMessages(accountId: string, messages: unknown[]): Promise<void>
  setOnNewEmail(callback: (event: NewEmailEvent) => void): void
  dispose(): void
  ensureAccountsLoaded(): Promise<boolean>
  isAccountsLoaded(): boolean
  getAccountsLoadError(): string | null
  getAccountForTool(idOrEmail?: string): AccountRecord | null
  getAccount(idOrEmail?: string): AccountRecord | null
  getPublicAccounts(): Array<AccountRecord & { avatar?: string | null }>
  addOrUpdateAccount(input: AddAccountInput): Promise<AddAccountResult>
  removeAccount(accountId: string): Promise<boolean>
  setActiveAccount(accountId: string): Promise<boolean>
  getRememberedPassword(idOrEmail?: string): string | null
  rememberPassword(idOrEmail: string, password: string): Promise<boolean>
  forgetRememberedPassword(idOrEmail: string): Promise<boolean>
  getAvatar(accountId: string, emailHint?: string): Promise<string | null>
  setAvatar(accountId: string, dataUrl: string): Promise<boolean>
  removeAvatar(accountId: string): Promise<boolean>
  getNotificationPrefs(): Promise<NotificationPrefs>
  setNotificationPrefs(prefs: Partial<NotificationPrefs>): Promise<NotificationPrefs>
}

export interface AccountManagerModule {
  AccountManager: new (
    storageDir: string,
    options?: { storage?: unknown; avatarFetcher?: ((email: string) => Promise<string | null>) | null }
  ) => AccountManagerApi
  fetchAccountAvatar: (email: string, fetchImpl?: typeof fetch) => Promise<string | null>
}

export interface EmailClientTestApi {
  testAccountConnection(...args: unknown[]): Promise<unknown>
  getMailboxStatus(...args: unknown[]): Promise<unknown>
  fetchMessages(...args: unknown[]): Promise<unknown>
  fetchFullMessage(...args: unknown[]): Promise<unknown>
  sendEmail(...args: unknown[]): Promise<unknown>
  setMessageReadStatus(...args: unknown[]): Promise<unknown>
  setDiagnosticSink(sink: ((message: string) => void) | null): void
  logDiagnostic?: (message: string) => void
  isPrivateOrLocalHost?: (host: string) => boolean
  prepareOutgoingAttachments(attachments?: unknown): { ok: boolean; error?: string }
}
