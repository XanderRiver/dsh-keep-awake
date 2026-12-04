/**
 * dsh-keep-awake — hold an Android kernel wake lock exactly while DSH has work
 * in flight, and release it the moment the work is parked or finished.
 *
 * The plugin is Host-only and dependency-free: it reads DSH services through
 * `ctx` and the kernel interface through Node built-ins, so it survives DSH
 * upgrades without a build step and without importing `@deepseek-ai/*` runtime
 * packages (a profile's node_modules does not expose them to plugins).
 *
 * Kernel interface: Android's `/sys/power/wake_lock` accepts a whitespace
 * separated list of wake-source names; writing a name activates that source
 * until the same name is written to `/sys/power/wake_unlock`. Because the DSH
 * server runs in a container that shares the kernel with the Android host, the
 * write takes effect for the whole device.
 *
 * Settings: the exported `Config` schema gives the General settings page a
 * generated form. Only `manualHold` is volatile, so it is the only field the
 * form edits live; the rest stay patch-document knobs that restart the plugin.
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'

/**
 * The schema library ships with the DSH installation, not with a profile, so
 * the import only resolves inside the host process. Outside it (plain `node`
 * running the tests) the plugin falls back to its own validation and simply
 * exposes no settings page.
 * @type {typeof import('@deepseek-ai/schemastery').default | undefined}
 */
const z = await loadSchemaLibrary()

/**
 * Resolve the schema library the way DSH itself sees it.
 *
 * A plugin installed from npm gets the dependency in its own `node_modules`, so
 * a plain import works. A plugin linked from a working directory does not: the
 * library lives in the DSH installation, which is not on the plugin's module
 * path. Anchor a CommonJS resolution at the running installation entry point
 * (`process.argv[1]`, e.g. `<install>/lib/bin.js`) as the fallback.
 */
async function loadSchemaLibrary() {
  const specifier = '@deepseek-ai/schemastery'
  const anchor = process.argv[1]
  for (const referrer of anchor === undefined ? [import.meta.url] : [import.meta.url, anchor]) {
    try {
      return createRequire(referrer)(specifier)
    } catch {
      // Try the next anchor.
    }
  }
  try {
    return (await import(specifier)).default
  } catch {
    return undefined
  }
}

/**
 * Generated form for the General settings page. `manualHold` is volatile so
 * toggling it applies without restarting the plugin; the other keys keep their
 * patch-document semantics.
 */
export const Config = z?.object({
  manualHold: z
    .boolean()
    .default(false)
    .description('手动保持唤醒锁：开启后无论是否有任务在跑都让设备保持唤醒；关闭后恢复按任务自动判断。')
    .volatile(),
  lockName: z.string().default('dsh-keep-awake').description('写入内核的唤醒源名称。'),
  wakeLockPath: z.string().default('/sys/power/wake_lock'),
  wakeUnlockPath: z.string().default('/sys/power/wake_unlock'),
  releaseDelayMs: z.number().min(0).max(3_600_000).default(1_500).description('最后一次任务结束后的宽限释放时间（毫秒）。'),
  reconcileMs: z.number().min(1_000).max(3_600_000).default(15_000).description('兜底重新评估的周期（毫秒）。'),
  ignoreParkedAgents: z.boolean().default(true).description('把等待审批/提问的 agent 视为不工作。'),
  debug: z.boolean().default(false).description('打印每次持锁/释放的调试日志。'),
})

const DEFAULTS = Object.freeze({
  /** Manual override: hold the wake source regardless of DSH activity. */
  manualHold: false,
  /** Wake-source name written to the kernel interface. */
  lockName: 'dsh-keep-awake',
  /** sysfs node that activates a wake source. */
  wakeLockPath: '/sys/power/wake_lock',
  /** sysfs node that deactivates a wake source. */
  wakeUnlockPath: '/sys/power/wake_unlock',
  /** Grace period before releasing after the last work item ends. */
  releaseDelayMs: 1500,
  /** Safety-net re-evaluation period; events drive the normal transitions. */
  reconcileMs: 15000,
  /** Treat an agent parked on an approval/question as not working. */
  ignoreParkedAgents: true,
  /** Log every transition (off by default: the plugin is meant to be quiet). */
  debug: false,
})

