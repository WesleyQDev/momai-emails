// src/components/EmailsHeader.tsx
// Top navigation header: provider SVG on the left, clean circular profile avatar on the right with account switcher

import React, { useState, useRef, useEffect, useId } from 'react'
import {
  PlusIcon,
  TrashIcon,
  CameraIcon,
  MagnifyingGlassIcon,
  XMarkIcon,
  Cog6ToothIcon
} from '@heroicons/react/24/outline'
import { GmailIcon, OutlookIcon, YahooIcon, YahooMailWordmark, CustomMailIcon } from './ProviderIcons'
import { detectProviderFromEmail, getLocalizedProviders, type ProviderId } from '../services/providers'
import type { PublicEmailAccount } from '../services/types'
import { useExtensionLocale } from '../services/i18n'
import {
  defaultAvatarStore,
  downscaleImageFileToAvatar,
  isSupportedAvatarDataUrl,
  loadAvatar,
  saveAvatar,
} from '../services/avatar-storage'
import { emailApi } from '../services/api'
import { gmailPaletteColor } from '../services/gmail-palette'
import { ConfirmDialog } from './ConfirmDialog'
import { OVERLAY_PRIORITY, useOverlayLayer } from '../hooks/useOverlayLayer'

interface EmailsHeaderProps {
  accounts: PublicEmailAccount[]
  activeAccountId: string | null
  onSelectAccount: (id: string) => void
  onOpenAddModal: () => void
  onRemoveAccount: (id: string) => void
  searchQuery?: string
  onSearchChange?: (q: string) => void
  onOpenSettings?: () => void
}

