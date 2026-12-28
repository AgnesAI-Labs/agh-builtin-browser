import { createHash } from 'node:crypto'
import { readFileSync, existsSync, statSync, writeFileSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { Type, text, fail, browserVersion, listTargets, createTab, closeTab, activateTab, endpoint } from './cdp.mjs'
import * as S from './session.mjs'
import { safeFetch, htmlToText } from './web.mjs'
import { containedOutputPath } from './workspace.mjs'

const READ = { isReadOnly: true, isDestructive: false, isConcurrencySafe: true, isOpenWorld: false }
const ACT = { isReadOnly: false, isDestructive: false, isConcurrencySafe: false, isOpenWorld: true }
const LOCAL_ACT = { isReadOnly: false, isDestructive: false, isConcurrencySafe: false, isOpenWorld: false }
const target = (description) => Type.String({ description })

function tool(name, description, parameters, meta, run) {
  return {
    name,
    description,
    parameters,
    meta,
    async execute(args) {
      const input = args && typeof args === 'object' ? args : {}
      const blocked = S.restrictionBlocks(name, meta)
      if (blocked) return fail(blocked)
      try {
        return await run(input)
      } catch (err) {
        return fail(`${name}: ${S.attachHint(err)}`)
      }
    },
  }
}

const status = (message) => text(message)

async function page(args = {}) {
  return S.ensureTab(args)
}

async function openUrl(conn, url) {
  await conn.send('Page.navigate', { url })
  return waitLoad(conn)
}

async function waitLoad(conn, timeoutMs = 15000) {
  return S.waitFor(conn, {
    timeoutMs,
    predicate: `(() => ({ ready: document.readyState === 'complete', state: document.readyState, url: location.href }))()`,
  })
}

const tools = []
const push = (t) => { tools.push(t); return t }

push(tool('browser_open', 'Open a tab owned by this plugin and load a URL over the attached DevTools endpoint. Existing user tabs are never adopted.',
  Type.Object({ url: Type.Optional(Type.String({ description: 'Absolute http(s) URL; defaults to about:blank.' })), endpointUrl: Type.Optional(Type.String({ description: 'DevTools endpoint override, for example http://127.0.0.1:9222.' })) }), ACT,
  async (args) => {
    const url = String(args.url || 'about:blank')
    if (url !== 'about:blank' && !/^https?:/i.test(url)) {
      return fail(`browser_open refuses ${url.slice(0, 40)}; only http(s) URLs and about:blank are loaded. Local file: URLs are never opened.`)
    }
    S.resetObservation()
    const { conn, target: t } = await S.ensureTab({ create: true, url: 'about:blank', endpointUrl: args.endpointUrl })
    S.rememberOpened(t.id)
    if (url !== 'about:blank') await openUrl(conn, url)
    S.state.visited.push({ url: (await S.currentUrl(conn)) || url, at: Date.now() })
    const snap = await S.snapshot(conn)
    return text(`opened ${t.id} (owned tabs: ${S.state.opened.length})\n\n${S.renderSnapshot(snap, false)}`)
  }))

push(tool('browser_navigate', 'Navigate the attached tab to a URL and wait for the load event.',
  Type.Object({ url: target('Absolute URL to load.') }), ACT,
  async (args) => {
    const url = String(args.url || '')
    if (!/^https?:/i.test(url)) return fail('browser_navigate needs an absolute http(s) URL.')
    const { conn } = await page()
    const verdict = await openUrl(conn, url)
    S.state.visited.push({ url, at: Date.now() })
    const snap = await S.snapshot(conn)
    return text(`navigated to ${snap.url}\nload: ${verdict.ready ? 'complete' : verdict.reason || 'not reached'}\n\n${S.renderSnapshot(snap, false)}`)
  }))

push(tool('browser_snapshot', 'Read the current page as a stable ref list (refs survive re-renders until the element is detached) plus optional page text.',
  Type.Object({ includeText: Type.Optional(Type.Boolean({ description: 'Include a page text excerpt.' })) }), READ,
  async (args) => {
    const { conn } = await page()
    return text(S.renderSnapshot(await S.snapshot(conn), args.includeText === true))
  }))

push(tool('browser_read', 'Read visible text from the page or from a CSS-selected region.',
  Type.Object({ selector: Type.Optional(Type.String({ description: 'CSS selector; defaults to the page body.' })), maxChars: Type.Optional(Type.Number({ description: 'Maximum characters. Defaults to 6000.' })) }), READ,
  async (args) => {
    const { conn } = await page()
    const value = await S.readText(conn, { selector: args.selector || null, maxChars: Number(args.maxChars) || 6000 })
    if (value === null) return fail(`No element matched selector "${args.selector}".`)
    return text(String(value).trim() || '(the selected region has no visible text)')
  }))

push(tool('browser_content', 'Return page HTML or whole-page text, truncated to a character budget.',
  Type.Object({ format: Type.Optional(Type.String({ description: 'html or text. Defaults to text.' })), maxChars: Type.Optional(Type.Number({ description: 'Maximum characters. Defaults to 8000.' })) }), READ,
  async (args) => {
    const { conn } = await page()
    const max = Math.max(500, Math.min(60000, Number(args.maxChars) || 8000))
    const format = String(args.format || 'text')
    if (format === 'html') {
      const html = await conn.evaluate('document.documentElement ? document.documentElement.outerHTML : ""')
      return text(String(html).slice(0, max))
    }
    const body = await S.readText(conn, { maxChars: max })
    return text(String(body || '').slice(0, max) || '(empty page)')
  }))

push(tool('browser_scrape', 'Extract structured records from repeated page elements (text plus chosen attributes).',
  Type.Object({
    selector: target('CSS selector for the repeated elements.'),
    fields: Type.Optional(Type.Array(Type.String(), { description: 'Attribute names to read; "text" and "href" are implicit.' })),
    limit: Type.Optional(Type.Number({ description: 'Maximum records. Defaults to 50.' })),
  }), READ,
  async (args) => {
    const { conn } = await page()
    const selector = String(args.selector || '')
    const fields = Array.isArray(args.fields) ? args.fields.map(String) : []
    const limit = Math.max(1, Math.min(200, Number(args.limit) || 50))
    const records = await conn.evaluate(`(() => {
      const nodes = Array.from(document.querySelectorAll(${JSON.stringify(selector)})).slice(0, ${limit})
      const attrs = ${JSON.stringify(fields)}
      return nodes.map((el) => {
        const record = { text: (el.innerText || el.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 1000) }
        if (el.href) record.href = el.href
        for (const name of attrs) { if (name === 'text') continue; record[name] = el.getAttribute(name) }
        return record
      })
    })()`)
    if (!Array.isArray(records) || records.length === 0) return fail(`no_match: "${selector}" matched nothing on this page`)
    return text(JSON.stringify({ selector, count: records.length, records }, null, 2).slice(0, 30000))
  }))

push(tool('browser_screenshot', 'Capture a screenshot of the visible viewport (or the full page) and save it as a PNG inside the task workspace.',
  Type.Object({ fullPage: Type.Optional(Type.Boolean({ description: 'Capture the full page instead of the viewport.' })), path: Type.Optional(Type.String({ description: 'Destination .png path inside the task workspace; defaults to a temp file.' })) }), READ,
  async (args) => {
    const { conn } = await page()
    const params = { format: 'png' }
    if (args.fullPage === true) {
      const metrics = await conn.send('Page.getLayoutMetrics', {})
      const size = metrics?.cssContentSize || metrics?.contentSize || null
      if (size && size.width > 0 && size.height > 0) {
        params.clip = { x: 0, y: 0, width: Math.ceil(size.width), height: Math.min(Math.ceil(size.height), 8192), scale: 1 }
        params.captureBeyondViewport = true
      }
    }
    const shot = await conn.send('Page.captureScreenshot', params)
    const buffer = Buffer.from(shot.data, 'base64')
    const file = containedOutputPath(args.path, { label: 'screenshot path', extension: '.png' })
    writeFileSync(file, buffer)
    const clipped = params.clip ? ` (full page ${params.clip.width}x${params.clip.height})` : ' (viewport)'
    return text(`screenshot saved: ${file}${clipped} (${Math.round(buffer.length / 1024)} KiB)`)
  }))

push(tool('browser_a11y', 'Read the accessibility tree as role/name pairs for assistive and structural inspection.',
  Type.Object({ maxNodes: Type.Optional(Type.Number({ description: 'Maximum nodes to return. Defaults to 200.' })) }), READ,
  async (args) => {
    const { conn } = await page()
    const { nodes } = await conn.send('Accessibility.getFullAXTree', {})
    const limit = Math.max(1, Math.min(1000, Number(args.maxNodes) || 200))
    const rows = []
    for (const node of nodes || []) {
      if (!node || node.ignored) continue
      const role = node.role?.value
      const name = node.name?.value
      if (!role || (!name && !['button', 'link', 'textbox', 'checkbox', 'combobox', 'heading'].includes(role))) continue
      rows.push(`${role}${name ? ` "${String(name).slice(0, 120)}"` : ''}`)
      if (rows.length >= limit) break
    }
    return text(rows.length ? rows.join('\n') : '(the accessibility tree is empty)')
  }))

push(tool('browser_find', 'Find text on the page and report matching lines with surrounding context.',
  Type.Object({ query: target('Text or regular expression to find.'), regex: Type.Optional(Type.Boolean({ description: 'Treat query as a regular expression.' })), limit: Type.Optional(Type.Number({ description: 'Maximum matches. Defaults to 20.' })) }), READ,
  async (args) => {
    const { conn } = await page()
    const body = String(await S.readText(conn, { maxChars: 200000 }) || '')
    const query = String(args.query || '')
    if (!query) return fail('browser_find needs a query.')
    let matches = []
    if (args.regex === true) {
      let re
      try { re = new RegExp(query, 'gi') } catch (err) { return fail(`invalid regular expression: ${err.message}`) }
      for (const match of body.matchAll(re)) {
        if (matches.length >= (Number(args.limit) || 20)) break
        matches.push(body.slice(Math.max(0, match.index - 80), match.index + match[0].length + 80).replace(/\s+/g, ' '))
      }
    } else {
      const lines = body.split('\n')
      const needle = query.toLowerCase()
      for (let i = 0; i < lines.length && matches.length < (Number(args.limit) || 20); i += 1) {
        if (lines[i].toLowerCase().includes(needle)) matches.push(lines.slice(Math.max(0, i - 1), i + 2).join(' ').replace(/\s+/g, ' '))
      }
    }
    return matches.length ? text(`${matches.length} match(es):\n\n${matches.join('\n---\n')}`) : fail(`not_found: "${query}" does not appear on this page`)
  }))

push(tool('browser_state', 'Report the attached tab, ref/console counters, restriction and endpoint state.',
  Type.Object({}), READ,
  async () => {
    const lines = [
      `endpoint: ${S.state.endpoint || endpoint()}`,
      `tab: ${S.state.targetId || '(none attached)'}`,
      `tabs opened by this plugin: ${S.state.opened.length}`,
      `snapshots: ${S.state.snapshots}, last ref count: ${S.state.refs}`,
      `restriction: ${Array.isArray(S.state.restriction) ? S.state.restriction.join(', ') || 'none allowed' : 'none'}`,
      `console entries: ${S.state.conn?.console.length || 0}, network entries: ${S.state.conn?.network.length || 0}`,
      `references captured: ${S.state.references.size}, file grants: ${S.state.grants.size}`,
    ]
    return text(lines.join('\n'))
  }))

push(tool('browser_wait', 'Wait for a page condition and return a verdict (ready true/false) instead of guessing.',
  Type.Object({
    condition: Type.Optional(Type.String({ description: 'load, selector, text or network_idle. Defaults to load.' })),
    selector: Type.Optional(Type.String({ description: 'CSS selector for condition=selector.' })),
    text: Type.Optional(Type.String({ description: 'Text to wait for when condition=text.' })),
    timeoutMs: Type.Optional(Type.Number({ description: 'Maximum wait in milliseconds. Defaults to 8000.' })),
  }), READ,
  async (args) => {
    const { conn } = await page()
    const condition = String(args.condition || 'load')
    const timeoutMs = Math.max(200, Math.min(60000, Number(args.timeoutMs) || 8000))
    let predicate
    if (condition === 'selector') predicate = `(() => ({ ready: !!document.querySelector(${JSON.stringify(String(args.selector || ''))}), url: location.href }))()`
    else if (condition === 'text') predicate = `(() => ({ ready: (document.body ? document.body.innerText : '').includes(${JSON.stringify(String(args.text || ''))}), url: location.href }))()`
    else if (condition === 'network_idle') predicate = `(() => ({ ready: document.readyState === 'complete', url: location.href }))()`
    else predicate = `(() => ({ ready: document.readyState === 'complete', url: location.href }))()`
    const verdict = await S.waitFor(conn, { timeoutMs, predicate })
    return text(JSON.stringify({ condition, ready: verdict.ready === true, detail: verdict.reason || verdict.url || null }, null, 2))
  }))

push(tool('browser_tabs', 'List, switch to, create or close tabs on the DevTools endpoint. Switching only targets tabs this plugin knows about.',
  Type.Object({
    action: Type.Optional(Type.String({ description: 'list, switch, new or close. Defaults to list.' })),
    id: Type.Optional(Type.String({ description: 'Target id for switch or close.' })),
    url: Type.Optional(Type.String({ description: 'URL for action=new.' })),
    activate: Type.Optional(Type.Boolean({ description: 'Bring the tab to the foreground (action=switch).' })),
  }), ACT,
  async (args) => {
    const action = String(args.action || 'list')
    if (action === 'list') {
      const { pages } = await listTargets(S.state.endpoint || undefined)
      const mine = pages.filter((p) => S.owned(p.id))
      const rows = mine.map((p) => `${p.id === S.state.targetId ? '*' : ' '} ${p.id}  ${p.title || '(untitled)'}  ${p.url}`)
      const foreign = pages.length - mine.length
      return text(rows.length
        ? `${rows.join('\n')}${foreign > 0 ? `\n(${foreign} tab(s) belong to the user and are hidden)` : ''}`
        : '(no tabs are owned by this plugin; call browser_open)')
    }
    if (action === 'new') {
      const url = String(args.url || 'about:blank')
      if (url !== 'about:blank' && !/^https?:/i.test(url)) return fail('browser_tabs action=new accepts only http(s) URLs or about:blank')
      const t = await createTab(url, S.state.endpoint || undefined)
      S.rememberOpened(t.id)
      return text(`created tab ${t.id} at ${url}; call browser_tabs action=switch id=${t.id}`)
    }
    if (action === 'switch') {
      if (!S.owned(String(args.id))) return fail(`not_owned_tab: ${args.id} was not opened by this plugin; only owned tabs can be attached`)
      const { pages } = await listTargets(S.state.endpoint || undefined)
      const found = pages.find((p) => p.id === args.id)
      if (!found) return fail(`no tab with id ${args.id} on this endpoint`)
      S.state.targetId = found.id
      S.state.conn?.close()
      S.state.conn = null
      if (args.activate !== false) await activateTab(found.id, S.state.endpoint || undefined).catch(() => {})
      return text(`attached to ${found.id} (${found.title || 'untitled'}) ${found.url}`)
    }
    if (action === 'close') {
      if (!args.id) return fail('browser_tabs action=close needs an id')
      if (!S.owned(String(args.id))) return fail(`not_owned_tab: ${args.id} was not opened by this plugin, so it is not closed`)
      await closeTab(String(args.id), S.state.endpoint || undefined)
      S.state.opened = S.state.opened.filter((id) => id !== args.id)
      if (S.state.targetId === args.id) S.state.targetId = null
      return text(`closed ${args.id}`)
    }
    return fail(`unknown action ${action}; use list, switch, new or close`)
  }))

push(tool('browser_history', 'Report the navigation entries recorded in this session and the page history length.',
  Type.Object({ limit: Type.Optional(Type.Number({ description: 'Maximum entries. Defaults to 20.' })) }), READ,
  async (args) => {
    const limit = Math.max(1, Math.min(200, Number(args.limit) || 20))
    const entries = S.state.visited.slice(-limit).map((entry, index) => `${index + 1}. ${entry.url}`)
    let length = 'unknown'
    try {
      const { conn } = await page()
      length = await conn.evaluate('history.length')
    } catch {}
    return text([`page history length: ${length}`, 'visited in this session:', ...(entries.length ? entries : ['(none yet)'])].join('\n'))
  }))

push(tool('browser_visited', 'List the URLs this session opened, no network access required.',
  Type.Object({ limit: Type.Optional(Type.Number({ description: 'Maximum entries. Defaults to 50.' })) }), READ,
  async (args) => {
    const limit = Math.max(1, Math.min(500, Number(args.limit) || 50))
    const rows = S.state.visited.slice(-limit).map((entry, index) => `${index + 1}. ${new Date(entry.at).toISOString()} ${entry.url}`)
    return text(rows.length ? rows.join('\n') : '(nothing visited yet in this session)')
  }))

push(tool('browser_replay', 'Re-open a URL visited earlier in this session.',
  Type.Object({ index: Type.Optional(Type.Number({ description: '1-based index into browser_visited.' })), url: Type.Optional(Type.String({ description: 'Explicit URL to replay.' })) }), ACT,
  async (args) => {
    let url = args.url ? String(args.url) : null
    if (!url && args.index) {
      const list = S.state.visited.slice(-500)
      const picked = list[Math.max(0, Number(args.index) - 1)]
      url = picked?.url || null
    }
    if (!url) return fail('browser_replay needs a url or an index from browser_visited')
    const { conn } = await page()
    await openUrl(conn, url)
    S.state.visited.push({ url, at: Date.now() })
    return text(`replayed ${url}\n\n${S.renderSnapshot(await S.snapshot(conn), false)}`)
  }))

push(tool('browser_session', 'Inspect or end this plugin session; ending closes only tabs this plugin opened.',
  Type.Object({ action: Type.Optional(Type.String({ description: 'status or end. Defaults to status.' })) }), LOCAL_ACT,
  async (args) => {
    if (String(args.action || 'status') === 'end') {
      await S.closeOwnedTabs()
      S.resetAll({ keepVisited: true })
      return text('session ended: owned tabs closed, refs and grants cleared')
    }
    return text(JSON.stringify({
      tab: S.state.targetId,
      ownedTabs: S.state.opened,
      startedAt: new Date(S.state.sessionStartedAt).toISOString(),
      visited: S.state.visited.length,
      snapshots: S.state.snapshots,
    }, null, 2))
  }))

push(tool('browser_reset', 'Clear refs, grants and console/network buffers, keeping owned tabs tracked and an active browser_restrict allow-list intact.',
  Type.Object({ closeTabs: Type.Optional(Type.Boolean({ description: 'Also close tabs this plugin opened.' })) }), ACT,
  async (args) => {
    if (args.closeTabs === true) await S.closeOwnedTabs()
    S.resetAll({ keepVisited: true })
    return text(`reset complete: refs, grants and buffers cleared; owned tabs ${args.closeTabs === true ? 'closed' : `kept tracked (${S.state.opened.length})`}; restriction untouched`)
  }))

push(tool('browser_assert', 'Check a page condition and return a pass/fail verdict without turning a failed assertion into an error result.',
  Type.Object({
    kind: target('exists, visible, text, value or url_matches.'),
    selector: Type.Optional(Type.String({ description: 'CSS selector for element checks.' })),
    expected: Type.Optional(Type.String({ description: 'Expected text or URL fragment.' })),
  }), READ,
  async (args) => {
    const { conn } = await page()
    const kind = String(args.kind || 'exists')
    const selector = String(args.selector || '')
    const expected = String(args.expected || '')
    const result = await conn.evaluate(`(() => {
      const el = ${JSON.stringify(selector)} ? document.querySelector(${JSON.stringify(selector)}) : null
      const kind = ${JSON.stringify(kind)}
      const expected = ${JSON.stringify(expected)}
      const visible = (node) => { if (!node) return false; const r = node.getBoundingClientRect(); return r.width > 0 && r.height > 0 }
      let ok = false, actual = null
      if (kind === 'exists') { ok = !!el; actual = el ? 'present' : 'missing' }
      else if (kind === 'visible') { ok = visible(el); actual = el ? (ok ? 'visible' : 'hidden') : 'missing' }
      else if (kind === 'text') { actual = (document.body ? document.body.innerText : ''); ok = actual.includes(expected) }
      else if (kind === 'value') { actual = el ? String(el.value ?? '') : null; ok = actual === expected }
      else if (kind === 'url_matches') { actual = location.href; ok = actual.includes(expected) }
      return { ok, actual: actual == null ? null : String(actual).slice(0, 300), kind }
    })()`)
    return text(JSON.stringify({ assertion: result?.ok ? 'pass' : 'fail', ...result }, null, 2))
  }))

push(tool('browser_help', 'List the browser tools this package registers and the workflow they support.',
  Type.Object({}), READ,
  async () => text([
    'Core: browser_open, browser_navigate, browser_snapshot, browser_read, browser_content, browser_scrape, browser_screenshot, browser_a11y, browser_find, browser_state, browser_wait.',
    'Act: browser_click, browser_hover, browser_input, browser_type, browser_key, browser_scroll, browser_select, browser_get_value, browser_pointer, browser_drag, browser_upload, browser_file_grant, browser_dialog, browser_download.',
    'Tabs: browser_tabs, browser_history, browser_visited, browser_replay, browser_session, browser_reset.',
    'Network: browser_console, browser_network, browser_network_request, browser_wait_for_response, browser_web_fetch, browser_web_fetch_batch, browser_fetch_json.',
    'Flow: browser_do, browser_code, browser_execute, browser_assert, browser_restrict, browser_shortcuts, browser_request_takeover, browser_handoff.',
    'References: browser_reference_capture, browser_reference_list, browser_reference_reveal. Tasks: browser_task_start, browser_task_status, browser_task_steer, browser_task_question, browser_task_stop.',
    '',
    'Typical loop: browser_open -> browser_snapshot -> browser_click/browser_input -> browser_snapshot or browser_assert. Refs stay valid until the element is detached; a stale_ref answer means take a new snapshot.',
  ].join('\n'))))

push(tool('browser_doctor', 'Diagnose the DevTools endpoint: version, reachable targets, plugin tab and Node runtime.',
  Type.Object({ endpointUrl: Type.Optional(Type.String({ description: 'Endpoint to check instead of the configured one.' })) }), READ,
  async (args) => {
    const base = endpoint(args.endpointUrl)
    const lines = [`endpoint: ${base}`, `browser: ${await browserVersion(args.endpointUrl)}`, `node: ${process.version}`, `plugin tab: ${S.state.targetId || '(none)'}`]
    try {
      const { pages } = await listTargets(args.endpointUrl)
      lines.push(`page targets: ${pages.length}`)
      for (const page of pages.slice(0, 20)) lines.push(`- ${page.id} ${page.title || '(untitled)'} ${page.url}`)
    } catch (err) {
      lines.push(`page targets: unreachable (${err.message})`)
    }
    return text(lines.join('\n'))
  }))

push(tool('browser_challenge', 'Detect signs of a human-verification interstitial (captcha, Cloudflare, consent wall) and report what blocks progress.',
  Type.Object({}), READ,
  async () => {
    const { conn } = await page()
    const found = await conn.evaluate(`(() => {
      const text = (document.body ? document.body.innerText : '').slice(0, 4000).toLowerCase()
      const signals = []
      for (const [key, phrase] of [['captcha', 'captcha'], ['cloudflare', 'cloudflare'], ['verify', 'verify you are human'], ['attention', 'just a moment'], ['robot', 'are you a robot'], ['consent', 'before you continue']]) {
        if (text.includes(phrase)) signals.push(key)
      }
      const frames = Array.from(document.querySelectorAll('iframe')).map((f) => f.src).filter((src) => /captcha|challenge|turnstile/i.test(src))
      return { signals, frames, title: document.title, url: location.href }
    })()`)
    const blocked = found?.signals?.length > 0 || found?.frames?.length > 0
    return text(JSON.stringify({ blocked, ...found, advice: blocked ? 'Use browser_request_takeover and let a human finish the challenge; do not retry in a loop.' : 'no challenge signals detected' }, null, 2))
  }))

push(tool('browser_login_status', 'Report login heuristics: password fields, sign-in links and account-menu hints (read-only, no credential access).',
  Type.Object({}), READ,
  async () => {
    const { conn } = await page()
    const info = await conn.evaluate(`(() => {
      const text = (document.body ? document.body.innerText : '').toLowerCase()
      return {
        url: location.href,
        passwordFields: document.querySelectorAll('input[type=password]').length,
        signInLinks: Array.from(document.querySelectorAll('a')).filter((a) => /sign in|log in|login|signin/i.test(a.innerText || '')).length,
        accountHints: /sign out|log out|logout|my account|profile/i.test(text),
      }
    })()`)
    const likely = info.accountHints && info.passwordFields === 0
    return text(JSON.stringify({ likelySignedIn: likely, confidence: 'heuristic', ...info }, null, 2))
  }))

push(tool('browser_checkout_evidence', 'Collect price, cart and checkout signals from the page as evidence for a purchase decision (read-only).',
  Type.Object({}), READ,
  async () => {
    const { conn } = await page()
    const info = await conn.evaluate(`(() => {
      const text = (document.body ? document.body.innerText : '').slice(0, 20000)
      const prices = Array.from(new Set((text.match(/[$\u00a3\u20ac\u00a5]\s?\d[\d.,]*/g) || []).slice(0, 20)))
      return {
        url: location.href,
        title: document.title,
        prices,
        cartSignals: /cart|basket|checkout/i.test(text),
        paySignals: /pay now|place order|complete purchase/i.test(text),
      }
    })()`)
    return text(JSON.stringify(info, null, 2))
  }))

push(tool('browser_data_sources', 'List the artifacts this session has captured: console, network, references and downloads.',
  Type.Object({}), READ,
  async () => {
    const conn = S.state.conn
    return text(JSON.stringify({
      console: conn?.console.length || 0,
      networkRequests: conn?.network.length || 0,
      networkResponses: conn?.responses.length || 0,
      references: [...S.state.references.keys()],
      grants: [...S.state.grants.keys()],
      visited: S.state.visited.slice(-10),
    }, null, 2))
  }))

export { tools }
