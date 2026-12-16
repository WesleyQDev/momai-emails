import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

const manifestRaw = readFileSync(new URL('../manifest.json', import.meta.url), 'utf8')
const runtimeRaw = readFileSync(new URL('../runtime.ts', import.meta.url), 'utf8')
const manifest = JSON.parse(manifestRaw)

// Top-level keys shadowed by a second block (MD-01). That block is removed by
// the manifest-hygiene thread; listing it here keeps this guard
// merge-order independent until then. New duplicates anywhere still fail.
const KNOWN_DUPLICATE_KEYS = new Set([
  'icon_bg',
  'app_icon',
  'icon',
  'sidebar_icon',
  'sidebar_icon_essential',
  'sidebar'
])

// Runtime cases that are intentionally not public assistant tools: internal
// dispatcher entries plus uiOnly handlers whose manifest declarations are
// pending (MD-03). A case leaving this list must be declared or added here.
const RUNTIME_ONLY_CASES = new Set([
  'command',
  'sync',
  'get_remembered_password',
  'forget_remembered_password',
  'get_notification_prefs',
  'set_notification_prefs',
  'get_avatar',
  'set_avatar',
  'remove_avatar'
])

interface Frame {
  kind: 'object' | 'array'
  expectingKey: boolean
  keys: Set<string>
  path: string
  lastKey: string | null
  index: number
}

// JSON.parse is last-wins and silently hides duplicate keys, so scan the raw
// text tracking object keys per nesting level.
function findDuplicateKeyPaths(raw: string): string[] {
  const duplicates: string[] = []
  const stack: Frame[] = []
  let i = 0

  const childPath = (parent: Frame | undefined): string => {
    if (!parent) return ''
    const segment = parent.kind === 'object' ? parent.lastKey ?? '' : String(parent.index)
    return parent.path ? `${parent.path}.${segment}` : segment
  }

  const readString = (): string => {
    let j = i + 1
    while (j < raw.length) {
      if (raw[j] === '\\') j += 2
      else if (raw[j] === '"') break
      else j++
    }
    const value = JSON.parse(raw.slice(i, j + 1)) as string
    i = j + 1
    return value
  }

  while (i < raw.length) {
    const ch = raw[i]
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') { i++; continue }
    if (ch === '"') {
      const value = readString()
      const top = stack.at(-1)
      if (top?.kind === 'object' && top.expectingKey) {
        const dupPath = top.path ? `${top.path}.${value}` : value
        if (top.keys.has(value)) duplicates.push(dupPath)
        top.keys.add(value)
        top.lastKey = value
        top.expectingKey = false
      }
      continue
    }
    if (ch === '{' || ch === '[') {
      stack.push({
        kind: ch === '{' ? 'object' : 'array',
        expectingKey: ch === '{',
        keys: new Set(),
        path: childPath(stack.at(-1)),
        lastKey: null,
        index: 0
      })
      i++
      continue
    }
    if (ch === '}' || ch === ']') { stack.pop(); i++; continue }
    if (ch === ',') {
      const top = stack.at(-1)
      if (top?.kind === 'object') top.expectingKey = true
      else if (top) top.index++
      i++
      continue
    }
    if (ch === ':') { i++; continue }
    // Numbers and literals: consume until a structural delimiter.
    while (i < raw.length && !',}]:" \t\n\r'.includes(raw[i])) i++
  }
  return duplicates
}

function runtimeCaseNames(): string[] {
  return [...runtimeRaw.matchAll(/case\s+'([a-z_]+)'\s*:/g)].map((m) => m[1])
}

describe('manifest contract', () => {
  it('has no duplicate JSON keys beyond the known shadowed block (MD-01)', () => {
    const unexpected = findDuplicateKeyPaths(manifestRaw).filter((p) => !KNOWN_DUPLICATE_KEYS.has(p))
    expect(unexpected).toEqual([])
  })

  it('declares unique, non-empty tool names', () => {
    const names = (manifest.tools ?? []).map((t: any) => t.name)
    expect(names.length).toBeGreaterThan(0)
    expect(new Set(names).size).toBe(names.length)
    for (const name of names) {
      expect(typeof name).toBe('string')
      expect(name).not.toBe('')
    }
  })

  it('declares only tools the runtime dispatches', () => {
    const cases = new Set(runtimeCaseNames())
    for (const tool of manifest.tools ?? []) {
      expect(cases.has(tool.name), tool.name).toBe(true)
    }
  })

  it('dispatches no case outside the manifest and known internal/uiOnly set', () => {
    const declared = new Set((manifest.tools ?? []).map((t: any) => t.name))
    const unexpected = runtimeCaseNames().filter((name) => !declared.has(name) && !RUNTIME_ONLY_CASES.has(name))
    expect(unexpected).toEqual([])
  })

  it('gives every tool an object schema whose required fields are declared', () => {
    for (const tool of manifest.tools ?? []) {
      expect(tool.parameters?.type, tool.name).toBe('object')
      const properties = tool.parameters?.properties ?? {}
      for (const field of tool.parameters?.required ?? []) {
        expect(Object.hasOwn(properties, field), `${tool.name}.${field}`).toBe(true)
      }
    }
  })

  it('localizes name, description, category and tags in all 6 locales', () => {
    const locales = manifest.locales ?? {}
    expect(Object.keys(locales).sort()).toEqual(['de', 'en-US', 'es', 'fr', 'it', 'pt-BR'])
    for (const [locale, copy] of Object.entries<any>(locales)) {
      for (const field of ['name', 'description', 'category'] as const) {
        expect(typeof copy[field], `${locale}.${field}`).toBe('string')
        expect(copy[field].trim(), `${locale}.${field}`).not.toBe('')
      }
      expect(Array.isArray(copy.tags) && copy.tags.length > 0, `${locale}.tags`).toBe(true)
    }
  })
})
