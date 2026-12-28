import { Type, text, fail } from './cdp.mjs'
import * as S from './session.mjs'
import { tool, target, page, READ, ACT } from './tools-act.mjs'
import { safeFetch, htmlToText } from './web.mjs'

const tools = []
const push = (t) => { tools.push(t); return t }

push(tool('browser_console', 'Read console output and uncaught exceptions captured for the attached tab.',
  Type.Object({ clear: Type.Optional(Type.Boolean({ description: 'Clear the buffer after reading.' })), limit: Type.Optional(Type.Number({ description: 'Maximum entries. Defaults to 50.' })) }), READ,
  async (args) => {
    const { conn } = await page()
    const limit = Math.max(1, Math.min(500, Number(args.limit) || 50))
    const entries = conn.console.slice(-limit)
    const body = entries.length ? entries.map((e) => `[${e.type}] ${e.text}`).join('\n') : '(no console output captured)'
    if (args.clear === true) conn.console.length = 0
    return text(body)
  }))

push(tool('browser_network', 'List network requests and responses captured for the attached tab.',
  Type.Object({ clear: Type.Optional(Type.Boolean({ description: 'Clear both buffers after reading.' })), filter: Type.Optional(Type.String({ description: 'Substring or regular expression matched against URLs.' })), limit: Type.Optional(Type.Number({ description: 'Maximum entries. Defaults to 50.' })) }), READ,
  async (args) => {
    const { conn } = await page()
    const limit = Math.max(1, Math.min(500, Number(args.limit) || 50))
    let entries = conn.responses.map((r) => ({ url: r.url, status: r.status, mime: r.mime }))
    if (args.filter) {
      let test
      try {
        const re = new RegExp(String(args.filter), 'i')
        test = (url) => re.test(String(url))
      } catch {
        test = (url) => String(url).includes(String(args.filter))
      }
      entries = entries.filter((entry) => test(entry.url))
    }
    if (args.clear === true) {
      conn.console.length = 0
      conn.network.length = 0
      conn.responses.length = 0
    }
    if (entries.length === 0) return text('(no matching network responses captured)')
    return text(entries.slice(-limit).map((e) => `${e.status ?? '?'} ${e.mime || ''} ${e.url}`).join('\n'))
  }))

push(tool('browser_network_request', 'Issue a request from the page context (same origin, cookies included) and report status, headers and a body excerpt.',
  Type.Object({
    url: target('Absolute or same-origin URL.'),
    method: Type.Optional(Type.String({ description: 'HTTP method. Defaults to GET.' })),
    body: Type.Optional(Type.String({ description: 'Request body.' })),
    headers: Type.Optional(Type.Object({}, { description: 'Request headers as a flat object.' })),
    maxChars: Type.Optional(Type.Number({ description: 'Body excerpt length. Defaults to 4000.' })),
  }), ACT,
  async (args) => {
    const { conn } = await page()
    const result = await conn.evaluate(`(async () => {
      const response = await fetch(${JSON.stringify(String(args.url || ''))}, {
        method: ${JSON.stringify(String(args.method || 'GET'))},
        headers: ${JSON.stringify(args.headers || {})},
        body: ${args.body ? JSON.stringify(String(args.body)) : 'undefined'},
        credentials: 'include',
      })
      const body = await response.text()
      return { status: response.status, url: response.url, contentType: response.headers.get('content-type'), body: body.slice(0, ${Math.max(200, Math.min(40000, Number(args.maxChars) || 4000))}) }
    })()`)
    if (!result) return fail('network_request returned no result')
    return text(JSON.stringify(result, null, 2))
  }))

