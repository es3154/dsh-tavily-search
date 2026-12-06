/**
 * Offline checks for the Tavily search provider: key resolution, credit-aware key
 * ordering, parking and recovery of used-up keys, response mapping, the status tool,
 * the Settings patch normalizer and error reporting.
 * Run with `node --test test/provider.test.mjs`.
 */
import assert from 'node:assert/strict'
import test from 'node:test'

const {
  TavilyProvider,
  TavilyWebError,
  normalizeSettingsPatch,
  resolveKeys,
  resolveSettings,
  statusReport,
} = await import('file:///D:/dsh/dsh-tavily-search/index.js')

/** Minimal config stand-in that behaves like a schemastery instance. */
function fakeConfig(values) {
  return { ...values }
}

/** A clock the tests move by hand. */
function fakeClock(start = Date.UTC(2026, 11, 6, 4, 0, 0)) {
  let at = start
  const now = () => at
  now.advance = (ms) => {
    at += ms
  }
  return now
}

const SEARCH_OK = (query, extra = {}) => ({
  query,
  answer: `${query} answer`,
  results: [
    { title: 'A', url: 'https://a.example/1', content: 'first snippet [...] second snippet', score: 0.9, published_date: 'Tue, 11 Mar 2025 17:00:00 GMT' },
    { title: 'B', url: 'https://b.example/2', content: 'other', score: 0.5 },
    { title: 'A again', url: 'https://a.example/1', content: 'duplicate', score: 0.1 },
  ],
  usage: { credits: 1 },
  response_time: 0.4,
  ...extra,
})

/** Install a fetch stub that records every call and answers from `handler`. */
function stubFetch(t, handler) {
  const calls = []
  t.mock.method(globalThis, 'fetch', async (url, init = {}) => {
    const call = { url: String(url), headers: init.headers ?? {}, body: init.body === undefined ? undefined : JSON.parse(init.body) }
    calls.push(call)
    return handler(call)
  })
  return calls
}

function json(body, status = 200, headers = {}) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } })
}

/** Usage body with `used` credits consumed out of `limit`. */
function usage(used, limit = 1000) {
  return { key: { usage: used, limit }, account: { plan_usage: used, plan_limit: limit } }
}

/**
 * A provider over two keys. `handler({ who, call })` answers every request; `who` is
 * `'one'` or `'two'`, so a scenario can name the key it means.
 */
function provider2(t, onCall, config = {}, options = {}) {
  const logged = []
  const clock = options.clock ?? fakeClock()
  const provider = new TavilyProvider(
    fakeConfig({ apiKeys: ['tvly-key-one-aaaaaaa', 'tvly-key-two-bbbbbb'], ...config }),
    {},
    { info: (line) => logged.push(line), warn: (line) => logged.push(line) },
    clock,
  )
  // Key one wins ties unless a test says otherwise, which keeps each scenario explicit.
  provider.cursor = 1
  const calls = stubFetch(t, (call) => {
    const who = call.headers.authorization.includes('key-one') ? 'one' : 'two'
    return onCall({ who, call })
  })
  return { provider, logged, clock, calls }
}

test('resolveKeys reads literal keys first, then environment variables, de-duplicated', () => {
  const keys = resolveKeys(
    fakeConfig({ apiKeys: ['tvly-literal-111111', 'tvly-literal-222222'], apiKeyEnv: 'MY_A, MY_B, MISSING' }),
    { MY_A: 'tvly-env-333333', MY_B: 'tvly-literal-111111' },
  )
  assert.deepEqual(keys.map((k) => [k.envName, k.account]), [[undefined, 0], [undefined, 1], ['MY_A', 2]])
})

test('resolveKeys honours the account mask for tie ordering', () => {
  const keys = resolveKeys(
    fakeConfig({ apiKeys: ['k1-key-value', 'k2-key-value', 'k3-key-value'] }),
    {},
    { accountMask: '0,0,1' },
  )
  assert.deepEqual(keys.map((k) => k.account), [0, 0, 1])
})

