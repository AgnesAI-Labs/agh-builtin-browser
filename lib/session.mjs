import { Cdp, createTab, listTargets, endpoint, closeTab } from './cdp.mjs'

/** State for the tab this plugin owns. It never adopts a tab the user already had open. */
export const state = {
  endpoint: null,
  targetId: null,
  conn: null,
  opened: [],
  visited: [],
  references: new Map(),
  grants: new Map(),
  restriction: null,
  snapshots: 0,
  refs: 0,
  sessionStartedAt: Date.now(),
  tasks: new Map(),
  taskSeq: 0,
  takeaways: [],
}

/** Tools that must keep working while a restriction is active, so a task can never trap itself. */
const RESTRICTION_EXEMPT = new Set(['browser_restrict', 'browser_reset', 'browser_help', 'browser_state', 'browser_session'])

/**
 * Observation tools and the restriction/reset controls stay available under a restriction,
 * mirroring the source READ_ONLY_TOOLS + restrict/reset exemption.
 */
export function restrictionBlocks(name, meta) {
  const allowed = state.restriction
  if (!Array.isArray(allowed)) return null
  if (meta && meta.isReadOnly === true) return null
  if (RESTRICTION_EXEMPT.has(name)) return null
  if (allowed.includes(name)) return null
  return `restricted: ${name} is not in this session's allowed tool list (${allowed.join(', ') || 'none'}). Observation, browser_restrict and browser_reset stay available.`
}

/**
 * Clear observation state. Owned tabs stay tracked (they are still open in the browser),
 * and a browser_restrict allow-list is never lifted here: only browser_restrict changes it.
 */
export function resetAll({ keepVisited = true, closeOwned = false } = {}) {
  if (closeOwned) {
    for (const id of state.opened.slice()) {
      closeTab(id, state.endpoint || undefined).catch(() => {})
    }
    state.opened = []
  }
  if (state.conn) state.conn.close()
  state.conn = null
  state.targetId = null
  state.references.clear()
  state.grants.clear()
  state.snapshots = 0
  state.refs = 0
  state.sessionStartedAt = Date.now()
  if (!keepVisited) state.visited = []
}

/** Re-open a fresh tab without forgetting tabs this session already owns or its restriction. */
export function resetObservation() {
  if (state.conn) state.conn.close()
  state.conn = null
  state.targetId = null
  state.references.clear()
  state.grants.clear()
  state.snapshots = 0
  state.refs = 0
}

export function owned(id) {
  return state.opened.includes(id)
}

export function rememberOpened(id) {
  if (id && !state.opened.includes(id)) state.opened.push(id)
  return id
}

export async function ensureTab({ create = false, url = 'about:blank', endpointUrl } = {}) {
  const base = endpoint(endpointUrl || state.endpoint || undefined)
  state.endpoint = base
  let { pages } = await listTargets(base)
  let target = state.targetId ? pages.find((p) => p.id === state.targetId) : null
  if (!target && create) {
    target = await createTab(url, base)
    state.targetId = target.id
    state.opened.push(target.id)
    state.conn?.close()
    state.conn = await new Cdp(target).ready
    await state.conn.prime()
    return { conn: state.conn, target, created: true }
  }
  if (!target) {
    throw new Error(
      'No tab is attached to this plugin yet. Call browser_open (or browser_navigate with a URL) to open one; ' +
        'an existing tab is never taken over silently.',
    )
  }
  if (!state.conn || state.conn.closed || state.conn.target?.id !== target.id) {
    state.conn?.close()
    state.conn = await new Cdp(target).ready
    await state.conn.prime()
  }
  return { conn: state.conn, target, created: false }
}

export function attachHint(err) {
  return err && err.message ? err.message : String(err)
}

