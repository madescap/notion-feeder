// RSS (base Notion « Feeds ») -> pages dans la base « Entries ».
// Node 20, API Notion 2025-09-03. Aucune dépendance sauf rss-parser.
import Parser from 'rss-parser';

const {
  NOTION_API_TOKEN,
  NOTION_API_BASE = 'https://api.notion.com',
  FEEDS_DS = '2abdebbb-6d14-4495-8b21-3e3de6dff7e0',
  ENTRIES_DS = '9a282494-93d1-48b7-9341-7816c0b06a25',
  ALIRE_DS = '9af40a45-be64-43cb-83e9-9901a283eb9a',
  DRY_RUN = 'false',
} = process.env;

const dryRun = String(DRY_RUN).toLowerCase() === 'true';
const NOTION_VERSION = '2025-09-03';
const MAX_ITEMS_PER_FEED = 25;
const MAX_AGE_DAYS = 35;
const DEDUP_WINDOW_DAYS = 90;
const MAX_BLOCKS = 90;
const WRITE_DELAY_MS = 350;

if (!NOTION_API_TOKEN) {
  console.error('NOTION_API_TOKEN manquant.');
  process.exit(1);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const daysAgo = (n) => new Date(Date.now() - n * 86400000);

async function notion(method, path, body, attempt = 0) {
  const res = await fetch(`${NOTION_API_BASE}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${NOTION_API_TOKEN}`,
      'Notion-Version': NOTION_VERSION,
      'Content-Type': 'application/json',
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  if ((res.status === 429 || res.status >= 500) && attempt < 5) {
    const wait = Number(res.headers.get('retry-after')) * 1000 || 1000 * 2 ** attempt;
    await sleep(wait);
    return notion(method, path, body, attempt + 1);
  }
  const text = await res.text();
  if (!res.ok) throw new Error(`Notion ${method} ${path} -> ${res.status}: ${text.slice(0, 300)}`);
  return text ? JSON.parse(text) : {};
}

async function queryAll(dsId, filter) {
  const results = [];
  let cursor;
  do {
    const data = await notion('POST', `/v1/data_sources/${dsId}/query`, {
      filter,
      start_cursor: cursor,
      page_size: 100,
    });
    results.push(...data.results);
    cursor = data.has_more ? data.next_cursor : undefined;
  } while (cursor);
  return results;
}

// ---------- URL ----------
export function normalizeUrl(raw) {
  if (!raw) return '';
  try {
    const u = new URL(raw.trim());
    u.hash = '';
    u.hostname = u.hostname.toLowerCase();
    for (const k of [...u.searchParams.keys()]) {
      if (/^utm_/i.test(k) || ['fbclid', 'gclid', 'mc_cid', 'mc_eid'].includes(k)) u.searchParams.delete(k);
    }
    let s = u.toString();
    if (u.pathname.length > 1 && u.pathname.endsWith('/') && !u.search) s = s.replace(/\/$/, '');
    else if (u.pathname.length > 1 && u.pathname.endsWith('/')) s = s.replace(/\/(\?)/, '$1');
    return s;
  } catch {
    return raw.trim();
  }
}

// ---------- HTML -> blocs Notion ----------
const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', hellip: '…', rsquo: '’', lsquo: '‘', rdquo: '”', ldquo: '“', ndash: '–', mdash: '—', laquo: '«', raquo: '»', eacute: 'é', egrave: 'è', agrave: 'à', ecirc: 'ê', ccedil: 'ç' };
function decode(s) {
  return s
    .replace(/&#x([0-9a-f]+);/gi, (m, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (m, d) => String.fromCodePoint(Number(d)))
    .replace(/&([a-z]+);/gi, (m, n) => ENTITIES[n.toLowerCase()] ?? m);
}
const richText = (text) => {
  const parts = [];
  for (let i = 0; i < text.length; i += 1900) parts.push({ type: 'text', text: { content: text.slice(i, i + 1900) } });
  return parts;
};
export function htmlToBlocks(html) {
  if (!html) return [];
  let s = String(html)
    .replace(/<(script|style|iframe|svg|noscript)[\s\S]*?<\/\1>/gi, '')
    .replace(/<img[^>]*>/gi, '')
    .replace(/<(h[1-6])[^>]*>([\s\S]*?)<\/\1>/gi, (m, t, c) => `\n@@${t === 'h1' || t === 'h2' ? 'h2' : 'h3'}@@${c}\n`)
    .replace(/<li[^>]*>([\s\S]*?)<\/li>/gi, (m, c) => `\n@@li@@${c}\n`)
    .replace(/<blockquote[^>]*>([\s\S]*?)<\/blockquote>/gi, (m, c) => `\n@@q@@${c}\n`)
    .replace(/<\/p>|<br\s*\/?>|<\/div>|<\/ul>|<\/ol>/gi, '\n');
  const blocks = [];
  for (const line of s.split('\n')) {
    const m = line.match(/^@@(h2|h3|li|q)@@([\s\S]*)$/);
    const kind = m ? m[1] : 'p';
    const text = decode((m ? m[2] : line).replace(/<[^>]+>/g, '')).replace(/\s+/g, ' ').trim();
    if (!text) continue;
    const type = { h2: 'heading_2', h3: 'heading_3', li: 'bulleted_list_item', q: 'quote', p: 'paragraph' }[kind];
    blocks.push({ object: 'block', type, [type]: { rich_text: richText(text) } });
    if (blocks.length >= MAX_BLOCKS) break;
  }
  return blocks;
}

// ---------- Flux ----------
const parser = new Parser({
  timeout: 20000,
  headers: { 'User-Agent': 'Mozilla/5.0 (compatible; NotionFeedAuto/1.0)' },
});

const plain = (prop) => (prop?.title ?? prop?.rich_text ?? []).map((t) => t.plain_text).join('');

async function loadKnownUrls() {
  const since = daysAgo(DEDUP_WINDOW_DAYS).toISOString();
  const filter = { timestamp: 'created_time', created_time: { on_or_after: since } };
  const known = new Set();
  const [entries, alire] = await Promise.all([queryAll(ENTRIES_DS, filter), queryAll(ALIRE_DS, filter)]);
  for (const p of entries) known.add(normalizeUrl(p.properties?.Link?.url));
  for (const p of alire) for (const k of ['URL', 'Link', 'Lien']) known.add(normalizeUrl(p.properties?.[k]?.url));
  known.delete('');
  return known;
}

async function fetchItems(feedUrl) {
  const feed = await parser.parseURL(feedUrl);
  const limit = daysAgo(MAX_AGE_DAYS).getTime();
  return feed.items
    .map((it) => {
      const d = it.isoDate || it.pubDate;
      const t = d ? new Date(d).getTime() : NaN;
      return { it, t };
    })
    .filter(({ it, t }) => it.link && (Number.isNaN(t) || t >= limit))
    .sort((a, b) => (b.t || 0) - (a.t || 0))
    .slice(0, MAX_ITEMS_PER_FEED)
    .map(({ it, t }) => ({
      title: (it.title || it.link).trim().slice(0, 1900),
      link: it.link.trim(),
      published: Number.isNaN(t) ? undefined : new Date(t).toISOString(),
      html: it['content:encoded'] || it.content || it.summary || it.contentSnippet || '',
    }));
}

async function createEntry(feedPageId, item, fullText) {
  const children = [{ object: 'block', type: 'bookmark', bookmark: { url: item.link } }];
  if (fullText) children.push(...htmlToBlocks(item.html).slice(0, MAX_BLOCKS));
  const properties = {
    Title: { title: richText(item.title) },
    Link: { url: item.link },
    Source: { relation: [{ id: feedPageId }] },
    State: { select: { name: 'Unread' } },
  };
  if (item.published) properties.Published = { date: { start: item.published } };
  await notion('POST', '/v1/pages', {
    parent: { type: 'data_source_id', data_source_id: ENTRIES_DS },
    properties,
    children,
  });
}

async function main() {
  console.log(`NotionFeed auto ${dryRun ? '(SIMULATION, rien n\'est écrit)' : ''}`);
  const feeds = (await queryAll(FEEDS_DS, { property: 'Disabled', checkbox: { equals: false } }))
    .map((p) => ({
      id: p.id,
      name: plain(p.properties.Name) || p.id,
      url: p.properties.Url?.url,
      fullText: Boolean(p.properties.FullTextEnabled?.checkbox),
    }))
    .filter((f) => f.url);
  console.log(`${feeds.length} flux actifs.`);

  const known = await loadKnownUrls();
  console.log(`${known.size} URL déjà connues (Entries + A lire, ${DEDUP_WINDOW_DAYS} jours).`);

  let ok = 0, failed = 0, created = 0, skipped = 0;
  for (const feed of feeds) {
    let status = 'Active';
    try {
      const items = await fetchItems(feed.url);
      let n = 0;
      for (const item of items) {
        const key = normalizeUrl(item.link);
        if (known.has(key)) { skipped += 1; continue; }
        known.add(key);
        n += 1;
        if (dryRun) {
          console.log(`  [simulation] ${feed.name}: ${item.title}`);
        } else {
          await createEntry(feed.id, item, feed.fullText);
          await sleep(WRITE_DELAY_MS);
        }
      }
      created += n;
      ok += 1;
      console.log(`${feed.name}: ${items.length} lus, ${n} nouveaux.`);
    } catch (err) {
      status = 'Error';
      failed += 1;
      console.error(`${feed.name}: ERREUR ${String(err.message || err).slice(0, 200)}`);
    }
    if (!dryRun) {
      try {
        await notion('PATCH', `/v1/pages/${feed.id}`, {
          properties: { Updated: { date: { start: new Date().toISOString() } }, Status: { select: { name: status } } },
        });
        await sleep(WRITE_DELAY_MS);
      } catch (err) {
        console.error(`${feed.name}: mise à jour du flux impossible: ${String(err.message).slice(0, 200)}`);
      }
    }
  }
  console.log(`Bilan: ${created} nouvelles entrées, ${skipped} déjà connues, ${ok} flux OK, ${failed} en erreur.`);
  if (feeds.length > 0 && ok === 0) {
    console.error('Tous les flux ont échoué.');
    process.exit(1);
  }
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  // process.exit : évite qu'une connexion HTTP maintenue ouverte empêche la fin du job.
  main().then(() => process.exit(0)).catch((err) => { console.error(err); process.exit(1); });
}
