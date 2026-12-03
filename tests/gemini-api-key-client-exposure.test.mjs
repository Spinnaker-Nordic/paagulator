/**
 * GEMINI_API_KEY must not be readable from JavaScript the browser downloads.
 *
 * These tests follow the paths that publish the calculator:
 * - `vite build` plus the preview server, which is what a hosted app serves
 * - `vite` dev, which is what `npm run dev` serves
 *
 * Each path is run twice: once with the key only in .env.local (the README
 * setup) and once with the key only in the process environment (the injection
 * AI Studio performs at build time). The values are obvious placeholders.
 *
 * The tests fail while the Vite define block copies that value into client
 * JavaScript. They pass once client scripts no longer contain it.
 */
import assert from 'node:assert/strict'
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { build, createServer, preview } from 'vite'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const ENV_LOCAL = path.join(ROOT, '.env.local')

const FROM_DOTENV_LOCAL = 'paagulator-dotenv-local-placeholder'
const FROM_PROCESS_ENV = 'paagulator-process-env-placeholder'

test(
  'GEMINI_API_KEY is not readable from client scripts',
  { timeout: 180_000 },
  async () => {
    const previousFile = await readFile(ENV_LOCAL, 'utf8').catch((error) => {
      if (error && error.code === 'ENOENT') return null
      throw error
    })
    const previousProcess = process.env.GEMINI_API_KEY
    const leaks = []

    try {
      process.chdir(ROOT)
      leaks.push(
        ...(await checkClientDelivery({
          label: '.env.local',
          placeholder: FROM_DOTENV_LOCAL,
          async apply() {
            delete process.env.GEMINI_API_KEY
            await writeFile(ENV_LOCAL, `GEMINI_API_KEY=${FROM_DOTENV_LOCAL}\n`)
          },
        })),
      )
      leaks.push(
        ...(await checkClientDelivery({
          label: 'process environment',
          placeholder: FROM_PROCESS_ENV,
          async apply() {
            await rm(ENV_LOCAL, { force: true })
            process.env.GEMINI_API_KEY = FROM_PROCESS_ENV
          },
        })),
      )
    } finally {
      if (previousFile === null) await rm(ENV_LOCAL, { force: true })
      else await writeFile(ENV_LOCAL, previousFile)
      if (previousProcess === undefined) delete process.env.GEMINI_API_KEY
      else process.env.GEMINI_API_KEY = previousProcess
    }

    assert.deepEqual(
      leaks,
      [],
      'GEMINI_API_KEY value was delivered to the browser:\n' + leaks.join('\n'),
    )
  },
)

async function checkClientDelivery({ label, placeholder, apply }) {
  await apply()
  const leaks = []
  const outDir = await mkdtemp(path.join(tmpdir(), 'paagulator-build-'))
  try {
    leaks.push(...(await checkProduction(label, placeholder, outDir)))
    leaks.push(...(await checkDevServer(label, placeholder)))
  } finally {
    await rm(outDir, { recursive: true, force: true })
  }
  return leaks
}

async function checkProduction(label, placeholder, outDir) {
  await build({
    root: ROOT,
    logLevel: 'silent',
    build: { outDir, emptyOutDir: true },
  })

  const files = await walkFiles(outDir)
  assert.ok(files.length > 0, `${label}: production build wrote no files`)
  const leaks = []
  for (const file of files) {
    const bytes = await readFile(file)
    if (bytes.includes(Buffer.from(placeholder))) {
      leaks.push(
        `${label} production file ${path.relative(outDir, file)} contains GEMINI_API_KEY`,
      )
    }
  }

  const server = await preview({
    root: ROOT,
    logLevel: 'silent',
    build: { outDir },
    preview: { host: '127.0.0.1', port: 0, strictPort: false },
  })
  try {
    const base = serverOrigin(server)
    const page = await fetch(base + '/')
    assert.equal(
      page.status,
      200,
      `${label}: preview did not serve the app entry (${page.status})`,
    )
    const html = await page.text()
    if (html.includes(placeholder)) {
      leaks.push(`${label} production preview HTML contains GEMINI_API_KEY`)
    }
    const scriptSrcs = [...html.matchAll(/<script\b[^>]*\bsrc=["']([^"']+)["']/gi)].map(
      (match) => match[1],
    )
    assert.ok(
      scriptSrcs.length > 0,
      `${label}: preview HTML has no script for a visitor to download`,
    )
    for (const src of scriptSrcs) {
      const scriptUrl = new URL(src, base)
      const script = await fetch(scriptUrl)
      assert.equal(
        script.status,
        200,
        `${label}: visitor could not download ${scriptUrl.pathname} (${script.status})`,
      )
      const body = Buffer.from(await script.arrayBuffer())
      if (body.includes(Buffer.from(placeholder))) {
        leaks.push(
          `${label} production script ${scriptUrl.pathname} contains GEMINI_API_KEY`,
        )
      }
    }
  } finally {
    await server.close()
  }
  return leaks
}

