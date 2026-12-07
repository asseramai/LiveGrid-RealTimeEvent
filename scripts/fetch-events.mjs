#!/usr/bin/env node
/**
 * LiveGrid 公演フィード収集スクリプト（APIキー完全不要 / Node ESM + cheerio のみ）
 *
 * ソース:
 *   A: Festival Life フェス一覧 (https://festival-life.com/festival) を cheerio でパース
 *   B: 音楽ニュース RSS（音楽ナタリー / Skream! 候補URL）をパースし、
 *      artists.json の対象アーティストを含む記事だけを公演候補にする
 *   C: Bandsintown は app_id 必須（実測 403）のため未実装（README 参照）
 *
 * 出力: public/data/public_events.json（LiveGrid アプリ PublicEventItem 形式）
 *   { updatedAt, events: [{ externalEventId, title, artistNames, date, venue, prefecture, ticketUrl }] }
 *
 * ルール:
 *   - 実行日 (JST) より過去のイベントは除外、date 昇順ソート
 *   - 重複は「date + 正規化 venue」が一致したら1件に統合し artistNames をマージ
 *   - 一部ソースが失敗しても全体は止めない。既存JSONの未来イベントとマージして保存
 */
import * as cheerio from 'cheerio';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ARTISTS_PATH = path.join(ROOT, 'artists.json');
const OUT_PATH = path.join(ROOT, 'public', 'data', 'public_events.json');

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36 LiveGridFeedBot/1.0';

const PREFECTURES = [
  '北海道', '青森県', '岩手県', '宮城県', '秋田県', '山形県', '福島県',
  '茨城県', '栃木県', '群馬県', '埼玉県', '千葉県', '東京都', '神奈川県',
  '新潟県', '富山県', '石川県', '福井県', '山梨県', '長野県', '岐阜県',
  '静岡県', '愛知県', '三重県', '滋賀県', '京都府', '大阪府', '兵庫県',
  '奈良県', '和歌山県', '鳥取県', '島根県', '岡山県', '広島県', '山口県',
  '徳島県', '香川県', '愛媛県', '高知県', '福岡県', '佐賀県', '長崎県',
  '熊本県', '大分県', '宮崎県', '鹿児島県', '沖縄県',
];

const log = (...a) => console.log('[fetch-events]', ...a);

/** JST の今日 (YYYY-MM-DD) */
function todayJst() {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Tokyo' }).format(new Date());
}
/** JST の現在時刻を ISO (+09:00) で */
function nowJstIso() {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Tokyo', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
  }).formatToParts(new Date()).reduce((o, p) => ((o[p.type] = p.value), o), {});
  return `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}:${parts.second}+09:00`;
}

function normalize(str) {
  return String(str ?? '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\s　・/／\-‐ー]/g, '');
}
function pad(n) { return String(n).padStart(2, '0'); }
function toYmd(y, m, d) {
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) return null;
  return `${y}-${pad(m)}-${pad(d)}`;
}
function slugify(str) {
  return normalize(str).replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'event';
}

