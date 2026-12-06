/**
 * Tavily web search for the DeepSeek Harness web seam (`ctx.web`).
 *
 * Registers one search provider, `tavily`, backed by https://api.tavily.com/search.
 * Several API keys can be configured. Every search uses the key with the most
 * remaining credits and moves on to the next key the moment a key is used up, rate
 * limited, or rejected; a used-up key is parked with a recovery time and re-checked
 * after it. Each key's credits are read from Tavily's `GET /usage` endpoint (no
 * credits), which is also how each key is verified before it is used.
 *
 * The plugin also registers a model-facing `tavily_keys` tool that reports every
 * key's state and recovery time, and declares `Config` so DSH's Settings page shows a
 * form for the same fields as the profile row.
 *
 * @module @local/dsh-tavily-search
 */

/** Cordis plugin name used by loader diagnostics. */
export const name = 'web-search-tavily'

/** Model-facing tool that reports key state and recovery times. */
export const STATUS_TOOL_NAME = 'tavily_keys'

/** Default Tavily REST base URL. */
export const TAVILY_DEFAULT_BASE_URL = 'https://api.tavily.com'

/** Attribution header sent on every request. */
const USER_AGENT = 'deepseek-harness-tavily-search/1.0.0'

/**
 * Optional process environment kept outside the `Config` schema:
 * `DSH_TAVILY_ACCOUNT_MASK` groups keys by Tavily account (`'0,0,1'` marks the third
 * key as a second account) and `DSH_TAVILY_TRUST_LAUNCH_ENV` (any value) trusts
 * `TAVILY_API_KEY*` from the launching environment even when the row lists no
 * `apiKeyEnv`. Both are read once here, so a row that restates `config` does not
 * lose them.
 */
export const ACCOUNT_MASK_ENV = 'DSH_TAVILY_ACCOUNT_MASK'

/** Set this to any value to trust the launch environment's `TAVILY_API_KEY*`. */
export const TRUST_LAUNCH_ENV = 'DSH_TAVILY_TRUST_LAUNCH_ENV'

/** Launch-environment switches, captured at import so config overrides keep them. */
export const ENV_OPTIONS = Object.freeze({
  accountMask: process.env[ACCOUNT_MASK_ENV] ?? '',
  trustLaunchEnv: (process.env[TRUST_LAUNCH_ENV] ?? '') !== '',
  profileDir: process.env.DSH_PROFILE_DIR ?? '',
})

/**
 * Where the keys come from, in wording a user can act on: the Settings form for this
 * plugin (Plugins → Tavily 联网搜索), the launch environment, or the profile row.
 */
export const CONFIG_HINT = 'Add one or more Tavily API keys in this plugin\'s settings (Plugins → Tavily 联网搜索 → the apiKeys field), '
  + 'or set TAVILY_API_KEY_1 … TAVILY_API_KEY_10 / TAVILY_API_KEY in the environment that launches DSH and list those names under apiKeyEnv, '
  + 'then restart DSH.'

/**
 * Config schema. Schemastery is loaded from the running Host while the module is
 * evaluated (the loader reads `Config` from this module's default export, so it must
 * be a schema that carries `toJSON`). An inert JSON Schema stands in when no
 * schemastery instance can be reached, so the plugin still starts.
 */
export let Config = {
  type: 'object',
  additionalProperties: false,
  properties: {
    apiKeys: { type: 'array', items: { type: 'string' } },
    apiKeyEnv: { anyOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }] },
    baseURL: { type: 'string' },
    searchDepth: { type: 'string' },
    includeAnswer: { type: 'string' },
    topic: { type: 'string' },
    maxResults: { type: 'integer', minimum: 0, maximum: 20 },
    includeRawContent: { type: 'boolean' },
    rawContentMaxChars: { type: 'integer', minimum: 0 },
    includeDomains: { type: 'array', items: { type: 'string' } },
    excludeDomains: { type: 'array', items: { type: 'string' } },
    language: { type: 'string' },
    timeRange: { type: 'string' },
    country: { type: 'string' },
    exhaustedRecoverySec: { type: 'integer', minimum: 0 },
    keyProbeIntervalSec: { type: 'integer', minimum: 0 },
    rateLimitCooldownSec: { type: 'integer', minimum: 0 },
    invalidRetrySec: { type: 'integer', minimum: 0 },
    showKeyStatusTool: { type: 'boolean' },
  },
}

try {
  const { createRequire } = await import('node:module')
  const requirer = createRequire(import.meta.url)
  // Look for the Host's schemastery in this copy's dependencies, this profile's
  // package scope, then the default profile location.
  const anchors = [import.meta.url]
  for (const source of [process.env.DSH_PROFILE_DIR, ENV_OPTIONS.profileDir]) {
    const dir = source?.trim().replace(/[\\/]+$/u, '')
    if (dir !== undefined && dir.length > 0) {
      anchors.push(`${dir.replace(/\\/gu, '/')}/package.json`)
      anchors.push(`${dir.replace(/\\/gu, '/')}/node_modules/@deepseek-ai/schemastery/package.json`)
    }
  }
  anchors.push('C:/Users/ddxx/.dsh/profiles/tauri/package.json')
  let z
  for (const anchor of anchors) {
    try {
      const loader = createRequire(anchor)
      const loaded = loader('@deepseek-ai/schemastery')
      const candidate = loaded.default ?? loaded
      if (typeof candidate?.object === 'function') {
        z = candidate
        break
      }
    } catch {}
  }
  if (z !== undefined) Config = defineConfig(z)
} catch {}

/** Read one config value, tolerating plain values and volatile nodes. */
function read(inst, key, fallback) {
  const value = inst?.[key]
  if (value === undefined || value === null) return fallback
  if (typeof value?.get === 'function') return value.get()
  return value
}

/**
 * Split comma/whitespace separated text (or an array) into trimmed, non-empty parts,
 * dropping repeats.
 * @param value - a string, an array of strings, or anything else (ignored).
 */
function splitList(value) {
  const raw = Array.isArray(value) ? value : [value]
  const out = []
  for (const item of raw) {
    if (typeof item !== 'string') continue
    for (const part of item.split(/[\s,;]+/u)) {
      const trimmed = part.trim()
      if (trimmed.length > 0 && !out.includes(trimmed)) out.push(trimmed)
    }
  }
  return out
}

/**
 * Split comma-separated text into parts that keep repeated values and order.
 * @param value - the raw text; anything but a string yields an empty list.
 */
function splitVerbatim(value) {
  if (typeof value !== 'string') return []
  return value.split(',').map((part) => part.trim()).filter((part) => part.length > 0)
}

