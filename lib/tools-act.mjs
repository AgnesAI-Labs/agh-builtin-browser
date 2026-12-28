import { createHash } from 'node:crypto'
import { readFileSync, existsSync, statSync, writeFileSync, readdirSync, mkdirSync, realpathSync } from 'node:fs'
import { basename, dirname, join, relative, resolve, sep } from 'node:path'
import { Type, text, fail } from './cdp.mjs'
import * as S from './session.mjs'
import { containInWorkspace, mimeFor, workspaceRoot } from './workspace.mjs'
import { safeFetch } from './web.mjs'

const READ = { isReadOnly: true, isDestructive: false, isConcurrencySafe: true, isOpenWorld: false }
const ACT = { isReadOnly: false, isDestructive: false, isConcurrencySafe: false, isOpenWorld: true }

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

const target = (description) => Type.String({ description })

async function page() {
  return S.ensureTab()
}

async function afterAction(conn, label) {
  await new Promise((resolve) => setTimeout(resolve, 400))
  const snap = await S.snapshot(conn)
  return text(`${label}\n\n${S.renderSnapshot(snap, false)}`)
}

const tools = []
const push = (t) => { tools.push(t); return t }

push(tool('browser_click', 'Click an element with trusted CDP mouse input (not el.click), then report the resulting page state.',
  Type.Object({ target: target('Ref (e3), CSS selector, or visible text.'), button: Type.Optional(Type.String({ description: 'left, right or middle. Defaults to left.' })), clickCount: Type.Optional(Type.Number({ description: 'Click count. Defaults to 1.' })) }), ACT,
  async (args) => {
    const { conn } = await page()
    const point = await S.clickTarget(conn, String(args.target || ''), {
      button: String(args.button || 'left'),
      clickCount: Math.max(1, Math.min(3, Number(args.clickCount) || 1)),
    })
    return afterAction(conn, `clicked ${args.target} at ${Math.round(point.x)},${Math.round(point.y)}`)
  }))

push(tool('browser_hover', 'Move the mouse over an element with trusted input and report the page state.',
  Type.Object({ target: target('Ref, selector or visible text.') }), ACT,
  async (args) => {
    const { conn } = await page()
    const objectId = await S.resolveHandle(conn, String(args.target || ''))
    const { nodeId } = await conn.send('DOM.requestNode', { objectId })
    await conn.send('DOM.scrollIntoViewIfNeeded', { nodeId }).catch(() => {})
    const model = await conn.send('DOM.getBoxModel', { nodeId })
    const quad = model?.model?.content || []
    const x = (quad[0] + quad[2] + quad[4] + quad[6]) / 4
    const y = (quad[1] + quad[3] + quad[5] + quad[7]) / 4
    await conn.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'none' })
    return afterAction(conn, `hovered ${args.target} at ${Math.round(x)},${Math.round(y)}`)
  }))

push(tool('browser_input', 'Fill one or many fields with trusted input in a single call, optionally submitting at the end.',
  Type.Object({
    fields: Type.Array(Type.Object({
      target: target('Ref, selector or label of the field.'),
      value: Type.String({ description: 'Text to enter.' }),
      clear: Type.Optional(Type.Boolean({ description: 'Clear the field first. Defaults to true.' })),
    }), { description: 'Fields to fill in order.' }),
    submit: Type.Optional(Type.Boolean({ description: 'Press Enter in the last field when done.' })),
  }), ACT,
  async (args) => {
    const fields = Array.isArray(args.fields) ? args.fields : []
    if (fields.length === 0) return fail('browser_input needs at least one field')
    const { conn } = await page()
    const done = []
    for (const field of fields) {
      await S.focusTarget(conn, String(field?.target || ''))
      if (field?.clear !== false) {
        await conn.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'a', code: 'KeyA', modifiers: 2, windowsVirtualKeyCode: 65 })
        await conn.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'a', code: 'KeyA', modifiers: 2, windowsVirtualKeyCode: 65 })
      }
      await conn.send('Input.insertText', { text: String(field?.value ?? '') })
      done.push(String(field?.target))
    }
    if (args.submit === true) await S.pressKey(conn, 'Enter')
    const actual = await conn.evaluate(`(() => {
      const el = document.activeElement
      return el && 'value' in el ? String(el.value).slice(0, 200) : null
    })()`)
    return afterAction(conn, `filled ${done.join(', ')}${args.submit === true ? ' and pressed Enter' : ''}${actual !== null ? ` (focused value now: ${JSON.stringify(actual)})` : ''}`)
  }))