test('resolveSettings applies defaults and strips a trailing slash from baseURL', () => {
  const settings = resolveSettings(fakeConfig({ baseURL: 'https://api.tavily.com/', maxResults: 50 }))
  assert.equal(settings.baseURL, 'https://api.tavily.com')
  assert.equal(settings.maxResults, 20)
  assert.equal(settings.exhaustedRecoverySec, 3600)
  assert.equal(settings.rateLimitCooldownSec, 60)
  assert.equal(settings.showKeyStatusTool, true)
})

test('normalizeSettingsPatch coerces form values into the row config', () => {
  const patch = normalizeSettingsPatch({
    apiKeys: 'tvly-a, tvly-b',
    apiKeyEnv: ['TAVILY_API_KEY_1', ' '],
    maxResults: '12',
    includeRawContent: true,
    searchDepth: 'advanced',
    language: '',
    unknownField: 'ignored',
  })
  assert.deepEqual(patch, {
    apiKeys: ['tvly-a', 'tvly-b'],
    apiKeyEnv: ['TAVILY_API_KEY_1'],
    maxResults: 12,
    includeRawContent: true,
    searchDepth: 'advanced',
  })
})

test('a search sends the configured body and maps sources without duplicates', async (t) => {
  const { provider, calls } = provider2(t, () => json(SEARCH_OK('dsh')), { apiKeys: ['tvly-key-aaaaaaaaaaaa'] })
  const result = await provider.search({ query: 'dsh', maxResults: 5 })
  const searches = calls.filter((call) => call.url.endsWith('/search'))
  assert.equal(searches.length, 1)
  const [search] = searches
  assert.equal(search.headers.authorization, 'Bearer tvly-key-aaaaaaaaaaaa')
  assert.equal(search.body.max_results, 5)
  assert.equal(search.body.query, 'dsh')
  assert.equal(search.body.include_answer, 'basic')
  assert.equal(result.content, 'dsh answer')
  assert.equal(result.sources.length, 2)
  assert.equal(result.sources[0].snippet, 'first snippet second snippet')
  assert.equal(result.sources[0].publishedAt, 'Tue, 11 Mar 2025 17:00:00 GMT')
  assert.equal(result.truncated, false)
})

test('the key with the most remaining credits runs the search', async (t) => {
  const { provider, calls } = provider2(t, ({ who, call }) => (
    call.url.endsWith('/usage')
      ? json(usage(who === 'one' ? 90 : 10, 100))
      : json(SEARCH_OK('q'))
  ))
  await provider.search({ query: 'q' })
  const [search] = calls.filter((call) => call.url.endsWith('/search'))
  assert.match(search.headers.authorization, /key-two/)
})

test('a key used up by a search is parked at once and the next key runs immediately', async (t) => {
  // Key one has 1 of 2 credits left, key two 99 of 100: key two ranks first, is spent
  // by the first search, and must be parked without spending a second request.
  const left = { one: 1, two: 99 }
  const limits = { one: 2, two: 100 }
  const { provider, logged, clock, calls } = provider2(t, ({ who, call }) => {
    if (call.url.endsWith('/usage')) return json(usage(limits[who] - left[who], limits[who]))
    if (who === 'two') left.two = 0
    return json(SEARCH_OK('q'))
  }, { exhaustedRecoverySec: 3600 })
  const first = await provider.search({ query: 'first' })
  assert.equal(first.sources.length, 2)
  assert.equal(provider.keys[1].lastUsedAt !== undefined, true, 'key two served the first search')
  const two = provider.status()[1]
  assert.equal(two.state, 'parked')
  assert.equal(two.reason, '额度已用完')
  assert.equal(two.remainingCredits, 0)
  assert.equal(two.recoversInSeconds, 3600)

  const before = calls.filter((call) => call.url.endsWith('/search')).length
  await provider.search({ query: 'second' })
  const searches = calls.filter((call) => call.url.endsWith('/search')).slice(before)
  assert.equal(searches.length, 1)
  assert.match(searches[0].headers.authorization, /key-one/)
  assert.ok(logged.some((line) => line.includes('额度已用完') && line.includes('放入用完列表')))

  left.two = 100
  clock.advance(3600 * 1000 + 1000)
  const state = await provider.inspect()
  const twoAgain = state.keys[1]
  assert.equal(twoAgain.state, 'available')
  assert.equal(twoAgain.remainingCredits, 100)
  assert.ok(logged.some((line) => line.includes('已恢复')))
})

