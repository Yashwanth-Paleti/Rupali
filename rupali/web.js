// Lightweight web search, page reading, and link surfing for Rupali.
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36';
const ORDINALS = { first: 0, '1st': 0, one: 0, second: 1, '2nd': 1, two: 1, third: 2, '3rd': 2, three: 2, fourth: 3, '4th': 3, four: 3, fifth: 4, '5th': 4, five: 4 };

let lastPage = { url: '', title: '', description: '', text: '', links: [] };
let pendingSearch = null;

export function getLastPage() {
  return lastPage;
}
export async function waitPendingSearch() {
  if (pendingSearch) await pendingSearch.catch(() => null);
}

export function decodeHtml(str) {
  return String(str || '')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&nbsp;/gi, ' ')
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)));
}

function stripTags(html) {
  return decodeHtml(String(html || '').replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
}

function decodeBingUrl(rawHref) {
  const href = decodeHtml(rawHref);
  try {
    const u = new URL(href);
    const enc = u.searchParams.get('u');
    if (enc && enc.startsWith('a1')) {
      const b64 = enc.slice(2).replace(/-/g, '+').replace(/_/g, '/');
      const decoded = Buffer.from(b64, 'base64').toString('utf8');
      if (/^https?:\/\//i.test(decoded)) return decoded;
    }
  } catch {}
  return href;
}

async function searchWikipedia(query) {
  const r = await fetch(`https://en.wikipedia.org/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(query)}&srlimit=5&format=json`, {
    headers: { 'User-Agent': 'RupaliAssistant/1.0 (https://github.com/Yashwanth-Paleti/Rupali)' },
    signal: AbortSignal.timeout(3000),
  });
  const data = await r.json();
  return (data?.query?.search || []).map((item) => ({
    text: `${item.title} - Wikipedia`,
    url: `https://en.wikipedia.org/wiki/${encodeURIComponent(item.title.replace(/ /g, '_'))}`,
    snippet: stripTags(item.snippet || '').slice(0, 220),
  }));
}

export function searchWeb(query) {
  const run = (async () => {
    const qWords = String(query || '').toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length >= 2);
    let results = [];
    try {
      const r = await fetch(`https://www.bing.com/search?q=${encodeURIComponent(query)}&setlang=en`, {
        headers: { 'User-Agent': UA, 'Accept-Language': 'en-IN,en;q=0.9' },
        signal: AbortSignal.timeout(3000),
      });
      const html = await r.text();
      const blocks = [...html.matchAll(/<li class="b_algo"[\s\S]*?<\/li>/g)].slice(0, 8);
      for (const b of blocks) {
        const a = b[0].match(/<h2[^>]*>[\s\S]*?<a[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/);
        if (!a) continue;
        const p = b[0].match(/<p[^>]*>([\s\S]*?)<\/p>/) || b[0].match(/<div class="b_caption"[^>]*>([\s\S]*?)<\/div>/);
        const title = stripTags(a[2]);
        const url = decodeBingUrl(a[1]);
        const snippet = stripTags(p?.[1] || '').slice(0, 220);
        const hay = `${title} ${snippet} ${url}`.toLowerCase();
        const matchesQuery = !qWords.length || qWords.some((w) => hay.includes(w));
        if (title && /^https?:\/\//i.test(url) && matchesQuery) results.push({ text: title, url, snippet });
      }
    } catch {}
    if (!results.length) {
      results = await searchWikipedia(query).catch(() => []);
    }
    const summary = results.slice(0, 4).map((x, i) => `${i + 1}. ${x.text}: ${x.snippet}`).join(' ');
    lastPage = {
      url: `https://www.google.com/search?q=${encodeURIComponent(query)}`,
      title: `Search results for ${query}`,
      description: summary,
      text: summary,
      links: results.map(({ text, url }) => ({ text, url })),
    };
    return { ...lastPage, results };
  })();
  pendingSearch = run.finally(() => { if (pendingSearch === run) pendingSearch = null; });
  return run;
}

export async function fetchPage(rawUrl, timeoutMs = 3500) {
  const target = /^https?:\/\//i.test(rawUrl) ? rawUrl : `https://${rawUrl}`;
  try {
    const u = new URL(target);
    if (/google\./i.test(u.hostname) && u.pathname === '/search' && u.searchParams.get('q')) {
      return await searchWeb(u.searchParams.get('q'));
    }
  } catch {}
  const r = await fetch(target, {
    headers: { 'User-Agent': UA, 'Accept-Language': 'en-IN,en;q=0.9' },
    redirect: 'follow',
    signal: AbortSignal.timeout(timeoutMs),
  });
  const html = await r.text();
  const finalUrl = r.url || target;
  const title = stripTags(html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] || '');
  const metaDesc = decodeHtml(
    html.match(/<meta[^>]+name=["']description["'][^>]+content=["']([^"']*)["']/i)?.[1]
    || html.match(/<meta[^>]+content=["']([^"']*)["'][^>]+name=["']description["']/i)?.[1]
    || html.match(/<meta[^>]+property=["']og:description["'][^>]+content=["']([^"']*)["']/i)?.[1]
    || ''
  ).trim();

  const cleaned = html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ')
    .replace(/<svg[\s\S]*?<\/svg>/gi, ' ');

  const mainHtml = cleaned.match(/<main[^>]*>([\s\S]*?)<\/main>/i)?.[1]
    || cleaned.match(/<article[^>]*>([\s\S]*?)<\/article>/i)?.[1]
    || cleaned.match(/<body[^>]*>([\s\S]*?)<\/body>/i)?.[1]
    || cleaned;

  const text = stripTags(mainHtml).slice(0, 1500);

  const seen = new Set();
  const links = [];
  for (const m of cleaned.matchAll(/<a[^>]+href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi)) {
    const label = stripTags(m[2]);
    if (!label || label.length < 2 || label.length > 90) continue;
    const rawHref = decodeHtml(m[1]).trim();
    if (!rawHref || rawHref.startsWith('#') || /^(javascript|mailto|tel):/i.test(rawHref)) continue;
    let abs;
    try { abs = new URL(rawHref, finalUrl).toString(); } catch { continue; }
    if (!/^https?:\/\//i.test(abs)) continue;
    const key = `${label.toLowerCase()}|${abs}`;
    if (seen.has(key)) continue;
    seen.add(key);
    links.push({ text: label, url: abs });
    if (links.length >= 25) break;
  }

  lastPage = { url: finalUrl, title, description: metaDesc, text, links };
  return lastPage;
}

export function findLink(query) {
  const links = lastPage.links || [];
  if (!links.length) return null;
  const q = String(query || '').toLowerCase().replace(/\b(the|open|click|go to|visit|link|result|option|please)\b/g, ' ').replace(/\s+/g, ' ').trim();
  if (!q) return links[0];
  if (q === 'last') return links[links.length - 1];
  const num = q.match(/^\d+$/) ? Number(q) - 1 : ORDINALS[q];
  if (Number.isInteger(num) && num >= 0 && num < links.length) return links[num];

  const qWords = q.split(/[^a-z0-9]+/).filter(Boolean);
  let best = null;
  let bestScore = 0;
  for (const l of links) {
    const hay = `${l.text} ${l.url}`.toLowerCase();
    let score = hay.includes(q) ? 50 : 0;
    for (const w of qWords) if (hay.includes(w)) score += 10;
    if (score > bestScore) { bestScore = score; best = l; }
  }
  return bestScore > 0 ? best : null;
}