push(tool('browser_type', 'Type into one field using Input.insertText so framework-controlled inputs see real input events.',
  Type.Object({ target: target('Ref, selector or label of the field.'), text: target('Text to enter.'), submit: Type.Optional(Type.Boolean({ description: 'Press Enter after typing.' })) }), ACT,
  async (args) => {
    const { conn } = await page()
    const objectId = await S.focusTarget(conn, String(args.target || ''))
    await conn.send('Input.insertText', { text: String(args.text ?? '') })
    const actual = await conn.send('Runtime.callFunctionOn', {
      objectId,
      functionDeclaration: 'function () { return this && "value" in this ? String(this.value).slice(0, 200) : null }',
      returnByValue: true,
    }).then((r) => r?.result?.value).catch(() => null)
    if (args.submit === true) await S.pressKey(conn, 'Enter')
    return afterAction(conn, `typed into ${args.target}${args.submit === true ? ' and submitted' : ''}; field value now ${JSON.stringify(actual)}`)
  }))

push(tool('browser_key', 'Press a key (Enter, Tab, Escape, arrows, PageDown, or a single character) with trusted keyboard input.',
  Type.Object({ key: target('Key name or single character.'), target: Type.Optional(Type.String({ description: 'Optional element to focus first.' })), times: Type.Optional(Type.Number({ description: 'Repeat count. Defaults to 1.' })) }), ACT,
  async (args) => {
    const { conn } = await page()
    if (args.target) await S.focusTarget(conn, String(args.target))
    const times = Math.max(1, Math.min(20, Number(args.times) || 1))
    for (let i = 0; i < times; i += 1) await S.pressKey(conn, String(args.key || 'Enter'))
    return afterAction(conn, `pressed ${args.key}${times > 1 ? ` x${times}` : ''}`)
  }))

push(tool('browser_scroll', 'Scroll the page or an element with trusted wheel input.',
  Type.Object({
    target: Type.Optional(Type.String({ description: 'Optional element to scroll over.' })),
    deltaY: Type.Optional(Type.Number({ description: 'Vertical pixels; positive scrolls down. Defaults to 600.' })),
    deltaX: Type.Optional(Type.Number({ description: 'Horizontal pixels.' })),
    to: Type.Optional(Type.String({ description: 'top or bottom, instead of a delta.' })),
  }), ACT,
  async (args) => {
    const { conn } = await page()
    if (args.to === 'top' || args.to === 'bottom') {
      await conn.evaluate(`(() => { window.scrollTo(0, ${args.to === 'top' ? 0 : 'document.body.scrollHeight'}); return true })()`)
      return afterAction(conn, `scrolled to ${args.to}`)
    }
    let x = 400
    let y = 300
    if (args.target) {
      const objectId = await S.resolveHandle(conn, String(args.target))
      const { nodeId } = await conn.send('DOM.requestNode', { objectId })
      const model = await conn.send('DOM.getBoxModel', { nodeId })
      const quad = model?.model?.content || [400, 300, 400, 300, 400, 300, 400, 300]
      x = (quad[0] + quad[2] + quad[4] + quad[6]) / 4
      y = (quad[1] + quad[3] + quad[5] + quad[7]) / 4
    }
    await conn.send('Input.dispatchMouseEvent', {
      type: 'mouseWheel',
      x,
      y,
      deltaX: Number(args.deltaX) || 0,
      deltaY: Number(args.deltaY) || 600,
    })
    await new Promise((resolve) => setTimeout(resolve, 250))
    const offset = await conn.evaluate('Math.round(window.scrollY)')
    return text(`scrolled to y=${offset}`)
  }))

push(tool('browser_select', 'Choose an option in a native select by value, visible label or zero-based index.',
  Type.Object({ target: target('Ref or selector of the select.'), value: Type.Optional(Type.String({ description: 'Option value.' })), label: Type.Optional(Type.String({ description: 'Option label.' })), index: Type.Optional(Type.Number({ description: 'Zero-based option index.' })) }), ACT,
  async (args) => {
    const { conn } = await page()
    const objectId = await S.resolveHandle(conn, String(args.target || ''))
    const result = await conn.send('Runtime.callFunctionOn', {
      objectId,
      functionDeclaration: `function (value, label, index) {
        if (!(this instanceof HTMLSelectElement)) throw new Error('not_a_select: target is not a native select')
        const options = Array.from(this.options)
        let option = null
        if (value != null) option = options.find((o) => o.value === value)
        if (!option && label != null) option = options.find((o) => o.label.trim() === String(label).trim())
        if (!option && index != null) option = options[index]
        if (!option) throw new Error('option_not_found: no option matched')
        this.value = option.value
        this.dispatchEvent(new Event('input', { bubbles: true }))
        this.dispatchEvent(new Event('change', { bubbles: true }))
        return { selected: option.value, label: option.label }
      }`,
      arguments: [
        { value: args.value ?? null },
        { value: args.label ?? null },
        { value: args.index ?? null },
      ],
      returnByValue: true,
    })
    return afterAction(conn, `selected ${JSON.stringify(result?.result?.value)}`)
  }))