export const EmailsHeader: React.FC<EmailsHeaderProps> = ({
  accounts,
  activeAccountId,
  onSelectAccount,
  onOpenAddModal,
  onRemoveAccount,
  searchQuery = '',
  onSearchChange,
  onOpenSettings
}) => {
  const [dropdownOpen, setDropdownOpen] = useState(false)
  // Account removal asks for confirmation in an in-app dialog instead of
  // window.confirm(): the native dialog breaks window focus on Windows,
  // leaving every input/click unresponsive until the window is refocused.
  const [pendingRemoval, setPendingRemoval] = useState<{ id: string; email: string; active: boolean } | null>(null)
  const { locale, t } = useExtensionLocale()
  const dropdownRef = useRef<HTMLDivElement>(null)
  const profileButtonRef = useRef<HTMLButtonElement>(null)
  const fileInputRef = useRef<HTMLInputElement>(null)
  const dropdownId = useId()

  const activeAccount = accounts.find((a) => a.id === activeAccountId) || accounts[0]
  const providerId: ProviderId = activeAccount
    ? (activeAccount.provider as ProviderId) || detectProviderFromEmail(activeAccount.email)
    : 'custom'

  const localizedProviders = getLocalizedProviders(locale)
  const providerConfig = localizedProviders[providerId] ?? localizedProviders.custom

  // Avatars map: stores downscaled custom or original account avatar per account id
  const [avatarMap, setAvatarMap] = useState<Record<string, string>>(() => {
    const map: Record<string, string> = {}
    const store = defaultAvatarStore()
    for (const acc of accounts) {
      const saved =
        loadAvatar(store, acc.id) ||
        (isSupportedAvatarDataUrl(acc.avatar) ? acc.avatar : null)
      if (saved) map[acc.id] = saved
    }
    return map
  })

  // Sync avatar map when accounts change.
  // Local cache paints instantly; host storage is authoritative and survives restarts.
  useEffect(() => {
    const store = defaultAvatarStore()
    const cached: Record<string, string> = {}
    for (const acc of accounts) {
      const saved =
        loadAvatar(store, acc.id) ||
        (isSupportedAvatarDataUrl(acc.avatar) ? acc.avatar : null)
      if (saved) {
        cached[acc.id] = saved
        saveAvatar(store, acc.id, saved)
      }
    }
    setAvatarMap(cached)
    let cancelled = false
    void (async () => {
      const next: Record<string, string> = { ...cached }
      for (const acc of accounts) {
        try {
          const res = await emailApi.getAvatar(acc.id, acc.email)
          const avatar = res.ok ? res.avatar : undefined
          if (cancelled) return
          if (isSupportedAvatarDataUrl(avatar)) {
            next[acc.id] = avatar
            saveAvatar(store, acc.id, avatar)
          } else if (cached[acc.id]) {
            const pushed = await emailApi.setAvatar(acc.id, cached[acc.id])
            if (pushed?.ok) next[acc.id] = cached[acc.id]
          }
        } catch {}
      }
      if (!cancelled) setAvatarMap(next)
    })()
    return () => {
      cancelled = true
    }
  }, [accounts.map((a) => `${a.id}:${a.email || ''}`).join(',')])

  // Escape closes only this popover (and returns focus to the profile button)
  // through the shared overlay stack.
  useOverlayLayer({
    active: dropdownOpen,
    priority: OVERLAY_PRIORITY.dropdown,
    onEscape: () => {
      setDropdownOpen(false)
      return true
    },
    restoreFocus: true,
    restoreFocusRef: profileButtonRef
  })

  // Close dropdown on click outside
  useEffect(() => {
    const handleClickOutside = (e: MouseEvent) => {
      if (dropdownRef.current && !dropdownRef.current.contains(e.target as Node)) {
        setDropdownOpen(false)
      }
    }
    if (dropdownOpen) {
      document.addEventListener('mousedown', handleClickOutside)
    }
    return () => {
      document.removeEventListener('mousedown', handleClickOutside)
    }
  }, [dropdownOpen])

  // Handle avatar upload for any account: persist in host storage first,
  // mirror to the local cache only after the worker confirms the save.
  const uploadTargetRef = useRef<string | null>(null)
  const handleAvatarChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0]
    const targetId = uploadTargetRef.current || activeAccount?.id
    // Reset file input so same file can be re-selected
    e.target.value = ''
    if (!file || !targetId) return
    try {
      const thumbnail = await downscaleImageFileToAvatar(file)
      const res = await emailApi.setAvatar(targetId, thumbnail)
      if (!res?.ok) return
      saveAvatar(defaultAvatarStore(), targetId, thumbnail)
      setAvatarMap((prev) => ({ ...prev, [targetId]: thumbnail }))
    } catch {
      // Keep the previous avatar when the upload cannot be persisted.
    }
  }

  const renderProviderIcon = (sizeClass = 'w-6 h-6') => {
    switch (providerId) {
      case 'gmail':
        return <GmailIcon className={sizeClass} />
      case 'outlook':
      case 'hotmail':
        return <OutlookIcon className={sizeClass} />
      case 'yahoo':
        return <YahooIcon className={sizeClass} />
      default:
        return <CustomMailIcon className={sizeClass} />
    }
  }

  const activeInitial = activeAccount?.email ? activeAccount.email.charAt(0).toUpperCase() : '?'
  const avatarBg = gmailPaletteColor(activeInitial)
  const activeAvatar = activeAccount ? avatarMap[activeAccount.id] : null

  return (
    <header className="flex items-center justify-between gap-4 bg-sidebar/70 backdrop-blur-xs px-5 py-2.5 select-none relative z-30">
      {/* 1. Left: Provider branding (Yahoo uses the official wordmark alone) */}
      <div className="flex items-center gap-2.5 shrink-0 min-w-[120px]">
        {providerId === 'yahoo' ? (
          <YahooMailWordmark />
        ) : (
          <>
            <div className="flex items-center justify-center shrink-0 drop-shadow-xs">
              {renderProviderIcon('w-6 h-6')}
            </div>
            <span className="text-sm font-bold text-text tracking-tight">
              {providerConfig.name}
            </span>
          </>
        )}
      </div>

      {/* 2. Center: Search Bar (Gmail style) */}
      {onSearchChange && (
        <div className="flex-1 max-w-xl mx-2 sm:mx-4 flex items-center justify-center">
          <div className="w-full flex items-center gap-2.5 px-4 py-1.5 rounded-full bg-input/70 hover:bg-input border border-border/80 focus-within:border-border focus-within:ring-1 focus-within:ring-border focus-within:bg-input focus-within:shadow-xs transition-all">
            <MagnifyingGlassIcon className="w-4 h-4 text-text-muted shrink-0 pointer-events-none" />
            <input
              type="text"
              placeholder={t('header.search.placeholder')}
              value={searchQuery}
              onChange={(e) => onSearchChange(e.target.value)}
              className="w-full bg-transparent border-0 p-0 text-xs text-text placeholder:text-text-muted outline-none focus:outline-none"
            />
            {searchQuery && (
              <button
                type="button"
                onClick={() => onSearchChange('')}
                className="text-text-muted hover:text-text p-0.5 rounded-full cursor-pointer transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-info"
                title={t('header.search.clear')}
                aria-label={t('header.search.clear')}
              >
                <XMarkIcon className="w-3.5 h-3.5" />
              </button>
            )}
          </div>
        </div>
      )}

      {/* 3. Right: settings gear + circular Profile Avatar (no green/purple status dots) */}
      <div className="relative shrink-0 min-w-[120px] flex justify-end items-center gap-1" ref={dropdownRef}>
        {onOpenSettings && (
          <button
            type="button"
            onClick={onOpenSettings}
            className="p-2 rounded-full hover:bg-input text-text-muted hover:text-text transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-info"
            title={t('settings.title')}
            aria-label={t('settings.title')}
          >
            <Cog6ToothIcon className="w-5 h-5" />
          </button>
        )}
        <button
          ref={profileButtonRef}
          type="button"
          onClick={() => setDropdownOpen((prev) => !prev)}
          aria-haspopup="dialog"
          aria-expanded={dropdownOpen}
          aria-controls={dropdownId}
          aria-label={`${activeAccount?.name || activeAccount?.email || t('header.profile.alt')} (${t('header.profile.switch')})`}
          className="relative rounded-full outline-none focus-visible:ring-2 focus-visible:ring-info focus-visible:ring-offset-2 group cursor-pointer transition-transform active:scale-95 block"
          title={`${activeAccount?.name || activeAccount?.email || t('header.profile.alt')} (${t('header.profile.switch')})`}
        >
          {activeAvatar ? (
            <img
              src={activeAvatar}
              alt={t('header.profile.alt')}
              className="w-8 h-8 rounded-full object-cover shadow-xs"
              loading="eager"
              decoding="async"
            />
          ) : (
            <div
              className="w-8 h-8 rounded-full font-bold text-white text-xs flex items-center justify-center select-none shadow-xs"
              style={{ backgroundColor: avatarBg }}
            >
              {activeInitial}
            </div>
          )}
        </button>

        {/* Profile Dropdown Popover */}
        {dropdownOpen && (
          <div
            id={dropdownId}
            role="dialog"
            aria-label={t('header.profile.alt')}
            className="absolute right-0 top-full mt-2.5 w-80 rounded-2xl bg-card border border-border shadow-2xl p-3.5 z-50 text-xs space-y-3 animate-in fade-in zoom-in-95 duration-100"
          >
            {/* Active Account Info Card */}
            {activeAccount && (
              <div className="p-3 rounded-xl bg-input/40 border border-border flex items-center gap-3 relative group/avatar">
                {/* Clickable avatar with change photo icon */}
                <button
                  type="button"
                  onClick={() => {
                    uploadTargetRef.current = activeAccount?.id || null
                    fileInputRef.current?.click()
                  }}
                  className="group/avatar relative cursor-pointer shrink-0 rounded-full focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-info focus-visible:ring-offset-2"
                  title={t('header.avatar.change')}
                  aria-label={t('header.avatar.change')}
                >
                  {activeAvatar ? (
                    <img
                      src={activeAvatar}
                      alt={t('header.profile.alt')}
                      className="w-12 h-12 rounded-full object-cover shadow-xs"
                      loading="eager"
                      decoding="async"
                    />
                  ) : (
                    <div
                      className="w-12 h-12 rounded-full font-bold text-white text-base flex items-center justify-center select-none shadow-xs"
                      style={{ backgroundColor: avatarBg }}
                    >
                      {activeInitial}
                    </div>
                  )}
                  <div className="absolute inset-0 bg-black/40 rounded-full opacity-0 group-hover/avatar:opacity-100 group-focus-within/avatar:opacity-100 flex items-center justify-center transition-opacity text-white">
                    <CameraIcon className="w-4 h-4" />
                  </div>
                </button>

                <div className="flex-1 min-w-0">
                  <div className="font-bold text-text truncate text-sm">
                    {activeAccount.name || activeAccount.email}
                  </div>
                  <div className="text-[11px] text-text-muted truncate">
                    {activeAccount.email}
                  </div>
                </div>
              </div>
            )}

            {/* Other Accounts List */}
            {accounts.length > 1 && (
              <div className="space-y-1">
                <div className="px-2 py-1 text-[10px] font-semibold uppercase tracking-wider text-text-muted">
                  {t('header.accounts.other')}
                </div>
                <div className="max-h-44 overflow-y-auto space-y-1 pr-0.5">
                  {accounts
                    .filter((a) => a.id !== activeAccountId)
                    .map((acc) => {
                      const initial = acc.email.charAt(0).toUpperCase()
                      const accBg = gmailPaletteColor(initial)
                      const accAvatar = avatarMap[acc.id]
                      return (
                        <div
                          key={acc.id}
                          className="group relative flex items-center justify-between rounded-xl hover:bg-input border border-transparent hover:border-border transition-colors"
                        >
                          <button
                            type="button"
                            onClick={() => {
                              onSelectAccount(acc.id)
                              setDropdownOpen(false)
                            }}
                            className="flex flex-1 min-w-0 items-center gap-2.5 rounded-xl p-2 text-left cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-info"
                          >
                            <div className="flex items-center gap-2.5 min-w-0">
                              {accAvatar ? (
                                <img
                                  src={accAvatar}
                                  alt={acc.email}
                                  className="w-8 h-8 rounded-full object-cover shrink-0 shadow-xs"
                                  loading="eager"
                                  decoding="async"
                                />
                              ) : (
                                <div
                                  className="w-8 h-8 rounded-full font-bold text-white text-xs flex items-center justify-center shrink-0 shadow-xs"
                                  style={{ backgroundColor: accBg }}
                                >
                                  {initial}
                                </div>
                              )}
                              <div className="flex flex-col min-w-0 text-left">
                                <span className="font-medium text-text truncate max-w-[150px]">
                                  {acc.name || acc.email}
                                </span>
                                <span className="text-[10px] text-text-muted truncate max-w-[150px]">
                                  {acc.email}
                                </span>
                              </div>
                            </div>
                          </button>

                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation()
                              setDropdownOpen(false)
                              setPendingRemoval({ id: acc.id, email: acc.email, active: false })
                            }}
                            className="mr-2 shrink-0 opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 focus-visible:opacity-100 p-1.5 rounded-lg hover:bg-card text-text-muted hover:text-text transition-all cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-info"
                            title={t('header.accounts.remove')}
                            aria-label={t('header.accounts.remove')}
                          >
                            <TrashIcon className="w-3.5 h-3.5" />
                          </button>
                        </div>
                      )
                    })}
                </div>
              </div>
            )}

            {/* Footer Action: Add another account */}
            <div className="pt-2 border-t border-border flex flex-col gap-1.5">
              <button
                type="button"
                onClick={() => {
                  setDropdownOpen(false)
                  onOpenAddModal()
                }}
                className="w-full flex items-center justify-center gap-2 py-2 px-3 rounded-xl bg-input/50 hover:bg-input border border-dashed border-border text-text font-medium transition-colors cursor-pointer"
              >
                <PlusIcon className="w-4 h-4 text-error" />
                <span>{t('header.accounts.add')}</span>
              </button>

              {/* Option to disconnect active account */}
              {activeAccount && (
                <button
                  type="button"
                  onClick={() => {
                    setDropdownOpen(false)
                    setPendingRemoval({ id: activeAccount.id, email: activeAccount.email, active: true })
                  }}
                  className="w-full flex items-center justify-center gap-1.5 py-1.5 text-[11px] text-text-muted hover:text-text transition-colors"
                >
                  <TrashIcon className="w-3 h-3" />
                  <span>{t('header.accounts.disconnect')}</span>
                </button>
              )}
            </div>
          </div>
        )}
      </div>

      {/* Hidden file input for avatar upload (shared for all accounts) */}
      <input
        type="file"
        ref={fileInputRef}
        onChange={handleAvatarChange}
        accept="image/*"
        className="hidden"
      />

      {pendingRemoval && (
        <ConfirmDialog
          message={t(
            pendingRemoval.active
              ? 'header.accounts.removeActiveConfirm'
              : 'header.accounts.removeConfirm',
            { email: pendingRemoval.email }
          )}
          cancelLabel={t('header.accounts.cancel')}
          confirmLabel={t('header.accounts.confirmRemove')}
          onCancel={() => setPendingRemoval(null)}
          onConfirm={() => {
            const accountId = pendingRemoval.id
            setPendingRemoval(null)
            onRemoveAccount(accountId)
          }}
        />
      )}
    </header>
  )
}
