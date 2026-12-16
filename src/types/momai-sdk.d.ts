// src/types/momai-sdk.d.ts
// Types for the public host SDK surface consumed by the extension UI.
// Keep this declaration in sync with `packages/momai-sdk` in the host.

declare module 'momai:sdk' {
  export interface SDKResponse<T = unknown> {
    ok: boolean
    data?: T
    error?: string
    errorCode?: string
  }

  export interface ApiModule {
    get<T = unknown>(path: string, options?: Record<string, unknown>): Promise<SDKResponse<T>>
    post<T = unknown>(path: string, body?: unknown, options?: Record<string, unknown>): Promise<SDKResponse<T>>
    put<T = unknown>(path: string, body?: unknown, options?: Record<string, unknown>): Promise<SDKResponse<T>>
    delete<T = unknown>(path: string, options?: Record<string, unknown>): Promise<SDKResponse<T>>
  }

  export interface ClipboardReadResult {
    ok: boolean
    type?: 'image' | 'text'
    dataUrl?: string
    text?: string
    error?: string
  }

  export interface I18nModule {
    getLocale(): string
    onLocaleChange(callback: (locale: string) => void): () => void
  }

  export interface MediaModule {
    url(extensionId: string, relativePath: string): string
    proxyUrl(remoteUrl: string): string
  }

  export interface ShowContextMenuOptions {
    x: number
    y: number
    items?: ContextMenuOption[]
    selectedText?: string
    anchorHref?: string
    anchorText?: string
    imgSrc?: string
    copyableText?: string
    onSelectAll?: () => void
  }

  export interface UiModule {
    overlayRoot?: () => HTMLElement | null
    showContextMenu?: (options: ShowContextMenuOptions) => void
  }

  export interface ShareFileAttachment {
    name?: string
    path?: string
    dataUrl?: string
    mimeType?: string
    size?: number
  }

  export interface SharePayload {
    title?: string
    text?: string
    url?: string
    files?: ShareFileAttachment[]
  }

  export interface ShareOpenResult {
    ok: boolean
    cancelled?: boolean
    selectedProvider?: string
    error?: string
  }

  export interface ShareProvider {
    id: string
    name: string
    icon?: string
    iconBg?: string
    description?: string
    extensionId?: string
  }

  export interface ShareModule {
    open(payload: SharePayload): Promise<ShareOpenResult>
    close(): void
    getProviders(): ShareProvider[]
    subscribeProviders?(listener: () => void): () => void
    registerProvider?(provider: ShareProvider): () => void
    unregisterProvider?(id: string): void
  }

  export interface ContextMenuOption {
    id?: string
    label?: string
    shortcut?: string
    icon?:
      | import('react').ComponentType<{ className?: string }>
      | import('react').ReactNode
    onClick?: () => void
    danger?: boolean
    disabled?: boolean
    divider?: boolean
    children?: ContextMenuOption[]
  }

  export interface ContextMenuProps {
    x: number
    y: number
    items: ContextMenuOption[]
    onClose: () => void
    className?: string
    minWidth?: number
    selectedText?: string
    disableAutoAugment?: boolean
  }

  export interface AutocompleteItem {
    id?: string
    text: string
    count?: number
    lastUsed?: number
  }

  export interface AutocompleteHistoryEntry {
    text: string
    count?: number
    lastUsed?: number
  }

  export interface UseAutocompleteOptions {
    namespace: string
    maxEntries?: number
    minChars?: number
    fetchSuggestions?: (
      query: string
    ) => Promise<Array<AutocompleteItem | string>> | Array<AutocompleteItem | string>
    ranking?:
      | 'frequency-recency'
      | 'recency'
      | 'frequency'
      | 'alphabetical'
      | ((a: AutocompleteItem, b: AutocompleteItem) => number)
  }

  export interface UseAutocompleteReturn {
    suggestion: string
    fullSuggestion: string
    suggestions: AutocompleteItem[]
    activeItem: AutocompleteItem | null
    getSuggestion: (input: string) => string
    acceptSuggestion: (currentText: string) => string
    clearSuggestion: () => void
    recordEntry: (text: string, metadata?: Record<string, unknown>) => void
    removeEntry: (text: string) => void
    clearHistory: () => void
    getHistory: () => string[]
  }

