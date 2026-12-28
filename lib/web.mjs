import { lookup } from 'node:dns/promises'

const CONTROL_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '0.0.0.0'])

/** Private-network fetches are a host decision, never a model argument. */
export function privateNetworkAllowed() {
  const flag = String(process.env.AGH_BROWSER_ALLOW_PRIVATE_NETWORK || '').toLowerCase()
  return flag === '1' || flag === 'true' || flag === 'yes'
}

function ipv4Private(ip) {
  const parts = ip.split('.').map(Number)
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false
  const [a, b] = parts
  return (
    a === 10 ||
    a === 127 ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    a === 0 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 192 && b === 0) ||
    (a === 198 && (b === 18 || b === 19))
  )
}

/** Expand any IPv6 form, including ::ffff:127.0.0.1 and the NAT64 64:ff9b::/96 prefix. */
function ipv6Groups(ip) {
  let text = String(ip || '').toLowerCase()
  if (!text.includes(':')) return null
  const zoneIndex = text.indexOf('%')
  if (zoneIndex !== -1) text = text.slice(0, zoneIndex)
  let tail = []
  const lastColon = text.lastIndexOf(':')
  const tailText = text.slice(lastColon + 1)
  if (tailText.includes('.')) {
    const octets = tailText.split('.').map(Number)
    if (octets.length !== 4 || octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null
    tail = [((octets[0] << 8) | octets[1]).toString(16), ((octets[2] << 8) | octets[3]).toString(16)]
    text = text.slice(0, lastColon + 1) + '0:0'
  }
  const [head, rest] = text.includes('::') ? text.split('::') : [text, null]
  const headGroups = head ? head.split(':').filter((part) => part !== '') : []
  const restGroups = rest ? rest.split(':').filter((part) => part !== '') : []
  let groups
  if (rest === null) {
    groups = headGroups.slice()
  } else {
    const fill = new Array(Math.max(0, 8 - headGroups.length - restGroups.length)).fill('0')
    groups = [...headGroups, ...fill, ...restGroups]
  }
  if (tail.length) groups = groups.slice(0, Math.max(0, groups.length - 2)).concat(tail)
  if (groups.length !== 8) return null
  const values = groups.map((part) => parseInt(part, 16))
  return values.some((n) => Number.isNaN(n)) ? null : values
}

function ipv6Private(ip) {
  const g = ipv6Groups(ip)
  if (!g) return String(ip).toLowerCase() === '::1'
  const allZeroPrefix = g.slice(0, 7).every((n) => n === 0)
  if (allZeroPrefix && (g[7] === 0 || g[7] === 1)) return true // :: and ::1
  if ((g[0] & 0xfe00) === 0xfc00) return true // fc00::/7 unique local
  if ((g[0] & 0xffc0) === 0xfe80) return true // fe80::/10 link local
  if ((g[0] & 0xff00) === 0xff00) return true // multicast
  if (g[0] === 0x2001 && g[1] === 0x0db8) return true // documentation range
  const mapped = g.slice(0, 5).every((n) => n === 0) && g[5] === 0xffff
  if (mapped) return ipv4Private([g[6] >> 8, g[6] & 0xff, g[7] >> 8, g[7] & 0xff].join('.'))
  const nat64 = g[0] === 0x64 && g[1] === 0xff9b && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0
  if (nat64) return ipv4Private([g[6] >> 8, g[6] & 0xff, g[7] >> 8, g[7] & 0xff].join('.'))
  return false
}

export function hostIsPrivate(host) {
  const name = String(host || '').toLowerCase().replace(/^\[|\]$/g, '')
  if (CONTROL_HOSTS.has(name)) return true
  if (/^\d+\.\d+\.\d+\.\d+$/.test(name)) return ipv4Private(name)
  if (name.includes(':')) return ipv6Private(name)
  return (
    name === '' ||
    name.endsWith('.local') ||
    name.endsWith('.internal') ||
    name.endsWith('.localhost') ||
    name === 'metadata.google.internal'
  )
}

async function assertPublic(url, allowPrivate) {
  const parsed = new URL(url)
  if (!/^https?:$/.test(parsed.protocol)) throw new Error(`refused ${parsed.protocol} URL; only http and https are fetched`)
  const host = parsed.hostname.replace(/^\[|\]$/g, '')
  if (allowPrivate) {
    // Even with the host opt-in, the plugin's own control origins stay blocked.
    if (CONTROL_HOSTS.has(host.toLowerCase())) {
      throw new Error(`refused_control_host: ${host} is a browser control origin and is never fetched`)
    }
    return
  }
  if (hostIsPrivate(host)) {
    throw new Error(
      `refused_private_network: ${host} is loopback, private, link-local or a control host. ` +
        'Private targets require the host opt-in AGH_BROWSER_ALLOW_PRIVATE_NETWORK=1.',
    )
  }
  let addresses = []
  try {
    addresses = (await lookup(host, { all: true })).map((entry) => entry.address)
  } catch (err) {
    throw new Error(`dns_failed: ${host} did not resolve (${err.code || err.message})`)
  }
  for (const address of addresses) {
    if (hostIsPrivate(address)) {
      throw new Error(`refused_private_network: ${host} resolves to ${address}, which is not a public address`)
    }
  }
}

export async function safeFetch(url, { method = 'GET', headers = {}, body = undefined, maxRedirects = 5, timeoutMs = 20000 } = {}) {
  const allowPrivate = privateNetworkAllowed()
  let current = String(url)
  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    await assertPublic(current, allowPrivate)
    const res = await fetch(current, {
      method,
      headers,
      body,
      redirect: 'manual',
      signal: AbortSignal.timeout(Math.max(1000, Math.min(60000, timeoutMs))),
    })
    if ([301, 302, 303, 307, 308].includes(res.status)) {
      const location = res.headers.get('location')
      if (!location) return res
      current = new URL(location, current).toString()
      if (res.status === 303) method = 'GET'
      continue
    }
    return res
  }
  throw new Error(`too_many_redirects: more than ${maxRedirects} hops from ${url}`)
}

export function htmlToText(html) {
  return String(html)
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|tr|h[1-6]|section|article|header|footer)>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}