test('an exhausted key (432) is parked with a recovery time and the next key runs', async (t) => {
  const { provider, calls } = provider2(t, ({ who, call }) => {
    if (call.url.endsWith('/usage')) return json(usage(0, 100))
    if (who === 'one') return json({ detail: { error: "This request exceeds your plan's set usage limit." } }, 432)
    return json(SEARCH_OK('q'))
  })
  const result = await provider.search({ query: 'q' })
  assert.equal(result.sources.length, 2)
  const searches = calls.filter((call) => call.url.endsWith('/search'))
  assert.equal(searches.length, 2)
  assert.match(searches[1].headers.authorization, /key-two/)
  const one = provider.status()[0]
  assert.equal(one.state, 'parked')
  assert.equal(one.reason, '额度已用完')
  assert.equal(one.recoverAtLocal !== null, true)
})

test('a rejected key is parked and never sent a search', async (t) => {
  const { provider, calls } = provider2(t, ({ who, call }) => {
    if (call.url.endsWith('/usage')) return who === 'one' ? json({}, 401) : json(usage(99, 100))
    return json(SEARCH_OK('q'))
  })
  await provider.search({ query: 'q' })
  const one = provider.status()[0]
  assert.equal(one.reason, 'Key 被 Tavily 拒绝')
  assert.equal(one.recoverAtLocal !== null, true)
  const searches = calls.filter((call) => call.url.endsWith('/search'))
  assert.equal(searches.length, 1)
  assert.match(searches[0].headers.authorization, /key-two/)
})

test('rate limiting honours Retry-After as the recovery time and rotates', async (t) => {
  let first = true
  const { provider, calls } = provider2(t, ({ who, call }) => {
    if (call.url.endsWith('/usage')) return json(usage(99, 100))
    if (first && who === 'one') {
      first = false
      return json({ detail: { error: 'too many requests' } }, 429, { 'retry-after': '30' })
    }
    return json(SEARCH_OK('q'))
  })
  await provider.search({ query: 'q' })
  const parked = provider.status().find((key) => key.reason === '限流冷却')
  assert.ok(parked !== undefined)
  assert.equal(parked.recoversInSeconds, 30)
  assert.equal(calls.filter((call) => call.url.endsWith('/search')).length, 2)
})

test('every key parked reports WEB_PROVIDER_UNAVAILABLE with each recovery time', async (t) => {
  const { provider } = provider2(t, ({ call }) => (
    call.url.endsWith('/usage') ? json(usage(100, 100)) : json({ detail: { error: 'out of credits' } }, 432)
  ), { apiKeys: ['tvly-key-one-aaaaaaa'] })
  await assert.rejects(provider.search({ query: 'q' }), (error) => {
    assert.ok(error instanceof TavilyWebError)
    assert.equal(error.code, 'WEB_PROVIDER_UNAVAILABLE')
    assert.match(error.message, /额度已用完/)
    assert.match(error.message, /恢复/)
    assert.match(error.message, /tvly-k…aaaa/)
    return true
  })
})

test('a parked key stays out of searches until its recovery time', async (t) => {
  let oneRejected = true
  const { provider, clock, calls } = provider2(t, ({ who, call }) => {
    if (call.url.endsWith('/usage')) {
      if (who === 'one') return oneRejected ? json({}, 401) : json(usage(0, 100))
      return json(usage(0, 100))
    }
    return json(SEARCH_OK('q'))
  })
  await provider.search({ query: 'q' })
  assert.equal(provider.status()[0].reason, 'Key 被 Tavily 拒绝')
  const searchesBefore = calls.filter((call) => call.url.endsWith('/search')).length
  await provider.search({ query: 'q2' })
  const searchesAfter = calls.filter((call) => call.url.endsWith('/search'))
  assert.equal(searchesAfter.length, searchesBefore + 1)
  assert.match(searchesAfter.at(-1).headers.authorization, /key-two/)

  oneRejected = false
  clock.advance(6 * 3600 * 1000 + 1000)
  await provider.inspect()
  assert.equal(provider.status()[0].state, 'available')
})