const SNAPSHOT = String.raw`(() => {
  const W = window
  if (!W.__aghRefs) {
    W.__aghRefs = new Map()
    W.__aghRefOf = new WeakMap()
    W.__aghSeq = 0
  }
  const refFor = (el) => {
    let ref = W.__aghRefOf.get(el)
    if (!ref) {
      ref = 'e' + (++W.__aghSeq)
      W.__aghRefOf.set(el, ref)
      W.__aghRefs.set(ref, el)
    }
    return ref
  }
  const visible = (el) => {
    const rect = el.getBoundingClientRect()
    const style = getComputedStyle(el)
    return rect.width > 0 && rect.height > 0 && style.visibility !== 'hidden' && style.display !== 'none'
  }
  const selector = 'a,button,input,textarea,select,[role=button],[role=link],[role=textbox],[role=checkbox],[role=tab],[contenteditable=true]'
  const nodes = Array.from(document.querySelectorAll(selector)).filter(visible)
  const head = document.title
  const lines = []
  const items = []
  for (const el of nodes.slice(0, 400)) {
    const ref = refFor(el)
    const tag = el.tagName.toLowerCase()
    const role = el.getAttribute('role') || tag
    const name = (el.getAttribute('aria-label') || el.getAttribute('placeholder') || el.innerText || el.value || el.getAttribute('name') || '')
      .trim().replace(/\s+/g, ' ').slice(0, 100)
    const state = el.disabled ? ' disabled' : ''
    const href = tag === 'a' && el.getAttribute('href') ? ' -> ' + el.getAttribute('href').slice(0, 140) : ''
    const checked = el.checked === true ? ' checked' : ''
    lines.push(ref + ' ' + role + state + checked + ' "' + name + '"' + href)
    items.push({ ref, role, name, href: el.getAttribute('href') || null })
  }
  const bodyText = (document.body ? document.body.innerText : '').replace(/\n{3,}/g, '\n\n').trim()
  return {
    title: head,
    url: location.href,
    refs: items,
    lines,
    bodyText: bodyText.slice(0, 12000),
    readyState: document.readyState,
  }
})()`

const RESOLVE = String.raw`(target) => {
  const W = window
  const clean = String(target == null ? '' : target).trim()
  if (!clean) throw new Error('empty_target: no target given')
  if (/^e\d+$/.test(clean)) {
    const el = W.__aghRefs && W.__aghRefs.get(clean)
    if (!el) throw new Error('stale_ref: ' + clean + ' was not issued by a snapshot of this page')
    if (!el.isConnected) throw new Error('stale_ref: ' + clean + ' is detached from the document; take a new snapshot')
    return el
  }
  try {
    const byCss = document.querySelector(clean)
    if (byCss) return byCss
  } catch (err) {
    throw new Error('invalid_selector: ' + clean)
  }
  const wanted = clean.replace(/\s+/g, ' ').trim().toLowerCase()
  const candidates = Array.from(document.querySelectorAll('a,button,[role=button],label,input[type=submit],summary'))
  const exact = candidates.find((el) => ((el.innerText || el.value || '') + ' ' + (el.getAttribute('aria-label') || '')).replace(/\s+/g, ' ').trim().toLowerCase() === wanted)
  if (exact) return exact
  const partial = candidates.find((el) => ((el.innerText || el.value || '') + ' ' + (el.getAttribute('aria-label') || '')).toLowerCase().includes(wanted))
  if (partial) return partial
  throw new Error('not_found: no visible element matched "' + clean + '"')
}`

export async function snapshot(conn, { includeText = false } = {}) {
  const snap = await conn.evaluate(SNAPSHOT)
  state.snapshots += 1
  state.refs = Array.isArray(snap?.refs) ? snap.refs.length : state.refs
  return snap
}

export function renderSnapshot(snap, includeText) {
  const lines = [`title: ${snap?.title || '(untitled)'}`, `url: ${snap?.url || '(unknown)'}`, `ready: ${snap?.readyState || '?'}`, '']
  lines.push(...(snap?.lines?.length ? snap.lines : ['(no interactive elements)']))
  if (includeText && snap?.bodyText) lines.push('', 'text:', snap.bodyText.slice(0, 4000))
  return lines.join('\n')
}

export async function resolveHandle(conn, target) {
  const result = await conn.send('Runtime.evaluate', {
    expression: `(${RESOLVE})(${JSON.stringify(String(target))})`,
    returnByValue: false,
    userGesture: true,
  })
  if (result.exceptionDetails) {
    const message =
      result.exceptionDetails.exception?.description || result.exceptionDetails.text || 'target resolution failed'
    throw new Error(String(message).split('\n').slice(-1)[0] || 'target resolution failed')
  }
  const objectId = result.result?.objectId
  if (!objectId) throw new Error(`not_found: no element matched "${target}"`)
  return objectId
}

