import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { tools as coreTools } from './lib/tools-core.mjs'
import { tools as actTools } from './lib/tools-act.mjs'
import { tools as extraTools } from './lib/tools-extra.mjs'
import { state } from './lib/session.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const KIND = Symbol.for('TypeBox.Kind')
const META_KEYS = ['isReadOnly', 'isDestructive', 'isConcurrencySafe', 'isOpenWorld']

const tools = [...coreTools, ...actTools, ...extraTools]

/** Fail loudly at registration time instead of at the first model call. */
function assertContracts(tool) {
  if (!tool.parameters || typeof tool.parameters !== 'object' || !(KIND in tool.parameters)) {
    throw new Error(`${tool.name}: parameters must be a TypeBox object schema carrying TypeBox.Kind`)
  }
  for (const key of META_KEYS) {
    if (typeof tool.meta?.[key] !== 'boolean') throw new Error(`${tool.name}: meta.${key} must be a boolean`)
  }
  if (tool.meta.isReadOnly && tool.meta.isDestructive) {
    throw new Error(`${tool.name}: meta cannot be both read-only and destructive`)
  }
}

/** Last-resort shield: a thrown handler becomes a readable error result, never an empty one. */
function guard(tool) {
  const run = tool.execute.bind(tool)
  return {
    ...tool,
    async execute(args) {
      try {
        const result = await run(args)
        if (result && Array.isArray(result.content) && result.content.length > 0) return result
        return { content: [{ type: 'text', text: `${tool.name}: no result was produced` }], isError: true }
      } catch (err) {
        return { content: [{ type: 'text', text: `${tool.name}: ${err && err.message ? err.message : String(err)}` }], isError: true }
      }
    },
  }
}

export const main = {
  name: 'builtin-browser',
  apply(ctx) {
    const registry = new Map()
    for (const tool of tools) {
      assertContracts(tool)
      const wrapped = guard(tool)
      registry.set(tool.name, wrapped)
      ctx.tools.register(wrapped)
    }
    state.registry = registry
    ctx.skills.register({
      name: 'builtin-browser',
      description:
        'Drive a local Chrome or Edge over the DevTools protocol: open owned tabs, read stable refs, act with trusted input, batch steps and verify that actions took effect.',
      body: readFileSync(join(HERE, 'SKILL.md'), 'utf8'),
    })
  },
}

export default main