test('no configured key reports WEB_PROVIDER_CREDENTIAL_MISSING', async () => {
  const provider = new TavilyProvider(fakeConfig({ apiKeys: [], apiKeyEnv: 'NOT_SET_ANYWHERE' }), {}, undefined)
  assert.equal(provider.available(), false)
  await assert.rejects(provider.search({ query: 'q' }), (error) => error.code === 'WEB_PROVIDER_CREDENTIAL_MISSING')
})

test('an invalid request (400) reports WEB_PROVIDER_ERROR without parking the key', async (t) => {
  const { provider, calls } = provider2(t, ({ call }) => (
    call.url.endsWith('/usage')
      ? json(usage(99, 100))
      : json({ detail: { error: "Invalid topic. Must be 'general' or 'news'." } }, 400)
  ))
  await assert.rejects(provider.search({ query: 'q' }), (error) => {
    assert.equal(error.code, 'WEB_PROVIDER_ERROR')
    assert.match(error.message, /Invalid topic/)
    return true
  })
  assert.equal(calls.filter((call) => call.url.endsWith('/search')).length, 1)
  assert.equal(provider.status().every((key) => key.state === 'available'), true)
})

test('includeRawContent appends bounded page text to the content', async (t) => {
  const { provider } = provider2(t, () => json({
    ...SEARCH_OK('q'),
    results: [{ title: 'A', url: 'https://a.example/1', content: 'snip', raw_content: `# Title\n\n${'x'.repeat(9000)}` }],
  }), { apiKeys: ['tvly-key-one-aaaaaaa'], includeRawContent: true, rawContentMaxChars: 500 })
  const result = await provider.search({ query: 'q' })
  assert.match(result.content, /^q answer/)
  assert.match(result.content, /--- A\nhttps:\/\/a\.example\/1/)
  assert.ok(result.content.length < 1200)
  assert.equal('rawContent' in result.sources[0], false)
})

test('an aborted signal maps to WEB_ABORTED', async () => {
  const controller = new AbortController()
  controller.abort()
  const provider = new TavilyProvider(fakeConfig({ apiKeys: ['tvly-key-one-aaaaaaa'] }), {}, undefined)
  await assert.rejects(provider.search({ query: 'q' }, controller.signal), (error) => error.code === 'WEB_ABORTED')
})

test('launch-environment keys are used only when the row declares apiKeyEnv', async (t) => {
  stubFetch(t, () => json(SEARCH_OK('q')))
  const env = { TAVILY_API_KEY: 'tvly-from-env-000000' }
  const untrusted = new TavilyProvider(fakeConfig({ apiKeys: [] }), env, undefined)
  assert.equal(untrusted.keys.length, 0)
  const trusted = new TavilyProvider(fakeConfig({ apiKeys: [], apiKeyEnv: 'TAVILY_API_KEY' }), env, undefined)
  assert.equal(trusted.keys.length, 1)
  await trusted.search({ query: 'q' })
})

test('the status tool report names each key state and recovery time', async (t) => {
  const left = { one: 1, two: 99 }
  const limits = { one: 2, two: 100 }
  const { provider } = provider2(t, ({ who, call }) => {
    if (call.url.endsWith('/usage')) return json(usage(limits[who] - left[who], limits[who]))
    if (who === 'two') left.two = 0
    return json(SEARCH_OK('q'))
  })
  await provider.search({ query: 'q' })
  const state = await provider.inspect()
  const report = statusReport(state)
  assert.match(report, /共 2 个 Key/)
  assert.match(report, /可用/)
  assert.match(report, /额度已用完/)
  assert.match(report, /恢复（还剩 3600 秒）/)
})