/** Mask a configured key for user-visible messages. */
function maskKey(key) {
  if (key.length <= 10) return `${key.slice(0, 2)}…`
  return `${key.slice(0, 6)}…${key.slice(-4)}`
}

/** Short label for a key: `#1 (tvly-…abcd)` or `#2 (env TAVILY_API_KEY_2)`. */
function keyLabel(entry, index) {
  const shown = entry.envName !== undefined ? `env ${entry.envName}` : maskKey(entry.key)
  return `#${index + 1} (${shown})`
}

/** Local wall-clock time for a timestamp, e.g. `14:05` or `2026/12/07 03:05`. */
export function formatClock(at, now = Date.now()) {
  const date = new Date(at)
  const pad = (value) => String(value).padStart(2, '0')
  const sameDay = new Date(now).toDateString() === date.toDateString()
  const clock = `${pad(date.getHours())}:${pad(date.getMinutes())}`
  if (sameDay) return clock
  return `${date.getFullYear()}/${pad(date.getMonth() + 1)}/${pad(date.getDate())} ${clock}`
}

/** Human duration in ms: `45s`, `12m`, `1h20m`. */
export function formatDuration(ms) {
  const totalSeconds = Math.max(0, Math.round(ms / 1000))
  if (totalSeconds < 60) return `${totalSeconds}s`
  const minutes = Math.round(totalSeconds / 60)
  if (minutes < 60) return `${minutes}m`
  const hours = Math.floor(minutes / 60)
  const rest = minutes % 60
  return rest === 0 ? `${hours}h` : `${hours}h${rest}m`
}

/** True for a fetch/`AbortSignal` abort or timeout. */
function isAbortError(error) {
  return error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError')
}

/** Error type carrying a seam-compatible `code`. */
export class TavilyWebError extends Error {
  /**
   * @param message - user/model-visible message.
   * @param code - machine-routable code (`WEB_PROVIDER_ERROR`, `WEB_ABORTED`, …).
   * @param options - `cause` chaining.
   */
  constructor(message, code, options) {
    super(message, options)
    this.name = 'WebError'
    this.code = code
  }
}

/**
 * Resolve the configured keys: literal keys first, then environment variables, in
 * configured order, de-duplicated by value. `remaining` starts unknown.
 *
 * The environment is trusted only when the row names `apiKeyEnv` entries, or when
 * `DSH_TAVILY_TRUST_LAUNCH_ENV` is set. Otherwise only literal `apiKeys` count, so an
 * unrelated variable in the launch environment is never used implicitly.
 * @param config - the plugin config instance.
 * @param env - the environment the Host was launched with.
 * @param options.accountMask - `DSH_TAVILY_ACCOUNT_MASK`, read from the launch
 *   environment by default.
 * @param options.trustLaunchEnv - whether `DSH_TAVILY_TRUST_LAUNCH_ENV` was set.
 */
export function resolveKeys(config, env, options = {}) {
  const accountMask = options.accountMask ?? ENV_OPTIONS.accountMask
  const trustLaunchEnv = options.trustLaunchEnv ?? ENV_OPTIONS.trustLaunchEnv
  const overrideMask = splitVerbatim(accountMask)
    .map(Number)
    .filter((value) => Number.isFinite(value))
  const literal = splitList(read(config, 'apiKeys', []))
  const envNames = splitList(read(config, 'apiKeyEnv', undefined))
  const trustEnv = envNames.length > 0 || trustLaunchEnv
  if (!trustEnv) envNames.length = 0
  return buildKeys(literal, envNames, env ?? {}, overrideMask)
}

/**
 * Build key state entries from literal keys and environment variable names.
 * @param literal - key strings from `apiKeys`.
 * @param envNames - environment variable names to read keys from.
 * @param env - the environment map.
 * @param overrideMask - explicit account numbers from `DSH_TAVILY_ACCOUNT_MASK`.
 */
function buildKeys(literal, envNames, env, overrideMask) {
  const entries = []
  const seen = new Set()
  let account = 0
  const push = (key, envName) => {
    if (seen.has(key)) return
    seen.add(key)
    entries.push({
      key,
      envName,
      account: overrideMask[account] ?? account,
      remaining: undefined,
      parkedReason: undefined,
      parkedSince: undefined,
      recoverAt: undefined,
      lastUsageAt: undefined,
      lastCheck: 0,
      lastUsedAt: undefined,
      uses: 0,
    })
    account += 1
  }
  for (const key of literal) push(key, undefined)
  for (const envName of envNames) {
    const value = env?.[envName]
    if (typeof value === 'string' && value.trim().length > 0) push(value.trim(), envName)
  }
  return entries
}

/**
 * Effective search settings. Blank optional filters are omitted from the request.
 * @param config - the plugin config instance.
 */
export function resolveSettings(config) {
  const text = (key, fallback) => {
    const value = read(config, key, fallback)
    return typeof value === 'string' ? value.trim() : fallback
  }
  const number = (key, fallback) => {
    const value = read(config, key, fallback)
    return typeof value === 'number' && Number.isFinite(value) ? value : fallback
  }
  return {
    baseURL: (text('baseURL', TAVILY_DEFAULT_BASE_URL) || TAVILY_DEFAULT_BASE_URL).replace(/\/+$/u, ''),
    searchDepth: text('searchDepth', 'basic') || 'basic',
    includeAnswer: text('includeAnswer', 'basic') || 'none',
    topic: text('topic', 'general') || 'general',
    maxResults: Math.min(20, Math.max(0, number('maxResults', 8))),
    includeRawContent: read(config, 'includeRawContent', false) === true,
    rawContentMaxChars: Math.max(0, number('rawContentMaxChars', 4000)),
    includeDomains: splitList(read(config, 'includeDomains', [])),
    excludeDomains: splitList(read(config, 'excludeDomains', [])),
    language: text('language', ''),
    timeRange: text('timeRange', ''),
    country: text('country', ''),
    exhaustedRecoverySec: Math.max(0, number('exhaustedRecoverySec', 3600)),
    keyProbeIntervalSec: Math.max(0, number('keyProbeIntervalSec', 1800)),
    rateLimitCooldownSec: Math.max(0, number('rateLimitCooldownSec', 60)),
    invalidRetrySec: Math.max(0, number('invalidRetrySec', 21600)),
    showKeyStatusTool: read(config, 'showKeyStatusTool', true) !== false,
  }
}

/**
 * Cleanup for Tavily snippets: `[...]` chunk separators become spaces, whitespace
 * collapses to one line.
 * @param value - raw Tavily `content`.
 */
