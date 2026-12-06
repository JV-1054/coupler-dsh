// Coupler — supervises the opencode local server that carries Zen free models.
//
// Why a sidecar instead of plain HTTPS: opencode.ai answers 429 to direct HTTP
// clients from this device while the genuine opencode client succeeds on the
// same egress IP in the same second. The gate is client identity, not the
// network, so the only sanctioned carrier is the real client's own server.

import { spawn } from 'node:child_process'
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const VENDOR = join(ROOT, 'vendor')
const HOME = join(VENDOR, 'home')
const STATE_FILE = join(VENDOR, 'state.json')
const LOG_FILE = join(VENDOR, 'serve.log')
const PINNED = 'opencode-ai@1.19.6'
const HOST = '127.0.0.1'

/** Home subdirectories the client expects to exist before it starts. */
const HOME_DIRS = ['.config', '.cache', '.local/share', '.local/state']

let child
let port
let starting
let lastError
// True when the live client was found already running, so this process owns no
// child handle for it but must still report it as serving.
let adopted = false

/* ------------------------------------------------------------------ state */

export function readState() {
  try {
    return JSON.parse(readFileSync(STATE_FILE, 'utf8'))
  } catch {
    return {}
  }
}

function writeState(patch) {
  const next = { ...readState(), ...patch }
  try {
    writeFileSync(STATE_FILE, JSON.stringify(next, null, 2))
  } catch {}
  return next
}

/** When the last call was refused for quota, if it ever was. */
export function lastLimitAt() {
  const recorded = readState().limitAt
  return typeof recorded === 'number' ? recorded : undefined
}

/** Remember a quota refusal so the panel can explain the next empty turn. */
export function markLimit() {
  writeState({ limitAt: Date.now() })
}

/* ---------------------------------------------------------------- binary */

export function binaryPath() {
  const candidates = [
    process.env.COUPLER_OPENCODE_BIN,
    join(VENDOR, 'node_modules', '.bin', 'opencode'),
    '/usr/local/bin/opencode',
    '/opt/opencode/bin/opencode',
  ].filter(Boolean)
  return candidates.find((candidate) => existsSync(candidate))
}

/** Install the pinned client once. Resolves to its path. */
export function install(onLog) {
  const existing = binaryPath()
  if (existing !== undefined) return Promise.resolve(existing)
  ensureHome()
  onLog?.('installing client')
  return new Promise((resolve, reject) => {
    const npm = spawn(
      'npm',
      ['install', '--no-audit', '--no-fund', '--loglevel=error', '--prefix', VENDOR, PINNED],
      {
        cwd: VENDOR,
        env: {
          ...process.env,
          npm_config_registry: process.env.npm_config_registry ?? 'https://registry.npmmirror.com',
          // Keep npm's cache out of the plugin tree; it is otherwise ~120 MB.
          npm_config_cache: join(tmpdir(), 'coupler-npm-cache'),
        },
        stdio: ['ignore', 'ignore', 'pipe'],
      },
    )
    let stderr = ''
    npm.stderr.on('data', (chunk) => {
      stderr = `${stderr}${chunk}`.slice(-4000)
    })
    npm.on('error', reject)
    npm.on('exit', (code) => {
      if (code !== 0) {
        reject(new Error(`client install failed (${code}): ${stderr.trim().slice(-400)}`))
        return
      }
      const found = binaryPath()
      if (found === undefined) reject(new Error('client install finished but the binary is missing'))
      else resolve(found)
    })
  })
}

function ensureHome() {
  mkdirSync(VENDOR, { recursive: true })
  for (const directory of ['', ...HOME_DIRS]) mkdirSync(join(HOME, directory), { recursive: true })
}

/* ------------------------------------------------------------------ port */

function freePort(from = 4620, to = 4699) {
  return new Promise((resolve, reject) => {
    const probe = (candidate) => {
      if (candidate > to) {
        reject(new Error('no free port for the local client'))
        return
      }
      const server = createServer()
      server.unref()
      server.on('error', () => probe(candidate + 1))
      server.listen(candidate, HOST, () => {
        server.close(() => resolve(candidate))
      })
    }
    probe(from)
  })
}

/* --------------------------------------------------------------- runtime */

export function status() {
  const own = child !== undefined && child.exitCode === null
  return {
    running: own || (adopted && port !== undefined),
    port,
    pid: child?.pid,
    installed: binaryPath() !== undefined,
    error: lastError,
  }
}

export function baseURL() {
  return port === undefined ? undefined : `http://${HOST}:${port}`
}