  export type AutocompleteInputProps = import('react').InputHTMLAttributes<HTMLInputElement> & {
    autocompleteOptions: UseAutocompleteOptions
    containerClassName?: string
    ghostClassName?: string
    enableHistoryNav?: boolean
    recordOnEnter?: boolean
    onSuggestionAccept?: (acceptedText: string) => void
  }

  export type AutocompleteTextareaProps = import('react').TextareaHTMLAttributes<HTMLTextAreaElement> & {
    autocompleteOptions: UseAutocompleteOptions
    containerClassName?: string
    ghostClassName?: string
    enableHistoryNav?: boolean
    recordOnEnter?: boolean
    onSuggestionAccept?: (acceptedText: string) => void
  }

  export interface ScopedHistoryStoreInstance {
    load(): AutocompleteHistoryEntry[]
    save(textOrItem: string | { text: string }): void
    saveAll?(entries: AutocompleteHistoryEntry[]): void
  }

  export interface ScopedHistoryStoreConstructor {
    new (namespace: string, maxEntries?: number): ScopedHistoryStoreInstance
  }

  export interface MomAISDK {
    api: ApiModule
    registry: {
      registerRenderer: (
        type: string,
        component: import('react').ComponentType<{ isActive?: boolean }>
      ) => void
    }
    notifications: {
      send: (opts: { title: string; body?: string; action?: string }) => Promise<void>
    }
    badge: {
      set: (
        countOrOpts: boolean | number | string | { count?: number | string | null; extensionId?: string } | null,
        extId?: string
      ) => void
      clear: (extId?: string) => void
    }
    clipboard: {
      read: () => Promise<ClipboardReadResult>
      writeImage: (dataUrl: string) => Promise<{ ok: boolean; error?: string }>
    }
    i18n: I18nModule
    media?: MediaModule
    ui?: UiModule
    share: ShareModule
    ContextMenu?: (props: ContextMenuProps) => import('react').ReactElement | null
    AutocompleteInput?: import('react').ComponentType<AutocompleteInputProps>
    AutocompleteTextarea?: import('react').ComponentType<AutocompleteTextareaProps>
    ScopedHistoryStore?: ScopedHistoryStoreConstructor
  }

  const sdk: MomAISDK
  export default sdk

  export const ContextMenu: (props: ContextMenuProps) => import('react').ReactElement | null
  export function useExtensionVisibility(propIsActive?: boolean, extensionId?: string): boolean
  export function useWarmup(onWarmup: () => Promise<void> | void, deps?: unknown[]): void
  export function useCachedState<T>(
    key: string,
    initialValue: T | (() => T)
  ): [T, (value: T | ((prev: T) => T)) => void]
  export function useShare(): {
    open: (payload: SharePayload) => Promise<ShareOpenResult>
    close: () => void
    providers: ShareProvider[]
  }
  export function useAutocomplete(options: UseAutocompleteOptions): UseAutocompleteReturn
  export const AutocompleteInput: import('react').ComponentType<AutocompleteInputProps>
  export const AutocompleteTextarea: import('react').ComponentType<AutocompleteTextareaProps>
  export const ScopedHistoryStore: ScopedHistoryStoreConstructor
}

interface Window {
  React?: typeof import('react')
  ReactDOM?: typeof import('react-dom')
  JSXRuntime?: typeof import('react/jsx-runtime')
  MomAISDK?: import('momai:sdk').MomAISDK
  api?: {
    getApiBaseUrl?: () => string
    getSessionToken?: () => string
    executeExtensionCommand?: (...args: unknown[]) => Promise<unknown>
    writeTextToClipboard?: (text: string) => void
  }
  __MOMAI_LOCALE__?: string
  __MOMAI_T__?: (
    key: string,
    fallbackOrVars?: unknown,
    vars?: Record<string, string | number>
  ) => string
}

declare var MomAISDK: import('momai:sdk').MomAISDK | undefined
