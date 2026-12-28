/**
 * Thin DevTools-protocol client for the browser plugin.
 *
 * Everything here talks to a Chrome/Edge DevTools endpoint that the user already
 * started (`--remote-debugging-port=9222` by default). No native module, no
 * bundled browser: Node's global WebSocket and fetch are enough.
 */

const KIND = Symbol.for('TypeBox.Kind')

function schema(kind, extra) {
  return { ...extra, [KIND]: kind }
}

export const Type = {
  Object(properties, options = {}) {
    const required = Object.entries(properties)
      .filter(([, value]) => !value || value.__optional !== true)
      .map(([key]) => key)
    const props = {}
    for (const [key, value] of Object.entries(properties)) {
      if (!value) continue
      const { __optional, ...rest } = value
      props[key] = rest
    }
    return schema('Object', {
      type: 'object',
      properties: props,
      ...(required.length > 0 ? { required } : {}),
      ...options,
    })
  },
  String(options = {}) {
    return schema('String', { type: 'string', ...options })
  },
  Number(options = {}) {
    return schema('Number', { type: 'number', ...options })
  },
  Boolean(options = {}) {
    return schema('Boolean', { type: 'boolean', ...options })
  },
  Array(items, options = {}) {
    return schema('Array', { type: 'array', items, ...options })
  },
  Optional(value) {
    return value ? { ...value, __optional: true } : value
  },
}

export const text = (value) => ({ content: [{ type: 'text', text: String(value) }] })
export const fail = (message) => ({ content: [{ type: 'text', text: String(message) }], isError: true })

export function endpoint(override) {
  const raw = override || process.env.AGH_BROWSER_CDP_URL || process.env.BROWSER_CDP_URL || 'http://127.0.0.1:9222'
  return String(raw).replace(/\/+$/, '')
}

async function httpJson(url, { method = 'GET', timeout = 2500 } = {}) {
  const res = await fetch(url, { method, signal: AbortSignal.timeout(timeout) })
  if (!res.ok) throw new Error(`${method} ${url} answered HTTP ${res.status}`)
  const body = await res.text()
  return body ? JSON.parse(body) : null
}

export async function listTargets(override) {
  const base = endpoint(override)
  let list
  try {
    list = await httpJson(`${base}/json/list`)
  } catch (err) {
    throw new Error(
      `No DevTools endpoint answered at ${base} (${err?.name === 'TimeoutError' ? 'timed out' : err.message}). ` +
        'Start Chrome or Edge with --remote-debugging-port=9222, or point the plugin at a running endpoint.',
    )
  }
  const pages = (Array.isArray(list) ? list : []).filter((t) => t && t.type === 'page' && t.webSocketDebuggerUrl)
  return { base, pages }
}

export async function browserVersion(override) {
  try {
    const info = await httpJson(`${endpoint(override)}/json/version`)
    return info?.Browser || info?.browser || 'unknown'
  } catch {
    return 'unknown'
  }
}

export async function createTab(url, override) {
  const base = endpoint(override)
  const target = await httpJson(`${base}/json/new?${encodeURIComponent(url || 'about:blank')}`, { method: 'PUT' })
  if (!target?.webSocketDebuggerUrl) throw new Error('The DevTools endpoint refused to create a new tab.')
  return target
}

export async function closeTab(id, override) {
  await httpJson(`${endpoint(override)}/json/close/${encodeURIComponent(id)}`)
}

export async function activateTab(id, override) {
  await httpJson(`${endpoint(override)}/json/activate/${encodeURIComponent(id)}`)
}

