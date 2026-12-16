// src/components/EmailComposer.tsx
// Floating compose window following Gmail UX style:
// - Drag & drop images/files -> goes to Attachment Tray
// - Right click -> Colar (or Ctrl+V) -> inserts image INLINE into message content
// - Select inline image + Delete / Backspace -> removes the selected image

import React, { useState, useEffect, useRef, useMemo, useCallback } from 'react'
import { createPortal } from 'react-dom'
import {
  XMarkIcon,
  MinusIcon,
  PaperAirplaneIcon,
  PaperClipIcon,
  PhotoIcon,
  TrashIcon,
  UserIcon,
  ArrowUpTrayIcon,
  EyeIcon
} from '@heroicons/react/24/outline'
import type {
  PublicEmailAccount,
  SendEmailPayload,
  OutgoingAttachment
} from '../services/types'
import sdk, {
  type AutocompleteHistoryEntry,
  type AutocompleteInputProps,
  type ScopedHistoryStoreConstructor,
  type ScopedHistoryStoreInstance
} from 'momai:sdk'
const FallbackInput: React.FC<AutocompleteInputProps> = ({
  autocompleteOptions: _autocompleteOptions,
  containerClassName: _containerClassName,
  ghostClassName: _ghostClassName,
  onSuggestionAccept: _onSuggestionAccept,
  enableHistoryNav: _enableHistoryNav,
  recordOnEnter: _recordOnEnter,
  ...rest
}) => {
  return <input {...rest} />
}
const AutocompleteInput: React.ComponentType<AutocompleteInputProps> =
  sdk.AutocompleteInput || FallbackInput
class LocalFallbackStore implements ScopedHistoryStoreInstance {
  readonly storageKey: string
  constructor(public namespace: string, public maxEntries = 300) {
    this.storageKey = `momai:ext:${namespace}:history`
  }
  load(): AutocompleteHistoryEntry[] {
    try {
      const raw = localStorage.getItem(this.storageKey)
      if (!raw) return []
      const parsed: unknown = JSON.parse(raw)
      if (!Array.isArray(parsed)) return []
      return parsed.filter(
        (item): item is AutocompleteHistoryEntry =>
          Boolean(item) &&
          typeof item === 'object' &&
          typeof (item as { text?: unknown }).text === 'string'
      )
    } catch {
      return []
    }
  }
  save(textOrItem: string | { text: string }) {
    try {
      const text = (typeof textOrItem === 'string' ? textOrItem : textOrItem.text).trim()
      if (!text) return
      const list = this.load().filter((x) => x.text.toLowerCase() !== text.toLowerCase())
      list.unshift({ text, count: 1, lastUsed: Date.now() })
      localStorage.setItem(this.storageKey, JSON.stringify(list.slice(0, this.maxEntries)))
    } catch {}
  }
}
const ScopedHistoryStore: ScopedHistoryStoreConstructor =
  sdk.ScopedHistoryStore || LocalFallbackStore
import ContextMenu from './ContextMenu'
import { getHostOverlayRoot } from './overlay-root'
import { OVERLAY_PRIORITY, useOverlayLayer } from '../hooks/useOverlayLayer'
import { useExtensionLocale } from '../services/i18n'
import { closeAndSaveDraftInBackground } from '../services/draft'
import { closeAndSendInBackground } from '../services/send'
import { sanitizeEmailHtml, inferIsHtml } from '../services/sanitize-html'
import { OfficialFileIcon, formatFileSize, getAttachmentFileInfo } from './AttachmentBadge'

// UI-05: attachment ingestion limits. Keeping them in the renderer avoids
// building multi-megabyte data URLs that the worker could never send and
// bounds memory/network work triggered by drops or pasted links.
export const MAX_ATTACHMENT_FILES = 20
export const MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024
export const MAX_URL_IMAGE_BYTES = 10 * 1024 * 1024
export const MAX_INLINE_IMAGE_BYTES = 10 * 1024 * 1024
export const ATTACHMENT_FETCH_TIMEOUT_MS = 15_000

const ALLOWED_REMOTE_IMAGE_TYPES = new Set([
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
  'image/bmp',
  'image/avif',
  'image/svg+xml'
])

/** Only http(s) URLs may be fetched for attachment ingestion. */
export function isHttpUrl(raw: string): boolean {
  try {
    const url = new URL(raw.trim())
    return url.protocol === 'http:' || url.protocol === 'https:'
  } catch {
    return false
  }
}

/** Normalizes an image content-type header and rejects non-image types. */
export function getAllowedImageContentType(raw: string): string | null {
  const type = (raw || '').split(';')[0].trim().toLowerCase()
  if (!type) return null
  if (type === 'image/jpg') return 'image/jpeg'
  return ALLOWED_REMOTE_IMAGE_TYPES.has(type) ? type : null
}

function readBlobAsDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result || ''))
    reader.onerror = () => reject(reader.error || new Error('Failed to read blob'))
    reader.readAsDataURL(blob)
  })
}

interface EmailComposerProps {
  isOpen: boolean
  accounts: PublicEmailAccount[]
  activeAccountId: string | null
  initialData?: Partial<SendEmailPayload>
  onClose: () => void
  onSend: (payload: SendEmailPayload) => Promise<{ ok: boolean; error?: string }>
  onSaveDraft?: (payload: SendEmailPayload & { replaceUid?: number; replaceFolder?: string }) => Promise<{ ok: boolean; error?: string; draftsFolder?: string }>
}

interface RecipientItem {
  email: string
  name?: string
  lastUsed: number
}

const RECIPIENTS_KEY = 'momai_emails_recent_recipients_v1'

function getRecentRecipients(): RecipientItem[] {
  try {
    const raw = localStorage.getItem(RECIPIENTS_KEY)
    if (!raw) return []
    const parsed = JSON.parse(raw)
    return Array.isArray(parsed) ? parsed : []
  } catch {
    return []
  }
}

function saveRecipient(email: string, name?: string): RecipientItem[] {
  try {
    const cleanEmail = email.trim().toLowerCase()
    if (!cleanEmail || !cleanEmail.includes('@')) return getRecentRecipients()
    const existing = getRecentRecipients()
    const filtered = existing.filter((r) => r.email.toLowerCase() !== cleanEmail)
    const updated = [{ email: cleanEmail, name: name?.trim(), lastUsed: Date.now() }, ...filtered].slice(0, 20)
    localStorage.setItem(RECIPIENTS_KEY, JSON.stringify(updated))
    return updated
  } catch {
    return []
  }
}

function deleteRecipient(email: string): RecipientItem[] {
  try {
    const existing = getRecentRecipients()
    const updated = existing.filter((r) => r.email.toLowerCase() !== email.toLowerCase())
    localStorage.setItem(RECIPIENTS_KEY, JSON.stringify(updated))
    return updated
  } catch {
    return []
  }
}

function extractImageUrlsFromDataTransfer(dataTransfer: DataTransfer): string[] {
  const urls: string[] = []

  // 1. Check HTML snippet
  const html = dataTransfer.getData('text/html')
  if (html) {
    try {
      const parser = new DOMParser()
      const doc = parser.parseFromString(html, 'text/html')
      const imgs = doc.querySelectorAll('img')
      imgs.forEach((img) => {
        const src = img.getAttribute('src')
        if (src && isHttpUrl(src) && !src.startsWith('data:image/svg+xml;base64,PHN2Zy')) {
          urls.push(src)
        }
      })
    } catch {
      // ignore
    }
  }

  // 2. Check uri-list and text/plain
  const uriList = dataTransfer.getData('text/uri-list')
  const plainText = dataTransfer.getData('text/plain')
  const candidates = [uriList, plainText].filter(Boolean)

  for (const text of candidates) {
    try {
      if (text.includes('mediaurl=') || text.includes('imgurl=') || text.includes('imgrefurl=')) {
        const matchBing = text.match(/[?&]mediaurl=([^&]+)/i)
        if (matchBing && matchBing[1]) {
          const decoded = decodeURIComponent(matchBing[1])
          if (isHttpUrl(decoded) && !urls.includes(decoded)) {
            urls.unshift(decoded)
          }
        }
        const matchGoogle = text.match(/[?&]imgurl=([^&]+)/i)
        if (matchGoogle && matchGoogle[1]) {
          const decoded = decodeURIComponent(matchGoogle[1])
          if (isHttpUrl(decoded) && !urls.includes(decoded)) {
            urls.unshift(decoded)
          }
        }
      } else if (text.startsWith('http://') || text.startsWith('https://')) {
        // UI-05: remote attachment ingestion is limited to http(s). data: and
        // blob: URLs are intentionally ignored here (blob URLs from other apps
        // are opaque and cannot be size-checked before fetching).
        const isImageExt = /\.(png|jpe?g|webp|gif|svg|bmp|ico|avif)(\?.*)?$/i.test(text)
        if (isImageExt && !urls.includes(text)) {
          urls.push(text)
        }
      }
    } catch {
      // ignore
    }
  }

  return urls
}

