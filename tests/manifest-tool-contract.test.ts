import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

const manifest = JSON.parse(readFileSync(new URL('../manifest.json', import.meta.url), 'utf8'))
const automationDoc = readFileSync(new URL('../AUTOMATION.md', import.meta.url), 'utf8')
const skillDoc = readFileSync(new URL('../SKILL.md', import.meta.url), 'utf8')
const tools = new Map<string, any>((manifest.tools ?? []).map((tool: any) => [tool.name, tool]))
const publicTools = new Map<string, any>(
  (manifest.tools ?? []).filter((tool: any) => !tool.uiOnly).map((tool: any) => [tool.name, tool])
)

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

  it('localizes tools and eventTypes in all 6 locales with structural parity (MD-11)', () => {
    const locales = manifest.locales ?? {}
    expect(Object.keys(locales).sort()).toEqual(['de', 'en-US', 'es', 'fr', 'it', 'pt-BR'])
    const toolNames = Array.from(publicTools.keys()).sort()
    const eventNames = Object.keys(manifest.eventTypes ?? {}).sort()
    for (const [locale, copy] of Object.entries<any>(locales)) {
      expect(Object.keys(copy.tools ?? {}).sort(), `${locale}.tools`).toEqual(toolNames)
      for (const [toolName, toolCopy] of Object.entries<any>(copy.tools)) {
        expect(Object.keys(toolCopy).sort(), `${locale}.tools.${toolName}`).toEqual(['description', 'label'])
        expect(typeof toolCopy.label, `${locale}.tools.${toolName}.label`).toBe('string')
        expect(toolCopy.label.trim(), `${locale}.tools.${toolName}.label`).not.toBe('')
        expect(typeof toolCopy.description, `${locale}.tools.${toolName}.description`).toBe('string')
        expect(toolCopy.description.trim(), `${locale}.tools.${toolName}.description`).not.toBe('')
      }

      expect(Object.keys(copy.eventTypes ?? {}).sort(), `${locale}.eventTypes`).toEqual(eventNames)
      for (const eventName of eventNames) {
        const eventCopy = copy.eventTypes[eventName]
        expect(Object.keys(eventCopy).sort(), `${locale}.eventTypes.${eventName}`).toEqual(['fields', 'label'])
        expect(typeof eventCopy.label, `${locale}.eventTypes.${eventName}.label`).toBe('string')
        expect(eventCopy.label.trim(), `${locale}.eventTypes.${eventName}.label`).not.toBe('')
        const declaredFields = Object.keys(manifest.eventTypes[eventName].fields ?? {}).sort()
        expect(Object.keys(eventCopy.fields ?? {}).sort(), `${locale}.eventTypes.${eventName}.fields`).toEqual(
          declaredFields
        )
        for (const [fieldName, fieldCopy] of Object.entries<any>(eventCopy.fields)) {
          expect(Object.keys(fieldCopy), `${locale}.eventTypes.${eventName}.fields.${fieldName}`).toEqual(['label'])
          expect(typeof fieldCopy.label).toBe('string')
          expect(fieldCopy.label.trim()).not.toBe('')
        }
      }
    }
  })

  it('documents every public tool and event field in AUTOMATION.md and SKILL.md (MD-08)', () => {
    for (const toolName of publicTools.keys()) {
      expect(automationDoc, `AUTOMATION.md ${toolName}`).toContain(`momai-emails.${toolName}`)
      expect(skillDoc, `SKILL.md ${toolName}`).toContain(toolName)
    }
    for (const [eventName, eventDef] of Object.entries<any>(manifest.eventTypes ?? {})) {
      expect(automationDoc, `AUTOMATION.md event ${eventName}`).toContain(`momai-emails.${eventName}`)
      for (const fieldName of Object.keys(eventDef.fields ?? {})) {
        expect(automationDoc, `AUTOMATION.md ${eventName}.${fieldName}`).toContain(`\`${fieldName}\``)
      }
    }
    // Onda C removed the unsupported attachment `part` parameter and added
    // localPath/contentId attachment aliases plus allowPrivateHost.
    expect(automationDoc).not.toContain('`part`')
    expect(skillDoc).not.toContain('`part`')
    for (const param of ['localPath', 'contentId', 'allowPrivateHost']) {
      expect(automationDoc, `AUTOMATION.md ${param}`).toContain(param)
      expect(skillDoc, `SKILL.md ${param}`).toContain(param)
    }
    // Zero cross-extension leak: the only extension id named in the docs is ours.
    for (const doc of [automationDoc, skillDoc]) {
      for (const match of doc.matchAll(/momai-[a-z]+/g)) {
        expect(match[0]).toBe('momai-emails')
      }
    }
  })
})
