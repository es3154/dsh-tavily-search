/** Offline checks for the Tavily key-management settings page (client.js). */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

const source = readFileSync('D:/dsh/dsh-tavily-search/client.js', 'utf8')

/** Load the factory-format client file with a fake module table. */
function loadFactory(React) {
  const registrations = []
  globalThis.window = { __ModuleLoader__: { load: (registration) => registrations.push(registration) } }
  new Function('window', 'require', source)(globalThis.window)
  const registration = registrations[0]
  const exports = registration.factory((specifier) => {
    if (specifier === 'react') return React
    throw new Error(`unexpected module ${specifier}`)
  })
  return { registration, exports }
}

/**
 * React double that runs effects immediately and keeps hook state per index, so a
 * component reaches its filled state within one render pass.
 */
function eagerReact() {
  let cursor = 0
  const slots = []
  return {
    createElement: (type, props, ...children) => ({ type, props, children }),
    useState: (initial) => {
      const index = cursor
      cursor += 1
      if (slots[index] === undefined) slots[index] = initial
      const setter = (value) => {
        slots[index] = typeof value === 'function' ? value(slots[index]) : value
        cursor = 0
      }
      return [slots[index], setter]
    },
    useEffect: (fn) => {
      setImmediate(() => {
        cursor = 0
        fn()
      })
      return undefined
    },
  }
}

/** configForms double around a mutable row value. */
function fakeForms(initialKeys) {
  const writes = []
  const row = {
    apiKeys: [...initialKeys],
    apiKeyEnv: [],
    maxResults: 8,
    searchDepth: 'basic',
    includeAnswer: 'basic',
    topic: 'general',
    exhaustedRecoverySec: 3600,
    includeRawContent: false,
    showKeyStatusTool: true,
  }
  const form = {
    getSnapshot: () => ({ status: 'ready', value: { ...row }, revision: 1, writable: true }),
    subscribe: () => () => {},
    set: async (field, next) => {
      writes.push([field, next])
      row[field] = next
      return true
    },
    unset: async () => true,
  }
  return {
    writes,
    row,
    form,
    configForms: {
      describe: () => ({ ensure: () => {}, subscribe: () => () => {}, getSnapshot: () => ({ status: 'ready' }) }),
      whileServed: (_names, register) => register(new Set(['include:web-search-tavily'])),
      get: () => form,
    },
  }
}

/** Register the page; returns its component and inject face. */
function registerPage(exports, configForms) {
  const sections = []
  exports.apply({
    configForms,
    effect: (callback) => {
      const stop = callback()
      return () => {
        if (typeof stop === 'function') stop()
      }
    },
    slots: {
      inject: (_key, callback) => callback(),
      register: (options, component) => {
        sections.push({ options, component })
        return () => {}
      },
    },
  })
  return { options: sections[0].options, component: sections[0].component, face: sections[0].options.inject() }
}

/** Render until the page stops reporting that it is loading. */
async function renderLoaded(page) {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const element = page.component(page.face)
    await new Promise((resolve) => {
      setTimeout(resolve, 5)
    })
    const again = page.component(page.face)
    if (!JSON.stringify(again).includes('加载中')) return again
  }
  return page.component(page.face)
}

test('the page registers its Settings section with a browser usage lookup', () => {
  const { registration, exports } = loadFactory(eagerReact())
  assert.equal(registration.id, '@es3154/dsh-tavily-search')
  const page = registerPage(exports, fakeForms([]).configForms)
  assert.equal(page.options.id, 'tavily-search')
  assert.equal(page.options.order, 25)
  assert.equal(page.options.label(), 'Tavily 搜索')
  assert.equal(typeof page.face.form, 'object')
  assert.equal(typeof page.face.usageOf, 'function')
})

test('the redesigned page offers add, per-key status and delete', async () => {
  const { exports } = loadFactory(eagerReact())
  const forms = fakeForms(['tvly-aaaaaaaaaaaaaaaaaaaa'])
  const page = registerPage(exports, forms.configForms)
  const element = await renderLoaded(page)
  const text = JSON.stringify(element)
  // The add form, the key list header and the search settings are always present.
  assert.match(text, /添加 Key/)
  assert.match(text, /已添加的 Key/)
  assert.match(text, /搜索设置/)
  // Saved keys render as rows whose action is delete, with the masked key.
  assert.match(text, /删除/)
  assert.match(text, /tvly-aaaaa…aaaa/)
})

test('writing the key list through the form adds and removes keys', async () => {
  const forms = fakeForms(['tvly-aaaaaaaaaaaaaaaaaaaa'])
  await forms.form.set('apiKeys', ['tvly-aaaaaaaaaaaaaaaaaaaa', 'tvly-bbbbbbbbbbbbbbbbbbbb'])
  assert.equal(forms.row.apiKeys.length, 2)
  await forms.form.set('apiKeys', ['tvly-bbbbbbbbbbbbbbbbbbbb'])
  assert.deepEqual(forms.row.apiKeys, ['tvly-bbbbbbbbbbbbbbbbbbbb'])
  assert.deepEqual(forms.writes.at(-1), ['apiKeys', ['tvly-bbbbbbbbbbbbbbbbbbbb']])
})