function cleanSnippet(value) {
  if (typeof value !== 'string') return undefined
  const cleaned = value.replace(/\s*\[\.\.\.\]\s*/gu, ' ').replace(/\s+/gu, ' ').trim()
  return cleaned.length > 0 ? cleaned : undefined
}

/** Trim raw page text to `maxChars`, marking a cut with an ellipsis. */
function trimRaw(text, maxChars) {
  const normalized = text.replace(/\r\n/gu, '\n').trim()
  if (normalized.length <= maxChars) return normalized
  return `${normalized.slice(0, Math.max(0, maxChars - 1)).trimEnd()}…`
}

/** Human-readable detail from a Tavily error body. */
function errorDetail(body) {
  if (body === null || typeof body !== 'object') return undefined
  const detail = body.detail
  if (typeof detail === 'string' && detail.length > 0) return detail
  if (detail !== null && typeof detail === 'object') {
    if (typeof detail.error === 'string' && detail.error.length > 0) return detail.error
    return JSON.stringify(detail)
  }
  if (typeof body.error === 'string') return body.error
  if (typeof body.message === 'string') return body.message
  return undefined
}

/** Parse a `Retry-After` header into milliseconds. */
function retryAfterMs(headers) {
  const raw = headers?.get?.('retry-after')
  if (typeof raw !== 'string') return undefined
  const seconds = Number(raw.trim())
  if (Number.isFinite(seconds) && seconds >= 0) return Math.min(seconds * 1000, 300_000)
  const at = Date.parse(raw)
  if (Number.isFinite(at)) return Math.max(0, Math.min(at - Date.now(), 300_000))
  return undefined
}

/** Human wording for a parked key's reason. */
const PARK_REASON_TEXT = {
  exhausted: '额度已用完',
  'rate-limit': '限流冷却',
  invalid: 'Key 被 Tavily 拒绝',
  unavailable: '连续失败',
}

const sleep = (ms) => new Promise((resolve) => {
  const timer = setTimeout(resolve, ms)
  timer.unref?.()
})

/**
 * Tavily search provider with per-key credit accounting.
 *
 * Key lifecycle per entry: live → parked with `recoverAt` when a key is used up
 * (`432/433`), rate limited (`429`), rejected (`401/403`), or keeps failing for
 * reasons that may be key-specific. When `recoverAt` arrives the key is re-checked
 * through `GET /usage` and returns to the pool if it answers.
 *
 * `remaining` is credits left (`null` unlimited, `undefined` unknown), always read
 * from Tavily rather than decremented locally, because several keys of one account
 * share a plan quota.
 */
export class TavilyProvider {
  id = 'tavily'
  title = 'Tavily 联网搜索'

  /** Picker description: what this provider does and what it costs. */
  description = {
    en: 'Tavily search with several API keys. Each search uses the key with the most remaining credits and moves to the next key as soon as one is used up, rate limited, or rejected; used-up keys rest for a while and are re-checked automatically. One Tavily credit per basic search. Needs your own Tavily API key.',
    zh: 'Tavily 联网搜索，支持配置多个 API Key。每次搜索用剩余额度最多的 Key，某个 Key 用完或限流时立刻换下一个；用完的 Key 进入冷却，到点自动重新检查。基础搜索每次消耗 1 个 Tavily 额度。需要自己的 Tavily API Key。',
    ja: 'Tavily 検索。複数の API キーを使い、残りクレジットが最も多いキーから消費し、使い切ると即座に次へ切り替えます。Tavily の API キーが必要です。',
  }

  /**
   * @param config - the plugin config instance; re-read on every call.
   * @param env - the launcher environment map.
   * @param log - optional Host logger.
   * @param now - clock, for tests.
   */
  constructor(config, env, log, now = () => Date.now()) {
    this.config = config
    this.env = env ?? {}
    this.log = log
    this.now = now
    this.settings = resolveSettings(config)
    this.keys = resolveKeys(config, env)
    this.probes = new Map()
    this.initialized = undefined
    this.cursor = 0
    this.lastFailure = undefined
  }

  /** Re-read configuration, keeping known key state per key value. */
  refresh() {
    this.settings = resolveSettings(this.config)
    const previous = new Map(this.keys.map((entry) => [entry.key, entry]))
    this.keys = resolveKeys(this.config, this.env).map((entry) => previous.get(entry.key) ?? entry)
  }

  /** @returns whether at least one key exists and the endpoint is a valid URL. */
  available() {
    if (this.keys.length === 0) return false
    try {
      return URL.canParse(`${this.settings.baseURL}/search`) && URL.canParse(`${this.settings.baseURL}/usage`)
    } catch {
      return false
    }
  }

  /** Verify every key once and log a summary; runs in the background. */
  initialize() {
    this.refresh()
    if (this.keys.length === 0) {
      this.log?.warn?.(`[web-search-tavily] no Tavily API key is configured. ${CONFIG_HINT}`)
      return
    }
    this.initialized = this.probeAll().then(
      () => {
        this.log?.info?.(`[web-search-tavily] ${this.keys.length} key(s) ready: ${this.lines().join('; ')}`)
        return true
      },
      (error) => {
        this.log?.warn?.(`[web-search-tavily] key usage check failed: ${String(error)}`)
        return false
      },
    )
  }

  /**
   * Wait (bounded) for the start-up usage probe so the first search already ranks
   * keys by credits instead of spending an exhausted key.
   */
  async waitForProbe() {
    if (this.initialized === undefined) return
    let timer
    await Promise.race([
      this.initialized,
      new Promise((resolve) => {
        timer = setTimeout(resolve, 10_000)
      }),
    ]).catch(() => {})
    clearTimeout(timer)
  }

  /** Park one key until `recoverAt`, recording why. */
  park(entry, reason, ms) {
    const now = this.now()
    entry.parkedReason = reason
    entry.parkedSince = now
    entry.recoverAt = now + Math.max(0, ms)
  }

  /** Put one key back into the pool. */
  unpark(entry) {
    entry.parkedReason = undefined
    entry.parkedSince = undefined
    entry.recoverAt = undefined
  }

  /** @returns whether the key may serve a search right now. */
  isLive(entry) {
    return entry.parkedReason === undefined || (entry.recoverAt ?? 0) <= this.now()
  }

