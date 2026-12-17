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

async function search (q, options, fetchFn, type) {
  const category = options?.category || '1_2' // 1_2 = Anime - English-translated
  const filter = options?.trustedOnly ? 2 : 0 // 0 no filter, 1 no remakes, 2 trusted only
  const url = `${BASE}/?page=rss&q=${encodeURIComponent(q)}&c=${category}&f=${filter}&s=seeders&o=desc`
  const res = await fetchFn(url)
  if (!res.ok) throw new Error(`Nyaa returned HTTP ${res.status}. Try again in a minute.`)
  return parseRSS(await res.text(), type)
}

// Run the search for up to 3 alternative titles and merge by info hash
async function searchTitles (query, options, build, type) {
  const fetchFn = query.fetch || fetch
  const titles = [...new Set((query.titles || []).filter(Boolean))].slice(0, 3)
  if (!titles.length) return []
  const seen = new Map()
  for (const t of titles) {
    let results
    try {
      results = await search(build(t), options, fetchFn, type)
    } catch (e) {
      if (!seen.size && t === titles[titles.length - 1]) throw e
      continue
    }
    for (const r of results) if (!seen.has(r.hash)) seen.set(r.hash, r)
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