function extractNodeTextWithLineBreaks(node: Node): string {
  let text = ''
  const children = Array.from(node.childNodes)
  for (const child of children) {
    if (child.nodeType === Node.TEXT_NODE) {
      text += child.textContent || ''
    } else if (child.nodeType === Node.ELEMENT_NODE) {
      const el = child as HTMLElement
      if (el.id === 'momai-body-ghost') continue
      const tag = el.tagName.toLowerCase()
      if (tag === 'br') {
        text += '\n'
      } else if (tag === 'div' || tag === 'p') {
        if (text && !text.endsWith('\n')) text += '\n'
        text += extractNodeTextWithLineBreaks(el)
        if (!text.endsWith('\n')) text += '\n'
      } else {
        text += extractNodeTextWithLineBreaks(el)
      }
    }
  }
  return text
}

const BODY_SEED_KEYS = [
  'composer.seed.greeting',
  'composer.seed.morning',
  'composer.seed.afternoon',
  'composer.seed.attachedDocuments',
  'composer.seed.attachedFiles',
  'composer.seed.awaitingReply',
  'composer.seed.availableQuestions',
  'composer.seed.thanks',
  'composer.seed.regards',
  'composer.seed.anyQuestions'
] as const

const EmailComposerPanel: React.FC<EmailComposerProps> = ({
  isOpen,
  accounts,
  activeAccountId,
  initialData,
  onClose,
  onSend,
  onSaveDraft
}) => {
  const { t } = useExtensionLocale()
  const [selectedAccountId, setSelectedAccountId] = useState<string>('')
  const [to, setTo] = useState('')
  const [cc, setCc] = useState('')
  const [bcc, setBcc] = useState('')
  const [showCc, setShowCc] = useState(false)
  const [showBcc, setShowBcc] = useState(false)
  const [subject, setSubject] = useState('')
  const subjectHistoryStore = useMemo(() => new ScopedHistoryStore('emails:subject', 100), [])
  const bodyHistoryStore = useMemo(() => new ScopedHistoryStore('emails:body', 300), [])
  // UI-04: history is loaded once when the composer opens and cached in a ref
  // instead of parsing localStorage on every keystroke.
  const bodyHistoryRef = useRef<Array<{ text: string; count?: number; lastUsed?: number }>>([])
  const suggestionTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  const removeGhostSuggestion = useCallback(() => {
    try {
      const ghost = editorRef.current?.querySelector('#momai-body-ghost')
      if (ghost) {
        ghost.remove()
      }
    } catch {}
  }, [])

  const loadBodyHistory = useCallback(() => {
    try {
      let entries = bodyHistoryStore.load()
      if (!entries || entries.length === 0) {
        BODY_SEED_KEYS.forEach((key) => bodyHistoryStore.save(t(key)))
        entries = bodyHistoryStore.load()
      }
      bodyHistoryRef.current = Array.isArray(entries) ? entries : []
    } catch {
      bodyHistoryRef.current = []
    }
  }, [bodyHistoryStore, t])

  const updateBodySuggestion = useCallback(() => {
    try {
      if (!editorRef.current) return
      removeGhostSuggestion()

      const sel = window.getSelection()
      if (!sel || sel.rangeCount === 0) return
      const range = sel.getRangeAt(0)
      if (!editorRef.current.contains(range.commonAncestorContainer)) return

      const preCaretRange = range.cloneRange()
      preCaretRange.selectNodeContents(editorRef.current)
      preCaretRange.setEnd(range.endContainer, range.endOffset)

      const fragment = preCaretRange.cloneContents()
      fragment.querySelector?.('#momai-body-ghost')?.remove()
      const textBefore = extractNodeTextWithLineBreaks(fragment)

      const lines = textBefore.split('\n')
      const lastLine = lines[lines.length - 1] || ''
      const trimmedQuery = lastLine.trimStart()

      if (!trimmedQuery || trimmedQuery.length < 2) return

      const queryLower = trimmedQuery.toLowerCase()
      const entries = bodyHistoryRef.current
      const match = entries.find((e) => {
        const el = e.text.toLowerCase()
        return el.startsWith(queryLower) && el !== queryLower
      })

      if (!match) return

      const completion = match.text.slice(trimmedQuery.length)
      if (!completion) return

      const ghostSpan = document.createElement('span')
      ghostSpan.id = 'momai-body-ghost'
      ghostSpan.setAttribute('contenteditable', 'false')
      ghostSpan.className = 'text-text-muted/40 select-none pointer-events-none'
      ghostSpan.style.opacity = '0.35'
      ghostSpan.style.userSelect = 'none'
      ghostSpan.textContent = completion

      range.insertNode(ghostSpan)
      range.setStartBefore(ghostSpan)
      range.setEndBefore(ghostSpan)
      sel.removeAllRanges()
      sel.addRange(range)
    } catch {}
  }, [removeGhostSuggestion])

  const cancelScheduledBodySuggestion = useCallback(() => {
    if (suggestionTimerRef.current !== null) {
      clearTimeout(suggestionTimerRef.current)
      suggestionTimerRef.current = null
    }
  }, [])

  const scheduleBodySuggestion = useCallback(
    (delay = 120) => {
      cancelScheduledBodySuggestion()
      suggestionTimerRef.current = setTimeout(() => {
        suggestionTimerRef.current = null
        updateBodySuggestion()
      }, delay)
    },
    [cancelScheduledBodySuggestion, updateBodySuggestion]
  )

  const [body, setBody] = useState('')
  const [isHtml, setIsHtml] = useState(false)
  const [attachments, setAttachments] = useState<OutgoingAttachment[]>([])

  const [isMinimized, setIsMinimized] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [draftId, setDraftId] = useState<string | undefined>(undefined)
  const [draftFolder, setDraftFolder] = useState<string | undefined>(undefined)
  const [draftUid, setDraftUid] = useState<number | undefined>(undefined)

  // Drag-and-drop & attachment state
  const [isDraggingOver, setIsDraggingOver] = useState(false)
  const [isProcessingAttachments, setIsProcessingAttachments] = useState(false)
  const [previewImage, setPreviewImage] = useState<{ url: string; name: string } | null>(null)
  // Host overlay root for the full-area image lightbox (content area only,
  // never over the host sidebar/title bar). Read once on mount, like
  // ConfirmDialog, so the portal target never changes mid-session.
  const [overlayRoot] = useState<HTMLElement | null>(() => getHostOverlayRoot())
  const lightboxRef = useRef<HTMLDivElement>(null)
  const lightboxCloseRef = useRef<HTMLButtonElement>(null)
  // UI-03: store only the inline image id, never a live DOM node that becomes
  // stale when the editor HTML is refreshed.
  const [selectedInlineImageId, setSelectedInlineImageId] = useState<string | null>(null)
  const dragCounter = useRef(0)
  // Tracks which initialData was applied, so account refreshes never reset the editor.
  const appliedInitialRef = useRef<{ open: boolean; data?: Partial<SendEmailPayload> }>({ open: false })
  const attachmentsRef = useRef<OutgoingAttachment[]>([])

  // Refs for editor and file inputs
  const editorRef = useRef<HTMLDivElement>(null)
  const savedSelectionRef = useRef<Range | null>(null)
  const fileInputRef = useRef<HTMLInputElement>(null)
  const imageInputRef = useRef<HTMLInputElement>(null)
  const imageInputInlineRef = useRef<HTMLInputElement>(null)

  // Context menus
  const [bodyContextMenu, setBodyContextMenu] = useState<{ visible: boolean; x: number; y: number } | null>(null)
  const [recipientContextMenu, setRecipientContextMenu] = useState<{ visible: boolean; x: number; y: number; email: string } | null>(null)

  // Autocomplete state
  const [recentRecipients, setRecentRecipients] = useState<RecipientItem[]>([])
  const [showToAutofill, setShowToAutofill] = useState(false)
  const toInputRef = useRef<HTMLInputElement>(null)
  const toAutofillRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    // Apply initial data only when the composer opens or a new draft/reply is
    // loaded. Account list refreshes must never overwrite what the user typed.
    const alreadyApplied = appliedInitialRef.current.open && appliedInitialRef.current.data === initialData
    if (isOpen && !alreadyApplied) {
      appliedInitialRef.current = { open: true, data: initialData }
      setSelectedAccountId(initialData?.accountId || activeAccountId || accounts[0]?.id || '')
      setTo(initialData?.to || '')
      setCc(initialData?.cc || '')
      setBcc(initialData?.bcc || '')
      setShowCc(Boolean(initialData?.cc))
      setShowBcc(Boolean(initialData?.bcc))
      setSubject(initialData?.subject || '')
      // Draft/reply HTML comes from the mail server and is sanitized before it
      // reaches the editor, same policy as the read view.
      const initBody = sanitizeEmailHtml(initialData?.body || '')
      setBody(initBody)
      if (editorRef.current) {
        editorRef.current.innerHTML = initBody
      }
      savedSelectionRef.current = null
      setIsHtml(Boolean(initialData?.isHtml))
      const initAttachments = initialData?.attachments || []
      attachmentsRef.current = initAttachments
      setAttachments(initAttachments)
      setError(null)
      setDraftId(initialData?.draftId)
      setDraftFolder(initialData?.draftFolder)
      setDraftUid(initialData?.draftUid)
      setIsMinimized(false)
      setIsDraggingOver(false)
      setSelectedInlineImageId(null)
      setRecentRecipients(getRecentRecipients())
      loadBodyHistory()
    } else if (!isOpen && appliedInitialRef.current.open) {
      appliedInitialRef.current = { open: false, data: undefined }
      cancelScheduledBodySuggestion()
      removeGhostSuggestion()
    }
    // accounts/activeAccountId are read only on open, never as reset triggers.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOpen, initialData])

  useEffect(() => {
    return () => {
      cancelScheduledBodySuggestion()
    }
  }, [cancelScheduledBodySuggestion])

  // The editor is unmounted while minimized; restore its content from the
  // last snapshot when the composer is expanded again (UI-04 avoids per-key
  // state writes, so snapshot only at minimize boundaries).
  useEffect(() => {
    if (!isOpen || isMinimized) return
    if (editorRef.current && body && editorRef.current.innerHTML !== body) {
      editorRef.current.innerHTML = body
    }
  }, [isMinimized, isOpen])

  // Close autofill & context menu on outside click. Only attached while open.
  useEffect(() => {
    if (!isOpen) return
    const handleClickOutside = (e: MouseEvent) => {
      if (
        toAutofillRef.current &&
        !toAutofillRef.current.contains(e.target as Node) &&
        toInputRef.current &&
        !toInputRef.current.contains(e.target as Node)
      ) {
        setShowToAutofill(false)
      }
      setRecipientContextMenu(null)
      setBodyContextMenu(null)
    }
    document.addEventListener('click', handleClickOutside)
    return () => document.removeEventListener('click', handleClickOutside)
  }, [isOpen])

  // Selection helpers
  const saveSelection = () => {
    const editor = editorRef.current
    const sel = window.getSelection()
    if (!editor || !sel || sel.rangeCount === 0) return
    const range = sel.getRangeAt(0)
    if (editor.contains(range.commonAncestorContainer)) {
      savedSelectionRef.current = range.cloneRange()
    }
  }

  const restoreSelection = () => {
    if (!editorRef.current) return
    editorRef.current.focus()
    const sel = window.getSelection()
    if (!sel) return
    if (
      savedSelectionRef.current &&
      editorRef.current.contains(savedSelectionRef.current.commonAncestorContainer)
    ) {
      sel.removeAllRanges()
      sel.addRange(savedSelectionRef.current)
    }
  }

  // Returns a live range inside the editor, restoring the saved selection or
  // putting the caret at the end when the selection lives elsewhere.
  const ensureSelectionInEditor = (): Range | null => {
    const editor = editorRef.current
    if (!editor || typeof window === 'undefined') return null
    const sel = window.getSelection()
    if (!sel) return null
    if (sel.rangeCount > 0 && editor.contains(sel.getRangeAt(0).commonAncestorContainer)) {
      return sel.getRangeAt(0)
    }
    if (
      savedSelectionRef.current &&
      editor.contains(savedSelectionRef.current.commonAncestorContainer)
    ) {
      sel.removeAllRanges()
      sel.addRange(savedSelectionRef.current)
      return sel.getRangeAt(0)
    }
    const range = document.createRange()
    range.selectNodeContents(editor)
    range.collapse(false)
    sel.removeAllRanges()
    sel.addRange(range)
    return range
  }

  const placeCaretAfter = (node: Node) => {
    const sel = window.getSelection()
    if (!sel) return
    const after = document.createRange()
    after.setStartAfter(node)
    after.collapse(true)
    sel.removeAllRanges()
    sel.addRange(after)
    if (editorRef.current && editorRef.current.contains(node)) {
      savedSelectionRef.current = after.cloneRange()
    }
  }

  // Inserts already-sanitized HTML through Selection/Range (no execCommand).
  const insertSanitizedHtmlAtSelection = (sanitizedHtml: string): boolean => {
    const editor = editorRef.current
    if (!editor || !sanitizedHtml) return false
    editor.focus()
    removeGhostSuggestion()
    const range = ensureSelectionInEditor()
    if (!range) return false
    range.deleteContents()
    const template = document.createElement('template')
    template.innerHTML = sanitizedHtml
    const fragment = template.content
    const lastNode = fragment.lastChild
    range.insertNode(fragment)
    if (lastNode) placeCaretAfter(lastNode)
    return true
  }

  // Inserts plain text through Selection/Range without interpreting markup.
  const insertPlainTextAtSelection = (text: string): boolean => {
    const editor = editorRef.current
    if (!editor) return false
    editor.focus()
    removeGhostSuggestion()
    const range = ensureSelectionInEditor()
    if (!range) return false
    range.deleteContents()
    const textNode = document.createTextNode(text)
    range.insertNode(textNode)
    placeCaretAfter(textNode)
    return true
  }

  // Insert image directly INLINE into editor (used when pasting or inserting inline image)
  const insertInlineImage = (src: string, alt?: string) => {
    const editor = editorRef.current
    if (!editor) return
    editor.focus()
    removeGhostSuggestion()
    const range = ensureSelectionInEditor()
    if (!range) return
    const finalAlt = alt || t('composer.imageAlt')

    const imgId = `img-inline-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`
    const img = document.createElement('img')
    img.id = imgId
    img.setAttribute('src', src)
    img.setAttribute('alt', finalAlt)
    img.tabIndex = 0
    img.className = 'momai-inline-img hover:opacity-95 transition-all cursor-pointer'
    img.style.maxWidth = '100%'
    img.style.height = 'auto'
    img.style.borderRadius = '8px'
    img.style.margin = '8px 0'
    img.style.display = 'block'
    img.style.boxShadow = '0 2px 8px rgba(0,0,0,0.15)'
    img.style.outline = 'none'

    range.deleteContents()
    range.insertNode(img)
    placeCaretAfter(img)
    setIsHtml(true)
  }

  const appendAttachments = (items: OutgoingAttachment[]) => {
    if (items.length === 0) return
    const next = [...attachmentsRef.current, ...items]
    attachmentsRef.current = next
    setAttachments(next)
  }

  // Read files and add as ATTACHMENT TRAY below
  const addFilesAsAttachments = async (files: FileList | File[]) => {
    const fileArray = Array.from(files)
    if (fileArray.length === 0) return
    setIsProcessingAttachments(true)
    setError(null)
    const newAttachments: OutgoingAttachment[] = []
    let errorMessage: string | null = null
    try {
      for (const file of fileArray) {
        if (attachmentsRef.current.length + newAttachments.length >= MAX_ATTACHMENT_FILES) {
          errorMessage = t('composer.errors.tooManyAttachments', { max: MAX_ATTACHMENT_FILES })
          break
        }
        if (file.size > MAX_ATTACHMENT_BYTES) {
          if (!errorMessage) {
            errorMessage = t('composer.errors.attachmentTooLarge', {
              name: file.name,
              size: formatFileSize(MAX_ATTACHMENT_BYTES)
            })
          }
          continue
        }
        try {
          const att = await new Promise<OutgoingAttachment>((resolve) => {
            const reader = new FileReader()
            reader.onload = () => {
              const base64Data = reader.result as string
              resolve({
                id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
                filename: file.name,
                contentType: file.type || 'application/octet-stream',
                size: file.size,
                previewUrl: file.type.startsWith('image/') ? base64Data : undefined,
                base64Data
              })
            }
            reader.onerror = () => {
              resolve({
                id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
                filename: file.name,
                contentType: file.type || 'application/octet-stream',
                size: file.size
              })
            }
            reader.readAsDataURL(file)
          })
          newAttachments.push(att)
        } catch (err) {
          console.error('[EmailComposer] Erro ao ler anexo de arquivo:', err)
        }
      }
      appendAttachments(newAttachments)
      if (errorMessage) setError(errorMessage)
    } finally {
      setIsProcessingAttachments(false)
    }
  }

  // Convert web image URLs into ATTACHMENT TRAY below
  const addUrlsAsAttachments = async (urls: string[]) => {
    if (urls.length === 0) return
    setIsProcessingAttachments(true)
    setError(null)
    const newAttachments: OutgoingAttachment[] = []
    let errorMessage: string | null = null
    try {
      for (const url of urls) {
        if (attachmentsRef.current.length + newAttachments.length >= MAX_ATTACHMENT_FILES) {
          errorMessage = t('composer.errors.tooManyAttachments', { max: MAX_ATTACHMENT_FILES })
          break
        }
        const cleanUrl = url.trim()
        // UI-05: only http(s) URLs can be fetched. data:/blob:/file: links are
        // rejected instead of being handed to fetch or sent as bare previews.
        if (!isHttpUrl(cleanUrl)) {
          if (!errorMessage) errorMessage = t('composer.errors.invalidAttachmentUrl')
          continue
        }
        let filename = t('composer.attachment.imageFilename')
        try {
          const urlObj = new URL(cleanUrl)
          const pathname = urlObj.pathname
          const base = pathname.substring(pathname.lastIndexOf('/') + 1)
          if (base && base.includes('.')) {
            filename = decodeURIComponent(base)
          }
        } catch {
          // fallback
        }

        const controller = new AbortController()
        const timeoutId = setTimeout(() => controller.abort(), ATTACHMENT_FETCH_TIMEOUT_MS)
        try {
          const res = await fetch(cleanUrl, {
            signal: controller.signal,
            credentials: 'omit',
            referrerPolicy: 'no-referrer'
          })
          if (!res.ok) throw new Error(`HTTP ${res.status}`)
          if (res.url && !isHttpUrl(res.url)) throw new Error('Unsupported redirect target')
          const headerType = res.headers?.get?.('content-type') || ''
          const contentType = getAllowedImageContentType(headerType)
          if (!contentType) {
            if (!errorMessage) {
              errorMessage = t('composer.errors.unsupportedAttachmentType', {
                type: headerType.split(';')[0].trim() || 'unknown'
              })
            }
            continue
          }
          const contentLength = Number(res.headers?.get?.('content-length') || '')
          if (Number.isFinite(contentLength) && contentLength > MAX_URL_IMAGE_BYTES) {
            if (!errorMessage) {
              errorMessage = t('composer.errors.attachmentTooLarge', {
                name: filename,
                size: formatFileSize(MAX_URL_IMAGE_BYTES)
              })
            }
            continue
          }
          const blob = await res.blob()
          if (blob.size > MAX_URL_IMAGE_BYTES) {
            if (!errorMessage) {
              errorMessage = t('composer.errors.attachmentTooLarge', {
                name: filename,
                size: formatFileSize(MAX_URL_IMAGE_BYTES)
              })
            }
            continue
          }
          if (blob.size === 0) throw new Error('Empty image response')
          const finalType = getAllowedImageContentType(blob.type || contentType) || contentType
          const base64Data = await readBlobAsDataUrl(blob)
          newAttachments.push({
            id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
            filename,
            contentType: finalType,
            size: blob.size,
            previewUrl: base64Data,
            base64Data
          })
        } catch (err) {
          console.warn('[EmailComposer] Falha ao baixar imagem para anexo:', err)
          if (!errorMessage) errorMessage = t('composer.errors.attachmentFetchFailed')
        } finally {
          clearTimeout(timeoutId)
        }
      }
      appendAttachments(newAttachments)
      if (errorMessage) setError(errorMessage)
    } finally {
      setIsProcessingAttachments(false)
    }
  }

  // 1. DRAG & DROP -> MUST GO TO ATTACHMENT TRAY BELOW
  const handleDrop = async (e: React.DragEvent) => {
    e.preventDefault()
    e.stopPropagation()
    dragCounter.current = 0
    setIsDraggingOver(false)

    // A. Local files dropped -> Add to Attachment Tray
    if (e.dataTransfer.files && e.dataTransfer.files.length > 0) {
      await addFilesAsAttachments(e.dataTransfer.files)
      return
    }

    // B. Web images / links dragged -> Add to Attachment Tray
    const imageUrls = extractImageUrlsFromDataTransfer(e.dataTransfer)
    if (imageUrls.length > 0) {
      await addUrlsAsAttachments(imageUrls)
      return
    }

    // C. Fallback: plain text snippet
    const text = e.dataTransfer.getData('text/plain')
    if (text && editorRef.current) {
      insertPlainTextAtSelection(text)
      editorRef.current.dispatchEvent(new Event('input', { bubbles: true }))
    }
  }

  const readInlineImageFile = (file: File) => {
    if (file.size > MAX_INLINE_IMAGE_BYTES) {
      setError(
        t('composer.errors.attachmentTooLarge', {
          name: file.name,
          size: formatFileSize(MAX_INLINE_IMAGE_BYTES)
        })
      )
      return
    }
    const reader = new FileReader()
    reader.onload = () => {
      if (reader.result) {
        insertInlineImage(reader.result as string, file.name)
      }
    }
    reader.readAsDataURL(file)
  }

  // 2. CLIPBOARD PASTE (Ctrl+V) -> MUST PASTE INLINE INSIDE MESSAGE BODY
  const handlePaste = async (e: React.ClipboardEvent) => {
    // Check if clipboard contains image files
    if (e.clipboardData.files && e.clipboardData.files.length > 0) {
      const filesArr = Array.from(e.clipboardData.files)
      const imageFiles = filesArr.filter((f) => f.type.startsWith('image/'))
      const otherFiles = filesArr.filter((f) => !f.type.startsWith('image/'))

      if (imageFiles.length > 0) {
        e.preventDefault()
        setIsProcessingAttachments(true)
        for (const file of imageFiles) {
          readInlineImageFile(file)
        }
        setIsProcessingAttachments(false)
      }

      if (otherFiles.length > 0) {
        e.preventDefault()
        await addFilesAsAttachments(otherFiles)
      }
      return
    }

    if (e.clipboardData.items) {
      const imageItems = Array.from(e.clipboardData.items).filter((item) =>
        item.type.startsWith('image/')
      )
      if (imageItems.length > 0) {
        e.preventDefault()
        setIsProcessingAttachments(true)
        for (const item of imageItems) {
          const file = item.getAsFile()
          if (file) readInlineImageFile(file)
        }
        setIsProcessingAttachments(false)
        return
      }
    }

    // UI-02: intercept rich HTML pastes (pages, Gmail, Word, etc.), sanitize
    // with the shared e-mail policy, then insert via Selection/Range. Falling
    // back to sanitized plain text keeps the fail-closed purifier path usable.
    const html = e.clipboardData.getData ? e.clipboardData.getData('text/html') : ''
    if (html) {
      e.preventDefault()
      if (!editorRef.current) return
      editorRef.current.focus()
      removeGhostSuggestion()
      cancelScheduledBodySuggestion()
      const cleanHtml = sanitizeEmailHtml(html)
      if (cleanHtml) {
        const inserted = insertSanitizedHtmlAtSelection(cleanHtml)
        if (inserted && inferIsHtml(cleanHtml)) {
          setIsHtml(true)
        }
      } else {
        const plainText = e.clipboardData.getData ? e.clipboardData.getData('text/plain') : ''
        if (plainText) insertPlainTextAtSelection(plainText)
      }
      editorRef.current.dispatchEvent(new Event('input', { bubbles: true }))
    }
  }

  // 3. RIGHT CLICK -> COLAR (Paste) -> MUST PASTE INLINE INSIDE MESSAGE BODY
  //
  // Why we use sdk.clipboard.read() (native Electron clipboard via SDK):
  // The Web Clipboard API (navigator.clipboard.read/readText) requires active
  // document focus AND a direct user gesture on the focused element. Clicking a
  // custom ContextMenu item loses focus, so the browser always throws DOMException.
  // Electron's native clipboard (wrapped by sdk.clipboard) has no such restriction.
  const handleContextMenuPaste = async () => {
    setBodyContextMenu(null)

    if (!editorRef.current) return
    editorRef.current.focus()
    restoreSelection()

    try {
      if (sdk?.clipboard && typeof sdk.clipboard.read === 'function') {
        const result = await sdk.clipboard.read()
        if (result && result.ok) {
          if (result.type === 'image' && result.dataUrl) {
            insertInlineImage(result.dataUrl)
            return
          }
          if (result.type === 'text' && result.text) {
            const trimmed = result.text.trim()
            // Check if the text is an image URL
            if (
              trimmed.startsWith('data:image/') ||
              /\.(png|jpe?g|webp|gif|svg|bmp|avif)(\?.*)?$/i.test(trimmed)
            ) {
              insertInlineImage(trimmed)
              return
            }
            // Otherwise insert as plain text through Selection/Range
            insertPlainTextAtSelection(result.text)
            if (editorRef.current) {
              editorRef.current.dispatchEvent(new Event('input', { bubbles: true }))
            }
            return
          }
        }
      }
    } catch (err) {
      console.warn('[EmailComposer] sdk.clipboard.read error:', err)
    }

    // Fallback via navigator.clipboard
    try {
      const text = await navigator.clipboard?.readText?.()
      if (text) {
        insertPlainTextAtSelection(text)
        if (editorRef.current) {
          editorRef.current.dispatchEvent(new Event('input', { bubbles: true }))
        }
        return
      }
    } catch {}

    // Last resort when neither SDK nor navigator clipboard is available: the
    // native paste command is the only synchronous way to read the clipboard.
    try {
      document.execCommand('paste')
      if (editorRef.current) {
        editorRef.current.dispatchEvent(new Event('input', { bubbles: true }))
      }
    } catch {
      // nothing more we can do
    }
  }

  // 4. INLINE IMAGE CLICK SELECTION & DELETE / BACKSPACE HANDLING
  const findInlineImageById = (id: string | null): HTMLImageElement | null => {
    if (!id || !editorRef.current) return null
    const imgs = editorRef.current.querySelectorAll('img')
    for (let i = 0; i < imgs.length; i++) {
      const img = imgs[i] as HTMLImageElement
      if (img.id === id) return img
    }
    return null
  }

  const resetInlineImageOutline = (id: string | null) => {
    const img = findInlineImageById(id)
    if (!img) return
    img.style.outline = 'none'
    img.style.boxShadow = '0 2px 8px rgba(0,0,0,0.15)'
  }

  const handleEditorClick = (e: React.MouseEvent<HTMLDivElement>) => {
    removeGhostSuggestion()
    cancelScheduledBodySuggestion()
    const target = e.target as HTMLElement
    if (target && target.tagName === 'IMG') {
      // Highlight selected image; keep only its id in state so an editor
      // HTML rewrite can never leave a detached node behind (UI-03).
      resetInlineImageOutline(selectedInlineImageId)
      const img = target as HTMLImageElement
      if (!img.id) {
        img.id = `img-inline-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`
      }
      setSelectedInlineImageId(img.id)
      const imgs = editorRef.current?.querySelectorAll('img')
      imgs?.forEach((other) => {
        other.style.outline = 'none'
        other.style.boxShadow = '0 2px 8px rgba(0,0,0,0.15)'
      })
      img.style.outline = '2px solid rgb(var(--info, 59 130 246))'
      img.style.boxShadow = '0 0 0 4px rgba(59, 130, 246, 0.3)'
      img.focus()
    } else if (selectedInlineImageId) {
      resetInlineImageOutline(selectedInlineImageId)
      setSelectedInlineImageId(null)
    }
  }

  const handleEditorKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    // UI-03: Tab accepts the inline ghost completion only while a ghost is
    // actually visible. Without a ghost, Tab keeps normal keyboard navigation;
    // ArrowRight is never intercepted so the caret moves normally.
    if (e.key === 'Tab' && !e.shiftKey) {
      const ghost = editorRef.current?.querySelector('#momai-body-ghost')
      if (ghost && ghost.textContent) {
        e.preventDefault()
        const textToInsert = ghost.textContent
        ghost.remove()
        insertPlainTextAtSelection(textToInsert)
        return
      }
    }

    if (e.key === 'Escape') {
      cancelScheduledBodySuggestion()
      removeGhostSuggestion()
      return
    }

    cancelScheduledBodySuggestion()
    removeGhostSuggestion()

    if (e.key === 'Delete' || e.key === 'Backspace') {
      // If an inline image is explicitly selected, re-query it by id so a
      // refreshed editor DOM cannot leave us pointing at a stale node.
      if (selectedInlineImageId) {
        const selectedImg = findInlineImageById(selectedInlineImageId)
        if (selectedImg && selectedImg.parentNode) {
          e.preventDefault()
          selectedImg.remove()
          setSelectedInlineImageId(null)
          if (editorRef.current) {
            editorRef.current.dispatchEvent(new Event('input', { bubbles: true }))
          }
          return
        }
        setSelectedInlineImageId(null)
      }

      // Check if current selection focus is an image node
      const sel = window.getSelection()
      if (sel && sel.rangeCount > 0) {
        const node = sel.anchorNode
        if (node) {
          let imgElem: HTMLImageElement | null = null
          if (node.nodeType === Node.ELEMENT_NODE && (node as HTMLElement).tagName === 'IMG') {
            imgElem = node as HTMLImageElement
          } else if (node.previousSibling && (node.previousSibling as HTMLElement).tagName === 'IMG') {
            imgElem = node.previousSibling as HTMLImageElement
          }
          if (imgElem) {
            e.preventDefault()
            imgElem.remove()
            setSelectedInlineImageId(null)
            if (editorRef.current) {
              editorRef.current.dispatchEvent(new Event('input', { bubbles: true }))
            }
            return
          }
        }
      }
    }
    saveSelection()
  }

  const handleDragEnter = (e: React.DragEvent) => {
    e.preventDefault()
    e.stopPropagation()
    dragCounter.current++
    if (e.dataTransfer.items && e.dataTransfer.items.length > 0) {
      setIsDraggingOver(true)
    }
  }

  const handleDragOver = (e: React.DragEvent) => {
    e.preventDefault()
    e.stopPropagation()
    if (!isDraggingOver) {
      setIsDraggingOver(true)
    }
  }

  const handleDragLeave = (e: React.DragEvent) => {
    e.preventDefault()
    e.stopPropagation()
    dragCounter.current--
    if (dragCounter.current <= 0) {
      dragCounter.current = 0
      setIsDraggingOver(false)
    }
  }

  const removeAttachment = (id: string) => {
    const next = attachmentsRef.current.filter((a) => a.id !== id)
    attachmentsRef.current = next
    setAttachments(next)
  }

  const getCurrentBody = () => {
    removeGhostSuggestion()
    cancelScheduledBodySuggestion()
    // UI-02: sanitize the live editor HTML (and the fallback state) before it
    // is sent or saved as a draft, even if markup was pasted before the paste
    // handler intercepted it or inserted programmatically.
    const raw = editorRef.current ? editorRef.current.innerHTML : body
    return sanitizeEmailHtml(raw)
  }

  const handleCloseSaveDraft = () => {
    const currentContent = getCurrentBody()
    const content = {
      to,
      cc,
      bcc,
      subject,
      body: currentContent,
      attachments
    }
    const payload = {
      accountId: selectedAccountId,
      to: to.trim(),
      subject: subject.trim() || t('composer.defaultSubject'),
      body: currentContent,
      isHtml: isHtml || inferIsHtml(currentContent),
      cc: cc.trim() || undefined,
      bcc: bcc.trim() || undefined,
      inReplyTo: initialData?.inReplyTo,
      references: initialData?.references,
      attachments: attachments.length > 0 ? attachments : undefined,
      draftId,
      draftFolder,
      draftUid,
      replaceUid: draftUid,
      replaceFolder: draftFolder
    } as SendEmailPayload & { replaceUid?: number; replaceFolder?: string }
    closeAndSaveDraftInBackground(
      content,
      onClose,
      onSaveDraft ? () => onSaveDraft(payload) : undefined
    )
  }

  const handleCloseSaveDraftRef = useRef(handleCloseSaveDraft)
  handleCloseSaveDraftRef.current = handleCloseSaveDraft

  const handleDiscard = () => {
    onClose()
  }

  const handleToggleMinimize = () => {
    if (!isMinimized) {
      cancelScheduledBodySuggestion()
      removeGhostSuggestion()
      if (editorRef.current) {
        setBody(editorRef.current.innerHTML)
      }
    }
    setIsMinimized(!isMinimized)
  }

  const handleSend = (e: React.FormEvent) => {
    e.preventDefault()
    if (!to.trim()) {
      setError(t('composer.errors.noRecipient'))
      return
    }

    const currentContent = getCurrentBody()
    if (!currentContent.trim() && attachments.length === 0) {
      setError(t('composer.errors.emptyBody'))
      return
    }

    const payload: SendEmailPayload = {
      accountId: selectedAccountId,
      to: to.trim(),
      subject: subject.trim() || t('composer.defaultSubject'),
      body: currentContent,
      isHtml: isHtml || inferIsHtml(currentContent),
      cc: cc.trim() || undefined,
      bcc: bcc.trim() || undefined,
      inReplyTo: initialData?.inReplyTo,
      references: initialData?.references,
      attachments: attachments.length > 0 ? attachments : undefined,
      draftId,
      draftFolder,
      draftUid
    }
    saveRecipient(to.trim())
    if (subject.trim()) {
      subjectHistoryStore.save(subject.trim())
    }
    const cleanBodyLines = currentContent
      .replace(/<[^>]+>/g, '\n')
      .split('\n')
      .map((s) => s.trim())
      .filter((s) => s.length >= 4 && s.length <= 150)
    cleanBodyLines.forEach((line) => {
      bodyHistoryStore.save(line)
    })
    setError(null)
    closeAndSendInBackground(onClose, () => onSend(payload))
  }

  const restoreSelectionRangeForMenu = (): Range | null => {
    const editor = editorRef.current
    if (!editor) return null
    editor.focus()
    restoreSelection()
    const sel = window.getSelection()
    if (!sel || sel.rangeCount === 0) return null
    const range = sel.getRangeAt(0)
    return editor.contains(range.commonAncestorContainer) ? range : null
  }

  const writeRangeToClipboard = async (range: Range): Promise<boolean> => {
    try {
      const selectedText = range.toString()
      const container = document.createElement('div')
      container.appendChild(range.cloneContents())
      const html = container.innerHTML
      const clipboard: Clipboard | undefined =
        typeof navigator !== 'undefined' ? navigator.clipboard : undefined
      if (clipboard) {
        type ClipboardItemCtor = new (
          items: Record<string, string | Blob | PromiseLike<string | Blob>>
        ) => ClipboardItem
        const clipboardItemScope = globalThis as {
          ClipboardItem?: ClipboardItemCtor
        }
        const ClipboardItemCtor = clipboardItemScope.ClipboardItem
        if (typeof clipboard.write === 'function' && typeof ClipboardItemCtor === 'function') {
          try {
            await clipboard.write([
              new ClipboardItemCtor({
                'text/html': new Blob([html], { type: 'text/html' }),
                'text/plain': new Blob([selectedText], { type: 'text/plain' })
              })
            ])
            return true
          } catch {
            // Try the plain-text API before the legacy fallback.
          }
        }
        if (typeof clipboard.writeText === 'function') {
          await clipboard.writeText(selectedText)
          return true
        }
      }
    } catch {}
    // Legacy fallback only for embedded webviews without async clipboard.
    try {
      return document.execCommand('copy')
    } catch {
      return false
    }
  }

  const copySelectionFromMenu = async () => {
    const range = restoreSelectionRangeForMenu()
    if (!range || range.collapsed) return
    await writeRangeToClipboard(range)
  }

  const cutSelectionFromMenu = async () => {
    const editor = editorRef.current
    const range = restoreSelectionRangeForMenu()
    if (!editor || !range || range.collapsed) return
    const copied = await writeRangeToClipboard(range)
    if (!copied) return
    if (!editor.contains(range.commonAncestorContainer)) return
    range.deleteContents()
    range.collapse(true)
    const sel = window.getSelection()
    if (sel) {
      sel.removeAllRanges()
      sel.addRange(range)
    }
    savedSelectionRef.current = range.cloneRange()
    editor.dispatchEvent(new Event('input', { bubbles: true }))
  }

  const selectAllEditorContent = () => {
    const editor = editorRef.current
    if (!editor) return
    editor.focus()
    removeGhostSuggestion()
    cancelScheduledBodySuggestion()
    const sel = window.getSelection()
    if (!sel) return
    const range = document.createRange()
    range.selectNodeContents(editor)
    sel.removeAllRanges()
    sel.addRange(range)
    savedSelectionRef.current = range.cloneRange()
  }

  const removeFormattingFromSelection = () => {
    const editor = editorRef.current
    if (!editor) return
    removeGhostSuggestion()
    cancelScheduledBodySuggestion()
    const range = restoreSelectionRangeForMenu()
    if (!range || range.collapsed) return
    const fragment = range.extractContents()
    const formatTags = new Set([
      'B',
      'STRONG',
      'I',
      'EM',
      'U',
      'S',
      'STRIKE',
      'SPAN',
      'FONT',
      'SUB',
      'SUP',
      'MARK',
      'SMALL',
      'BIG'
    ])
    const elements: Element[] = []
    const collect = (node: Node) => {
      if (node.nodeType === Node.ELEMENT_NODE) {
        elements.push(node as Element)
        node.childNodes.forEach((child) => collect(child))
      }
    }
    fragment.childNodes.forEach((child) => collect(child))
    for (const el of elements) {
      if (!el.parentNode) continue
      if (formatTags.has(el.tagName)) {
        while (el.firstChild) el.parentNode.insertBefore(el.firstChild, el)
        el.parentNode.removeChild(el)
      } else {
        el.removeAttribute('style')
        el.removeAttribute('class')
        el.removeAttribute('color')
        el.removeAttribute('face')
        el.removeAttribute('size')
        el.removeAttribute('align')
      }
    }
    const firstNode = fragment.firstChild
    const lastNode = fragment.lastChild
    range.insertNode(fragment)
    if (firstNode && lastNode) {
      const newRange = document.createRange()
      newRange.setStartBefore(firstNode)
      newRange.setEndAfter(lastNode)
      const sel = window.getSelection()
      if (sel) {
        sel.removeAllRanges()
        sel.addRange(newRange)
        savedSelectionRef.current = newRange.cloneRange()
      }
    }
    editor.dispatchEvent(new Event('input', { bubbles: true }))
  }

  const filteredRecipients = recentRecipients.filter((r) => {
    if (!to.trim()) return true
    const q = to.toLowerCase()
    return r.email.toLowerCase().includes(q) || (r.name && r.name.toLowerCase().includes(q))
  })

  const totalAttachmentsSize = attachments.reduce((sum, a) => sum + (a.size || 0), 0)

  // Composer is a non-modal dialog: Escape closes only the topmost popover or
  // the composer itself, while the image lightbox below traps focus as a modal.
  useOverlayLayer({
    active: isOpen,
    priority: OVERLAY_PRIORITY.composer,
    onEscape: () => {
      if (showToAutofill) {
        setShowToAutofill(false)
      } else if (bodyContextMenu || recipientContextMenu) {
        setBodyContextMenu(null)
        setRecipientContextMenu(null)
      } else {
        handleCloseSaveDraftRef.current()
      }
      return true
    },
    initialFocusRef: toInputRef,
    restoreFocus: true
  })

  useOverlayLayer({
    active: isOpen && Boolean(previewImage),
    priority: OVERLAY_PRIORITY.lightbox,
    onEscape: () => {
      setPreviewImage(null)
      return true
    },
    trapFocus: true,
    containerRef: lightboxRef,
    initialFocusRef: lightboxCloseRef,
    restoreFocus: true
  })

  if (!isOpen) return null

  // Full-area image lightbox: portalized into the host overlay root (or body
  // as an `absolute inset-0` fallback) so it covers the content area only,
  // never the host sidebar/title bar.
  const imageLightbox = previewImage ? (
    <div
      onClick={() => setPreviewImage(null)}
      className="absolute inset-0 z-[60] bg-bg/80 backdrop-blur-sm flex items-center justify-center p-6 animate-fade-in cursor-zoom-out"
      role="presentation"
    >
      <div
        ref={lightboxRef}
        role="dialog"
        aria-modal="true"
        aria-label={previewImage.name}
        tabIndex={-1}
        onClick={(e) => e.stopPropagation()}
        className="bg-card border border-border rounded-2xl shadow-glass-lg max-w-2xl max-h-[80vh] overflow-hidden flex flex-col cursor-default animate-scale-up outline-none"
      >
        <div className="flex items-center justify-between px-4 py-2.5 bg-sidebar border-b border-border select-none">
          <span className="text-xs font-semibold text-text truncate">{previewImage.name}</span>
          <button
            ref={lightboxCloseRef}
            type="button"
            onClick={() => setPreviewImage(null)}
            className="p-1 rounded-lg hover:bg-input text-text-muted hover:text-text transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-info"
            title={t('composer.close')}
            aria-label={t('composer.close')}
          >
            <XMarkIcon className="w-4 h-4" />
          </button>
        </div>
        <div className="p-4 flex items-center justify-center overflow-auto bg-sidebar/20">
          <img
            src={previewImage.url}
            alt={previewImage.name}
            className="max-h-[60vh] max-w-full object-contain rounded-lg shadow-sm"
          />
        </div>
      </div>
    </div>
  ) : null

  return (
    <div
      onDragEnter={handleDragEnter}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
      role="dialog"
      aria-label={t('composer.newMessage')}
      style={
        isMinimized
          ? { width: 'clamp(260px, 20vw, 320px)', height: 44 }
          : { width: 'clamp(500px, 36vw, 620px)', maxWidth: 'calc(100vw - 24px)', height: 'clamp(395px, 56.5vh, 520px)', maxHeight: 'calc(100vh - 32px)' }
      }
      className={`fixed z-50 bg-card border border-border shadow-glass-lg overflow-hidden flex flex-col transition-all duration-200 ${
        isMinimized
          ? 'top-auto left-auto translate-x-0 translate-y-0 bottom-0 right-2 rounded-t-xl'
          : 'top-auto left-auto translate-x-0 translate-y-0 bottom-0 right-2 rounded-t-xl animate-slide-up'
      }`}
    >
      {/* Hidden File Inputs */}
      <input
        ref={fileInputRef}
        type="file"
        multiple
        className="hidden"
        onChange={(e) => {
          if (e.target.files && e.target.files.length > 0) {
            addFilesAsAttachments(e.target.files)
            e.target.value = ''
          }
        }}
      />
      <input
        ref={imageInputRef}
        type="file"
        accept="image/*"
        multiple
        className="hidden"
        onChange={(e) => {
          if (e.target.files && e.target.files.length > 0) {
            addFilesAsAttachments(e.target.files)
            e.target.value = ''
          }
        }}
      />
      <input
        ref={imageInputInlineRef}
        type="file"
        accept="image/*"
        className="hidden"
        onChange={(e) => {
          if (e.target.files && e.target.files.length > 0) {
            const file = e.target.files[0]
            readInlineImageFile(file)
            e.target.value = ''
          }
        }}
      />

      {/* Visual Drop Overlay (Drag to attach) */}
      {isDraggingOver && (
        <div className="absolute inset-0 z-50 bg-bg/90 backdrop-blur-xs border-2 border-dashed border-info flex flex-col items-center justify-center gap-3 p-6 text-center animate-fade-in pointer-events-none">
          <div className="w-14 h-14 rounded-2xl bg-info/15 border border-info/30 flex items-center justify-center text-info animate-pulse shadow-glass-sm">
            <ArrowUpTrayIcon className="w-7 h-7" />
          </div>
          <div>
            <p className="text-sm font-semibold text-text">{t('composer.dropTitle')}</p>
            <p className="text-xs text-text-muted mt-0.5">{t('composer.dropSubtitle')}</p>
          </div>
        </div>
      )}

      {/* Header Bar */}
      <div className="flex items-center justify-between px-4 py-2.5 border-b border-border bg-sidebar text-text select-none">
        <span className="text-xs font-semibold truncate">
          {subject.trim() ? subject : t('composer.newMessage')}
        </span>

        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={handleToggleMinimize}
            className="p-1 rounded hover:bg-input text-text-muted hover:text-text transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-info"
            title={isMinimized ? t('composer.restore') : t('composer.minimize')}
            aria-label={isMinimized ? t('composer.restore') : t('composer.minimize')}
          >
            <MinusIcon className="w-3.5 h-3.5" />
          </button>

          <button
            type="button"
            onClick={handleCloseSaveDraft}
            className="p-1 rounded hover:bg-input text-text-muted hover:text-text transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-info"
            title={t('composer.close')}
            aria-label={t('composer.close')}
          >
            <XMarkIcon className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>

      {/* Body (hidden when minimized) */}
      {!isMinimized && (
        <form
          onSubmit={handleSend}
          style={{ width: '100%', maxWidth: '100%', minWidth: 0, height: '100%', flex: 1, display: 'flex', flexDirection: 'column', overflow: 'hidden' }}
          className="flex-1 flex flex-col overflow-hidden text-xs min-w-0 max-w-full"
        >
          {/* Account Selector (From) */}
          <div className="flex items-center px-4 py-2 border-b border-border/40 gap-2 bg-input/10">
            <label htmlFor="composer-from" className="text-text-muted font-medium w-12 shrink-0">{t('composer.from')}</label>
            <select
              id="composer-from"
              value={selectedAccountId}
              onChange={(e) => setSelectedAccountId(e.target.value)}
              className="flex-1 bg-transparent border-none text-text text-xs outline-none focus:outline-none cursor-pointer"
            >
              {accounts.map((acc) => (
                <option key={acc.id} value={acc.id} className="bg-card text-text">
                  {acc.name ? `${acc.name} <${acc.email}>` : acc.email}
                </option>
              ))}
            </select>
          </div>

          {/* To Field with Autocomplete */}
          <div className="flex items-center px-4 py-2 border-b border-border/40 gap-2 relative">
            <label htmlFor="composer-to" className="text-text-muted font-medium w-12 shrink-0">{t('composer.to')}</label>
            <input
              ref={toInputRef}
              id="composer-to"
              type="email"
              required
              autoComplete="off"
              value={to}
              onFocus={() => setShowToAutofill(true)}
              onChange={(e) => {
                setTo(e.target.value)
                setShowToAutofill(true)
              }}
              placeholder={t('composer.toPlaceholder')}
              className="flex-1 bg-transparent border-none text-text placeholder:text-text-muted outline-none focus:outline-none text-xs"
            />
            <div className="flex items-center gap-1 text-[11px] text-text-muted">
              {!showCc && (
                <button
                  type="button"
                  onClick={() => setShowCc(true)}
                  className="hover:text-text hover:underline"
                >
                  {t('composer.cc')}
                </button>
              )}
              {!showBcc && (
                <button
                  type="button"
                  onClick={() => setShowBcc(true)}
                  className="hover:text-text hover:underline ml-1"
                >
                  {t('composer.bcc')}
                </button>
              )}
            </div>

            {/* Recipient Autocomplete Dropdown */}
            {showToAutofill && filteredRecipients.length > 0 && (
              <div
                ref={toAutofillRef}
                className="absolute left-16 right-4 top-full mt-1 z-50 bg-card border border-border rounded-xl shadow-glass-lg overflow-hidden py-1 max-h-48 overflow-y-auto animate-fade-in"
              >
                {filteredRecipients.map((item) => (
                  <div
                    key={item.email}
                    onContextMenu={(e) => {
                      e.preventDefault()
                      e.stopPropagation()
                      setRecipientContextMenu({ visible: true, x: e.clientX, y: e.clientY, email: item.email })
                    }}
                    className="group relative flex items-center justify-between hover:bg-input transition-colors select-none text-xs"
                  >
                    <button
                      type="button"
                      onClick={() => {
                        setTo(item.email)
                        setShowToAutofill(false)
                      }}
                      className="flex flex-1 min-w-0 items-center gap-2 px-3 py-2 text-left cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-info"
                    >
                      <div className="flex items-center gap-2 truncate">
                        <div className="w-5 h-5 rounded-full bg-sidebar flex items-center justify-center shrink-0 border border-border/60">
                          <UserIcon className="w-3 h-3 text-text-muted" />
                        </div>
                        <div className="truncate">
                          <span className="font-medium text-text">{item.email}</span>
                          {item.name && (
                            <span className="text-[10px] text-text-muted ml-1.5 font-normal">({item.name})</span>
                          )}
                        </div>
                      </div>
                    </button>
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation()
                        const updated = deleteRecipient(item.email)
                        setRecentRecipients(updated)
                      }}
                      title={t('composer.autofill.delete')}
                      aria-label={t('composer.autofill.delete')}
                      className="mr-2 p-1 rounded text-text-muted hover:text-error opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 focus-visible:opacity-100 transition-opacity cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-info"
                    >
                      <TrashIcon className="w-3.5 h-3.5" />
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* Optional Cc Field */}
          {showCc && (
            <div className="flex items-center px-4 py-2 border-b border-border/40 gap-2 animate-fade-in">
              <label htmlFor="composer-cc" className="text-text-muted font-medium w-12 shrink-0">{t('composer.cc')}</label>
              <input
                id="composer-cc"
                type="text"
                autoComplete="off"
                value={cc}
                onChange={(e) => setCc(e.target.value)}
                placeholder={t('composer.ccPlaceholder')}
                className="flex-1 bg-transparent border-none text-text placeholder:text-text-muted outline-none focus:outline-none text-xs"
              />
            </div>
          )}

          {/* Optional Bcc Field */}
          {showBcc && (
            <div className="flex items-center px-4 py-2 border-b border-border/40 gap-2 animate-fade-in">
              <label htmlFor="composer-bcc" className="text-text-muted font-medium w-12 shrink-0">{t('composer.bcc')}</label>
              <input
                id="composer-bcc"
                type="text"
                autoComplete="off"
                value={bcc}
                onChange={(e) => setBcc(e.target.value)}
                placeholder={t('composer.bccPlaceholder')}
                className="flex-1 bg-transparent border-none text-text placeholder:text-text-muted outline-none focus:outline-none text-xs"
              />
            </div>
          )}

          {/* Subject Field */}
          <div className="flex items-center px-4 py-2 border-b border-border/40 gap-2">
            <label htmlFor="composer-subject" className="text-text-muted font-medium w-12 shrink-0">{t('composer.subject')}</label>
            <AutocompleteInput
              id="composer-subject"
              type="text"
              value={subject}
              onChange={(e: React.ChangeEvent<HTMLInputElement>) => setSubject(e.target.value)}
              placeholder={t('composer.subjectPlaceholder')}
              autocompleteOptions={{
                namespace: 'emails:subject',
                maxEntries: 100
              }}
              containerClassName="flex-1 min-w-0"
              ghostClassName="text-text-muted/30 select-none text-xs font-medium"
              className="flex-1 bg-transparent border-none text-text placeholder:text-text-muted outline-none focus:outline-none text-xs font-medium"
            />
          </div>

          {/* Error notice */}
          {error && (
            <div className="px-4 py-2 bg-input/40 border-b border-border text-xs text-text">
              {error}
            </div>
          )}

          {/* Gmail-Style Rich ContentEditable Editor */}
          <div
            style={{ width: '100%', maxWidth: '100%', minWidth: 0, flex: 1, display: 'flex', flexDirection: 'column', overflowY: 'auto', overflowX: 'hidden' }}
            className="flex-1 p-4 overflow-y-auto overflow-x-hidden relative flex flex-col min-w-0 max-w-full"
          >
            <div
              ref={editorRef}
              contentEditable
              role="textbox"
              aria-multiline="true"
              aria-label={t('composer.bodyLabel')}
              data-placeholder={t('composer.bodyPlaceholder')}
              suppressContentEditableWarning
              onClick={handleEditorClick}
              onKeyDown={handleEditorKeyDown}
              onBlur={() => {
                cancelScheduledBodySuggestion()
                removeGhostSuggestion()
              }}
              onInput={() => {
                if (!editorRef.current) return
                // UI-04: do not re-serialize the editor into React state or
                // parse history on every keystroke; body is read on demand by
                // getCurrentBody() and suggestions are debounced.
                cancelScheduledBodySuggestion()
                removeGhostSuggestion()
                scheduleBodySuggestion()
              }}
              onKeyUp={saveSelection}
              onMouseUp={saveSelection}
              onPaste={handlePaste}
              onContextMenu={(e) => {
                e.preventDefault()
                removeGhostSuggestion()
                cancelScheduledBodySuggestion()
                saveSelection()
                setBodyContextMenu({ visible: true, x: e.clientX, y: e.clientY })
              }}
              style={{
                outline: 'none',
                border: 'none',
                boxShadow: 'none',
                wordBreak: 'break-all',
                overflowWrap: 'anywhere',
                whiteSpace: 'pre-wrap',
                width: '100%',
                maxWidth: '100%',
                minWidth: 0,
                flex: 1,
                minHeight: 100,
                boxSizing: 'border-box',
                overflowX: 'hidden'
              }}
              className="w-full flex-1 bg-transparent text-text outline-none focus:outline-none ring-0 focus:ring-0 border-none text-xs leading-relaxed font-sans cursor-text [&:empty]:before:content-[attr(data-placeholder)] [&:empty]:before:text-text-muted [&:empty]:before:pointer-events-none"
            />
          </div>

          {/* Attachments Section Tray */}
          {attachments.length > 0 && (
            <div className="px-4 py-2.5 border-t border-border/60 bg-sidebar/30 max-h-36 overflow-y-auto">
              <div className="flex items-center justify-between mb-2">
                <span className="text-[11px] font-semibold text-text-muted flex items-center gap-1.5">
                  <PaperClipIcon className="w-3.5 h-3.5" />
                  {t('composer.attachments', { count: attachments.length })}
                </span>
                {totalAttachmentsSize > 0 && (
                  <span className="text-[10px] text-text-muted">
                    {t('composer.total', { size: formatFileSize(totalAttachmentsSize) })}
                  </span>
                )}
              </div>

              <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
                {attachments.map((att) => {
                  const isImage = (att.contentType || '').startsWith('image/') || Boolean(att.previewUrl)
                  const fileInfo = getAttachmentFileInfo(att.filename, att.contentType || '')

                  return (
                    <div
                      key={att.id}
                      className="group relative flex items-center gap-2.5 p-2 rounded-xl bg-card border border-border/80 shadow-xs hover:border-info/50 transition-all overflow-hidden"
                    >
                      {/* Image Thumbnail or File Icon */}
                      {isImage && att.previewUrl ? (
                        <button
                          type="button"
                          onClick={() => setPreviewImage({ url: att.previewUrl!, name: att.filename })}
                          title={t('composer.preview.clickToEnlarge')}
                          aria-label={`${att.filename} — ${t('composer.preview.clickToEnlarge')}`}
                          className="group/thumb w-9 h-9 rounded-lg overflow-hidden bg-sidebar shrink-0 border border-border/40 cursor-pointer relative focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-info"
                        >
                          <img
                            src={att.previewUrl}
                            alt={att.filename}
                            className="w-full h-full object-cover"
                          />
                          <div className="absolute inset-0 bg-bg/50 opacity-0 group-hover/thumb:opacity-100 group-focus-within/thumb:opacity-100 group-focus/thumb:opacity-100 flex items-center justify-center transition-opacity text-text">
                            <EyeIcon className="w-3.5 h-3.5" />
                          </div>
                        </button>
                      ) : (
                        <div className="w-9 h-9 rounded-lg bg-sidebar flex items-center justify-center shrink-0 border border-border/40">
                          <OfficialFileIcon category={fileInfo.category} className="w-4 h-4" />
                        </div>
                      )}

                      {/* File Details */}
                      <div className="flex-1 min-w-0 pr-6">
                        <p className="text-xs font-medium text-text truncate" title={att.filename}>
                          {att.filename}
                        </p>
                        <p className="text-[10px] text-text-muted mt-0.5">
                          {att.size && att.size > 0 ? formatFileSize(att.size) : isImage ? t('composer.attachment.imageFallback') : fileInfo.label}
                        </p>
                      </div>

                      {/* Remove Button (top-right corner) */}
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation()
                          if (att.id) removeAttachment(att.id)
                        }}
                        className="absolute top-1 right-1 w-5 h-5 rounded-full bg-input/80 hover:bg-error text-text-muted hover:text-white flex items-center justify-center transition-all z-10 cursor-pointer shadow-xs border border-border/60 hover:border-transparent"
                        title={t('composer.preview.remove')}
                        aria-label={t('composer.preview.remove')}
                      >
                        <XMarkIcon className="w-3 h-3 stroke-[2.5]" />
                      </button>
                    </div>
                  )
                })}
              </div>
            </div>
          )}

          {/* Bottom Toolbar & Send Button */}
          <div className="flex items-center justify-between px-3 py-2 border-t border-border bg-sidebar/40">
            <div className="flex items-center gap-1.5">
              <button
                type="submit"
                disabled={!to.trim()}
                className="flex items-center gap-1.5 px-3.5 py-1.5 rounded-xl font-semibold text-xs bg-info text-white shadow-glass-sm hover:opacity-90 active:scale-95 disabled:opacity-50 disabled:pointer-events-none transition-all"
              >
                <PaperAirplaneIcon className="w-3.5 h-3.5 stroke-2" />
                <span>{t('composer.send')}</span>
              </button>

              <div className="h-4 w-px bg-border/60 mx-0.5" />

              {/* Attach File Button (To Attachment Tray) */}
              <button
                type="button"
                onClick={() => fileInputRef.current?.click()}
                disabled={isProcessingAttachments}
                className="p-1.5 rounded-lg text-text-muted hover:text-text hover:bg-input transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-info"
                title={t('composer.attachFiles')}
                aria-label={t('composer.attachFiles')}
              >
                <PaperClipIcon className="w-4 h-4" />
              </button>

              {/* Insert Inline Image Button */}
              <button
                type="button"
                onClick={() => imageInputInlineRef.current?.click()}
                disabled={isProcessingAttachments}
                className="p-1.5 rounded-lg text-text-muted hover:text-text hover:bg-input transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-info"
                title={t('composer.insertImage')}
                aria-label={t('composer.insertImage')}
              >
                <PhotoIcon className="w-4 h-4" />
              </button>

              {isProcessingAttachments && (
                <div className="flex items-center gap-1 text-[11px] text-text-muted">
                  <div className="w-3 h-3 border-2 border-info border-t-transparent rounded-full animate-spin" />
                </div>
              )}

              <div className="h-4 w-px bg-border/60 mx-0.5" />

              <label className="flex items-center gap-1 text-xs text-text-muted cursor-pointer hover:text-text select-none" title={t('composer.htmlTitle')}>
                <input
                  type="checkbox"
                  checked={isHtml}
                  onChange={(e) => setIsHtml(e.target.checked)}
                  className="rounded border-border accent-info"
                />
                <span>HTML</span>
              </label>
            </div>

            <button
              type="button"
              onClick={handleDiscard}
              className="p-1.5 rounded-lg hover:bg-input text-text-muted hover:text-text transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-info"
              title={t('composer.discard')}
              aria-label={t('composer.discard')}
            >
              <TrashIcon className="w-4 h-4" />
            </button>
          </div>
        </form>
      )}

      {/* Image Lightbox Preview Modal (portalized full-area overlay) */}
      {imageLightbox && createPortal(imageLightbox, overlayRoot ?? document.body)}

      {/* Body Editor Context Menu (Right Click) */}
      {bodyContextMenu && bodyContextMenu.visible && (
        <ContextMenu
          x={bodyContextMenu.x}
          y={bodyContextMenu.y}
          onClose={() => setBodyContextMenu(null)}
          items={[
            {
              id: 'paste',
              label: t('composer.menu.paste'),
              shortcut: 'Ctrl+V',
              onClick: handleContextMenuPaste
            },
            {
              id: 'copy',
              label: t('composer.menu.copy'),
              shortcut: 'Ctrl+C',
              disabled: !(savedSelectionRef.current && !savedSelectionRef.current.collapsed),
              onClick: () => {
                void copySelectionFromMenu()
              }
            },
            {
              id: 'cut',
              label: t('composer.menu.cut'),
              shortcut: 'Ctrl+X',
              disabled: !(savedSelectionRef.current && !savedSelectionRef.current.collapsed),
              onClick: () => {
                void cutSelectionFromMenu()
              }
            },
            {
              id: 'insert-inline-img',
              label: t('composer.menu.insertImage'),
              onClick: () => {
                imageInputInlineRef.current?.click()
              }
            },
            {
              id: 'attach-file',
              label: t('composer.menu.attachFile'),
              onClick: () => {
                fileInputRef.current?.click()
              }
            },
            {
              id: 'select-all',
              label: t('composer.menu.selectAll'),
              shortcut: 'Ctrl+A',
              onClick: selectAllEditorContent
            },
            {
              id: 'clear-formatting',
              label: t('composer.menu.clearFormatting'),
              onClick: removeFormattingFromSelection
            }
          ]}
          minWidth={220}
        />
      )}

      {/* Recipient Context Menu */}
      {recipientContextMenu && recipientContextMenu.visible && (
        <ContextMenu
          x={recipientContextMenu.x}
          y={recipientContextMenu.y}
          onClose={() => setRecipientContextMenu(null)}
          items={[
            {
              id: 'delete-recipient',
              label: t('composer.autofill.delete'),
              shortcut: 'Del',
              danger: true,
              onClick: () => {
                const updated = deleteRecipient(recipientContextMenu.email)
                setRecentRecipients(updated)
              }
            }
          ]}
          minWidth={200}
        />
      )}
    </div>
  )
}

export const EmailComposer: React.FC<EmailComposerProps> = (props) => {
  // Closed composer is not mounted at all: no hooks, effects, document
  // listeners, history stores or locale subscription while hidden.
  if (!props.isOpen) return null
  return <EmailComposerPanel {...props} />
}

export default EmailComposer
