import { build, context } from 'esbuild'
import { readFileSync, mkdirSync, existsSync, copyFileSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const manifest = JSON.parse(readFileSync(path.join(__dirname, 'manifest.json'), 'utf8'))

// Production by default: the canonical packager runs plain `node build.mjs`
// (no NODE_ENV), so shipped bundles must come out minified and without
// sourcemaps. Dev output (unminified + sourcemaps) is explicit: pass --dev,
// or use --watch, which always implies dev.
const isWatch = process.argv.includes('--watch')
const isDev = isWatch || process.argv.includes('--dev') || process.env.NODE_ENV === 'development'

const entries = []
if (manifest.ui?.page && existsSync(path.join(__dirname, 'src/page.tsx'))) {
  entries.push({ in: 'src/page.tsx', out: 'page' })
}
if (manifest.ui?.share && existsSync(path.join(__dirname, 'src/share.tsx'))) {
  entries.push({ in: 'src/share.tsx', out: 'share' })
}
if (Array.isArray(manifest.ui?.widgets)) {
  for (const widget of manifest.ui.widgets) {
    const entry = widget?.entry || widget?.file
    if (!entry || typeof entry !== 'string' || !entry.startsWith('dist/') || !entry.endsWith('.js')) continue
    const out = entry.slice('dist/'.length, -'.js'.length)
    const id = widget?.id
    const candidates = id ? [`src/widgets/${id}.tsx`, `src/widgets/${id}.ts`] : []
    for (const candidate of candidates) {
      if (existsSync(path.join(__dirname, candidate))) {
        entries.push({ in: candidate, out })
        break
      }
    }
  }
}

if (entries.length === 0) {
  console.error(
    '[momai-emails:build] Erro: nenhuma entrada de UI encontrada no manifesto ' +
      '(ui.page/ui.share/ui.widgets com arquivo em src/). Verifique manifest.json e a estrutura ' +
      'src/; build abortado em vez de produzir um dist/ vazio.'
  )
  process.exit(1)
}

mkdirSync(path.join(__dirname, 'dist'), { recursive: true })

// Copy runtime scripts to dist/scripts. The packaged layout excludes the
// root scripts/ folder, so the .ps1 helpers must ship from dist/scripts/;
// resolveRuntimeScript in email-client.ts looks in both places. Runs on
// every (re)build via the plugin below, including in watch mode.
function copyRuntimeScripts() {
  const scriptsSrc = path.join(__dirname, 'scripts')
  const scriptsDist = path.join(__dirname, 'dist', 'scripts')
  if (!existsSync(scriptsSrc)) {
    console.warn('[momai-emails:build] scripts/ não encontrado; nenhum .ps1 copiado para dist/scripts')
    return
  }
  mkdirSync(scriptsDist, { recursive: true })
  for (const f of readdirSync(scriptsSrc)) {
    if (f.endsWith('.ps1')) {
      copyFileSync(path.join(scriptsSrc, f), path.join(scriptsDist, f))
    }
  }
  console.log('[momai-emails:build] Runtime scripts copied to dist/scripts')
}

const copyRuntimeScriptsPlugin = {
  name: 'copy-runtime-scripts',
  setup(buildCtx) {
    buildCtx.onEnd(() => {
      try {
        copyRuntimeScripts()
      } catch (err) {
        console.error('[momai-emails:build] Falha ao copiar scripts de runtime para dist/scripts:', err)
      }
    })
  }
}

const makeHostGlobalsPlugin = {
  name: 'make-host-globals',
  setup(build) {
    const mapGlobal = (filter, globalName, namespace) => {
      build.onResolve({ filter }, (args) => {
        return { path: args.path, namespace }
      })
      build.onLoad({ filter, namespace }, () => {
        return {
          contents: `module.exports = ${globalName};`,
          loader: 'js'
        }
      })
    }
    mapGlobal(/^react$/, 'window.React', 'react-global')
    mapGlobal(/^react-dom$/, 'window.ReactDOM', 'react-dom-global')
    mapGlobal(/^react\/jsx-runtime$/, 'window.JSXRuntime', 'react-jsx-runtime-global')
    mapGlobal(/^momai:sdk$/, 'window.MomAISDK', 'sdk-global')
  }
}

// Locate MomAI renderer source (aliases momai:* below point into the host
// checkout). Fail loudly with the tried paths instead of emitting esbuild
// "could not resolve" errors deep in the bundle graph.
const momaiSrcCandidates = [
  path.resolve(__dirname, '../../../../src/renderer/src'),
  path.resolve(__dirname, '../momai/apps/momai/src/renderer/src'),
  path.resolve(__dirname, '../../momai/apps/momai/src/renderer/src')
]
const momaiSrcDir = momaiSrcCandidates.find((candidate) => existsSync(candidate))
if (!momaiSrcDir) {
  console.error(
    '[momai-emails:build] Erro: checkout do MomAI não encontrado (src/renderer/src). ' +
      'Os aliases momai:* dependem dele. Caminhos verificados:\n' +
      momaiSrcCandidates.map((candidate) => ` - ${candidate}`).join('\n') +
      '\nClone o MomAI como vizinho desta extensão (layout do workspace) e tente novamente.'
  )
  process.exit(1)
}

/** @type {import('esbuild').BuildOptions} */
const options = {
  entryPoints: entries.map((e) => ({ in: e.in, out: e.out })),
  bundle: true,
  format: 'esm',
  // Emit lazily imported modules (pdf preview / pdfjs-dist) as separate
  // chunks instead of inlining them into every entry bundle. The host serves
  // extension dist files (static server / Vite plugin) so relative chunk
  // imports resolve in both Symlink and Store modes.
  splitting: true,
  chunkNames: 'chunk-[name]-[hash]',
  jsx: 'automatic',
  jsxImportSource: 'react',
  target: 'es2022',
  platform: 'browser',
  minify: !isDev,
  sourcemap: isDev,
  outdir: 'dist',
  logLevel: 'info',
  loader: {
    '.png': 'dataurl',
    '.jpg': 'dataurl',
    '.svg': 'dataurl'
  },
  nodePaths: [path.join(__dirname, 'node_modules')],
  plugins: [makeHostGlobalsPlugin, copyRuntimeScriptsPlugin],
  alias: {
    'momai:registry': path.resolve(momaiSrcDir, 'components/chat/SkillResponseRegistry.ts'),
    'momai:events': path.resolve(momaiSrcDir, 'hooks/useExtensionEvents.ts'),
    'momai:api': path.resolve(momaiSrcDir, 'services/api.ts'),
    'momai:constants': path.resolve(momaiSrcDir, 'constants.ts')
  }
}

if (isWatch) {
  const ctx = await context(options)
  // Make sure dist/scripts exists from the start; the plugin re-copies on
  // every rebuild afterwards.
  copyRuntimeScripts()
  await ctx.watch()
  console.log('[momai-emails:build] Watching for changes...')
} else {
  await build(options)
  console.log('[momai-emails:build] Built →', entries.map((e) => e.out + '.js').join(', '))
}
