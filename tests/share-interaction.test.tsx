// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('momai:sdk', () => ({ default: {} }))
vi.mock('../src/services/api', () => ({
  emailApi: { sendEmail: vi.fn() }
}))

import EmailShareCard from '../src/share'
import { emailApi } from '../src/services/api'
import { deferred, flushMicrotasks } from './helpers/async'
import { setGlobalLocale, setGlobalSdk } from './helpers/globals'

const sendEmailMock = vi.mocked(emailApi.sendEmail)

function fillRecipient(container: HTMLElement, value = 'dest@example.com'): void {
  const input = container.querySelector('input[type="email"]')
  if (!input) throw new Error('recipient input not found')
  fireEvent.change(input, { target: { value } })
}

describe('EmailShareCard interactions', () => {
  beforeEach(() => {
    setGlobalLocale('en-US')
    sendEmailMock.mockReset()
  })

  afterEach(() => {
    vi.useRealTimers()
    setGlobalSdk(undefined)
    cleanup()
  })

  it('sends the mapped payload with attachments and shows the localized success state', async () => {
    sendEmailMock.mockResolvedValue({ ok: true, messageId: '<sent@example.com>' })
    const onClose = vi.fn()
    const onBack = vi.fn()
    const { container } = render(
      <EmailShareCard
        payload={{
          title: 'Report',
          text: 'Hello there',
          url: 'https://example.com',
          files: [
            {
              name: 'one.pdf',
              mimeType: 'application/pdf',
              dataUrl: 'data:application/pdf;base64,AAA'
            }
          ]
        }}
        onClose={onClose}
        onBack={onBack}
      />
    )

    fillRecipient(container)
    fireEvent.click(screen.getByRole('button', { name: 'Send Email' }))

    expect(await screen.findByText('Email Sent!')).toBeTruthy()
    expect(sendEmailMock).toHaveBeenCalledWith({
      to: 'dest@example.com',
      subject: 'Report',
      body: 'Hello there\n\nhttps://example.com',
      attachments: [
        {
          filename: 'one.pdf',
          contentType: 'application/pdf',
          content: 'data:application/pdf;base64,AAA'
        }
      ]
    })
    expect(screen.getByText(/The message was successfully sent to dest@example.com/)).toBeTruthy()
    expect(document.body.textContent).not.toContain('127.0.0.1')
    expect(onClose).not.toHaveBeenCalled()
    expect(onBack).not.toHaveBeenCalled()
  })

  it('disables send until recipient and subject are filled', () => {
    const { container } = render(
      <EmailShareCard payload={{ text: 'Hello' }} onClose={() => {}} onBack={() => {}} />
    )
    const send = screen.getByRole('button', { name: 'Send Email' }) as HTMLButtonElement
    const subject = container.querySelector('input[type="text"]') as HTMLInputElement

    expect(send.disabled).toBe(true)
    fillRecipient(container)
    expect(send.disabled).toBe(false)

    fireEvent.change(subject, { target: { value: '   ' } })
    expect(send.disabled).toBe(true)
  })

  it('shows the backend error and re-enables sending', async () => {
    sendEmailMock.mockResolvedValue({ ok: false, error: 'smtp down' })
    const { container } = render(
      <EmailShareCard payload={{ text: 'Hello' }} onClose={() => {}} onBack={() => {}} />
    )

    fillRecipient(container)
    fireEvent.click(screen.getByRole('button', { name: 'Send Email' }))

    expect(await screen.findByText('smtp down')).toBeTruthy()
    const send = screen.getByRole('button', { name: 'Send Email' }) as HTMLButtonElement
    expect(send.disabled).toBe(false)
    expect(screen.queryByText('Email Sent!')).toBeNull()

    sendEmailMock.mockResolvedValue({ ok: false })
    fireEvent.click(send)
    expect(await screen.findByText('Could not send the email.')).toBeTruthy()
  })

  it('maps a thrown transport error to the localized unexpected error', async () => {
    sendEmailMock.mockRejectedValue(new Error('network down'))
    const { container } = render(
      <EmailShareCard payload={{ text: 'Hello' }} onClose={() => {}} onBack={() => {}} />
    )

    fillRecipient(container)
    fireEvent.click(screen.getByRole('button', { name: 'Send Email' }))

    expect(await screen.findByText('Error communicating with the email server.')).toBeTruthy()
    expect((screen.getByRole('button', { name: 'Send Email' }) as HTMLButtonElement).disabled).toBe(
      false
    )
  })

  it('disables closing while sending and invokes onSuccess after the success timer', async () => {
    vi.useFakeTimers()
    const gate = deferred<{ ok: true }>()
    sendEmailMock.mockReturnValue(gate.promise)
    const onClose = vi.fn()
    const onBack = vi.fn()
    const onSuccess = vi.fn()
    const { container } = render(
      <EmailShareCard
        payload={{ text: 'Hello' }}
        onClose={onClose}
        onBack={onBack}
        onSuccess={onSuccess}
      />
    )
    fillRecipient(container)

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Send Email' }))
      await flushMicrotasks()
    })
    expect(screen.getByText('Sending...')).toBeTruthy()
    expect((screen.getByRole('button', { name: 'Close' }) as HTMLButtonElement).disabled).toBe(true)
    expect((screen.getByRole('button', { name: 'Back' }) as HTMLButtonElement).disabled).toBe(true)

    await act(async () => {
      gate.resolve({ ok: true })
      await flushMicrotasks()
    })
    expect(screen.getByText('Email Sent!')).toBeTruthy()
    expect(onSuccess).not.toHaveBeenCalled()

    await act(async () => {
      vi.advanceTimersByTime(1200)
    })
    expect(onSuccess).toHaveBeenCalledTimes(1)
    expect(onClose).not.toHaveBeenCalled()
    expect(onBack).not.toHaveBeenCalled()
  })

  it('clears the success timer on unmount and exposes the close/back handlers', async () => {
    vi.useFakeTimers()
    sendEmailMock.mockResolvedValue({ ok: true })
    const onClose = vi.fn()
    const onBack = vi.fn()
    const onSuccess = vi.fn()

    const first = render(
      <EmailShareCard
        payload={{ text: 'One' }}
        onClose={onClose}
        onBack={onBack}
        onSuccess={onSuccess}
      />
    )
    fillRecipient(first.container)
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Send Email' }))
      await flushMicrotasks()
    })
    expect(screen.getByText('Email Sent!')).toBeTruthy()
    first.unmount()
    await act(async () => {
      vi.advanceTimersByTime(1200)
    })
    expect(onSuccess).not.toHaveBeenCalled()

    const second = render(
      <EmailShareCard payload={{ text: 'Two' }} onClose={onClose} onBack={onBack} />
    )
    fireEvent.click(screen.getByRole('button', { name: 'Close' }))
    fireEvent.click(screen.getByRole('button', { name: 'Back' }))
    expect(onClose).toHaveBeenCalledTimes(1)
    expect(onBack).toHaveBeenCalledTimes(1)
  })
})