const VOLATILE_WRITE = Symbol.for('cosmokit.volatile.write')
const NAME_PATTERN = /^[A-Za-z0-9._:-]+$/
const PARKED_EVENTS = new Set(['approval/request', 'user-questions/request'])
const LIVE_JOB_EVENTS = new Set(['registered', 'progress', 'stopping'])
const SETTLED_JOB_EVENTS = new Set(['settled', 'removed'])

/**
 * Whether a value is a volatile config reference (a live getter over the
 * profile patch) rather than a plain value.
 * @param {unknown} value - candidate config value.
 * @returns {boolean} whether it is a volatile reference.
 */
export function isVolatileRef(value) {
  return typeof value === 'object' && value !== null && VOLATILE_WRITE in value
}

/**
 * @param {string} message - what went wrong.
 * @returns {never} always throws.
 */
function fail(message) {
  throw new Error(`dsh-keep-awake: ${message}`)
}

/**
 * Validate the plugin config and fill in defaults.
 * @param {unknown} rawConfig - value supplied by the bundle patch.
 * @returns {typeof DEFAULTS} normalized config.
 */
export function normalizeConfig(rawConfig) {
  if (rawConfig === undefined || rawConfig === null) return { ...DEFAULTS }
  if (typeof rawConfig !== 'object' || Array.isArray(rawConfig)) fail('config must be an object')

  const cfg = { ...DEFAULTS }
  for (const [key, raw] of Object.entries(rawConfig)) {
    if (!(key in DEFAULTS)) fail(`unknown config key ${JSON.stringify(key)}`)
    // The settings page hands volatile fields over as live references; read the
    // current snapshot so a normalized config never captures a stale value.
    const value = isVolatileRef(raw) ? raw.get() : raw
    switch (key) {
      case 'lockName':
        if (typeof value !== 'string' || !NAME_PATTERN.test(value)) {
          fail('lockName must be a non-empty kernel-source name (letters, digits, ".", "_", "-", ":")')
        }
        break
      case 'wakeLockPath':
      case 'wakeUnlockPath':
        if (typeof value !== 'string' || !value.startsWith('/')) fail(`${key} must be an absolute path`)
        break
      case 'releaseDelayMs':
      case 'reconcileMs':
        if (!Number.isInteger(value) || value < 0 || value > 3_600_000) {
          fail(`${key} must be an integer between 0 and 3600000`)
        }
        break
      case 'manualHold':
      case 'ignoreParkedAgents':
      case 'debug':
        if (typeof value !== 'boolean') fail(`${key} must be a boolean`)
        break
    }
    cfg[key] = value
  }
  return cfg
}

/**
 * Owns the kernel wake source: activation, grace-period release and teardown.
 */
class WakeLock {
  #cfg
  #log
  #held = false
  #timer = null
  #available = null
  #warned = new Set()

  /**
   * @param {typeof DEFAULTS} cfg - normalized config.
   * @param {((message: string) => void) | undefined} log - debug logger.
   */
  constructor(cfg, log) {
    this.#cfg = cfg
    this.#log = log
  }

  /** @returns {boolean} whether this instance currently holds the wake source. */
  get held() {
    return this.#held
  }