  /** One-line, secret-free description of a key and its recovery time. */
  describeKey(entry, index) {
    const credits = entry.remaining === null ? '∞' : entry.remaining === undefined ? '?' : String(entry.remaining)
    if (entry.parkedReason === undefined) return `${keyLabel(entry, index)} 可用 剩余=${credits}`
    const recoverAt = entry.recoverAt ?? this.now()
    const reason = PARK_REASON_TEXT[entry.parkedReason] ?? entry.parkedReason
    const remaining = recoverAt > this.now()
      ? `预计 ${formatClock(recoverAt, this.now())} 恢复（${formatDuration(recoverAt - this.now())}后）`
      : '已到恢复时间，待复查'
    return `${keyLabel(entry, index)} 冷宫中：${reason}，剩余=${credits}，${remaining}`
  }

  /** One line per key. */
  lines() {
    return this.keys.map((entry, index) => this.describeKey(entry, index))
  }

  /** Structured key state for the status tool. */
  status() {
    const now = this.now()
    return this.keys.map((entry, index) => ({
      label: keyLabel(entry, index),
      masked: maskKey(entry.key),
      source: entry.envName === undefined ? 'config' : `env:${entry.envName}`,
      // Raw key for the settings page to match saved ids against its rows.
      key: entry.key,
      state: entry.parkedReason === undefined ? 'available' : (entry.recoverAt ?? 0) > now ? 'parked' : 'recheck-due',
      remainingCredits: entry.remaining === null ? 'unlimited' : entry.remaining ?? null,
      reason: entry.parkedReason === undefined ? null : PARK_REASON_TEXT[entry.parkedReason] ?? entry.parkedReason,
      parkedSince: entry.parkedSince === undefined ? null : new Date(entry.parkedSince).toISOString(),
      recoverAt: entry.recoverAt === undefined || entry.recoverAt <= now ? null : new Date(entry.recoverAt).toISOString(),
      recoverAtLocal: entry.recoverAt === undefined || entry.recoverAt <= now ? null : formatClock(entry.recoverAt, now),
      recoversInSeconds: entry.recoverAt === undefined || entry.recoverAt <= now ? null : Math.round((entry.recoverAt - now) / 1000),
      lastUsedAt: entry.lastUsedAt === undefined ? null : new Date(entry.lastUsedAt).toISOString(),
      searchesServed: entry.uses,
    }))
  }

  /**
   * One-line status for each key in `apiKeys`, in their configured order, so a settings
   * form can show a status beside every key row. Keys outside `apiKeys` (environment
   * keys) are appended after them.
   * @param installed - keys whose order to follow; usually the saved `apiKeys` value.
   * @returns one line per key, or a hint when no key is configured.
   */
  keyStatusLines(installed) {
    const status = this.status()
    const requested = Array.isArray(installed) ? installed.map(String) : []
    const ordered = []
    for (const key of requested) {
      const match = status.find((entry) => entry.key === key && !ordered.includes(entry))
      if (match !== undefined) ordered.push(match)
    }
    for (const entry of status) {
      if (!ordered.includes(entry)) ordered.push(entry)
    }
    // The form shows this as one text block; the raw key is not needed there.
    return ordered.map((entry) => describeStatusEntry(entry)).join('\n')
  }

  /** Fresh state for the status tool; re-probes keys whose recovery time has passed. */
  async inspect() {
    this.refresh()
    for (const entry of this.keys) {
      if (entry.parkedReason !== undefined && (entry.recoverAt ?? 0) <= this.now()) await this.recheck(entry)
    }
    return {
      available: this.available(),
      usableKeys: this.keys.filter((entry) => this.isLive(entry)).length,
      totalKeys: this.keys.length,
      providerId: this.id,
      sampledAt: new Date(this.now()).toISOString(),
      keys: this.status(),
    }
  }

  /** Whether a request would be sent for this model route; makes no network calls. */
  async ready() {
    return this.available()
  }

  /** Read the whole key list once (each key at most once per probe interval). */
  async probeAll() {
    await Promise.all(this.keys.map((entry) => this.recheck(entry)))
  }

  /**
   * Read the key list once for the next search: keys Tavily has not been asked about
   * yet are verified before any of them is spent.
   */
  async verifyAll() {
    await this.probeAll()
  }

  /**
   * Re-check one key against `GET /usage` and update its state. A live key is read
   * when its reading is stale or `options.force` is set; a parked key counts as due
   * when its recovery time has passed and is then read fresh.
   * @param entry - the key state.
   * @param options.force - read now, ignoring the cache.
   * @returns the key's state after the check.
   */
  async recheck(entry, options = {}) {
    const now = this.now()
    const due = entry.parkedReason !== undefined && (entry.recoverAt ?? 0) <= now
    const cached = this.probes.get(entry.key)
    const stale = cached === undefined || now - cached.at >= this.settings.keyProbeIntervalSec * 1000
    if (!due && options.force !== true && !stale) return entry
    // A failed usage read returns a due key to the pool; the next search decides.
    await this.probeKey(entry, (outcome) => {
      if (due && !outcome.ok && !outcome.unauthorized) {
        this.unpark(entry)
        return
      }
      this.resolveAfterProbe(entry, outcome)
    }, { cached, fresh: due })
    return entry
  }

  /**
   * Decide a key's state from its `/usage` answer: a readable usage returns it to the
   * pool, a rejection parks it for `invalidRetrySec`.
   * @param entry - the key state.
   * @param outcome - `{ ok: boolean, unauthorized: boolean }` from the probe.
   */
  resolveAfterProbe(entry, outcome) {
    if (outcome.unauthorized) {
      this.park(entry, 'invalid', this.settings.invalidRetrySec * 1000)
      this.log?.warn?.(`[web-search-tavily] ${keyLabel(entry, this.keys.indexOf(entry))} 被 Tavily 拒绝，`
        + `${formatClock(entry.recoverAt, this.now())} 后重试`)
      return
    }
    if (outcome.ok && entry.parkedReason !== undefined) {
      this.unpark(entry)
      this.log?.info?.(`[web-search-tavily] ${keyLabel(entry, this.keys.indexOf(entry))} 已恢复，剩余=${entry.remaining ?? '?'}`)
    }
  }