/** One DevTools socket. Commands are matched by id; events feed the buffers below. */
export class Cdp {
  constructor(target) {
    this.target = target
    this.nextId = 1
    this.pending = new Map()
    this.listeners = new Set()
    this.console = []
    this.network = []
    this.responses = []
    this.dialogs = []
    this.closed = false
    this.ws = new WebSocket(target.webSocketDebuggerUrl)
    this.ready = new Promise((resolve, reject) => {
      this.ws.addEventListener('open', () => resolve(this))
      this.ws.addEventListener('error', () => reject(new Error('DevTools socket failed to open')))
      this.ws.addEventListener('close', () => {
        this.closed = true
        for (const [, entry] of this.pending) entry.reject(new Error('DevTools socket closed'))
        this.pending.clear()
      })
    })
    this.ws.addEventListener('message', (event) => this.#receive(event.data))
  }

  #receive(raw) {
    let message
    try {
      message = JSON.parse(typeof raw === 'string' ? raw : String(raw))
    } catch {
      return
    }
    if (message.id === undefined) {
      this.#event(message.method, message.params || {})
      for (const listener of this.listeners) {
        try {
          listener(message.method, message.params || {})
        } catch {}
      }
      return
    }
    const entry = this.pending.get(message.id)
    if (!entry) return
    this.pending.delete(message.id)
    if (message.error) entry.reject(new Error(`${message.method || 'DevTools'}: ${message.error.message || 'command failed'}`))
    else entry.resolve(message.result)
  }

  #event(method, params) {
    if (method === 'Runtime.consoleAPICalled') {
      const value = (params.args || [])
        .map((arg) => (arg.value !== undefined ? String(arg.value) : arg.description || arg.type || ''))
        .join(' ')
      this.console.push({ type: params.type, text: value.slice(0, 2000), at: Date.now() })
    } else if (method === 'Log.entryAdded') {
      this.console.push({ type: params.entry?.level || 'log', text: String(params.entry?.text || '').slice(0, 2000), at: Date.now() })
    } else if (method === 'Runtime.exceptionThrown') {
      const detail = params.exceptionDetails
      this.console.push({
        type: 'exception',
        text: String(detail?.exception?.description || detail?.text || 'uncaught exception').slice(0, 2000),
        at: Date.now(),
      })
    } else if (method === 'Network.requestWillBeSent') {
      this.network.push({
        id: params.requestId,
        url: params.request?.url,
        method: params.request?.method,
        type: params.type,
        at: Date.now(),
      })
      if (this.network.length > 400) this.network.shift()
    } else if (method === 'Network.responseReceived') {
      this.responses.push({
        id: params.requestId,
        url: params.response?.url,
        status: params.response?.status,
        mime: params.response?.mimeType,
        at: Date.now(),
      })
      if (this.responses.length > 400) this.responses.shift()
    } else if (method === 'Page.javascriptDialogOpening') {
      this.dialogs.push({ type: params.type, message: params.message, at: Date.now() })
    } else if (method === 'Inspector.detached' || method === 'Page.frameDetached') {
      // nothing to do; the tab may be gone and the next command reports it
    }
  }

  send(method, params = {}, timeoutMs = 20000) {
    if (this.closed) return Promise.reject(new Error('DevTools socket is closed; the tab was closed or navigated away'))
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject })
      try {
        this.ws.send(JSON.stringify({ id, method, params }))
      } catch (err) {
        this.pending.delete(id)
        reject(err)
        return
      }
      const timer = setTimeout(() => {
        if (this.pending.delete(id)) reject(new Error(`DevTools command ${method} timed out after ${timeoutMs}ms`))
      }, timeoutMs)
      timer.unref?.()
    })
  }

  async evaluate(expression, { byValue = true, awaitPromise = true } = {}) {
    const result = await this.send('Runtime.evaluate', {
      expression,
      returnByValue: byValue,
      awaitPromise,
      userGesture: true,
    })
    if (result.exceptionDetails) {
      const detail =
        result.exceptionDetails.exception?.description || result.exceptionDetails.text || 'page evaluation failed'
      throw new Error(String(detail).split('\n')[0])
    }
    return byValue ? result.result?.value : result.result
  }

  async prime() {
    for (const [method, params] of [
      ['Page.enable', {}],
      ['Runtime.enable', {}],
      ['Log.enable', {}],
      ['Network.enable', {}],
    ]) {
      try {
        await this.send(method, params, 5000)
      } catch {}
    }
    return this
  }

  close() {
    this.closed = true
    try {
      this.ws.close()
    } catch {}
  }
}
