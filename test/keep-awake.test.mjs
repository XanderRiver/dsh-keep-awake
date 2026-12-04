/**
 * Offline tests for dsh-keep-awake: no DSH runtime, no root, no real sysfs.
 *
 * The kernel interface is emulated in-process: `writeFileSync` is wrapped so a
 * write to `wake_lock` adds the name to the active set and a write to
 * `wake_unlock` removes it — the semantics the real sysfs node has. That is
 * faithful enough to assert "held"/"released" from the lock file alone.
 *
 * The DSH side is a minimal ctx: `effect`, `on`, and service lookups through `get`
 * (`agents`, `jobs`, `typertGateway`), which is how a plugin reads services it
 * did not declare in `inject`.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply, isVolatileRef, normalizeConfig } from '../index.js'

const NAME = 'dsh-keep-awake'
/**
 * A stand-in for the volatile config reference the settings form writes to.
 * @param {boolean} initial - starting value.
 * @returns {{ get: () => boolean, set: (value: boolean) => void }} live reference.
 */
function volatileRef(initial) {
  let current = initial
  return {
    get: () => current,
    set(value) {
      current = value
    },
    [Symbol.for('cosmokit.volatile.write')](value) {
      current = value
    },
  }
}

const originalWrite = fs.writeFileSync

/**
 * @param {object} [options] - fixture.
 * @returns {object} fixture handle.
 */
function makeEnv(options = {}) {
  const { agents = [], jobs = undefined, pending = [] } = options
  const dir = mkdtempSync(join(tmpdir(), 'dsh-keep-awake-'))
  const lockPath = join(dir, 'wake_lock')
  const unlockPath = join(dir, 'wake_unlock')
  writeFileSync(lockPath, '')
  writeFileSync(unlockPath, '')

  const listeners = new Map()
  const effects = []

  const ctx = {
    effect(fn) {
      const dispose = fn()
      if (typeof dispose === 'function') effects.push(dispose)
    },
    on(name, fn) {
      if (!listeners.has(name)) listeners.set(name, [])
      listeners.get(name).push(fn)
      return () => {}
    },
    get(name) {
      if (name === 'agents') return { list: () => agents }
      if (name === 'jobs') return jobs
      if (name === 'typertGateway') return { getPendingRemoteEvents: () => pending }
      return undefined
    },
  }

  return {
    dir,
    lockPath,
    unlockPath,
    ctx,
    fire(name, ...args) {
      for (const fn of listeners.get(name) ?? []) fn(...args)
    },
    dispose() {
      for (const fn of effects.reverse()) fn()
    },
    active() {
      return readFileSync(lockPath, 'utf8').split(/\s+/).includes(NAME)
    },
    cleanup() {
      rmSync(dir, { recursive: true, force: true })
    },
  }
}

/**
 * Emulate the kernel node semantics for one fixture: lock adds, unlock removes.
 * @param {object} env - fixture.
 * @returns {() => void} restore function.
 */
function installKernel(env) {
  const read = (path) => {
    try {
      return readFileSync(path, 'utf8')
    } catch {
      return ''
    }
  }
  const names = (text) => text.split(/\s+/).filter((name) => name.length > 0)

  fs.writeFileSync = (path, data, ...rest) => {
    if (path === env.lockPath) {
      const next = new Set(names(read(env.lockPath)))
      next.add(String(data).trim())
      return originalWrite(env.lockPath, `${[...next].join('\n')}\n`, ...rest)
    }
    if (path === env.unlockPath) {
      const drop = String(data).trim()
      const next = names(read(env.lockPath)).filter((name) => name !== drop)
      return originalWrite(env.lockPath, next.length > 0 ? `${next.join('\n')}\n` : '', ...rest)
    }
    return originalWrite(path, data, ...rest)
  }
  syncBuiltinESMExports()

  return () => {
    fs.writeFileSync = originalWrite
    syncBuiltinESMExports()
  }
}

/**
 * @param {object} env - fixture.
 * @param {object} [extra] - config overrides.
 * @returns {object} env.
 */
function start(env, extra = {}) {
  apply(env.ctx, {
    lockName: NAME,
    wakeLockPath: env.lockPath,
    wakeUnlockPath: env.unlockPath,
    releaseDelayMs: 20,
    reconcileMs: 60_000,
    ...extra,
  })
  return env
}

/**
 * @param {number} ms - wait duration.
 * @returns {Promise<void>} resolved after the delay.
 */
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

test('config validation rejects unknown keys, bad names and bad paths', () => {
  assert.deepEqual(normalizeConfig(undefined).lockName, NAME)
  assert.throws(() => normalizeConfig({ nope: 1 }), /unknown config key/)
  assert.throws(() => normalizeConfig({ lockName: 'has space' }), /lockName/)
  assert.throws(() => normalizeConfig({ wakeLockPath: 'relative' }), /absolute path/)
  assert.throws(() => normalizeConfig({ releaseDelayMs: -1 }), /releaseDelayMs/)
  assert.throws(() => normalizeConfig({ debug: 'yes' }), /debug/)
  assert.throws(() => normalizeConfig('nope'), /config must be an object/)
})