  /**
   * Read one key's usage (`GET /usage`, no credits). Concurrent callers share one
   * request. `onResult` receives `{ ok, unauthorized }` so the caller decides what a
   * result does to the key's state.
   * @param entry - the key state.
   * @param onResult - applied to the probe outcome.
   * @param options.cached - an existing probe to join, when present.
   * @param options.fresh - ignore the cache and send the request now.
   * @param options.retryWhile - re-read once after a short wait while the value
   *   satisfies it; Tavily may lag behind by a request.
   * @param options.attempts - total reads when `retryWhile` is set (default 2).
   */
  async probeKey(entry, onResult, options = {}) {
    const existing = options.fresh === true ? undefined : options.cached ?? this.probes.get(entry.key)
    if (existing?.probe !== undefined) {
      const outcome = await existing.probe
      onResult?.(outcome)
      return
    }
    const readOnce = async () => {
      try {
        const response = await fetch(`${this.settings.baseURL}/usage`, {
          method: 'GET',
          redirect: 'error',
          headers: {
            authorization: `Bearer ${entry.key}`,
            accept: 'application/json',
            'user-agent': USER_AGENT,
          },
        })
        entry.lastCheck = this.now()
        if (response.status === 401 || response.status === 403) return { ok: false, unauthorized: true }
        if (!response.ok) return { ok: false, unauthorized: false }
        const body = await response.json().catch(() => undefined)
        applyUsage(entry, body)
        return { ok: true, unauthorized: false }
      } catch {
        entry.lastCheck = this.now()
        return { ok: false, unauthorized: false }
      }
    }
    const probe = (async () => {
      const attempts = options.retryWhile === undefined ? 1 : Math.max(1, options.attempts ?? 2)
      let outcome = await readOnce()
      for (let attempt = 1; attempt < attempts && outcome.ok; attempt += 1) {
        if (!options.retryWhile(entry.remaining)) break
        await sleep(1_200)
        outcome = await readOnce()
      }
      // Only a readable usage is cached; failures stay uncached so the next attempt retries.
      if (outcome.ok) {
        this.probes.set(entry.key, { at: this.now() })
        entry.lastUsageAt = this.now()
      } else {
        this.probes.delete(entry.key)
      }
      return outcome
    })()
    this.probes.set(entry.key, { at: this.now(), probe })
    const outcome = await probe
    onResult?.(outcome)
  }

  /**
   * Keys worth trying now, best first: a key whose recovery time has passed comes
   * first so its re-check can decide, then live keys by remaining credits (unknown
   * usage counts lowest), then configured order, and finally the round-robin
   * rotation of the next key.
   *
   * Several keys on one Tavily account share that account's quota, so their readings
   * are identical; in that case "these keys are interchangeable right now" is
   * determined by the remaining-credit ranking itself, without comparing rotated
   * orderings against each other.
   * @param now - current time in ms.
   */
  candidates(now = this.now()) {
    const due = (entry) => entry.parkedReason !== undefined && (entry.recoverAt ?? 0) <= now
    const creditsOf = (entry) => (entry.remaining === null ? -1 : entry.remaining === undefined ? 0 : entry.remaining)
    const order = new Map(this.keys.map((entry, index) => [entry, index]))
    return [...this.keys].sort((a, b) => {
      const dueA = due(a) ? 0 : 1
      const dueB = due(b) ? 0 : 1
      if (dueA !== dueB) return dueA - dueB
      const creditsA = creditsOf(a)
      const creditsB = creditsOf(b)
      if (creditsA !== creditsB) return creditsB - creditsA
      return order.get(a) - order.get(b) + this.cursor
    })
  }

  /** Build the Tavily request body for one query. */
  requestBody(query, maxResults) {
    const settings = this.settings
    const body = {
      query,
      search_depth: settings.searchDepth,
      max_results: maxResults,
      topic: settings.topic,
      include_answer: settings.includeAnswer !== 'none' ? settings.includeAnswer : false,
      include_raw_content: settings.includeRawContent ? 'markdown' : false,
      include_published_date: true,
    }
    if (settings.includeDomains.length > 0) body.include_domains = settings.includeDomains
    if (settings.excludeDomains.length > 0) body.exclude_domains = settings.excludeDomains
    if (settings.language.length > 0) body.language = settings.language
    if (settings.timeRange.length > 0) body.time_range = settings.timeRange
    if (settings.country.length > 0 && settings.topic === 'general') body.country = settings.country
    return body
  }

  /**
   * Run one Tavily search through the best available key.
   * @param request - the seam's `{ query, maxResults? }`.
   * @param signal - cancellation signal of the surrounding tool call.
   */
  async search(request, signal) {
    this.refresh()
    if (!this.available()) {
      throw new TavilyWebError(`Tavily search has no API key configured. ${CONFIG_HINT}`, 'WEB_PROVIDER_CREDENTIAL_MISSING')
    }
    await this.waitForProbe()
    await this.verifyAll()
    const maxResults = Math.min(20, Math.max(1, request.maxResults ?? this.settings.maxResults ?? 8))
    const payload = await this.request(this.requestBody(request.query, maxResults), signal)
    return this.mapResponse(payload, this.settings)
  }