push(tool('browser_get_value', 'Read the value, checked state, text and visibility of a field or element.',
  Type.Object({ target: target('Ref, selector or label.') }), READ,
  async (args) => {
    const { conn } = await page()
    const objectId = await S.resolveHandle(conn, String(args.target || ''))
    const result = await conn.send('Runtime.callFunctionOn', {
      objectId,
      functionDeclaration: `function () {
        const rect = this.getBoundingClientRect()
        return {
          tag: this.tagName.toLowerCase(),
          value: 'value' in this ? String(this.value).slice(0, 1000) : null,
          checked: 'checked' in this ? this.checked : null,
          text: (this.innerText || this.textContent || '').trim().slice(0, 1000),
          visible: rect.width > 0 && rect.height > 0,
        }
      }`,
      returnByValue: true,
    })
    return text(JSON.stringify(result?.result?.value, null, 2))
  }))

push(tool('browser_pointer', 'Dispatch a raw pointer or mouse event at viewport coordinates for canvas and custom widgets.',
  Type.Object({
    action: target('click, move, down or up.'),
    x: Type.Number({ description: 'Viewport X.' }),
    y: Type.Number({ description: 'Viewport Y.' }),
    button: Type.Optional(Type.String({ description: 'left, right or middle. Defaults to left.' })),
  }), ACT,
  async (args) => {
    const { conn } = await page()
    const x = Number(args.x) || 0
    const y = Number(args.y) || 0
    const button = String(args.button || 'left')
    const action = String(args.action || 'click')
    if (action === 'move') await conn.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'none' })
    else if (action === 'down') await conn.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button, clickCount: 1 })
    else if (action === 'up') await conn.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button, clickCount: 1 })
    else {
      await conn.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'none' })
      await conn.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button, clickCount: 1 })
      await conn.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button, clickCount: 1 })
    }
    return text(`${action} at ${x},${y} (button ${button})`)
  }))

push(tool('browser_drag', 'Drag from one element or coordinate to another with trusted mouse events.',
  Type.Object({
    from: Type.Optional(Type.String({ description: 'Source ref or selector.' })),
    to: Type.Optional(Type.String({ description: 'Target ref or selector.' })),
    fromX: Type.Optional(Type.Number({ description: 'Source X when using coordinates.' })),
    fromY: Type.Optional(Type.Number({ description: 'Source Y when using coordinates.' })),
    toX: Type.Optional(Type.Number({ description: 'Target X when using coordinates.' })),
    toY: Type.Optional(Type.Number({ description: 'Target Y when using coordinates.' })),
  }), ACT,
  async (args) => {
    const { conn } = await page()
    const point = async (sel, x, y) => {
      if (x != null && y != null) return { x: Number(x), y: Number(y) }
      const objectId = await S.resolveHandle(conn, String(sel || ''))
      const { nodeId } = await conn.send('DOM.requestNode', { objectId })
      const model = await conn.send('DOM.getBoxModel', { nodeId })
      const quad = model?.model?.content || []
      return { x: (quad[0] + quad[2] + quad[4] + quad[6]) / 4, y: (quad[1] + quad[3] + quad[5] + quad[7]) / 4 }
    }
    const start = await point(args.from, args.fromX, args.fromY)
    const end = await point(args.to, args.toX, args.toY)
    await conn.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: start.x, y: start.y, button: 'none' })
    await conn.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: start.x, y: start.y, button: 'left', clickCount: 1 })
    for (let step = 1; step <= 6; step += 1) {
      await conn.send('Input.dispatchMouseEvent', {
        type: 'mouseMoved',
        x: start.x + ((end.x - start.x) * step) / 6,
        y: start.y + ((end.y - start.y) * step) / 6,
        button: 'left',
      })
    }
    await conn.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: end.x, y: end.y, button: 'left', clickCount: 1 })
    return afterAction(conn, `dragged ${JSON.stringify(start)} -> ${JSON.stringify(end)}`)
  }))

