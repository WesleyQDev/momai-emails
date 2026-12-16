#!/usr/bin/env node
/**
 * Legacy local packager — deprecated, redirects to the canonical one.
 *
 * Packaging is owned by the centralized packager in the workspace root
 * (`<workspace>/package-extension.mjs`, wired as `pnpm package` in
 * package.json). This stub only forwards to it: the previous local
 * implementation pruned devDependencies in place and zipped a stale file
 * list that omitted runtime modules (storage-ipc.ts,
 * imap-connection-policy.ts, email-categories.ts), producing broken zips
 * and corrupting the dev install. Do not reintroduce local packaging logic.
 */

import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const extensionRoot = path.resolve(__dirname, '..')
const canonicalPackager = path.resolve(extensionRoot, '..', 'package-extension.mjs')

if (!existsSync(canonicalPackager)) {
  console.error(
    `[momai-emails:package] Packager canônico não encontrado em: ${canonicalPackager}\n` +
      'Empacote a partir do workspace (pnpm run package dentro do workspace de extensões) ' +
      'ou rode o packager centralizado na raiz do workspace. Build abortado.'
  )
  process.exit(1)
}

console.log('[momai-emails:package] Redirecionando para o packager canônico do workspace...')
const result = spawnSync(process.execPath, [canonicalPackager, ...process.argv.slice(2)], {
  cwd: extensionRoot,
  stdio: 'inherit'
})

if (result.error) {
  console.error('[momai-emails:package] Falha ao executar o packager canônico:', result.error.message)
  process.exit(1)
}

process.exit(result.status ?? 1)
