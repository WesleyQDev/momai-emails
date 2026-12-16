import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

const manifest = JSON.parse(readFileSync(new URL('../manifest.json', import.meta.url), 'utf8'))
const tools = new Map<string, any>((manifest.tools ?? []).map((tool: any) => [tool.name, tool]))

describe('manifest/runtime tool contract alignment (BE-17, MD-04/05/06/09)', () => {
  it('declares identifier tools with messageId/id/uid aliases without required blocking aliases', () => {
    const identifierTools = [
      'read_email',
      'open_attachment',
      'save_attachment',
      'get_attachment_preview',
      'reply_email',
      'forward_email',
      'mark_as_read',
      'mark_as_unread',
      'delete_email',
      'move_email',
      'toggle_starred'
    ]
    for (const name of identifierTools) {
      const tool = tools.get(name)
      expect(tool, name).toBeTruthy()
      const props = tool.parameters.properties
      expect(props.messageId, `${name}.messageId`).toBeTruthy()
      expect(props.uid, `${name}.uid`).toBeTruthy()
      expect(props.id, `${name}.id`).toBeTruthy()
      expect(tool.parameters.required ?? []).not.toContain('messageId')
    }
    expect(tools.get('reply_email').parameters.required).toContain('body')
    expect(tools.get('forward_email').parameters.required).toContain('to')
    expect(tools.get('toggle_starred').parameters.required).toContain('starred')
    expect(tools.get('move_email').parameters.required).toContain('toFolder')
  })

  it('removes the unsupported part field from attachment tools', () => {
    for (const name of ['open_attachment', 'save_attachment']) {
      expect(tools.get(name).parameters.properties).not.toHaveProperty('part')
    }
  })

  it('declares localPath/contentId attachment aliases alongside path/cid', () => {
    for (const name of ['send_email', 'save_draft']) {
      const itemProps = tools.get(name).parameters.properties.attachments.items.properties
      for (const field of ['filename', 'contentType', 'content', 'base64Data', 'path', 'localPath', 'cid', 'contentId']) {
        expect(itemProps, `${name}.attachments.${field}`).toHaveProperty(field)
      }
    }
  })

  it('expands imap/smtp schemas, makes provider optional and exposes allowPrivateHost', () => {
    const add = tools.get('add_account')
    expect(add.parameters.required).not.toContain('provider')
    expect(add.parameters.required).toEqual(expect.arrayContaining(['email', 'password']))
    expect(add.parameters.properties).toHaveProperty('provider')
    expect(add.parameters.properties).toHaveProperty('allowPrivateHost')
    for (const proto of ['imap', 'smtp']) {
      const props = add.parameters.properties[proto].properties
      expect(props, `${proto}.host`).toHaveProperty('host')
      expect(props, `${proto}.port`).toHaveProperty('port')
      expect(props, `${proto}.secure`).toHaveProperty('secure')
      expect(props, `${proto}.user`).toHaveProperty('user')
    }
    expect(add.parameters.properties.smtp.properties).toHaveProperty('requireTLS')

    const testAccount = tools.get('test_account')
    expect(testAccount.parameters.properties).toHaveProperty('provider')
    expect(testAccount.parameters.properties).toHaveProperty('allowPrivateHost')
    expect(testAccount.parameters.properties.imap.properties).toHaveProperty('host')
    expect(testAccount.parameters.properties.smtp.properties).toHaveProperty('requireTLS')
  })

  it('declares runtime event payload fields for new_email/email_sent/account_status_changed', () => {
    const events = manifest.eventTypes
    for (const field of ['from', 'subject', 'snippet', 'accountId', 'date', 'messageId', 'to', 'uid', 'category', 'email']) {
      expect(events.new_email.fields, field).toHaveProperty(field)
    }
    expect(events.email_matching_filter.fields.containsKeyword.description).toMatch(/snippet|prévia/i)
    for (const field of ['accountId', 'to', 'subject', 'messageId']) {
      expect(events.email_sent.fields, field).toHaveProperty(field)
    }
    for (const field of ['accountId', 'status']) {
      expect(events.account_status_changed.fields, field).toHaveProperty(field)
    }
  })
})