const MAX_UPLOAD_BYTES = 40 * 1024 * 1024

push(tool('browser_file_grant', 'Register a workspace file for upload and return the grant id browser_upload accepts. Paths outside the task workspace are refused.',
  Type.Object({ path: target('Absolute path of a file inside the task workspace.') }), ACT,
  async (args) => {
    const grant = containInWorkspace(args.path, { label: 'file path' })
    if (grant.size === 0) return fail('empty_file: the granted file has no content')
    if (grant.size > MAX_UPLOAD_BYTES) return fail(`file_too_large: ${Math.round(grant.size / 1048576)} MiB exceeds the 40 MiB upload limit`)
    const id = 'grant-' + createHash('sha256').update(`${grant.path}:${grant.size}`).digest('hex').slice(0, 12)
    S.state.grants.set(id, { path: grant.path, size: grant.size, mime: mimeFor(grant.path), name: basename(grant.path), at: Date.now() })
    return text(JSON.stringify({ grantId: id, name: basename(grant.path), size: grant.size, mime: mimeFor(grant.path), workspace: basename(workspaceRoot()) }, null, 2))
  }))

push(tool('browser_upload', 'Set files on a file input using a grant id from browser_file_grant via DOM.setFileInputFiles.',
  Type.Object({ target: target('Ref or selector of the file input.'), grantId: Type.Optional(Type.String({ description: 'Grant id from browser_file_grant.' })), path: Type.Optional(Type.String({ description: 'Workspace path already granted in this session.' })) }), ACT,
  async (args) => {
    const grantId = String(args.grantId || '')
    let grant = grantId ? S.state.grants.get(grantId) : null
    if (!grant && args.path) {
      const wanted = containInWorkspace(args.path, { label: 'file path' })
      for (const entry of S.state.grants.values()) if (entry.path === wanted.path) grant = entry
    }
    if (!grant) return fail('no_grant: call browser_file_grant first and pass its grantId; ungranted paths are never uploaded')
    const { conn } = await page()
    const objectId = await S.resolveHandle(conn, String(args.target || ''))
    const { nodeId } = await conn.send('DOM.requestNode', { objectId })
    await conn.send('DOM.setFileInputFiles', { nodeId, files: [grant.path] })
    return text(`attached ${grant.name} (${grant.mime}, ${grant.size} bytes) to ${args.target}`)
  }))

push(tool('browser_dialog', 'Inspect or answer a JavaScript dialog (alert, confirm, prompt) that is blocking the page.',
  Type.Object({ action: Type.Optional(Type.String({ description: 'status, accept or dismiss. Defaults to status.' })), promptText: Type.Optional(Type.String({ description: 'Text for a prompt dialog.' })) }), ACT,
  async (args) => {
    const { conn } = await page()
    const action = String(args.action || 'status')
    const pending = conn.dialogs[conn.dialogs.length - 1]
    if (action === 'status') return text(pending ? JSON.stringify(pending, null, 2) : '(no dialog is open)')
    await conn.send('Page.handleJavaScriptDialog', {
      accept: action === 'accept',
      ...(args.promptText ? { promptText: String(args.promptText) } : {}),
    })
    conn.dialogs.pop()
    return text(`dialog ${action}ed`)
  }))

const MAX_DOWNLOAD_BYTES = 200 * 1024 * 1024

/** Downloads land in the configured directory (default: <workspace>/downloads), never elsewhere. */
function downloadDir() {
  const dir = resolve(process.env.AGH_BROWSER_DOWNLOAD_DIR || join(workspaceRoot(), 'downloads'))
  mkdirSync(dir, { recursive: true })
  return realpathSync(dir)
}