  /**
   * Try keys in priority order. A key that is used up, rate limited, or rejected is
   * parked with its recovery time and the very next key runs immediately; network and
   * client errors are reported at once.
   * @param body - the Tavily request body.
   * @param signal - cancellation signal.
   */
  async request(body, signal) {
    const endpoint = `${this.settings.baseURL}/search`
    const tried = new Set()
    const notes = []
    for (;;) {
      if (signal?.aborted === true) throw this.aborted(signal)
      const ordered = this.candidates().filter((entry) => !tried.has(entry.key))
      if (ordered.length === 0) break
      const entry = ordered[0]
      const index = this.keys.indexOf(entry)
      tried.add(entry.key)
      // A key whose recovery time has arrived is re-checked first; an unusable one is
      // dropped and the next key runs without spending a search request on it.
      if (entry.parkedReason !== undefined && (entry.recoverAt ?? 0) <= this.now()) {
        await this.recheck(entry)
        if (entry.parkedReason !== undefined) continue
      }
      let response
      let payload
      try {
        response = await fetch(endpoint, {
          method: 'POST',
          redirect: 'error',
          headers: {
            authorization: `Bearer ${entry.key}`,
            'content-type': 'application/json',
            accept: 'application/json',
            'user-agent': USER_AGENT,
          },
          body: JSON.stringify(body),
          ...signal !== undefined ? { signal } : {},
        })
        payload = await response.json().catch(() => undefined)
      } catch (error) {
        if (signal?.aborted === true || isAbortError(error)) throw this.aborted(signal, error)
        throw new TavilyWebError(
          `Tavily search request to ${endpoint} failed: ${String(error?.message ?? error)}`,
          'WEB_PROVIDER_ERROR',
          { cause: error },
        )
      }
      if (response.ok) {
        entry.lastUsedAt = this.now()
        entry.uses += 1
        const credits = Number(payload?.usage?.credits)
        const owed = Math.max(1, Number.isFinite(credits) ? credits : 1)
        const previousRemaining = typeof entry.remaining === 'number' ? entry.remaining : undefined
        // Credits are re-read from Tavily, never decremented locally, because keys of
        // one account share a plan quota.
        await this.probeKey(entry, (outcome) => this.resolveAfterProbe(entry, outcome), {
          fresh: true,
          ...previousRemaining === undefined || entry.remaining === null
            ? {}
            : { retryWhile: (value) => value > previousRemaining - owed && value > 0 },
        })
        if (typeof entry.remaining === 'number' && entry.remaining <= 0) {
          this.park(entry, 'exhausted', this.settings.exhaustedRecoverySec * 1000)
          this.log?.warn?.(`[web-search-tavily] key ${keyLabel(entry, index)} 额度已用完`
            + `（本次 ${Number.isFinite(credits) ? credits : '?'} 额度），放入用完列表，`
            + `${formatClock(entry.recoverAt, this.now())} 复查`)
        }
        if (this.keys.length > 1) this.cursor = (this.cursor + 1) % this.keys.length
        this.log?.info?.(`[web-search-tavily] search served by key ${keyLabel(entry, index)}, `
          + `remaining=${entry.remaining === null ? '∞' : entry.remaining ?? '?'}`)
        return payload
      }
      const status = response.status
      const detail = errorDetail(payload) ?? `HTTP ${status}`
      if (status === 432 || status === 433) {
        entry.remaining = 0
        this.park(entry, 'exhausted', this.settings.exhaustedRecoverySec * 1000)
        notes.push(`${keyLabel(entry, index)}: HTTP ${status} ${detail}，放入用完列表，${formatClock(entry.recoverAt, this.now())} 复查`)
        this.log?.warn?.(`[web-search-tavily] key ${keyLabel(entry, index)} 额度已用完（HTTP ${status}），换下一个 Key`)
        continue
      }
      if (status === 429) {
        this.park(entry, 'rate-limit', retryAfterMs(response.headers) ?? this.settings.rateLimitCooldownSec * 1000)
        notes.push(`${keyLabel(entry, index)}: HTTP 429 限流，${formatClock(entry.recoverAt, this.now())} 复查`)
        this.log?.warn?.(`[web-search-tavily] key ${keyLabel(entry, index)} 被限流，换下一个 Key`)
        continue
      }
      if (status === 401 || status === 403) {
        this.park(entry, 'invalid', this.settings.invalidRetrySec * 1000)
        notes.push(`${keyLabel(entry, index)}: HTTP ${status} Key 无效，${formatClock(entry.recoverAt, this.now())} 后重试`)
        this.log?.warn?.(`[web-search-tavily] key ${keyLabel(entry, index)} 被 Tavily 拒绝，换下一个 Key`)
        continue
      }
      if (status >= 500 || status === 434) {
        // One key failing while Tavily is otherwise healthy may mean a broken or
        // throttled key; park it like an exhausted key and try the next one.
        this.park(entry, status === 434 ? 'rate-limit' : 'unavailable',
          status === 434 ? this.settings.rateLimitCooldownSec * 1000 : this.settings.exhaustedRecoverySec * 1000)
        notes.push(`${keyLabel(entry, index)}: HTTP ${status} ${detail}，${formatClock(entry.recoverAt, this.now())} 复查`)
        this.log?.warn?.(`[web-search-tavily] key ${keyLabel(entry, index)} 服务端错误 HTTP ${status}，换下一个 Key`)
        continue
      }
      const hint = status === 400 || status === 422
        ? ' Check the web-search-tavily settings: searchDepth, topic, timeRange, country, language and domain filters must be valid for Tavily.'
        : ''
      throw new TavilyWebError(`Tavily rejected the search (HTTP ${status}): ${detail}${hint}`, 'WEB_PROVIDER_ERROR')
    }
    const why = notes.length > 0
      ? `本次尝试的 Key 都失败了（${notes.join('；')}）。`
      : `没有可用的 Key，全部在冷却中（${this.lines().join('；')}）。`
    this.lastFailure = new TavilyWebError(
      `Tavily 搜索无法进行。${why} `
      + `Key 状态：${this.lines().join('；')}。 `
      + CONFIG_HINT,
      'WEB_PROVIDER_UNAVAILABLE',
    )
    throw this.lastFailure
  }

  /** Map a successful Tavily body into the seam's `WebSearchResult`. */
  mapResponse(payload, settings) {
    const results = Array.isArray(payload?.results) ? payload.results : []
    const sources = []
    const seen = new Set()
    for (const item of results) {
      if (item === null || typeof item !== 'object') continue
      const url = typeof item.url === 'string' ? item.url : ''
      if (url.length === 0 || seen.has(url)) continue
      seen.add(url)
      const snippet = cleanSnippet(item.content)
      sources.push({
        url,
        ...typeof item.title === 'string' && item.title.length > 0 ? { title: item.title } : {},
        ...snippet !== undefined ? { snippet } : {},
        ...typeof item.published_date === 'string' && item.published_date.length > 0
          ? { publishedAt: item.published_date }
          : {},
        ...typeof item.raw_content === 'string' && item.raw_content.length > 0 ? { rawContent: item.raw_content } : {},
      })
    }
    const answer = typeof payload?.answer === 'string' && payload.answer.trim().length > 0 ? payload.answer.trim() : undefined
    let content = answer
    if (settings.includeRawContent) {
      const parts = answer !== undefined ? [answer] : []
      let budget = settings.rawContentMaxChars * 3
      for (const source of sources) {
        const raw = source.rawContent
        delete source.rawContent
        if (typeof raw !== 'string' || raw.length === 0 || budget <= 0) continue
        const body = trimRaw(raw, Math.min(settings.rawContentMaxChars, budget))
        if (body.length === 0) continue
        budget -= body.length
        parts.push(`--- ${source.title ?? source.url}\n${source.url}\n\n${body}`)
      }
      content = parts.length > 0 ? parts.join('\n\n') : undefined
    } else {
      for (const source of sources) delete source.rawContent
    }
    return {
      ...content !== undefined ? { content } : {},
      sources,
      truncated: false,
    }
  }

  /** Build the seam's cancellation error, retaining the caller's reason. */
  aborted(signal, fallback) {
    return new TavilyWebError('Tavily search aborted', 'WEB_ABORTED', {
      cause: signal?.aborted === true ? signal.reason : fallback,
    })
  }

  /** Release cached key state; called when the plugin or the web service goes away. */
  dispose() {
    this.probes.clear()
  }
}

/**
 * Apply a Tavily `/usage` body to a key: remaining credits from the key limit, else
 * from the account plan, else unlimited when both limits are null.
 * @param entry - the key state.
 * @param body - the parsed `/usage` response.
 */
