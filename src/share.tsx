import React, { useEffect, useMemo, useRef, useState } from 'react'
import {
  PaperAirplaneIcon,
  CheckCircleIcon,
  DocumentDuplicateIcon,
  ArrowPathIcon,
  XMarkIcon
} from '@heroicons/react/24/outline'
import { emailApi } from './services/api'
import { useExtensionLocale } from './services/i18n'
import type { SendEmailPayload } from './services/types'

export interface ShareFile {
  name: string
  path?: string
  dataUrl?: string
  mimeType?: string
  size?: number
}

export interface ShareAttachment {
  filename: string
  contentType?: string
  /** Data URL (or base64 payload) accepted by the backend/runtime `send_email` tool. */
  content?: string
  /** Local path alias; the backend only accepts paths inside the extension attachment cache. */
  path?: string
}

interface ShareProps {
  payload: {
    title?: string
    text?: string
    url?: string
    files?: ShareFile[]
    [key: string]: unknown
  }
  onClose: () => void
  onBack: () => void
  onSuccess?: () => void
}

/**
 * Maps host share files (`path`/`dataUrl`) to the attachment contract accepted
 * by the email worker: `filename`, optional `contentType`, and either
 * `content` (data URL/base64) or `path` for local files.
 * `dataUrl` wins when both are present because it does not depend on a path
 * being readable by the worker.
 */
export function mapShareFilesToAttachments(files?: ShareFile[] | null): ShareAttachment[] {
  if (!Array.isArray(files)) return []
  const attachments: ShareAttachment[] = []
  for (const file of files) {
    if (!file || typeof file !== 'object') continue
    const dataUrl = typeof file.dataUrl === 'string' ? file.dataUrl.trim() : ''
    const localPath = typeof file.path === 'string' ? file.path.trim() : ''
    if (!dataUrl && !localPath) continue
    const rawName = typeof file.name === 'string' ? file.name.trim() : ''
    const attachment: ShareAttachment = {
      filename: rawName || 'anexo'
    }
    if (typeof file.mimeType === 'string' && file.mimeType.trim()) {
      attachment.contentType = file.mimeType.trim()
    }
    if (dataUrl) {
      attachment.content = dataUrl
    } else {
      attachment.path = localPath
    }
    attachments.push(attachment)
  }
  return attachments
}