  /**
   * Report an operational problem once per kind; never throw into DSH.
   * @param {string} message - problem description.
   */
  warn(message) {
    if (this.#warned.has(message)) return
    this.#warned.add(message)
    if (typeof console?.warn === 'function') console.warn(`[dsh-keep-awake] ${message}`)
  }

  /**
   * Decide once whether the kernel interface exists on this host.
   * @returns {boolean} availability.
   */
  available() {
    if (this.#available !== null) return this.#available
    this.#available = existsSync(this.#cfg.wakeLockPath) && existsSync(this.#cfg.wakeUnlockPath)
    if (!this.#available) {
      this.warn(`wake lock interface not found (${this.#cfg.wakeLockPath}); the plugin stays inert on this host`)
    }
    return this.#available
  }

  /**
   * Clear a source left active by an earlier process, so a plugin reload or a
   * server restart starts from a known state instead of inheriting a lock.
   */
  reset() {
    if (!this.available()) return
    try {
      writeFileSync(this.#cfg.wakeUnlockPath, `${this.#cfg.lockName}\n`)
    } catch {
      // Some kernels expose the unlock node read-only; the next acquire still reports honestly.
    }
  }

  /** Activate the wake source (idempotent while already held). */
  hold() {
    this.clearTimer()
    if (this.#held || !this.available()) return
    try {
      writeFileSync(this.#cfg.wakeLockPath, `${this.#cfg.lockName}\n`)
      this.#held = true
    } catch (error) {
      this.warn(`cannot acquire ${this.#cfg.lockName}: ${errorText(error)}`)
      return
    }
    if (!this.confirm()) {
      this.#held = false
      this.warn(`kernel rejected wake source ${this.#cfg.lockName}`)
      return
    }
    this.#log?.(`held ${this.#cfg.lockName}`)
  }

  /**
   * Read the interface back: a successful write does not prove the kernel
   * registered the source (some ROMs cap the number of wake sources).
   * @returns {boolean} whether the source is listed as active.
   */
  confirm() {
    try {
      return readFileSync(this.#cfg.wakeLockPath, 'utf8').split(/\s+/).includes(this.#cfg.lockName)
    } catch {
      // An unreadable node must not turn a successful write into a failure.
      return true
    }
  }

  /** Release after the grace period, unless work resumes first. */
  scheduleRelease() {
    if (!this.#held || this.#timer !== null) return
    this.#timer = setTimeout(() => {
      this.#timer = null
      this.release()
    }, this.#cfg.releaseDelayMs)
    this.#timer.unref?.()
  }

  /** Deactivate the wake source now (idempotent). */
  release() {
    this.clearTimer()
    if (!this.#held) return
    try {
      writeFileSync(this.#cfg.wakeUnlockPath, `${this.#cfg.lockName}\n`)
    } catch (error) {
      this.warn(`cannot release ${this.#cfg.lockName}: ${errorText(error)}`)
    }
    this.#held = false
    this.#log?.(`released ${this.#cfg.lockName}`)
  }

  /** Cancel a pending grace-period release. */
  clearTimer() {
    if (this.#timer === null) return
    clearTimeout(this.#timer)
    this.#timer = null
  }
}

/**
 * @param {unknown} error - thrown value.
 * @returns {string} a message safe to log.
 */
function errorText(error) {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Agents currently parked on an approval or question prompt. The gateway keeps
 * the unsettled forwarded events, which is the same source the Web UI uses to
 * render the pending-input badge.
 * @param {object} ctx - plugin context.
 * @returns {Set<string>} parked agent ids.
 */
function parkedAgents(ctx) {
  const parked = new Set()
  let events
  try {
    events = ctx.get('typertGateway')?.getPendingRemoteEvents?.()
  } catch {
    return parked
  }
  if (!Array.isArray(events)) return parked
  for (const info of events) {
    if (info !== null && typeof info === 'object' && PARKED_EVENTS.has(info.event)) parked.add(String(info.agentId))
  }
  return parked
}

/**
 * Live agents whose turn is actually executing.
 * @param {object} ctx - plugin context.
 * @param {Set<string>} parked - agents to skip.
 * @returns {number} count of working agents.
 */
function workingAgents(ctx, parked) {
  let agents
  try {
    agents = ctx.get('agents')?.list?.()
  } catch {
    return 0
  }
  if (!Array.isArray(agents)) return 0
  let count = 0
  for (const agent of agents) {
    if (agent === null || typeof agent !== 'object' || agent.status !== 'running') continue
    if (parked.has(String(agent.id))) continue
    count += 1
  }
  return count
}

/**
 * Collect the live jobs an unscoped read can see plus the ones each live agent
 * owns, which is the only way to observe owned jobs from outside their session.
 * @param {object} ctx - plugin context.
 * @returns {string[]} live job ids.
 */
function seedJobs(ctx) {
  const facade = ctx.get('jobs')
  if (facade === null || facade === undefined || typeof facade.list !== 'function') return []
  const live = new Set()
  /**
   * @param {unknown} views - candidate job views.
   */
  const add = (views) => {
    if (!Array.isArray(views)) return
    for (const view of views) {
      if (view === null || typeof view !== 'object') continue
      if (view.status !== 'running' && view.status !== 'stopping') continue
      live.add(String(view.id))
    }
  }
  try {
    add(facade.list())
  } catch {
    // A facade without an unscoped list simply contributes nothing here.
  }
  let agents = []
  try {
    agents = ctx.get('agents')?.list?.() ?? []
  } catch {
    agents = []
  }
  for (const agent of Array.isArray(agents) ? agents : []) {
    try {
      add(facade.list(agent.id))
    } catch {
      // Ownership checks may reject an agent that is already leaving.
    }
  }
  return [...live]
}

/**
 * Mount the wake-lock controller.
 * @param {object} ctx - plugin context.
 * @param {unknown} [rawConfig] - bundle config.
 */
export function apply(ctx, rawConfig) {
  const cfg = normalizeConfig(rawConfig)
  const log = cfg.debug ? (message) => console.log(`[dsh-keep-awake] ${message}`) : undefined
  const lock = new WakeLock(cfg, log)
  const liveJobs = new Set()
  // The settings page edits `manualHold` as a volatile field, so keep the live
  // reference and read it on every decision instead of capturing it once.
  const manualRef = isVolatileRef(rawConfig?.manualHold) ? rawConfig.manualHold : null
  const manualHold = () => (manualRef === null ? cfg.manualHold : manualRef.get() === true)
  let disposed = false
  let debounce = null

  /**
   * @returns {{ working: number, busy: boolean }} current activity snapshot.
   */
  const snapshot = () => {
    const parked = cfg.ignoreParkedAgents ? parkedAgents(ctx) : new Set()
    const working = workingAgents(ctx, parked)
    return { working, busy: manualHold() || working > 0 || liveJobs.size > 0 }
  }

  /** Re-evaluate now and reconcile the wake source with the result. */
  const evaluate = () => {
    if (disposed) return
    const { working, busy } = snapshot()
    if (busy) {
      lock.hold()
      return
    }
    lock.scheduleRelease()
    // A turn can outlive its pending-input record by a moment (the answer
    // settles the forwarded event after the decision is appended). Re-check
    // once instead of waiting for the reconcile tick to reacquire.
    if (working > 0) scheduleRecheck()
  }

  /** Debounced evaluation for high-frequency session events. */
  const scheduleEvaluate = () => {
    if (disposed || debounce !== null) return
    debounce = setTimeout(() => {
      debounce = null
      evaluate()
    }, 250)
    debounce.unref?.()
  }

  let recheck = null
  /** One delayed re-check for the pending-input settle race. */
  const scheduleRecheck = () => {
    if (disposed || recheck !== null) return
    recheck = setTimeout(() => {
      recheck = null
      evaluate()
    }, 2000)
    recheck.unref?.()
  }

  /**
   * Track job lifecycle transitions from the registry's own event stream,
   * which reaches every owner regardless of the subscribing session.
   * @param {object} event - job event.
   */
  const onJobEvent = (event) => {
    if (event === null || typeof event !== 'object' || event.job === undefined) return
    const id = String(event.job.id)
    if (LIVE_JOB_EVENTS.has(event.type)) liveJobs.add(id)
    else if (SETTLED_JOB_EVENTS.has(event.type)) liveJobs.delete(id)
    else return
    evaluate()
  }

  // Seed jobs that predate this instance (plugin reload), then normalize the
  // kernel state left by an earlier process before the first decision.
  for (const id of seedJobs(ctx)) liveJobs.add(id)
  lock.reset()
  evaluate()

  ctx.effect(() => {
    const timer = setInterval(evaluate, cfg.reconcileMs)
    timer.unref?.()
    return () => clearInterval(timer)
  })

  ctx.effect(() => {
    const jobs = ctx.get('jobs')
    if (jobs === null || jobs === undefined) return
    if (typeof jobs.events?.subscribe !== 'function') return
    return jobs.events.subscribe({ owners: 'all' }, onJobEvent)
  })

  ctx.effect(() => ctx.on('agent/status', evaluate, { global: true }))
  ctx.effect(() => ctx.on('agent/created', evaluate, { global: true }))
  ctx.effect(() => ctx.on('agent/disposed', evaluate, { global: true }))
  ctx.effect(() => ctx.on('session/event', scheduleEvaluate, { global: true }))
  // The settings form writes volatile fields in place; react to the value the
  // form just committed instead of waiting for the reconcile tick.
  ctx.effect(() => ctx.on('loader/volatile-update', evaluate))

  ctx.effect(() => () => {
    disposed = true
    if (debounce !== null) clearTimeout(debounce)
    if (recheck !== null) clearTimeout(recheck)
    debounce = null
    recheck = null
    lock.release()
  })
}