function applyUsage(entry, body) {
  const keyUse = body?.key?.usage
  const keyLimit = body?.key?.limit
  const planUse = body?.account?.plan_usage
  const planLimit = body?.account?.plan_limit
  if (Number.isFinite(keyLimit) && Number.isFinite(keyUse)) {
    entry.remaining = Math.max(0, keyLimit - keyUse)
  } else if (Number.isFinite(planLimit) && Number.isFinite(planUse)) {
    entry.remaining = Math.max(0, planLimit - planUse)
  } else if (keyLimit === null || planLimit === null) {
    entry.remaining = null
  }
}

/** One status line for a key entry, used by reports and by the settings form. */
function describeStatusEntry(key) {
  const credits = key.remainingCredits === 'unlimited' ? '∞' : key.remainingCredits ?? '?'
  const source = key.source === 'config' ? '' : `（来自环境变量 ${key.source.slice(4)}）`
  if (key.state === 'available') {
    return `${key.masked}${source}：可用，剩余额度 ${credits}，已承担 ${key.searchesServed} 次搜索`
  }
  if (key.state === 'recheck-due') {
    return `${key.masked}${source}：已到恢复时间，下次搜索前会复查`
  }
  const reason = key.reason ?? '冷却中'
  const when = key.recoverAtLocal === null
    ? '待复查'
    : `${key.recoverAtLocal} 恢复（还剩 ${key.recoversInSeconds} 秒）`
  return `${key.masked}${source}：${reason}，剩余额度 ${credits}，${when}`
}

/** Tool result for `tavily_keys`: one human-readable line per key plus totals. */
export function statusReport(state) {
  const header = state.totalKeys === 0
    ? '尚未配置任何 Tavily API Key。'
    : `共 ${state.totalKeys} 个 Key，其中 ${state.usableKeys} 个可用。`
  const lines = state.keys.map((key) => {
    const credits = key.remainingCredits === 'unlimited' ? '∞' : key.remainingCredits ?? '?'
    if (key.state === 'available') {
      return `${key.label}：可用，剩余额度 ${credits}，已承担 ${key.searchesServed} 次搜索`
    }
    const reason = key.reason ?? '冷却中'
    const when = key.recoverAtLocal === null
      ? '已到恢复时间，下次搜索前会复查'
      : `${key.recoverAtLocal} 恢复（还剩 ${key.recoversInSeconds} 秒）`
    return `${key.label}：${reason}，剩余额度 ${credits}，${when}`
  })
  return [header, ...lines.map((line) => `- ${line}`)].join('\n')
}

/**
 * Profile entry id of the provider row; settings edits address the row by this id.
 */
export const ENTRY_ID = 'web-search-tavily'

/**
 * Normalize one Settings form value into the row's config shape before saving.
 * @param patch - the form's fields.
 * @returns the fields that carry a value, with array/boolean/int coercion.
 */
export function normalizeSettingsPatch(patch) {
  if (patch === null || typeof patch !== 'object') return {}
  const out = {}
  const listField = (key) => {
    const value = patch[key]
    if (typeof value === 'string') {
      const parts = splitList(value)
      if (parts.length > 0) out[key] = parts
    } else if (Array.isArray(value)) {
      const parts = splitList(value)
      if (parts.length > 0) out[key] = parts
    }
  }
  listField('apiKeys')
  listField('apiKeyEnv')
  listField('includeDomains')
  listField('excludeDomains')
  for (const key of ['baseURL', 'searchDepth', 'includeAnswer', 'topic', 'language', 'timeRange', 'country']) {
    const value = patch[key]
    if (typeof value === 'string' && value.trim().length > 0) out[key] = value.trim()
  }
  for (const key of ['maxResults', 'rawContentMaxChars', 'exhaustedRecoverySec', 'keyProbeIntervalSec', 'rateLimitCooldownSec', 'invalidRetrySec']) {
    const value = patch[key]
    const parsed = typeof value === 'number' ? value : typeof value === 'string' && value.trim().length > 0 ? Number(value) : undefined
    if (typeof parsed === 'number' && Number.isFinite(parsed)) out[key] = Math.round(parsed)
  }
  for (const key of ['includeRawContent', 'showKeyStatusTool']) {
    if (typeof patch[key] === 'boolean') out[key] = patch[key]
  }
  return out
}

/**
 * Find a mount-scoped service (`configEditor`) from a `ctx.inject` scope, measured
 * against the plugin's own fiber so optional services cost no hard dependency.
 * @param scope - a context where the service may be reachable.
 * @param name - the service name.
 * @returns the service, or undefined when this Host does not expose it.
 */
export function findService(scope, name) {
  try {
    const direct = scope.get?.(name)
    if (direct !== undefined && direct !== null) return direct
  } catch {}
  try {
    const fromParent = scope.parent?.get?.(name)
    if (fromParent !== undefined && fromParent !== null) return fromParent
  } catch {}
  return undefined
}

/** Chinese wording for the search options, mirrored by the settings page. */
const OPTION_LABELS = {
  basic: '标准（每次 1 额度）',
  advanced: '深度（更准，每次 2 额度）',
  fast: '快速（每次 1 额度）',
  'ultra-fast': '极速（每次 1 额度）',
  none: '不要摘要',
  general: '通用',
  news: '新闻',
  finance: '财经',
}

/** Chinese wording for a stored option value. */
function optionLabel(value) {
  return OPTION_LABELS[value] ?? String(value)
}

/**
 * Render the settings panel's page for this plugin as plain-text lines. The desktop
 * settings panel shows each plugin's contributed page; this module is that page for
 * `@local/dsh-tavily-search`, and the lines double as the data the model reads back.
 * @param provider - the live provider (its settings and key state are shown).
 * @param config - the mount's config instance, when rendering the plugin's own page.
 * @returns the panel lines.
 */
export function settingsPanelLines(provider, config) {
  const form = provider === undefined ? undefined : settingsForm(provider)
  const keys = provider === undefined ? [] : provider.status()
  const lines = [
    'Tavily 联网搜索',
    `已配置 Key：${keys.length} 个；可用：${rowsAvailable(keys)} 个`,
    '',
    'API Key（每行一个）：',
  ]
  const configured = form === undefined ? [] : form.apiKeys
  if (configured.length === 0) lines.push('（未配置）')
  for (const key of configured) {
    const entry = keys.find((candidate) => candidate.key === key)
    lines.push(`  ${maskKey(key)}　${entry === undefined ? '（尚未校验）' : describeStatusEntry(entry)}`)
  }
  lines.push('')
  lines.push('每个 Key 的状态：')
  if (keys.length === 0) lines.push('  （暂无）')
  for (const key of keys) lines.push(`  ${describeStatusEntry(key)}`)
  lines.push('')
  lines.push(`搜索深度：${optionLabel(form?.searchDepth ?? 'basic')}；答案摘要：${optionLabel(form?.includeAnswer ?? 'basic')}；`
    + `搜索类型：${optionLabel(form?.topic ?? 'general')}；每次结果数：${form?.maxResults ?? '?'}；`
    + `用完的 Key 冷却：${form?.exhaustedRecoverySec ?? '?'} 秒`)
  lines.push('')
  lines.push('修改配置：在对话里告诉助手要增删哪个 Key 或改哪个参数；助手会写入本插件的配置行并重载，立即生效。')
  return lines
}