push(tool('browser_wait_for_response', 'Wait until a network response whose URL matches appears, then report it.',
  Type.Object({ pattern: target('Substring or regular expression for the URL.'), timeoutMs: Type.Optional(Type.Number({ description: 'Maximum wait. Defaults to 10000.' })) }), READ,
  async (args) => {
    const { conn } = await page()
    const deadline = Date.now() + Math.max(500, Math.min(60000, Number(args.timeoutMs) || 10000))
    let re
    try {
      re = new RegExp(String(args.pattern || ''), 'i')
    } catch {
      re = new RegExp(String(args.pattern || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i')
    }
    while (Date.now() < deadline) {
      const hit = conn.responses.slice().reverse().find((r) => re.test(String(r.url)))
      if (hit) return text(JSON.stringify({ matched: true, ...hit }, null, 2))
      await new Promise((resolve) => setTimeout(resolve, 200))
    }
    return text(JSON.stringify({ matched: false, reason: `no response matched ${args.pattern} within the timeout` }, null, 2))
  }))

push(tool('browser_web_fetch', 'Fetch a public http(s) URL outside the browser with a private-network/control-host guard and return readable text.',
  Type.Object({
    url: target('Absolute http(s) URL.'),
    maxChars: Type.Optional(Type.Number({ description: 'Maximum characters. Defaults to 6000.' })),
  }), READ,
  async (args) => {
    const url = String(args.url || '')
    const max = Math.max(200, Math.min(60000, Number(args.maxChars) || 6000))
    const res = await safeFetch(url, {})
    const contentType = res.headers.get('content-type') || ''
    const raw = await res.text()
    const body = /html|xml/i.test(contentType) || /^\s*</.test(raw) ? htmlToText(raw) : raw.trim()
    const head = `HTTP ${res.status} ${res.url || url}`
    if (!res.ok) return fail(`${head}\n\n${body.slice(0, max)}`)
    return text(`${head}\n\n${body.slice(0, max) || '(empty response body)'}`)
  }))

push(tool('browser_web_fetch_batch', 'Fetch several public URLs in one call, with the same private-network guard per URL.',
  Type.Object({ urls: Type.Array(Type.String(), { description: 'Absolute http(s) URLs.' }), maxChars: Type.Optional(Type.Number({ description: 'Per-URL character budget. Defaults to 2000.' })) }), READ,
  async (args) => {
    const urls = Array.isArray(args.urls) ? args.urls.map(String).slice(0, 10) : []
    if (urls.length === 0) return fail('browser_web_fetch_batch needs at least one URL')
    const max = Math.max(200, Math.min(20000, Number(args.maxChars) || 2000))
    const parts = []
    for (const url of urls) {
      try {
        const res = await safeFetch(url, { timeoutMs: 15000 })
        const raw = await res.text()
        const body = /html|xml/i.test(res.headers.get('content-type') || '') ? htmlToText(raw) : raw
        parts.push(`## ${url}\nHTTP ${res.status}\n${body.slice(0, max)}`)
      } catch (err) {
        parts.push(`## ${url}\nfailed: ${err.message}`)
      }
    }
    return text(parts.join('\n\n').slice(0, 50000))
  }))

push(tool('browser_fetch_json', 'Run a JSON request from the page context (same-origin cookies included) and return the parsed document or a readable error. Mutating methods need allowMutation.',
  Type.Object({
    url: target('Absolute or same-origin URL.'),
    method: Type.Optional(Type.String({ description: 'HTTP method. Defaults to GET.' })),
    body: Type.Optional(Type.String({ description: 'Request body; strings are sent as text.' })),
    headers: Type.Optional(Type.Object({}, { description: 'Request headers.' })),
    allowMutation: Type.Optional(Type.Boolean({ description: 'Required for POST, PUT, PATCH or DELETE.' })),
  }), ACT,
  async (args) => {
    const method = String(args.method || 'GET').toUpperCase()
    const mutating = !['GET', 'HEAD', 'OPTIONS'].includes(method)
    if (mutating && args.allowMutation !== true) {
      return fail(`mutation_requires_opt_in: ${method} changes server state; pass allowMutation: true to confirm`)
    }
    const { conn } = await page()
    const result = await conn.evaluate(`(async () => {
      const response = await fetch(${JSON.stringify(String(args.url || ''))}, {
        method: ${JSON.stringify(method)},
        headers: ${JSON.stringify(args.headers && typeof args.headers === 'object' ? args.headers : {})},
        body: ${args.body ? JSON.stringify(String(args.body)) : 'undefined'},
        credentials: 'include',
      })
      const raw = await response.text()
      return { status: response.status, ok: response.ok, url: response.url, contentType: response.headers.get('content-type'), body: raw.slice(0, 50000) }
    })()`, { awaitPromise: true })
    if (!result) return fail('fetch_json returned no result')
    if (!result.ok) return fail(`HTTP ${result.status} from ${result.url}\n\n${String(result.body).slice(0, 2000)}`)
    try {
      return text(JSON.stringify(JSON.parse(result.body)))
    } catch {
      return fail(`expected JSON from ${result.url} but received ${String(result.body).slice(0, 300)}`)
    }
  }))

push(tool('browser_execute', 'Evaluate a JavaScript expression in the page and return its JSON result.',
  Type.Object({ expression: target('Expression evaluated in the page; must be JSON-serialisable.'), awaitPromise: Type.Optional(Type.Boolean({ description: 'Await the result if it is a promise. Defaults to true.' })) }), ACT,
  async (args) => {
    const { conn } = await page()
    const value = await conn.evaluate(String(args.expression || 'null'), { awaitPromise: args.awaitPromise !== false })
    return text(JSON.stringify({ result: value === undefined ? null : value }, null, 2).slice(0, 50000))
  }))

push(tool('browser_code', 'Run an async JavaScript body in the page with helpers: ref(target), snap(), text(), wait(ms). Return a JSON value.',
  Type.Object({ code: target('Async function body using the provided helpers.'), timeoutMs: Type.Optional(Type.Number({ description: 'Evaluation timeout. Defaults to 15000.' })) }), ACT,
  async (args) => {
    const { conn } = await page()
    const body = String(args.code || '')
    if (!body.trim()) return fail('browser_code needs a code body')
    const result = await conn.evaluate(`(async () => {
      const ref = (target) => {
        const clean = String(target || '')
        if (/^e\\d+$/.test(clean)) {
          const el = window.__aghRefs && window.__aghRefs.get(clean)
          if (!el) throw new Error('stale_ref: ' + clean)
          if (!el.isConnected) throw new Error('stale_ref: ' + clean + ' is detached')
          return el
        }
        const el = document.querySelector(clean)
        if (!el) throw new Error('not_found: ' + clean)
        return el
      }
      const wait = (ms) => new Promise((resolve) => setTimeout(resolve, Math.max(0, Math.min(60000, ms))))
      const snap = () => ({ title: document.title, url: location.href })
      const text = () => (document.body ? document.body.innerText : '').slice(0, 20000)
      const value = await (async () => { ${body} })()
      return value === undefined ? null : value
    })()`, { awaitPromise: true })
    return text(JSON.stringify({ result: result ?? null }, null, 2).slice(0, 50000))
  }))

push(tool('browser_do', 'Run an ordered list of browser tool steps in one call, stopping at the first failure.',
  Type.Object({
    steps: Type.Array(Type.Object({
      tool: target('Browser tool name, for example browser_click.'),
      args: Type.Optional(Type.Object({}, { description: 'Arguments for that tool.' })),
    }), { description: 'Steps to run in order.' }),
  }), ACT,
  async (args) => {
    const steps = Array.isArray(args.steps) ? args.steps : []
    if (steps.length === 0) return fail('browser_do needs at least one step')
    const registry = S.state.registry
    const results = []
    for (const step of steps) {
      const name = String(step?.tool || '')
      const found = registry?.get(name)
      if (!found) return fail(`unknown_step: ${name} is not a tool of this package`)
      const out = await found.execute(step?.args || {})
      const line = out?.content?.[0]?.text ?? ''
      results.push(`### ${name}\n${out?.isError ? 'ERROR: ' : ''}${line}`)
      if (out?.isError) return fail(`step ${name} failed\n\n${results.join('\n')}`)
    }
    return text(results.join('\n\n').slice(0, 50000))
  }))

push(tool('browser_reference_capture', 'Pin a page element or selected text as a named reference for later steps.',
  Type.Object({ target: Type.Optional(Type.String({ description: 'Ref or selector to capture.' })), label: Type.Optional(Type.String({ description: 'Human label for this reference.' })) }), ACT,
  async (args) => {
    const { conn } = await page()
    let entry
    if (args.target) {
      const objectId = await S.resolveHandle(conn, String(args.target))
      const result = await conn.send('Runtime.callFunctionOn', {
        objectId,
        functionDeclaration: 'function () { const r = this.getBoundingClientRect(); return { tag: this.tagName.toLowerCase(), text: (this.innerText || this.value || "").trim().slice(0, 300), url: location.href, top: Math.round(r.top + window.scrollY) } }',
        returnByValue: true,
      })
      entry = { ...result?.result?.value, selector: String(args.target) }
    } else {
      entry = await conn.evaluate('({ text: String(window.getSelection ? String(window.getSelection()) : "").slice(0, 500), url: location.href })')
    }
    const id = 'r' + (S.state.references.size + 1)
    S.state.references.set(id, { ...entry, label: args.label ? String(args.label) : null, at: Date.now() })
    return text(JSON.stringify({ referenceId: id, ...entry }, null, 2))
  }))

push(tool('browser_reference_list', 'List references captured in this session.',
  Type.Object({}), READ,
  async () => {
    if (S.state.references.size === 0) return text('(no references captured)')
    return text([...S.state.references.entries()].map(([id, ref]) => `${id}: ${ref.label || ref.text || ref.url || '(unnamed)'} <- ${ref.url}`).join('\n'))
  }))

push(tool('browser_reference_reveal', 'Scroll to a captured reference and outline it in the page.',
  Type.Object({ id: target('Reference id from browser_reference_capture.') }), ACT,
  async (args) => {
    const id = String(args.id || '')
    const ref = S.state.references.get(id)
    if (!ref) return fail(`unknown_reference: ${id}`)
    const { conn } = await page()
    const result = await conn.evaluate(`(() => {
      const minutes = ${JSON.stringify(ref.text || '')}
      const nodes = Array.from(document.querySelectorAll('body *'))
      const hit = nodes.find((el) => (el.innerText || '').trim().slice(0, 300) === minutes)
      if (!hit) return { revealed: false }
      hit.scrollIntoView({ block: 'center' })
      hit.style.outline = '3px solid #e11d48'
      setTimeout(() => { hit.style.outline = '' }, 2500)
      return { revealed: true, text: (hit.innerText || '').slice(0, 200), url: location.href }
    })()`)
    return text(JSON.stringify({ id, ...result }, null, 2))
  }))

const TASK_PROBE = (id) => `(() => {
  const W = window
  const t = W.__aghTasks && W.__aghTasks[${JSON.stringify(id)}]
  if (!t) return null
  return {
    id: t.id,
    title: t.title,
    status: t.status,
    startedAt: t.startedAt,
    finishedAt: t.finishedAt || null,
    result: t.result === undefined ? null : t.result,
    error: t.error || null,
    question: t.control && t.control.question ? t.control.question : null,
    paused: !!(t.control && t.control.pause),
    log: (t.log || []).slice(-40),
  }
})()`

const record = (id, fields) => {
  const existing = S.state.tasks.get(id) || { id, log: [] }
  S.state.tasks.set(id, { ...existing, ...fields })
}

push(tool('browser_task_start', 'Start a background browser task: the code body runs in this tab as a persistent async worker that can be paused, steered, queried and stopped across later tool calls.',
  Type.Object({
    title: target('Short task title.'),
    code: Type.Optional(Type.String({ description: 'Async function body. Helpers: await step(label), await ask(question), note(message). Runs in the page until it returns or fails.' })),
    steps: Type.Optional(Type.Array(Type.String(), { description: 'Optional step labels logged before your code runs.' })),
  }), ACT,
  async (args) => {
    const id = 'task-' + (++S.state.taskSeq)
    const title = String(args.title || 'untitled')
    const body = String(args.code || 'null')
    const labels = (Array.isArray(args.steps) ? args.steps : []).map(String)
    const { conn } = await page()
    const started = await conn.evaluate(`(() => {
      const W = window
      W.__aghTasks = W.__aghTasks || {}
      const id = ${JSON.stringify(id)}
      const control = { pause: false, stop: false, answer: null, question: null, notes: [] }
      const log = []
      const task = W.__aghTasks[id] = { id, title: ${JSON.stringify(title)}, status: 'running', log, control, startedAt: Date.now() }
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
      const step = async (label) => {
        if (label != null) log.push('step: ' + String(label).slice(0, 300))
        while (control.pause && !control.stop) await sleep(100)
        if (control.stop) throw new Error('task_stopped')
      }
      const ask = async (question) => {
        control.question = String(question == null ? '' : question).slice(0, 500)
        control.answer = null
        control.pause = true
        log.push('question: ' + control.question)
        while (control.pause && !control.stop) await sleep(100)
        if (control.stop) throw new Error('task_stopped')
        const answer = control.answer
        control.question = null
        log.push('answer: ' + String(answer == null ? '' : answer).slice(0, 500))
        return answer
      }
      const note = (message) => log.push('note: ' + String(message == null ? '' : message).slice(0, 500))
      void (async () => {
        try {
          for (const label of ${JSON.stringify(labels)}) await step(label)
          const result = await (async () => { ${body} })()
          task.result = result === undefined ? null : result
          task.status = 'done'
        } catch (err) {
          task.error = String(err && err.message ? err.message : err)
          task.status = control.stop ? 'stopped' : 'failed'
        } finally {
          task.finishedAt = Date.now()
          log.push('finished: ' + task.status)
        }
      })()
      return { id, status: task.status, startedAt: task.startedAt }
    })()`)
    record(id, { title, status: 'running', startedAt: started?.startedAt || Date.now(), steps: labels })
    return text(JSON.stringify({ id, title, status: 'running', steps: labels.length, note: 'Poll with browser_task_status; control with browser_task_steer or browser_task_stop.' }, null, 2))
  }))

push(tool('browser_task_status', 'Report a live background task, or all tasks when no id is given.',
  Type.Object({ id: Type.Optional(Type.String({ description: 'Task id from browser_task_start.' })) }), READ,
  async (args) => {
    if (args.id) {
      const id = String(args.id)
      const known = S.state.tasks.get(id)
      if (!known) return fail(`unknown_task: ${id}`)
      let live = null
      try {
        const { conn } = await page()
        live = await conn.evaluate(TASK_PROBE(id))
      } catch {}
      if (!live) return text(JSON.stringify({ ...known, status: known.status === 'running' ? 'lost' : known.status, note: 'the worker is no longer in the page (navigation or closed tab)' }, null, 2))
      record(id, { status: live.status, finishedAt: live.finishedAt, result: live.result, error: live.error })
      return text(JSON.stringify(live, null, 2))
    }
    if (S.state.tasks.size === 0) return text('(no tasks started)')
    return text([...S.state.tasks.values()].map((t) => `${t.id} [${t.status}] ${t.title}`).join('\n'))
  }))

push(tool('browser_task_steer', 'Steer a running task: append a note, answer its pending question, or pause and resume it.',
  Type.Object({
    id: target('Task id.'),
    note: Type.Optional(Type.String({ description: 'Note to append to the task log.' })),
    answer: Type.Optional(Type.String({ description: 'Answer for a pending browser_task_question, which resumes the worker.' })),
    pause: Type.Optional(Type.Boolean({ description: 'Pause (true) or resume (false) at the next checkpoint.' })),
  }), ACT,
  async (args) => {
    const id = String(args.id || '')
    if (!S.state.tasks.has(id)) return fail(`unknown_task: ${id}`)
    const { conn } = await page()
    const updated = await conn.evaluate(`(() => {
      const t = window.__aghTasks && window.__aghTasks[${JSON.stringify(id)}]
      if (!t) return null
      const c = t.control
      const noteArg = ${JSON.stringify(args.note == null ? null : String(args.note))}
      const answerArg = ${JSON.stringify(args.answer == null ? null : String(args.answer))}
      const pauseArg = ${JSON.stringify(args.pause === true ? true : args.pause === false ? false : null)}
      if (noteArg !== null) c.notes.push(noteArg)
      if (answerArg !== null) { c.answer = answerArg; c.pause = false }
      if (pauseArg === true) c.pause = true
      if (pauseArg === false) c.pause = false
      return { id: t.id, status: t.status, paused: c.pause, question: c.question, notes: c.notes.slice(-10) }
    })()`)
    if (!updated) return fail(`task_lost: ${id} is no longer running in this tab`)
    record(id, { notes: updated.notes })
    return text(JSON.stringify(updated, null, 2))
  }))

push(tool('browser_task_question', 'Read the question a running task is waiting on, or ask one and pause it until browser_task_steer answers.',
  Type.Object({ id: target('Task id.'), question: Type.Optional(Type.String({ description: 'Question to put to the task; omit to read the pending question.' })) }), ACT,
  async (args) => {
    const id = String(args.id || '')
    if (!S.state.tasks.has(id)) return fail(`unknown_task: ${id}`)
    const { conn } = await page()
    const result = await conn.evaluate(`(() => {
      const t = window.__aghTasks && window.__aghTasks[${JSON.stringify(id)}]
      if (!t) return null
      if (${JSON.stringify(args.question == null ? null : String(args.question))} !== null) {
        t.control.question = String(${JSON.stringify(String(args.question == null ? '' : args.question))}).slice(0, 500)
        t.control.answer = null
        t.control.pause = true
        t.log.push('question: ' + t.control.question)
      }
      return { id: t.id, status: t.status, question: t.control.question, paused: t.control.pause }
    })()`)
    if (!result) return fail(`task_lost: ${id} is no longer running in this tab`)
    return text(JSON.stringify(result, null, 2))
  }))

push(tool('browser_task_stop', 'Stop a running task at its next checkpoint and report the final state.',
  Type.Object({ id: target('Task id.'), outcome: Type.Optional(Type.String({ description: 'done, stopped or blocked. Defaults to stopped.' })) }), ACT,
  async (args) => {
    const id = String(args.id || '')
    const known = S.state.tasks.get(id)
    if (!known) return fail(`unknown_task: ${id}`)
    const outcome = String(args.outcome || 'stopped')
    let live = null
    try {
      const { conn } = await page()
      await conn.evaluate(`(() => {
        const t = window.__aghTasks && window.__aghTasks[${JSON.stringify(id)}]
        if (!t) return false
        if (t.status === 'running') { t.control.stop = true; t.control.pause = false }
        return true
      })()`)
      await new Promise((resolve) => setTimeout(resolve, 250))
      live = await conn.evaluate(TASK_PROBE(id))
    } catch {}
    const status = outcome === 'done' ? 'done' : outcome
    record(id, { status: live ? live.status : status })
    return text(JSON.stringify(live ? { ...live, status: live.status === 'stopped' ? status : live.status } : { ...known, status }, null, 2))
  }))

export { tools }
