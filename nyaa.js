// Nyaa.si extension for Hayase — searches the Nyaa RSS feed for anime releases.
// Plain ES module, no imports, so no bundling is needed.

const BASE = 'https://nyaa.si'
const UNITS = { B: 1, KiB: 1024, MiB: 1024 ** 2, GiB: 1024 ** 3, TiB: 1024 ** 4 }

const decode = s => s
  .replace(/<!\[CDATA\[|\]\]>/g, '')
  .replace(/&lt;/g, '<').replace(/&gt;/g, '>')
  .replace(/&quot;/g, '"').replace(/&#0?39;/g, "'").replace(/&amp;/g, '&')
  .trim()

const tag = (xml, name) => {
  const m = xml.match(new RegExp(`<${name}>([\\s\\S]*?)</${name}>`))
  return m ? decode(m[1]) : ''
}

const toBytes = str => {
  const m = /([\d.]+)\s*(B|KiB|MiB|GiB|TiB)/i.exec(str || '')
  if (!m) return 0
  const unit = Object.keys(UNITS).find(u => u.toLowerCase() === m[2].toLowerCase())
  return Math.round(parseFloat(m[1]) * UNITS[unit])
}

// Parse the RSS text into Hayase TorrentResult objects (no DOMParser in a worker, so regex)
export function parseRSS (xml, type) {
  const items = xml.match(/<item>[\s\S]*?<\/item>/g) || []
  return items.map(item => {
    const hash = tag(item, 'nyaa:infoHash').toLowerCase()
    return {
      title: tag(item, 'title'),
      link: hash,
      hash,
      seeders: Number(tag(item, 'nyaa:seeders')) || 0,
      leechers: Number(tag(item, 'nyaa:leechers')) || 0,
      downloads: Number(tag(item, 'nyaa:downloads')) || 0,
      size: toBytes(tag(item, 'nyaa:size')),
      date: new Date(tag(item, 'pubDate')),
      accuracy: 'medium',
      ...(type ? { type } : {})
    }
  }).filter(r => r.hash)
}

const pad = n => String(n).padStart(2, '0')

// --- Rate limiting. Hayase kills an extension call after 10s, so everything here
// must finish (or fail with a clear message) in about 8s.
const GAP = 1000
const BUDGET = 8000
let lastRun = 0
let chain = Promise.resolve()
const cache = new Map()
const sleep = ms => new Promise(r => setTimeout(r, ms))
const timeout = (p, ms) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error('Nyaa did not answer in time. Check your connection or try again.')), ms))])

const queued = fn => {
  const run = chain.then(async () => {
    const wait = lastRun + GAP - Date.now()
    if (wait > 0) await sleep(wait)
    try { return await fn() } finally { lastRun = Date.now() }
  })
  chain = run.catch(() => {})
  return run
}

async function getRSS (url, fetchFn, deadline) {
  const hit = cache.get(url)
  if (hit && Date.now() - hit.t < 60000) return hit.text
  for (let attempt = 0; attempt < 2; attempt++) {
    const left = deadline - Date.now()
    if (left < 1500) break
    const res = await timeout(queued(() => fetchFn(url)), left)
    if (res.status === 429) {
      if (deadline - Date.now() > 3500) { await sleep(2000); continue }
      break
    }
    if (!res.ok) throw new Error(`Nyaa returned HTTP ${res.status}. Try again in a minute.`)
    const text = await timeout(res.text(), Math.max(1000, deadline - Date.now()))
    cache.set(url, { t: Date.now(), text })
    return text
  }
  throw new Error('Nyaa is rate-limiting you (HTTP 429). Wait 1-2 minutes without searching, then try again.')
}

async function search (q, options, fetchFn, type, deadline) {
  const category = options?.category || '1_2' // 1_2 = Anime - English-translated
  const filter = options?.trustedOnly ? 2 : 0 // 0 no filter, 1 no remakes, 2 trusted only
  const url = `${BASE}/?page=rss&q=${encodeURIComponent(q)}&c=${category}&f=${filter}&s=seeders&o=desc`
  return parseRSS(await getRSS(url, fetchFn, deadline), type)
}

// Search the main title first; try the alternative title only if results are thin and time remains
async function searchTitles (query, options, build, type) {
  const fetchFn = query.fetch || fetch
  const deadline = Date.now() + BUDGET
  const titles = [...new Set((query.titles || []).filter(Boolean))].slice(0, 2)
  if (!titles.length) return []
  const seen = new Map()
  for (const t of titles) {
    if (seen.size && deadline - Date.now() < 4000) break
    try {
      for (const r of await search(build(t), options, fetchFn, type, deadline)) if (!seen.has(r.hash)) seen.set(r.hash, r)
    } catch (e) {
      if (!seen.size && t === titles[titles.length - 1]) throw e
    }
    if (seen.size >= 5) break
  }
  return [...seen.values()]
}

const clean = t => t.replace(/[^\p{L}\p{N}\s'-]/gu, ' ').replace(/\s+/g, ' ').trim()
const withRes = (q, res) => (res ? `${q} ${res}` : q)
const withExcl = (q, ex) => (ex?.length ? `${q} ${ex.map(e => `-${e}`).join(' ')}` : q)

export default new class Nyaa {
  async single (query, options) {
    const ep = query.episode
    return searchTitles(query, options, t => {
      const base = ep != null ? `${clean(t)} ${pad(ep)}` : clean(t)
      return withExcl(withRes(base, query.resolution), query.exclusions)
    })
  }

  async batch (query, options) {
    return searchTitles(query, options, t => {
      const count = query.episodeCount
      const alts = ['batch', 'complete', 'BD', ...(count ? [`"01-${pad(count)}"`] : [])].join('|')
      return withExcl(withRes(`${clean(t)} (${alts})`, query.resolution), query.exclusions)
    }, 'batch')
  }

  async movie (query, options) {
    return searchTitles(query, options, t =>
      withExcl(withRes(clean(t), query.resolution), query.exclusions))
  }

  async test () {
    try {
      const res = await fetch(`${BASE}/?page=rss`)
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      return true
    } catch (e) {
      throw new Error(`Cannot reach nyaa.si (${e.message}). Check your connection, or enable DNS over HTTPS in Hayase settings.`)
    }
  }
}()