/** How many key rows are currently usable. */
function rowsAvailable(keys) {
  return keys.filter((key) => key.state === 'available').length
}

/**
 * Current settings as the browser page reads them: every editable field, with the
 * key lists as saved.
 * @param provider - the provider whose live settings are shown.
 */
export function settingsForm(provider) {
  provider.refresh()
  const settings = provider.settings
  return {
    apiKeys: resolveKeys(provider.config, provider.env).filter((entry) => entry.envName === undefined).map((entry) => entry.key),
    apiKeyEnv: resolveKeys(provider.config, provider.env).filter((entry) => entry.envName !== undefined).map((entry) => entry.envName),
    baseURL: settings.baseURL,
    searchDepth: settings.searchDepth,
    includeAnswer: settings.includeAnswer,
    topic: settings.topic,
    maxResults: settings.maxResults,
    includeRawContent: settings.includeRawContent,
    rawContentMaxChars: settings.rawContentMaxChars,
    language: settings.language,
    timeRange: settings.timeRange,
    country: settings.country,
    exhaustedRecoverySec: settings.exhaustedRecoverySec,
    showKeyStatusTool: settings.showKeyStatusTool,
  }
}

/**
 * Save the settings page's values into this bundle's own profile row.
 * @param ctx - the plugin context (its entry identifies the row).
 * @param provider - the provider, re-read after the write.
 * @param values - form values from the settings page.
 * @returns the editable values after the write, as the page shows them.
 * @throws when the row or the config editor is unavailable, so the page reports it.
 */
export async function saveSettings(ctx, provider, values) {
  const patch = normalizeSettingsPatch(values)
  const entry = ctx.fiber?.entry
  const editor = findService(ctx, 'configEditor')
  if (entry === undefined || editor === undefined) throw new Error('Configuration cannot be saved in this profile')
  await editor.edit(entry, (current) => ({ ...current, ...patch }))
  provider.refresh()
  return settingsForm(provider)
}

/**
 * Register the Tavily provider with `ctx.web` and the `tavily_keys` status tool.
 *
 * The plugin declares `inject` and `Config` next to this function: DSH reads them from
 * the exported plugin function, not from an `apply` property.
 * @param ctx - the plugin context.
 * @param config - the validated config instance.
 * @returns the provider, for tests and diagnostics.
 */
export function apply(ctx, config) {
  const provider = new TavilyProvider(config, process.env, ctx.logger?.(name))
  ctx.inject(['web'], (scope) => {
    scope.effect(() => {
      const dispose = scope.web.registerSearchProvider({
        id: provider.id,
        title: provider.title,
        description: provider.description,
        available: () => provider.available(),
        ready: () => provider.ready(),
        search: (request, signal) => provider.search(request, signal),
      })
      provider.initialize()
      return () => dispose()
    })
    return () => provider.dispose()
  })
  if (read(config, 'showKeyStatusTool', true) !== false) {
    ctx.inject(['tools'], (scope) => {
      scope.effect(() => scope.tools.register(statusToolDefinition(provider)))
    })
  }
  // This plugin ships its own settings page: keep the automatic schema form from
  // duplicating it, as the settings package documents for plugins with their own page.
  ctx.inject(['settings'], (scope) => {
    scope.effect(() => scope.settings.configure({ auto: false }, ctx.fiber))
  })
  return provider
}

/**
 * Definition of the model-facing `tavily_keys` tool.
 * @param provider - the provider whose key state is reported.
 */
function statusToolDefinition(provider) {
  return {
    name: STATUS_TOOL_NAME,
    description: 'Report the Tavily search API keys used by this DSH installation: remaining credits, which keys are used up '
      + 'or cooling down, and the local time each one becomes usable again. Makes no search and spends no credits. '
      + 'Use it when a web search failed for lack of credits, or when the user asks about key status or recovery time.',
    parameters: {},
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['report'],
        properties: { report: { type: 'string', required: true } },
      },
      render: (_args, value) => [{ type: 'text', text: value.report }],
    },
    timeoutMs: 15_000,
    isConcurrencySafe: () => true,
    async execute() {
      const state = await provider.inspect()
      return { report: statusReport(state) }
    },
  }
}

/**
 * Build the real Config schema from a schemastery instance.
 * @param z - the schemastery default export.
 */
export function defineConfig(z) {
  const form = {
    apiKeys: z.array(z.string()).default([]).volatile(),
    apiKeyEnv: z.union([z.string(), z.array(z.string())]).default([]).volatile(),
    maxResults: z.number().step(1).min(0).max(20).default(8).volatile(),
    searchDepth: z.union([z.const('basic'), z.const('advanced'), z.const('fast'), z.const('ultra-fast')]).default('basic').volatile(),
    includeAnswer: z.union([z.const('none'), z.const('basic'), z.const('advanced')]).default('basic').volatile(),
    topic: z.union([z.const('general'), z.const('news'), z.const('finance')]).default('general').volatile(),
    exhaustedRecoverySec: z.number().step(1).min(0).default(3600).volatile(),
    includeRawContent: z.boolean().default(false).volatile(),
    showKeyStatusTool: z.boolean().default(true).volatile(),
  }
  // Ordinary fields stay out of the editable form; only live fields are projected.
  return z.object({
    ...form,
    baseURL: z.string().default(TAVILY_DEFAULT_BASE_URL),
    rawContentMaxChars: z.number().step(1).min(0).default(4000),
    includeDomains: z.array(z.string()).default([]),
    excludeDomains: z.array(z.string()).default([]),
    language: z.string().default(''),
    timeRange: z.string().default(''),
    country: z.string().default(''),
    keyProbeIntervalSec: z.number().step(1).min(0).default(1800),
    rateLimitCooldownSec: z.number().step(1).min(0).default(60),
    invalidRetrySec: z.number().step(1).min(0).default(21600),
  })
}