async function fetchText(url, { timeoutMs = 20000 } = {}) {
  const res = await fetch(url, {
    headers: { 'User-Agent': UA, Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8', 'Accept-Language': 'ja,en;q=0.7' },
    signal: AbortSignal.timeout(timeoutMs),
    redirect: 'follow',
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.text();
}

/** テキスト中の日付を抽出。refYear は「M月D日」形式の年補完用 */
function extractDates(text, refYear) {
  const out = [];
  let m;
  const reFull = /(\d{4})[年\/\-](\d{1,2})[月\/\-](\d{1,2})日?/g;
  while ((m = reFull.exec(text))) {
    const ymd = toYmd(+m[1], +m[2], +m[3]);
    if (ymd) out.push(ymd);
  }
  if (out.length) return out;
  const reShort = /(\d{1,2})月(\d{1,2})日/g;
  while ((m = reShort.exec(text))) {
    let y = refYear;
    let ymd = toYmd(y, +m[1], +m[2]);
    if (ymd && ymd < todayJst()) {
      // 今年の日付が既に過去なら来年開催とみなす（年末の翌年公演告知など）
      ymd = toYmd(y + 1, +m[1], +m[2]);
    }
    if (ymd) out.push(ymd);
  }
  return out;
}

function extractPrefecture(text) {
  // テキスト中で最も早く現れる都道府県を採用（一覧順だと「北海道」を誤検出するため）
  let best = '';
  let bestIdx = Infinity;
  for (const p of PREFECTURES) {
    const i = text.indexOf(p);
    if (i >= 0 && i < bestIdx) { best = p; bestIdx = i; }
  }
  if (best) return best;
  // 短縮表記（「静岡 ふもとっぱら」等）: 先頭トークンが都道府県の短縮名なら補完
  const first = String(text).trim().split(/[\s　]/)[0];
  const hit = PREFECTURES.find((p) => p.replace(/[県府都道]$/, '') === first);
  return hit ?? '';
}

/** 詳細ページの「会場・アクセス」欄の住所（例: 静岡県富士宮市麓156）から都道府県を取る */
function extractPrefectureFromAddress(text) {
  const seg = text.split('会場・アクセス')[1]?.slice(0, 300) ?? '';
  const m = seg.match(/(北海道|東京都|京都府|大阪府|[^\s　]{2,4}県)/);
  return m ? m[1] : '';
}

const VENUE_RE =
  /([^\s、。・「」『』（）()]{2,40}?(?:ホール|アリーナ|ドーム|スタジアム|会館|劇場|メッセ|パーク|ガーデン|プラザ|センター|ライブハウス|野外音楽堂|公会堂|体育館|文化会館|Zepp\s*[A-Za-z]+|LIQUIDROOM|CLUB\s*QUATTRO))/;

function extractVenue(text) {
  const m = text.match(VENUE_RE);
  return m ? m[1].replace(/^[・、\s]+/, '').trim() : '';
}

/** 対象アーティスト名がテキストに含まれるものを返す */
function matchArtists(text, targetArtists) {
  const normText = normalize(text);
  return targetArtists.filter((a) => normText.includes(normalize(a)));
}

// ---------------------------------------------------------------------------
// ソースA: Festival Life
// ---------------------------------------------------------------------------
async function fetchFestivalLife(targetArtists, stats) {
  const events = [];
  const MAX_PAGES = 3;
  for (let page = 1; page <= MAX_PAGES; page++) {
    const url = page === 1 ? 'https://festival-life.com/festival' : `https://festival-life.com/festival/page/${page}`;
    let html;
    try {
      html = await fetchText(url);
    } catch (e) {
      log(`A Festival Life page${page}: FETCH FAILED (${e.message})`);
      stats.A.error = e.message;
      break;
    }
    const $ = cheerio.load(html);
    const cards = $('.card-festival');
    log(`A Festival Life page${page}: ${cards.length} cards`);
    if (cards.length === 0) break;

    for (const el of cards.toArray()) {
      const $el = $(el);
      const title = $el.find('.entry-title a').first().text().trim();
      const detailUrl = $el.find('.entry-title a').first().attr('href') ?? '';
      const placeText = $el.find('.fest-place').first().text().trim();
      const scheduleText = $el.find('.fest-schedule').first().text().trim();
      if (!title || !scheduleText) continue;

      const dm = scheduleText.match(/(\d{4})\/(\d{1,2})\/(\d{1,2})/);
      if (!dm) continue;
      const date = toYmd(+dm[1], +dm[2], +dm[3]);
      if (!date || date < todayJst()) continue;

      // placeText: 「静岡 ふもとっぱら」= 都道府県(短縮) + 会場名
      const placeParts = placeText.split(/[\s　]+/).filter(Boolean);
      let venue = placeText;
      let prefecture = extractPrefecture(placeText);
      if (placeParts.length >= 2 && prefecture && normalize(placeParts[0]) === normalize(prefecture.replace(/[県府都道]$/, ''))) {
        venue = placeParts.slice(1).join(' ');
      }

      // 詳細ページから対象アーティスト名と正式な都道府県を補完（取れなければ空でよい）
      let artistNames = [];
      if (detailUrl) {
        try {
          const dHtml = await fetchText(detailUrl);
          const $d = cheerio.load(dHtml);
          const bodyText = $d('body').text();
          artistNames = matchArtists(bodyText, targetArtists);
          // 都道府県は一覧の fest-place 由来が基本。詳細の住所表記が取れた場合のみ補正する
          // （ページ全体から探すとサイドバーの地域一覧を誤検出する）
          const addrPref = extractPrefectureFromAddress(bodyText);
          if (addrPref) prefecture = addrPref;
        } catch (e) {
          log(`A detail fetch failed (${detailUrl}): ${e.message}`);
        }
      }

      const slug = detailUrl.split('/').filter(Boolean).pop() ?? slugify(title);
      events.push({
        externalEventId: `fl_${slug}_${date.replaceAll('-', '')}`,
        title,
        artistNames,
        date,
        venue,
        prefecture,
        ticketUrl: detailUrl,
      });
    }
  }
  stats.A.count = events.length;
  return events;
}

// ---------------------------------------------------------------------------
// ソースB: 音楽ニュース RSS（ナタリー / Skream!）
// ---------------------------------------------------------------------------
const RSS_SOURCES = [
  { name: 'natalie', url: 'https://natalie.mu/music/feed/news' },
  // Skream! は公式RSSが確認できない（/rss.xml, /feed 等は 404）。将来用に候補として残す
  { name: 'skream', url: 'https://skream.jp/rss.xml' },
];

async function fetchRssSource(source, targetArtists, stats) {
  const events = [];
  let xml;
  try {
    xml = await fetchText(source.url);
  } catch (e) {
    // ナタリーは AWS WAF の Human Verification で自動取得が 405 になることがある（実測あり）
    log(`B ${source.name}: FETCH FAILED (${e.message}) ${source.url}`);
    stats.B[source.name] = `failed: ${e.message}`;
    return events;
  }
  if (!/^\s*<\?xml|^\s*<rss|^\s*<feed/.test(xml)) {
    log(`B ${source.name}: response is not RSS/XML (先頭: ${xml.slice(0, 60).replace(/\s+/g, ' ')})`);
    stats.B[source.name] = 'failed: not xml';
    return events;
  }
  const $ = cheerio.load(xml, { xml: true });
  const items = $('item');
  log(`B ${source.name}: ${items.length} items`);
  let candidates = 0;
  items.each((_, el) => {
    const $el = $(el);
    const title = $el.find('title').first().text().trim();
    const desc = $el.find('description').first().text().trim();
    const link = $el.find('link').first().text().trim();
    const pub = $el.find('pubDate').first().text().trim();
    const text = `${title} ${desc}`;
    const artists = matchArtists(text, targetArtists);
    if (artists.length === 0) return; // 対象アーティスト以外はノイズとして除外
    const refYear = pub ? new Date(pub).getFullYear() : new Date().getFullYear();
    const dates = extractDates(text, Number.isNaN(refYear) ? new Date().getFullYear() : refYear);
    const date = dates.filter((d) => d >= todayJst()).sort()[0];
    if (!date) return;
    const venue = extractVenue(text);
    if (!venue) return; // 会場が特定できない記事は公演として扱わない
    candidates++;
    events.push({
      externalEventId: `rss_${source.name}_${slugify(title)}_${date.replaceAll('-', '')}`,
      title,
      artistNames: artists,
      date,
      venue,
      prefecture: extractPrefecture(text),
      ticketUrl: link,
    });
  });
  log(`B ${source.name}: ${candidates} event candidates`);
  stats.B[source.name] = `ok: ${items.length} items, ${candidates} events`;
  stats.B.count = (stats.B.count ?? 0) + candidates;
  return events;
}

// ---------------------------------------------------------------------------
// マージ / クレンジング
// ---------------------------------------------------------------------------
function mergeEvents(existing, collected, manual) {
  const map = new Map();
  const keyOf = (ev) => `${ev.date}__${normalize(ev.venue)}`;
  const add = (ev) => {
    if (!ev || !ev.date || !ev.venue || !ev.title) return;
    if (ev.date < todayJst()) return; // 過去は除外
    const key = keyOf(ev);
    const cur = map.get(key);
    if (!cur) {
      map.set(key, { ...ev, artistNames: [...new Set(ev.artistNames ?? [])] });
    } else {
      cur.artistNames = [...new Set([...(cur.artistNames ?? []), ...(ev.artistNames ?? [])])];
      if (!cur.prefecture && ev.prefecture) cur.prefecture = ev.prefecture;
      if (!cur.ticketUrl && ev.ticketUrl) cur.ticketUrl = ev.ticketUrl;
    }
  };
  // 既存 → manual → 新規収集 の順。externalEventId の重複もキー統合で吸収する
  const byId = new Map();
  for (const ev of [...existing, ...manual, ...collected]) {
    if (ev?.externalEventId && byId.has(ev.externalEventId)) {
      const prev = byId.get(ev.externalEventId);
      byId.set(ev.externalEventId, { ...prev, ...ev, artistNames: [...new Set([...(prev.artistNames ?? []), ...(ev.artistNames ?? [])])] });
    } else if (ev?.externalEventId) {
      byId.set(ev.externalEventId, ev);
    }
  }
  for (const ev of byId.values()) add(ev);
  return [...map.values()].sort((a, b) => a.date.localeCompare(b.date) || a.title.localeCompare(b.title));
}

async function main() {
  const stats = { A: { count: 0, error: null }, B: { count: 0 } };
  const artistsDoc = JSON.parse(await readFile(ARTISTS_PATH, 'utf8'));
  const targetArtists = artistsDoc.artists ?? [];
  const manual = artistsDoc.manual ?? [];
  log(`target artists: ${targetArtists.join(', ')} / manual: ${manual.length} / today(JST): ${todayJst()}`);

  let existing = [];
  if (existsSync(OUT_PATH)) {
    try {
      existing = (JSON.parse(await readFile(OUT_PATH, 'utf8'))).events ?? [];
    } catch { log('existing public_events.json is broken; starting empty'); }
  }

  const collected = [];
  // ソースA
  try {
    collected.push(...(await fetchFestivalLife(targetArtists, stats)));
  } catch (e) {
    log(`A Festival Life: UNEXPECTED ERROR (${e.message}) — continuing`);
    stats.A.error = e.message;
  }
  // ソースB
  for (const src of RSS_SOURCES) {
    try {
      collected.push(...(await fetchRssSource(src, targetArtists, stats)));
    } catch (e) {
      log(`B ${src.name}: UNEXPECTED ERROR (${e.message}) — continuing`);
      stats.B[src.name] = `failed: ${e.message}`;
    }
  }
  // ソースC: Bandsintown は app_id なしでは 403（実測）のため未実装

  const events = mergeEvents(existing, collected, manual);
  const out = { updatedAt: nowJstIso(), events };
  await mkdir(path.dirname(OUT_PATH), { recursive: true });
  await writeFile(OUT_PATH, JSON.stringify(out, null, 2) + '\n', 'utf8');

  log(`DONE total=${events.length} (A festival-life=${stats.A.count}${stats.A.error ? ` error=${stats.A.error}` : ''}, B rss=${stats.B.count ?? 0} ${JSON.stringify(stats.B)}, existing kept, manual=${manual.length})`);
  log(`wrote ${OUT_PATH}`);
}

main().catch((e) => {
  // ここに来るのは保存自体の失敗など致命的な場合のみ（ソース失敗では落ちない設計）
  console.error('[fetch-events] FATAL', e);
  process.exit(1);
});