async function checkDevServer(label, placeholder) {
  const server = await createServer({
    root: ROOT,
    logLevel: 'silent',
    server: { host: '127.0.0.1', port: 0, strictPort: false },
  })
  await server.listen()
  const leaks = []
  try {
    const base = serverOrigin(server)
    const bodies = await crawlClientScripts(base)
    const paths = bodies.map((body) => body.pathname)
    assert.ok(
      paths.includes('/'),
      `${label}: dev server did not serve the app entry`,
    )
    assert.ok(
      paths.some((pathname) => pathname === '/src/main.tsx' || pathname.startsWith('/src/main.tsx?')),
      `${label}: dev server did not serve the main module`,
    )
    assert.ok(
      paths.some((pathname) => pathname.includes('currencyService')),
      `${label}: dev server did not serve the exchange-rate module`,
    )
    assert.ok(
      paths.some(
        (pathname) => pathname === '/@vite/env' || pathname.endsWith('/client/env.mjs'),
      ),
      `${label}: dev server did not serve the define runtime`,
    )
    for (const body of bodies) {
      if (body.bytes.includes(Buffer.from(placeholder))) {
        leaks.push(`${label} dev script ${body.pathname} contains GEMINI_API_KEY`)
      }
    }
  } finally {
    await server.close()
  }
  return leaks
}

function serverOrigin(server) {
  const urls = server.resolvedUrls?.local ?? []
  assert.ok(urls.length > 0, 'Vite did not report a local server URL')
  return urls[0].replace(/\/$/, '')
}

async function walkFiles(directory) {
  const entries = await readdir(directory, { withFileTypes: true })
  const files = []
  for (const entry of entries) {
    const fullPath = path.join(directory, entry.name)
    if (entry.isDirectory()) files.push(...(await walkFiles(fullPath)))
    else if (entry.isFile()) files.push(fullPath)
  }
  return files
}

async function crawlClientScripts(origin) {
  const queue = ['/']
  const seen = new Set()
  const bodies = []
  while (queue.length > 0 && seen.size < 800) {
    const requestPath = queue.shift()
    if (seen.has(requestPath)) continue
    seen.add(requestPath)
    const response = await fetch(origin + requestPath)
    const bytes = Buffer.from(await response.arrayBuffer())
    bodies.push({ pathname: requestPath.split('?')[0], bytes })
    if (!response.ok) continue
    const text = bytes.toString('utf8')
    for (const spec of scriptSources(text, requestPath)) {
      if (!seen.has(spec)) queue.push(spec)
    }
  }
  return bodies
}

function scriptSources(text, fromPath) {
  const specs = []
  const patterns = [
    /<script\b[^>]*\bsrc=["']([^"']+)["']/gi,
    /<link\b[^>]*\brel=["']modulepreload["'][^>]*\bhref=["']([^"']+)["']/gi,
    /(?:import|export)\s+(?:[^'";]*?\s+from\s+)?["']([^"']+)["']/g,
    /import\s*\(\s*["']([^"']+)["']\s*\)/g,
    /sourceMappingURL=([^\s*]+)/g,
  ]
  for (const pattern of patterns) {
    for (const match of text.matchAll(pattern)) specs.push(match[1])
  }
  const resolved = []
  for (const spec of specs) {
    const next = resolveSpec(spec, fromPath)
    if (next) resolved.push(next)
  }
  return resolved
}

function resolveSpec(spec, fromPath) {
  if (!spec || spec.startsWith('data:') || spec.startsWith('http:') || spec.startsWith('https:')) {
    return null
  }
  try {
    const basePath = fromPath.endsWith('/') ? fromPath : fromPath.replace(/[^/]*$/, '')
    const url = spec.startsWith('/')
      ? new URL(spec, 'http://localhost')
      : new URL(spec, `http://localhost${basePath}`)
    return url.pathname + url.search
  } catch {
    return null
  }
}