test('holds while an agent runs and releases after the grace period', async () => {
  const agents = [{ id: 'agent-1', status: 'running' }]
  const env = makeEnv({ agents })
  const restore = installKernel(env)
  try {
    start(env)
    assert.ok(env.active(), 'lock should be held at apply')

    agents[0].status = 'idle'
    env.fire('agent/status', { agent: agents[0], status: 'idle' })
    assert.ok(env.active(), 'still held inside the grace period')

    await sleep(60)
    assert.ok(!env.active(), 'released after the grace period')

    agents[0].status = 'running'
    env.fire('agent/status', { agent: agents[0], status: 'running' })
    assert.ok(env.active(), 're-acquired when work resumes')
  } finally {
    env.dispose()
    restore()
    env.cleanup()
  }
})

test('a parked agent (approval pending) does not hold the lock', async () => {
  const agents = [{ id: 'agent-1', status: 'running' }]
  const env = makeEnv({ agents, pending: [{ event: 'approval/request', agentId: 'agent-1' }] })
  const restore = installKernel(env)
  try {
    start(env)
    await sleep(40)
    assert.ok(!env.active(), 'parked agent must not hold the lock')
  } finally {
    env.dispose()
    restore()
    env.cleanup()
  }
})

test('ignoreParkedAgents:false keeps the lock while the turn waits for an answer', async () => {
  const agents = [{ id: 'agent-1', status: 'running' }]
  const env = makeEnv({ agents, pending: [{ event: 'user-questions/request', agentId: 'agent-1' }] })
  const restore = installKernel(env)
  try {
    start(env, { ignoreParkedAgents: false })
    await sleep(40)
    assert.ok(env.active(), 'turn still counts as work')
  } finally {
    env.dispose()
    restore()
    env.cleanup()
  }
})

test('job lifecycle events drive the lock', async () => {
  let listener = null
  const jobs = {
    list: () => [],
    events: {
      subscribe(filter, fn) {
        assert.deepEqual(filter, { owners: 'all' })
        listener = fn
        return () => {}
      },
    },
  }
  const env = makeEnv({ jobs })
  const restore = installKernel(env)
  try {
    start(env)
    assert.equal(typeof listener, 'function', 'subscribed to job events')
    assert.ok(!env.active(), 'idle at apply')

    listener({ type: 'registered', job: { id: 'job-1', status: 'running' } })
    assert.ok(env.active(), 'held while the job runs')

    listener({ type: 'settled', job: { id: 'job-1', status: 'completed' }, cause: 'producer', awaited: false })
    await sleep(60)
    assert.ok(!env.active(), 'released after the job settles')
  } finally {
    env.dispose()
    restore()
    env.cleanup()
  }
})

test('missing kernel interface stays inert and warns once', () => {
  const env = makeEnv()
  const warnings = []
  const originalWarn = console.warn
  console.warn = (message) => warnings.push(String(message))
  try {
    apply(env.ctx, {
      wakeLockPath: join(env.dir, 'missing-lock'),
      wakeUnlockPath: join(env.dir, 'missing-unlock'),
    })
    env.fire('agent/status', { agent: { id: 'a', status: 'running' }, status: 'running' })
    assert.equal(warnings.length, 1, `expected a single warning, got ${warnings.length}`)
    assert.match(warnings[0], /wake lock interface not found/)
  } finally {
    console.warn = originalWarn
    env.cleanup()
  }
})

test('dispose releases a held lock', () => {
  const agents = [{ id: 'agent-1', status: 'running' }]
  const env = makeEnv({ agents })
  const restore = installKernel(env)
  try {
    start(env)
    assert.ok(env.active())
    env.dispose()
    assert.ok(!env.active(), 'released on teardown')
  } finally {
    restore()
    env.cleanup()
  }
})

test('a stale lock from an earlier process is cleared at apply', () => {
  const env = makeEnv()
  const restore = installKernel(env)
  try {
    writeFileSync(env.lockPath, `${NAME}\n`)
    assert.ok(env.active(), 'precondition: stale lock present')
    start(env)
    assert.ok(!env.active(), 'reset cleared the stale source (nothing is running)')
  } finally {
    env.dispose()
    restore()
    env.cleanup()
  }
})

test('normalizeConfig unwraps volatile references into plain values', () => {
  const ref = volatileRef(true)
  assert.ok(isVolatileRef(ref), 'precondition: helper looks volatile')
  assert.equal(normalizeConfig({ manualHold: ref }).manualHold, true)
  assert.equal(isVolatileRef(false), false)
})

test('manual hold keeps the lock while idle and releases when toggled off', async () => {
  const env = makeEnv()
  const restore = installKernel(env)
  const manual = volatileRef(true)
  try {
    start(env, { manualHold: manual })
    assert.ok(env.active(), 'manual hold is on, so the lock is held even with no work')

    manual.set(false)
    env.fire('loader/volatile-update', [['manualHold']])
    assert.ok(env.active(), 'still held inside the grace period')

    await sleep(60)
    assert.ok(!env.active(), 'released once the manual switch is off')
  } finally {
    env.dispose()
    restore()
    env.cleanup()
  }
})

test('turning manual hold on while idle acquires the lock', async () => {
  const env = makeEnv()
  const restore = installKernel(env)
  const manual = volatileRef(false)
  try {
    start(env, { manualHold: manual })
    assert.ok(!env.active(), 'idle and no manual hold')

    manual.set(true)
    env.fire('loader/volatile-update', [['manualHold']])
    assert.ok(env.active(), 'acquired as soon as the manual switch is on')
  } finally {
    env.dispose()
    restore()
    env.cleanup()
  }
})