export async function clickTarget(conn, target, { button = 'left', clickCount = 1 } = {}) {
  const objectId = await resolveHandle(conn, target)
  const { nodeId } = await conn.send('DOM.requestNode', { objectId })
  try {
    await conn.send('DOM.scrollIntoViewIfNeeded', { nodeId })
  } catch {}
  const model = await conn.send('DOM.getBoxModel', { nodeId })
  const quad = model?.model?.content || model?.model?.border || []
  if (quad.length < 8) throw new Error(`not_clickable: "${target}" has no box to click`)
  const x = (quad[0] + quad[2] + quad[4] + quad[6]) / 4
  const y = (quad[1] + quad[3] + quad[5] + quad[7]) / 4
  await conn.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'none' })
  await conn.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button, clickCount })
  await conn.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button, clickCount })
  return { x, y }
}

export async function focusTarget(conn, target) {
  const objectId = await resolveHandle(conn, target)
  await conn.send('Runtime.callFunctionOn', {
    objectId,
    functionDeclaration: 'function (clear) { this.focus(); if (clear && this.select) this.select(); else if (clear && this.setSelectionRange && typeof this.value === "string") this.setSelectionRange(0, this.value.length); }',
    arguments: [{ value: true }],
  })
  return objectId
}

export async function pressKey(conn, key, { text: insertText } = {}) {
  const table = {
    Enter: { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' },
    Tab: { key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 },
    Escape: { key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 },
    Backspace: { key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8 },
    ArrowDown: { key: 'ArrowDown', code: 'ArrowDown', windowsVirtualKeyCode: 40 },
    ArrowUp: { key: 'ArrowUp', code: 'ArrowUp', windowsVirtualKeyCode: 38 },
    ArrowLeft: { key: 'ArrowLeft', code: 'ArrowLeft', windowsVirtualKeyCode: 37 },
    ArrowRight: { key: 'ArrowRight', code: 'ArrowRight', windowsVirtualKeyCode: 39 },
    PageDown: { key: 'PageDown', code: 'PageDown', windowsVirtualKeyCode: 34 },
    PageUp: { key: 'PageUp', code: 'PageUp', windowsVirtualKeyCode: 33 },
  }
  const definition = table[key] || { key, code: key, windowsVirtualKeyCode: 0 }
  await conn.send('Input.dispatchKeyEvent', {
    type: definition.text || insertText ? 'keyDown' : 'rawKeyDown',
    key: definition.key,
    code: definition.code,
    windowsVirtualKeyCode: definition.windowsVirtualKeyCode,
    nativeVirtualKeyCode: definition.windowsVirtualKeyCode,
    ...(definition.text || insertText ? { text: insertText || definition.text } : {}),
  })
  await conn.send('Input.dispatchKeyEvent', {
    type: 'keyUp',
    key: definition.key,
    code: definition.code,
    windowsVirtualKeyCode: definition.windowsVirtualKeyCode,
    nativeVirtualKeyCode: definition.windowsVirtualKeyCode,
  })
}

export async function waitFor(conn, { timeoutMs = 8000, predicate }) {
  const deadline = Date.now() + Math.max(200, Math.min(60000, timeoutMs))
  let last = null
  while (Date.now() < deadline) {
    try {
      last = await conn.evaluate(predicate)
      if (last && last.ready === true) return last
    } catch (err) {
      last = { ready: false, reason: err.message }
    }
    await new Promise((resolve) => setTimeout(resolve, 200))
  }
  return last && last.ready === true ? last : { ready: false, reason: (last && last.reason) || 'timed out' }
}

export async function readText(conn, { selector = null, maxChars = 6000 } = {}) {
  return conn.evaluate(`(() => {
    const node = ${selector ? `document.querySelector(${JSON.stringify(selector)})` : 'document.body'}
    if (!node) return null
    return (node.innerText || node.textContent || '').replace(/\\n{3,}/g, '\\n\\n').trim().slice(0, ${Math.max(500, Math.min(60000, maxChars))})
  })()`)
}

export async function currentUrl(conn) {
  try {
    return await conn.evaluate('location.href')
  } catch {
    return null
  }
}

export async function closeOwnedTabs() {
  const ids = state.opened.slice()
  state.opened = []
  for (const id of ids) {
    try {
      await closeTab(id, state.endpoint || undefined)
    } catch {}
  }
}