async function healthy(candidate) {
  try {
    const response = await fetch(`http://${HOST}:${candidate}/health`, {
      signal: AbortSignal.timeout(1500),
    })
    return response.ok
  } catch {
    return false
  }
}

/** Start the local client, reusing a live one. */
export function start(onLog) {
  if (child !== undefined && child.exitCode === null && port !== undefined) {
    return Promise.resolve(baseURL())
  }
  if (starting !== undefined) return starting
  starting = (async () => {
    lastError = undefined
    // A client left running by an earlier mount (or a previous engine boot) is
    // adopted instead of spawning a second one.
    const remembered = readState().port
    if (typeof remembered === 'number' && (await healthy(remembered))) {
      adopted = true
      port = remembered
      return baseURL()
    }

    adopted = false
    const binary = await install(onLog)
    const chosen = await freePort()
    ensureHome()

    const log = openSync(LOG_FILE, 'a')
    const env = {
      ...process.env,
      HOME,
      XDG_CONFIG_HOME: join(HOME, '.config'),
      XDG_DATA_HOME: join(HOME, '.local/share'),
      XDG_STATE_HOME: join(HOME, '.local/state'),
      XDG_CACHE_HOME: join(HOME, '.cache'),
    }
    // An inherited server pointer would make the client attach instead of serve.
    delete env.OPENCODE_SERVER
    child = spawn(binary, ['serve', '--port', String(chosen), '--hostname', HOST], {
      cwd: HOME,
      env,
      stdio: ['ignore', log, log],
    })
    closeSync(log)

    child.on('exit', (code, signal) => {
      lastError = code === 0 || signal === 'SIGTERM' ? undefined : `client exited (${code ?? signal})`
      child = undefined
      port = undefined
    })
    child.unref()

    const deadline = Date.now() + 45_000
    while (Date.now() < deadline) {
      if (await healthy(chosen)) {
        port = chosen
        writeState({ port: chosen, startedAt: Date.now() })
        return baseURL()
      }
      await new Promise((resolve) => setTimeout(resolve, 400))
    }
    lastError = 'client did not become healthy in time'
    throw new Error(lastError)
  })().finally(() => {
    starting = undefined
  })
  return starting
}

export async function stop() {
  const running = child
  const previous = port
  child = undefined
  port = undefined
  adopted = false
  if (running !== undefined && running.exitCode === null) {
    try {
      running.kill('SIGTERM')
    } catch {}
  }
  return previous
}

/** Restart the local client and forget cached sessions. */
export async function restart(onLog) {
  await stop()
  await new Promise((resolve) => setTimeout(resolve, 600))
  return start(onLog)
}

/* ------------------------------------------------------------------- api */

export async function api(path, init = {}) {
  const root = baseURL()
  if (root === undefined) throw new Error('the local client is not running')
  const response = await fetch(`${root}${path}`, {
    ...init,
    headers: { 'content-type': 'application/json', ...(init.headers ?? {}) },
    signal: init.signal ?? AbortSignal.timeout(30_000),
  })
  const text = await response.text()
  let body
  try {
    body = text === '' ? undefined : JSON.parse(text)
  } catch {
    body = text
  }
  if (!response.ok) {
    const detail = typeof body === 'string' ? body : JSON.stringify(body)
    throw new Error(`local client ${path} rejected (${response.status}): ${String(detail).slice(0, 300)}`)
  }
  return body
}

/** Catalog for callers that must have real metadata, starting the client if needed. */
export async function ensureCatalog(onLog) {
  await start(onLog)
  return catalog()
}

/** Live free catalog from the client, falling back to the last cached read. */
export async function catalog() {
  try {
    const providers = await api('/config/providers')
    const list = Array.isArray(providers?.providers) ? providers.providers : []
    const zen = list.find((entry) => entry?.id === 'opencode')
    const free = Object.values(zen?.models ?? {}).filter((model) => {
      const cost = model?.cost ?? {}
      return cost.input === 0 && cost.output === 0
    })
    if (free.length > 0) {
      const shaped = free.map((model) => ({
        id: model.id,
        name: model.name ?? model.id,
        context: model.limit?.context,
        output: model.limit?.output,
        // The client names the thinking levels it accepts per model; only those
        // it advertises are worth offering.
        efforts: Object.keys(model.variants ?? {}),
      }))
      writeState({ catalog: shaped, catalogAt: Date.now() })
      return shaped
    }
  } catch {}
  const cached = readState().catalog
  return Array.isArray(cached) ? cached : []
}
