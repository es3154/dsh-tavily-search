/**
 * Browser half of @es3154/dsh-tavily-search (factory format).
 *
 * A Key management page for the Settings panel. Keys are added one at a time (paste,
 * then 添加), each row shows its own live Tavily usage fetched straight from the browser
 * (`api.tavily.com` sends `access-control-allow-origin: *`), and each row can be
 * deleted. Search settings stay editable below.
 *
 * Data path follows the settings domain contract from the installed docs: this plugin's
 * fields are `.volatile()`, so the Host serves a namespace for its row; the page mounts
 * only while that namespace is served (`ctx.configForms.whileServed`), reads the row
 * through `ctx.configForms.get(namespace)` and writes one field at a time with `set`.
 */
window.__ModuleLoader__.load({
  id: '@es3154/dsh-tavily-search',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    /** Profile row id whose settings namespace this page edits. */
    const ROW_ID = 'web-search-tavily'
    /** Settings section id shown in the settings navigation. */
    const SECTION_ID = 'tavily-search'
    /** Navigation position beside the other product sections. */
    const SECTION_ORDER = 25

    /**
     * Pick this row's settings namespace. The Host names namespaces by profile entry id
     * (`include:web-search-tavily`), while a plugin's own settings may appear as
     * `config:web-search-tavily`; any of them is acceptable.
     * @param names - namespaces the settings mirror currently serves.
     * @returns the namespace to edit, or undefined.
     */
    function pickNamespace(names) {
      const list = Array.from(names).map(String)
      const matches = list.filter((ns) => ns === ROW_ID || ns.endsWith(`:${ROW_ID}`))
      return matches.find((ns) => ns.startsWith('config:')) ?? matches[0]
    }

    /** Split comma/whitespace separated text (or an array) into unique trimmed parts. */
    function toList(text) {
      const raw = Array.isArray(text) ? text.map(String) : String(text == null ? '' : text).split(/[\r\n]+/)
      const out = []
      for (const item of raw) {
        const trimmed = item.trim()
        if (trimmed.length > 0 && !out.includes(trimmed)) out.push(trimmed)
      }
      return out
    }

    function sameList(left, right) {
      return left.length === right.length && left.every((item, index) => item === right[index])
    }

    /** Masked key text for display: first characters, an ellipsis, then the last four. */
    function maskKey(key) {
      if (key.length <= 12) return `${key.slice(0, 2)}…`
      return `${key.slice(0, 10)}…${key.slice(-4)}`
    }

    /**
     * Turn one Tavily `/usage` answer into what a key row shows.
     * @param usage - `{ usage, account }`, `{ error }`, or undefined while loading.
     * @returns `{ ok, state, remaining, bar, detail }` for the row.
     */
    function summarizeUsage(usage) {
      if (usage === undefined) return { ok: true, state: '查询中…', remaining: '—', bar: null, detail: '' }
      if (usage.error !== undefined) return { ok: false, state: '不可用', remaining: '—', bar: null, detail: usage.error }
      const key = usage.usage ?? {}
      const account = usage.account ?? {}
      const finite = (value) => typeof value === 'number' && Number.isFinite(value)
      const keyLimit = finite(key.limit) ? key.limit : null
      const keyUsed = finite(key.usage) ? key.usage : 0
      const keyLeft = keyLimit === null ? null : Math.max(0, keyLimit - keyUsed)
      const planLimit = finite(account.plan_limit) ? account.plan_limit : null
      const planUsed = finite(account.plan_usage) ? account.plan_usage : 0
      const planLeft = planLimit === null ? null : Math.max(0, planLimit - planUsed)
      const remaining = keyLeft === null ? planLeft : keyLeft
      const budget = keyLimit === null ? planLimit : keyLimit
      const state = remaining === null ? '可用' : remaining > 0 ? '可用' : '额度已用完'
      const bar = remaining === null || budget === null || budget === 0 ? null : Math.max(0, Math.min(1, remaining / budget))
      const parts = []
      if (keyLimit !== null) parts.push(`本 Key ${keyLeft}/${keyLimit}`)
      else parts.push('本 Key 未单独限额')
      if (account.current_plan) parts.push(`套餐 ${account.current_plan}`)
      if (planLeft !== null) parts.push(`账号余量 ${planLeft}/${planLimit}`)
      return { ok: remaining === null || remaining > 0, state, remaining: remaining === null ? '不限' : String(remaining), bar, detail: parts.join(' · ') }
    }

    /**
     * Query one key's usage straight from the browser. Tavily answers with
     * `access-control-allow-origin: *` and `access-control-allow-headers: authorization`,
     * so the page calls it directly instead of asking the Host to proxy.
     * @param key - the Tavily API key.
     * @returns `{ usage, account }` on success, `{ error }` for an unusable key.
     */
    async function queryUsage(key) {
      const controller = typeof AbortController === 'function' ? new AbortController() : undefined
      const timer = controller === undefined ? undefined : setTimeout(() => controller.abort(), 15_000)
      let response
      try {
        response = await fetch('https://api.tavily.com/usage', {
          method: 'GET',
          headers: { authorization: `Bearer ${key}`, accept: 'application/json' },
          ...controller === undefined ? {} : { signal: controller.signal },
        })
      } catch (error) {
        const aborted = error && (error.name === 'AbortError' || error.name === 'TimeoutError')
        throw new Error(aborted ? '查询超时（15 秒）' : `网络请求失败：${error && error.message ? error.message : String(error)}`)
      } finally {
        if (timer !== undefined) clearTimeout(timer)
      }
      const body = await response.json().catch(() => ({}))
      if (response.status === 401 || response.status === 403) return { error: 'Key 无效（Tavily 返回 401）' }
      if (response.status === 429) return { error: '查询过于频繁（429），稍后点刷新' }
      if (!response.ok) {
        const detail = body?.detail?.error ?? body?.detail ?? `HTTP ${response.status}`
        return { error: String(detail) }
      }
      return { usage: body.key ?? {}, account: body.account ?? {} }
    }

    /* ---------------------------------------------------------------- styles */

    // Theme tokens from the installed theme package (`Theme.listTokens`); every other
    // name falls back to a literal so the page stays readable in either theme.
    const CARD_BACKGROUND = 'var(--dsw-alias-bg-layer-1, rgba(127,127,127,.06))'
    const FIELD_BACKGROUND = 'var(--dsw-alias-bg-base, #ffffff)'
    const POPUP_BACKGROUND = 'var(--dsw-alias-bg-overlay, var(--dsw-alias-bg-base, #ffffff))'
    const BORDER = 'var(--dsw-alias-border-l1, rgba(127,127,127,.28))'
    const TEXT = 'var(--dsw-alias-label-primary, #1f2328)'

    const cardStyle = {
      border: `1px solid ${BORDER}`,
      borderRadius: 10,
      padding: '12px 14px',
      background: CARD_BACKGROUND,
      color: TEXT,
    }

    const rowStyle = {
      display: 'flex',
      gap: 12,
      alignItems: 'center',
      flexWrap: 'wrap',
    }

    // Controls paint their own background and text color: a native select renders its
    // option popup with its own colors, and inheriting the page color made the popup
    // unreadable against a same-colored background.
    const inputStyle = {
      padding: '8px 10px',
      borderRadius: 8,
      border: `1px solid ${BORDER}`,
      background: FIELD_BACKGROUND,
      color: TEXT,
      font: 'inherit',
      boxSizing: 'border-box',
    }

    /**
     * One select option: `value` is the Tavily API value, the label is the Chinese
     * wording users read, and the option carries explicit colors so the popup stays
     * readable.
     * @param value - the API value stored in config.
     */
    function optionElement(value) {
      const label = OPTION_LABELS[value] ?? value
      return h('option', { key: value, value, style: { background: POPUP_BACKGROUND, color: TEXT } }, label)
    }

    const primaryButton = Object.assign({}, inputStyle, { cursor: 'pointer', fontWeight: 600, padding: '8px 16px' })
    const ghostButton = Object.assign({}, inputStyle, { cursor: 'pointer', padding: '6px 12px' })
    const dangerButton = Object.assign({}, ghostButton, { color: 'var(--dsw-alias-state-error-primary, #d33)' })

    /** Chinese labels for the Tavily option values; the stored value stays English. */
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

    /** A section heading element: title plus an optional muted hint. */
    function sectionTitleElement(title, hint) {
      return h('div', { style: { display: 'flex', alignItems: 'baseline', gap: 10, margin: '4px 0 8px' } },
        h('span', { style: { fontSize: 15, fontWeight: 600 } }, title),
        hint == null || hint === '' ? null : h('span', { style: { fontSize: 12, opacity: 0.6 } }, hint))
    }

    /**
     * One key row's element: mask, state badge, remaining credits, usage bar, delete.
     * Returns elements directly (no nested component) so the row renders even where
     * only plain element trees are built.
     * @param props - `{ lookup, usage, onDelete, deleting }`.
     */
    function keyRowElement(props) {
      const { lookup, usage, onDelete, deleting } = props
      const summary = summarizeUsage(usage)
      const tone = summary.ok ? 'var(--dsw-alias-state-success-primary, #2a7)' : 'var(--dsw-alias-state-error-primary, #d33)'
      return h('div', { key: lookup, style: Object.assign({}, cardStyle, { display: 'flex', flexDirection: 'column', gap: 8 }) },
        h('div', { style: rowStyle },
          h('span', { style: { fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace', fontSize: 13 } }, maskKey(lookup)),
          h('span', {
            style: {
              fontSize: 12,
              fontWeight: 600,
              color: tone,
              border: `1px solid ${tone}`,
              borderRadius: 999,
              padding: '1px 8px',
            },
          }, summary.state),
          h('span', { style: { fontSize: 13 } }, `剩余额度 ${summary.remaining}`),
          h('span', { style: { flex: 1 } }),
          h('button', {
            type: 'button',
            style: dangerButton,
            disabled: deleting === true,
            onClick: () => onDelete(lookup),
          }, deleting === true ? '删除中…' : '删除')),
        summary.bar === null
          ? null
          : h('div', {
            style: { height: 6, borderRadius: 999, background: BORDER, overflow: 'hidden' },
          }, h('div', {
            style: { height: '100%', width: `${Math.round(summary.bar * 100)}%`, background: tone, transition: 'width .3s ease' },
          })),
        summary.detail.length === 0 ? null : h('div', { style: { fontSize: 12, opacity: 0.7 } }, summary.detail))
    }

    /** Read one form's snapshot and follow its updates. */
    function useSnapshot(form) {
      const state = React.useState(form.getSnapshot())
      const snapshot = state[0]
      const setSnapshot = state[1]
      React.useEffect(() => form.subscribe(() => setSnapshot(form.getSnapshot())), [form])
      return snapshot
    }

    /**
     * The settings page.
     * @param props - `form` is this row's config form handle; `usageOf` queries Tavily's
     *   usage endpoint for one key from the browser.
     */
    function TavilySettingsPage(props) {
      const form = props.form
      const usageOf = props.usageOf
      const snapshot = useSnapshot(form)
      const value = snapshot.value

      const savedKeys = toList(Array.isArray(value?.apiKeys) ? value.apiKeys : [])
      const [addedKeys, setAddedKeys] = React.useState([])
      const keys = [...savedKeys, ...addedKeys.filter((key) => !savedKeys.includes(key))]

      const [newKey, setNewKey] = React.useState('')
      const [message, setMessage] = React.useState('')
      const [busy, setBusy] = React.useState(false)
      const [deletingKey, setDeletingKey] = React.useState('')
      const [usage, setUsage] = React.useState({ loading: false, byKey: {}, checkedAt: null })

      const [settings, setSettings] = React.useState(undefined)
      React.useEffect(() => {
        if (value === undefined) return
        setSettings({
          maxResults: String(value.maxResults == null ? 8 : value.maxResults),
          searchDepth: value.searchDepth || 'basic',
          includeAnswer: value.includeAnswer || 'basic',
          topic: value.topic || 'general',
          exhaustedRecoverySec: String(value.exhaustedRecoverySec == null ? 3600 : value.exhaustedRecoverySec),
          includeRawContent: value.includeRawContent === true,
          showKeyStatusTool: value.showKeyStatusTool !== false,
        })
      }, [value === undefined ? undefined : JSON.stringify(value)])

      /** Query one key (or all keys when omitted) and fold the answers into state. */
      const refreshUsage = async (only) => {
        const targets = only === undefined ? keys : [only]
        if (targets.length === 0) return
        setUsage((current) => Object.assign({}, current, { loading: true }))
        const answers = {}
        for (const key of targets) {
          try {
            answers[key] = await usageOf(key)
          } catch (error) {
            answers[key] = { error: error && error.message ? error.message : String(error) }
          }
        }
        setUsage((current) => ({
          loading: false,
          byKey: Object.assign({}, current.byKey, answers),
          checkedAt: new Date().toLocaleTimeString(),
        }))
      }

      React.useEffect(() => {
        void refreshUsage()
      }, [keys.join('\n')])

      const write = async (field, next) => {
        const written = await form.set(field, next)
        if (written === false) throw new Error(`${field} 保存失败`)
      }

      /** Add the pasted key to the saved list and show its status immediately. */
      const addKey = async () => {
        const candidate = newKey.trim()
        if (candidate.length === 0) {
          setMessage('请先粘贴一个 Tavily API Key（tvly-…）')
          return
        }
        if (keys.includes(candidate)) {
          setMessage('这个 Key 已经在列表里了')
          return
        }
        setBusy(true)
        setMessage('添加中…')
        // Show it right away; the saved value follows when the Host accepts the write.
        setAddedKeys((current) => [...current, candidate])
        setNewKey('')
        try {
          await write('apiKeys', [...savedKeys, candidate])
          setMessage('已添加。')
        } catch (error) {
          setAddedKeys((current) => current.filter((key) => key !== candidate))
          setMessage('添加失败：' + (error && error.message ? error.message : String(error)))
        } finally {
          setBusy(false)
          void refreshUsage(candidate)
        }
      }

      /** Remove one key from the saved list. */
      const deleteKey = async (target) => {
        setDeletingKey(target)
        try {
          await write('apiKeys', savedKeys.filter((key) => key !== target))
          setAddedKeys((current) => current.filter((key) => key !== target))
          setMessage('已删除该 Key。')
        } catch (error) {
          setMessage('删除失败：' + (error && error.message ? error.message : String(error)))
        } finally {
          setDeletingKey('')
        }
      }

      /** Save the search settings below the key list. */
      const saveSettings = async () => {
        setBusy(true)
        setMessage('保存设置中…')
        try {
          await write('maxResults', Number(settings.maxResults))
          await write('searchDepth', settings.searchDepth)
          await write('includeAnswer', settings.includeAnswer)
          await write('topic', settings.topic)
          await write('exhaustedRecoverySec', Number(settings.exhaustedRecoverySec))
          await write('includeRawContent', settings.includeRawContent)
          await write('showKeyStatusTool', settings.showKeyStatusTool)
          setMessage('设置已保存。')
        } catch (error) {
          setMessage('保存失败：' + (error && error.message ? error.message : String(error)))
        } finally {
          setBusy(false)
        }
      }

      if (value === undefined || settings === undefined) {
        return h('div', { style: { padding: 24, opacity: 0.8 } },
          snapshot.status === 'unavailable' ? '这一行配置暂不可编辑；启用「Tavily 联网搜索」后重试。' : '加载中…')
      }

      const update = (key) => (next) => setSettings((current) => Object.assign({}, current, { [key]: next }))

      return h('div', { style: { padding: '8px 24px 32px', maxWidth: 760, display: 'flex', flexDirection: 'column', gap: 20 } },
        h('div', null,
          h('h2', { style: { margin: '12px 0 4px', fontSize: 18 } }, 'Tavily 联网搜索'),
          h('p', { style: { opacity: 0.7, margin: 0, fontSize: 13 } },
            '每次搜索用剩余额度最多的 Key，用完或限流时自动换下一个。')),

        // Add a key.
        h('div', null,
          sectionTitleElement('添加 Key', '从 tavily.com 控制台复制，一次添加一个'),
          h('div', { style: rowStyle },
            h('input', {
              type: 'text',
              value: newKey,
              placeholder: 'tvly-...',
              spellCheck: false,
              onChange: (event) => setNewKey(event.target.value),
              onKeyDown: (event) => {
                if (event.key === 'Enter') void addKey()
              },
              style: Object.assign({}, inputStyle, { flex: 1, minWidth: 240, fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace' }),
            }),
            h('button', { type: 'button', style: primaryButton, disabled: busy || newKey.trim().length === 0, onClick: () => void addKey() }, '添加'))),

        // Key list with per-key status.
        h('div', null,
          sectionTitleElement(`已添加的 Key（${keys.length}）`, usage.checkedAt === null ? '' : `状态更新于 ${usage.checkedAt}`),
          keys.length === 0
            ? h('div', { style: Object.assign({}, cardStyle, { fontSize: 13, opacity: 0.7 }) }, '还没有 Key。添加后这里会显示每个 Key 的额度和状态。')
            : h('div', { style: { display: 'flex', flexDirection: 'column', gap: 8 } },
              keys.map((key) => keyRowElement({
                lookup: key,
                usage: usage.byKey[key],
                deleting: deletingKey === key,
                onDelete: (target) => void deleteKey(target),
              }))),
          h('div', { style: Object.assign({}, rowStyle, { marginTop: 10 }) },
            h('button', { type: 'button', style: ghostButton, disabled: usage.loading, onClick: () => void refreshUsage() },
              usage.loading ? '查询中…' : '刷新状态'),
            message.length === 0 ? null : h('span', { style: { fontSize: 12, opacity: 0.75 } }, message))),

        // Search settings.
        h('div', null,
          sectionTitleElement('搜索设置', ''),
          h('div', { style: Object.assign({}, cardStyle, { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: 12 }) },
            labelled('每次返回结果数', h('input', {
              type: 'text',
              value: settings.maxResults,
              onChange: (event) => update('maxResults')(event.target.value),
              style: inputStyle,
            })),
            labelled('搜索深度', h('select', {
              value: settings.searchDepth,
              onChange: (event) => update('searchDepth')(event.target.value),
              style: inputStyle,
            }, ['basic', 'advanced', 'fast', 'ultra-fast'].map(optionElement))),
            labelled('答案摘要', h('select', {
              value: settings.includeAnswer,
              onChange: (event) => update('includeAnswer')(event.target.value),
              style: inputStyle,
            }, ['none', 'basic', 'advanced'].map(optionElement))),
            labelled('搜索类型', h('select', {
              value: settings.topic,
              onChange: (event) => update('topic')(event.target.value),
              style: inputStyle,
            }, ['general', 'news', 'finance'].map(optionElement))),
            labelled('用完的 Key 复查间隔（秒）', h('input', {
              type: 'text',
              value: settings.exhaustedRecoverySec,
              onChange: (event) => update('exhaustedRecoverySec')(event.target.value),
              style: inputStyle,
            }))),
          h('div', { style: Object.assign({}, rowStyle, { marginTop: 12 }) },
            h('label', { style: { display: 'flex', gap: 6, alignItems: 'center', fontSize: 13 } },
              h('input', {
                type: 'checkbox',
                checked: settings.includeRawContent,
                onChange: (event) => update('includeRawContent')(event.target.checked),
              }),
              '附带网页正文'),
            h('label', { style: { display: 'flex', gap: 6, alignItems: 'center', fontSize: 13 } },
              h('input', {
                type: 'checkbox',
                checked: settings.showKeyStatusTool,
                onChange: (event) => update('showKeyStatusTool')(event.target.checked),
              }),
              '启用 tavily_keys 工具'),
            h('button', { type: 'button', style: ghostButton, disabled: busy, onClick: () => void saveSettings() }, '保存设置'))))
    }

    /** A form field with its label above the control. */
    function labelled(text, control) {
      return h('label', { style: { display: 'flex', flexDirection: 'column', gap: 4, fontSize: 13 } },
        h('span', { style: { fontWeight: 600 } }, text),
        control)
    }

    return {
      inject: ['slots', 'configForms'],
      apply(ctx) {
        ctx.configForms.describe().ensure()
        ctx.effect(() => ctx.configForms.whileServed([ROW_ID], (served) => {
          const namespace = pickNamespace(served)
          if (namespace === undefined) return () => {}
          const form = ctx.configForms.get(namespace)
          return ctx.slots.inject('settings.section', () => ctx.slots.register({
            name: 'settings.section',
            id: SECTION_ID,
            order: SECTION_ORDER,
            label: () => 'Tavily 搜索',
            inject: () => ({ form, usageOf: queryUsage }),
          }, TavilySettingsPage))
        }), 'tavily-search: settings page')
      },
    }
  },
})