export default function EmailShareCard({
  payload,
  onClose,
  onBack,
  onSuccess
}: ShareProps): React.JSX.Element {
  const { t } = useExtensionLocale()
  const initialSubject = payload.title || t('share.defaultSubject')

  const initialBody = useMemo(() => {
    const parts: string[] = []
    if (payload.text) parts.push(payload.text)
    if (payload.url) parts.push(payload.url)
    return parts.join('\n\n')
  }, [payload])

  const [to, setTo] = useState('')
  const [subject, setSubject] = useState(initialSubject)
  const [body, setBody] = useState(initialBody)
  const [sending, setSending] = useState(false)
  const [sentSuccess, setSentSuccess] = useState(false)
  const [errorMessage, setErrorMessage] = useState<string | null>(null)
  const successTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      if (successTimerRef.current !== null) {
        clearTimeout(successTimerRef.current)
        successTimerRef.current = null
      }
    }
  }, [])

  const handleSend = async () => {
    if (!to.trim()) {
      setErrorMessage(t('share.errors.recipientRequired'))
      return
    }
    if (!subject.trim()) {
      setErrorMessage(t('share.errors.subjectRequired'))
      return
    }

    setSending(true)
    setErrorMessage(null)

    try {
      const attachments = mapShareFilesToAttachments(payload.files)
      const args: SendEmailPayload = {
        to: to.trim(),
        subject: subject.trim(),
        body: body.trim()
      }
      if (attachments.length > 0) args.attachments = attachments

      const res = await emailApi.sendEmail(args)
      if (!mountedRef.current) return
      if (res?.ok) {
        setSentSuccess(true)
        if (successTimerRef.current !== null) clearTimeout(successTimerRef.current)
        successTimerRef.current = setTimeout(() => {
          successTimerRef.current = null
          onSuccess?.()
        }, 1200)
      } else {
        setErrorMessage(res?.error || t('share.errors.sendFailed'))
      }
    } catch {
      if (mountedRef.current) setErrorMessage(t('share.errors.unexpected'))
    } finally {
      if (mountedRef.current) setSending(false)
    }
  }

  if (sentSuccess) {
    return (
      <div className="flex flex-col items-center justify-center py-10 text-center space-y-3 animate-zoom-in">
        <div className="w-14 h-14 rounded-full bg-success/15 text-success flex items-center justify-center">
          <CheckCircleIcon className="w-8 h-8" />
        </div>
        <h3 className="text-base font-semibold text-text">{t('share.success.title')}</h3>
        <p className="text-xs text-text-muted">{t('share.success.message', { to })}</p>
      </div>
    )
  }

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between gap-2">
        <h3 className="text-sm font-semibold text-text truncate">{t('share.title')}</h3>
        <button
          type="button"
          onClick={onClose}
          disabled={sending}
          title={t('share.close')}
          aria-label={t('share.close')}
          className="p-1 -mr-1 text-text-muted hover:text-text hover:bg-input rounded-md transition-colors cursor-pointer disabled:opacity-50"
        >
          <XMarkIcon className="w-4 h-4" />
        </button>
      </div>

      {/* Destinatário */}
      <div className="space-y-1.5">
        <label className="text-xs font-medium text-text-muted">{t('share.field.to')}</label>
        <input
          type="email"
          value={to}
          onChange={(e) => setTo(e.target.value)}
          placeholder={t('share.placeholder.to')}
          className="w-full px-3 py-1.5 bg-input border border-border rounded-lg text-xs text-text placeholder:text-text-muted/60 focus:outline-none focus:border-border-hover"
        />
      </div>

      {/* Assunto */}
      <div className="space-y-1.5">
        <label className="text-xs font-medium text-text-muted">{t('share.field.subject')}</label>
        <input
          type="text"
          value={subject}
          onChange={(e) => setSubject(e.target.value)}
          placeholder={t('share.placeholder.subject')}
          className="w-full px-3 py-1.5 bg-input border border-border rounded-lg text-xs text-text placeholder:text-text-muted/60 focus:outline-none focus:border-border-hover font-medium"
        />
      </div>

      {/* Mensagem / Corpo */}
      <div className="space-y-1.5">
        <label className="text-xs font-medium text-text-muted">{t('share.field.message')}</label>
        <textarea
          rows={4}
          value={body}
          onChange={(e) => setBody(e.target.value)}
          placeholder={t('share.placeholder.message')}
          className="w-full p-2.5 bg-input border border-border rounded-lg text-xs text-text placeholder:text-text-muted/60 focus:outline-none focus:border-border-hover resize-none leading-relaxed"
        />
      </div>

      {/* Anexos */}
      {payload.files && payload.files.length > 0 && (
        <div className="p-2 bg-sidebar border border-border rounded-lg flex items-center gap-2">
          <DocumentDuplicateIcon className="w-3.5 h-3.5 text-info shrink-0" />
          <span className="text-xs text-text truncate">
            {payload.files.length === 1
              ? payload.files[0].name
              : t('share.attachments.many', { count: payload.files.length })}
          </span>
        </div>
      )}

      {/* Erro */}
      {errorMessage && (
        <div className="p-2 bg-error/10 border border-error/20 rounded-lg text-xs text-error">
          {errorMessage}
        </div>
      )}

      {/* Botões de Ação */}
      <div className="flex items-center justify-end gap-2 pt-1">
        <button
          type="button"
          onClick={onBack}
          disabled={sending}
          className="px-3 py-1.5 text-xs font-medium text-text-muted hover:text-text hover:bg-input rounded-lg transition-colors cursor-pointer"
        >
          {t('share.actions.back')}
        </button>

        <button
          type="button"
          onClick={handleSend}
          disabled={sending || !to.trim() || !subject.trim()}
          className="inline-flex items-center gap-1.5 px-3.5 py-1.5 bg-info text-white font-medium text-xs rounded-lg hover:opacity-95 active:scale-[0.98] transition-all cursor-pointer disabled:opacity-50"
        >
          {sending ? (
            <>
              <ArrowPathIcon className="w-3.5 h-3.5 animate-spin" />
              <span>{t('share.actions.sending')}</span>
            </>
          ) : (
            <>
              <PaperAirplaneIcon className="w-3.5 h-3.5" />
              <span>{t('share.actions.send')}</span>
            </>
          )}
        </button>
      </div>
    </div>
  )
}