push(tool('browser_download', 'Download a URL into the configured download directory and return path, bytes and sha256 evidence. The destination must stay inside that directory and an existing file is never overwritten.',
  Type.Object({
    url: target('Absolute http(s) URL to download.'),
    savePath: target('Absolute destination path inside the download directory.'),
    headers: Type.Optional(Type.Object({}, { description: 'Optional request headers.' })),
  }), ACT,
  async (args) => {
    const url = String(args.url || '')
    if (!/^https?:/i.test(url)) return fail('browser_download needs an absolute http(s) URL')
    const requested = String(args.savePath || '')
    if (!requested) return fail('savePath is required: pass an absolute path inside the download directory')
    if (!requested.startsWith('/')) return fail('savePath must be absolute')
    const base = downloadDir()
    const target0 = resolve(requested)
    if (target0 !== base && !target0.startsWith(base + sep)) {
      return fail(`outside_download_dir: ${basename(target0)} must live under the download directory (${base})`)
    }
    mkdirSync(dirname(target0), { recursive: true })
    const parent = realpathSync(dirname(target0))
    const target = join(parent, basename(target0))
    if (target !== base && !target.startsWith(base + sep)) return fail('outside_download_dir: the destination resolves outside the download directory')
    if (existsSync(target)) return fail(`exists: ${basename(target)} already exists; an existing file is never overwritten`)
    const headers = args.headers && typeof args.headers === 'object' ? args.headers : {}
    const res = await safeFetch(url, { headers, timeoutMs: 60000 })
    const buffer = Buffer.from(await res.arrayBuffer())
    if (buffer.length > MAX_DOWNLOAD_BYTES) return fail(`too_large: ${Math.round(buffer.length / 1048576)} MiB exceeds the 200 MiB download limit`)
    writeFileSync(target, buffer, { flag: 'wx' })
    const receipt = {
      url: String(res.url || url),
      path: target,
      relativePath: relative(base, target),
      bytes: buffer.length,
      sha256: createHash('sha256').update(buffer).digest('hex'),
      status: res.status,
      contentType: res.headers.get('content-type') || null,
      at: new Date().toISOString(),
    }
    return text(JSON.stringify(receipt, null, 2))
  }))

push(tool('browser_restrict', 'Limit this session to a named list of browser tools, or clear the restriction with an empty list.',
  Type.Object({ actions: Type.Optional(Type.Array(Type.String(), { description: 'Tool names allowed; empty clears the restriction.' })) }), ACT,
  async (args) => {
    const list = Array.isArray(args.actions) ? args.actions.map(String).filter((name) => /^browser_[a-z_]+$/.test(name)) : []
    S.state.restriction = list.length ? list : null
    return text(list.length ? `restricted to: ${list.join(', ')}` : 'restriction cleared')
  }))

push(tool('browser_shortcuts', 'List the keyboard and pointer shortcuts this package maps.',
  Type.Object({}), READ,
  async () => text([
    'browser_key: Enter, Tab, Escape, Backspace, ArrowUp/Down/Left/Right, PageUp/PageDown, or a single character.',
    'browser_input: clear via Ctrl+A then Input.insertText; submit via Enter.',
    'browser_click: left/right/middle button, clickCount 1-3.',
    'browser_pointer: raw mouse move/down/up at viewport coordinates for canvas widgets.',
    'Refs (e1, e2, ...) come from browser_snapshot and remain valid until the element is detached; stale_ref means take a new snapshot.',
  ].join('\n'))))

push(tool('browser_request_takeover', 'Ask a human to take control of the browser session, recording why automation cannot continue.',
  Type.Object({ reason: target('Why automation is blocked (captcha, MFA, payment confirmation).'), timeoutMs: Type.Optional(Type.Number({ description: 'How long the request stays open. Defaults to 120000.' })) }), ACT,
  async (args) => {
    const lease = {
      reason: String(args.reason || 'unspecified'),
      openedAt: Date.now(),
      expiresAt: Date.now() + Math.max(5000, Math.min(900000, Number(args.timeoutMs) || 120000)),
      tab: S.state.targetId,
      url: S.state.conn ? await S.currentUrl(S.state.conn) : null,
    }
    S.state.takeovers.push(lease)
    return text(JSON.stringify({ takeoverRequested: true, ...lease, note: 'Automation should stop until the human reports completion; then call browser_handoff.' }, null, 2))
  }))

push(tool('browser_handoff', 'Close an open takeover request and report the page state where the human left it.',
  Type.Object({ outcome: Type.Optional(Type.String({ description: 'What the human did: done, cancelled or blocked.' })) }), ACT,
  async (args) => {
    const lease = S.state.takeovers.pop()
    if (!lease) return fail('no_takeover: no takeover request is open')
    let snap = null
    try {
      const { conn } = await page()
      snap = await S.snapshot(conn)
    } catch {}
    return text(`takeover closed (${args.outcome || 'done'}) after ${Math.round((Date.now() - lease.openedAt) / 1000)}s\n${snap ? S.renderSnapshot(snap, false) : '(browser no longer attached)'}`)
  }))

export { tools, tool, target, page, afterAction, READ, ACT }
