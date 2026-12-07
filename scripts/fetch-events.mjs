#!/usr/bin/env node
/**
* LiveGrid 公演フィード収集スクリプト（APIキー完全不要 / Node ESM + cheerio のみ）
*
* ソース:
* A: Festival Life フェス一覧 (https://festival-life.com/festival) + 詳細ページ。
* 詳細ページには出演者一覧の構造化欄が無いため、「最新ニュース」欄のうち
* 対象回のものだけから出演者リスト表記（「A、B、CらN組」等）を抽出する。
* G: Google ニュース検索RSS（site:natalie.mu / ツアー汎用 / アーティスト別）。
* 元記事URLの解決（batchexecute デコード）はベストエフォートで試み、
* 失敗時は RSS タイトルからの抽出にフォールバックする。
* B: 音楽ニュース RSS 直接（音楽ナタリー / Skream! 候補）。
* ナタリーは AWS WAF で 405 になることがある（実測あり）。
* R: 公開RSS補完。BARKS (https://www.barks.jp/feed/) は content:encoded に
* 本文が入るため日程・会場抽出が可能（実在確認済み）。
* SPICE は /rss が HTML を返すため未実装、OTOTOY は応答不安定、
* 激ロックは RSS URL が 404 のため未実装（いずれも候補としてログのみ）。
* C: Bandsintown は app_id 必須（実測 403）のため未実装。
*
* 出力: public/data/public_events.json（LiveGrid アプリ PublicEventItem 形式）
* { updatedAt, events: [{ externalEventId, title, artistNames, date, venue, prefecture, ticketUrl}]}
*
* ルール:
* - 実行日 (JST) より過去のイベントは除外、date 昇順ソート
* - 重複は「date + 正規化 venue」が一致したら1件に統合し artistNames をマージ
* - 一部ソースが失敗しても全体は止めない。既存JSONの未来イベントとマージして保存
* - リクエストは同時最大3・間隔300ms以上のスロットル付き
*/
import * as cheerio from 'cheerio';
import { readFile, writeFile, mkdir} from 'node:fs/promises';
import { existsSync} from 'node:fs';
import path from 'node:path';
import { fileURLToPath} from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ARTISTS_PATH = path.join(ROOT, 'artists.json');
const OUT_PATH = path.join(ROOT, 'public', 'data', 'public_events.json');

const UA =
'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36 LiveGridFeedBot/1.1';

const PREFECTURES = [
'北海道', '青森県', '岩手県', '宮城県', '秋田県', '山形県', '福島県',
'茨城県', '栃木県', '群馬県', '埼玉県', '千葉県', '東京都', '神奈川県',
'新潟県', '富山県', '石川県', '福井県', '山梨県', '長野県', '岐阜県',
'静岡県', '愛知県', '三重県', '滋賀県', '京都府', '大阪府', '兵庫県',
'奈良県', '和歌山県', '鳥取県', '島根県', '岡山県', '広島県', '山口県',
'徳島県', '香川県', '愛媛県', '高知県', '福岡県', '佐賀県', '長崎県',
'熊本県', '大分県', '宮崎県', '鹿児島県', '沖縄県',
];

const log = (...a) => console.log('[fetch-events]',...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** JST の今日 (YYYY-MM-DD) */
function todayJst() {
return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Tokyo'}).format(new Date());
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
return String(str?? '')
.normalize('NFKC')
.toLowerCase()
.replace(/[\s　・/／\-‐ー]/g, '');
}
function pad(n) { return String(n).padStart(2, '0');}
function toYmd(y, m, d) {
const dt = new Date(Date.UTC(y, m - 1, d));
if (dt.getUTCFullYear()!== y || dt.getUTCMonth()!== m - 1 || dt.getUTCDate()!== d) return null;
return `${y}-${pad(m)}-${pad(d)}`;
}
function slugify(str) {
return normalize(str).replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'event';
}

// ---------------------------------------------------------------------------
// スロットル付き fetch（同時最大3・リクエスト間隔300ms以上）
// ---------------------------------------------------------------------------
let lastReqAt = 0;
let activeReq = 0;
const waiters = [];
function acquireSlot() {
return new Promise((resolve) => {
const tryGo = () => {
if (activeReq < 3) { activeReq++; resolve();}
else waiters.push(tryGo);
};
tryGo();
});
}
function releaseSlot() {
activeReq--;
const next = waiters.shift();
if (next) next();
}
async function fetchText(url, { timeoutMs = 15000} = {}) {
await acquireSlot();
try {
const wait = Math.max(0, lastReqAt + 300 - Date.now());
if (wait) await sleep(wait);
lastReqAt = Date.now();
const res = await fetch(url, {
headers: { 'User-Agent': UA, Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8', 'Accept-Language': 'ja,en;q=0.7'},
signal: AbortSignal.timeout(timeoutMs),
redirect: 'follow',
});
if (!res.ok) throw new Error(`HTTP ${res.status}`);
return res.text();
} finally {
releaseSlot();
}
}

// ---------------------------------------------------------------------------
// 日付・会場・都道府県の抽出
// ---------------------------------------------------------------------------
/** テキスト中の日付候補を位置付きで返す。年の無い表記は「今日以降で最も近い未来」で補完 */
function extractDateMentions(text, refYear) {
const out = [];
const seen = new Set();
let m;
const push = (ymd, index) => {
if (ymd &&!seen.has(`${ymd}@${index}`)) { seen.add(`${ymd}@${index}`); out.push({ ymd, index});}
};
const reFull = /(\d{4})[年\/\-](\d{1,2})[月\/\-](\d{1,2})日?/g;
while ((m = reFull.exec(text))) push(toYmd(+m[1], +m[2], +m[3]), m.index);
const reShort = /(?<!\d)(\d{1,2})月(\d{1,2})日/g;
while ((m = reShort.exec(text))) {
// フル表記の一部は除外
if (/\d{4}[年\/\-]$/.test(text.slice(Math.max(0, m.index - 5), m.index))) continue;
let ymd = toYmd(refYear, +m[1], +m[2]);
if (ymd && ymd < todayJst()) ymd = toYmd(refYear + 1, +m[1], +m[2]);
push(ymd, m.index);
}
return out.sort((a, b) => a.index - b.index);
}

function extractDates(text, refYear) {
return extractDateMentions(text, refYear).map((d) => d.ymd);
}

function extractPrefecture(text) {
// テキスト中で最も早く現れる都道府県を採用（一覧順だと「北海道」を誤検出するため）
let best = '';
let bestIdx = Infinity;
for (const p of PREFECTURES) {
const i = text.indexOf(p);
if (i >= 0 && i < bestIdx) { best = p; bestIdx = i;}
}
if (best) return best;
// 短縮表記（「静岡 ふもとっぱら」等）: 先頭トークンが都道府県の短縮名なら補完
const first = String(text).trim().split(/[\s　]/)[0];
const hit = PREFECTURES.find((p) => p.replace(/[県府都道]$/, '') === first);
return hit?? '';
}

/** 詳細ページの「会場・アクセス」欄の住所（例: 静岡県富士宮市麓156）から都道府県を取る */
function extractPrefectureFromAddress(text) {
const seg = text.split('会場・アクセス')[1]?.slice(0, 300)?? '';
const m = seg.match(/(北海道|東京都|京都府|大阪府|[^\s　]{2,4}県)/);
return m? m[1]: '';
}

/** 主要会場 → 都道府県（長い名前を優先して照合する） */
const VENUE_PREFECTURE = {
'KT Zepp Yokohama': '神奈川県', 'Zepp Haneda': '東京都', 'Zepp Shinjuku': '東京都',
'Zepp DiverCity': '東京都', 'Zepp Sapporo': '北海道', 'Zepp Nagoya': '愛知県',
'Zepp Namba': '大阪府', 'Zepp Osaka Bayside': '大阪府', 'Zepp Fukuoka': '福岡県',
'Zepp Yokohama': '神奈川県', 'Zepp Tokyo': '東京都', 'Zepp Osaka': '大阪府',
'日本武道館': '東京都', '東京ドーム': '東京都', '京セラドーム大阪': '大阪府',
'横浜アリーナ': '神奈川県', 'Kアリーナ横浜': '神奈川県', 'ぴあアリーナMM': '神奈川県',
'さいたまスーパーアリーナ': '埼玉県', '大阪城ホール': '大阪府',
'幕張メッセ': '千葉県', '日本ガイシホール': '愛知県', 'バンテリンドーム': '愛知県',
'マリンメッセ福岡': '福岡県', '福岡PayPayドーム': '福岡県',
'大和ハウスプレミストドーム': '北海道', '札幌ドーム': '北海道',
'エスコンフィールド': '北海道', '真駒内セキスイハイムアイスアリーナ': '北海道',
'国立競技場': '東京都', '味の素スタジアム': '東京都', '東京ガーデンシアター': '東京都',
'有明アリーナ': '東京都', 'TOYOTA ARENA': '東京都', '東京国際フォーラム': '東京都',
'豊洲PIT': '東京都', 'EX THEATER ROPPONGI': '東京都', 'LIQUIDROOM': '東京都',
'なんばHatch': '大阪府', '神戸ワールド記念ホール': '兵庫県', '阪神甲子園球場': '兵庫県',
'パシフィコ横浜': '神奈川県', '横浜スタジアム': '神奈川県', '日産スタジアム': '神奈川県',
'朱鷺メッセ': '新潟県', 'セキスイハイムスーパーアリーナ': '宮城県',
'楽天モバイルパーク宮城': '宮城県', '広島グリーンアリーナ': '広島県',
'ZOZOマリンスタジアム': '千葉県', 'ベルーナドーム': '埼玉県',
'明治神宮野球場': '東京都', 'ポートメッセなごや': '愛知県',
};
const VENUE_NAMES = Object.keys(VENUE_PREFECTURE).sort((a, b) => b.length - a.length);

const VENUE_RE =
/([^\s、。・「」『』（）()【】]{2,40}?(?:ホール|アリーナ|ドーム|スタジアム|会館|劇場|メッセ|パーク|ガーデン|プラザ|センター|ライブハウス|野外音楽堂|公会堂|体育館|文化会館|PIT|LIQUIDROOM|CLUB\s*QUATTRO|Zepp\s*[A-Za-z]+))(?![ぁ-んァ-ヶーa-zA-Z0-9])/g;

function isPlausiblePatternVenue(venue) {
if (venue.length > 28) return false;
if (/^[\d＠@]/.test(venue)) return false;
if (/開催|発表|決定|日$|月$/.test(venue)) return false;
return true;
}

function extractVenueMentions(text, { dictOnly = false } = {}) {
const dictHits = [];
for (const name of VENUE_NAMES) {
let i = text.indexOf(name);
while (i >= 0) {
dictHits.push({ venue: name, prefecture: VENUE_PREFECTURE[name], index: i });
i = text.indexOf(name, i + name.length);
}
}
if (dictOnly) return dictHits.sort((a, b) => a.index - b.index);
const out = [...dictHits];
let m;
const re = new RegExp(VENUE_RE.source, 'g');
while ((m = re.exec(text))) {
const venue = m[1].replace(/^[・、\s]+/, '').trim();
if (!venue || !isPlausiblePatternVenue(venue)) continue;
const end = m.index + m[0].length;
if (dictHits.some((d) => m.index < d.index + d.venue.length && end > d.index)) continue;
if (!out.some((v) => v.index === m.index)) out.push({ venue, prefecture: '', index: m.index });
}
return out.sort((a, b) => a.index - b.index);
}

function extractVenue(text) {
const v = extractVenueMentions(text)[0];
return v? v.venue: '';
}

/** 対象アーティスト名がテキストに含まれるものを返す */
function matchArtists(text, targetArtists) {
const normText = normalize(text);
return targetArtists.filter((a) => normText.includes(normalize(a)));
}

/**
* テキスト（記事本文など）から「日付×会場」ペアを展開してイベント化する。
* 日付ごとに、その日付の直後〜次の日付までの範囲にある会場を対応付ける。
* 会場が1つしか無い場合は全日程にその会場を適用する。
*/
function extractEventsFromText({ title, text, artistNames, ticketUrl, idPrefix, refYear, dictVenuesOnly = false, fullDatesOnly = false, compactPairing = false }) {
let dates = extractDateMentions(text, refYear).filter((d) => d.ymd >= todayJst());
if (fullDatesOnly) {
dates = dates.filter((d) => /\d{4}[年\/-]/.test(text.slice(Math.max(0, d.index - 6), d.index + 4)));
}
if (dates.length === 0) return [];
const venues = extractVenueMentions(text, { dictOnly: dictVenuesOnly });
if (venues.length === 0) return [];
const events = [];
for (let i = 0; i < dates.length; i++) {
const segStart = dates[i].index;
const segEnd = i + 1 < dates.length? dates[i + 1].index: Math.min(text.length, segStart + 400);
let v = venues.find((x) => x.index >= segStart && x.index < segEnd);
if (!v && venues.length === 1) v = venues[0];
if (!v) {
// 日付の直前にある会場（「会場名でM月D日開催」型）も拾う
const before = venues.filter((x) => x.index < segStart && segStart - x.index < 120);
if (before.length) v = before[before.length - 1];
}
if (compactPairing) {
const near = venues
.map((x) => ({ x, dist: Math.abs(x.index - segStart) }))
.filter(({ dist }) => dist <= 60)
.sort((p, q) => p.dist - q.dist)[0];
v = near?.x;
}
if (!v) continue;
events.push({
externalEventId: `${idPrefix}_${slugify(title)}_${dates[i].ymd.replaceAll('-', '')}`,
title,
artistNames: [...new Set(artistNames)],
date: dates[i].ymd,
venue: v.venue,
prefecture: v.prefecture || extractPrefecture(text.slice(Math.max(0, v.index - 40), v.index + v.venue.length + 10)),
ticketUrl,
});
}
return events;
}

// ---------------------------------------------------------------------------
// 出演者リスト表記の抽出（「A、B、CらN組」「A、B、Cに決定」等）
// ---------------------------------------------------------------------------
const NAME_REJECT_RE = /開催|発表|決定|追加|公演|日程|会場|チケット|主催|公式|特設|サイト|ツアー|フェス|ライブ|対バン|ワンマン|アリーナ|ホール|スタジアム|ドーム|イベント|プロジェクト|オーディション|優勝|獲得|決定権|第\d+弾/;
function cleanNameToken(raw) {
  let t = String(raw ?? '').trim();
t = t.replace(/^\d{4}[.\/]\d{1,2}[.\/]\d{1,2}\s*/, '');
const hm = t.match(/^.*(?:アクト|発表|決定|追加)は(.+)$/);
if (hm) t = hm[1];
  if (!t) return '';
  // 先行する引用（フェス名など）を取り除く
  const q = t.lastIndexOf('」');
  if (q >= 0 && q < t.length - 1) t = t.slice(q + 1);
  // 「…発表で」「…追加で」のような前置きを切り落とす
  for (const marker of ['発表で', '追加で', '決定で', '発表。', '決定。', '発表、', 'として']) {
    const i = t.lastIndexOf(marker);
    if (i >= 0) t = t.slice(i + marker.length);
  }
  t = t.replace(/^[（(]+/, '').replace(/[）)]+$/, '');
t = t.replace(/[）)]+(?:に|へ|で)$/, '');
if (t.length > 4) t = t.replace(/(?:に|へ)$/, '');
  t = t.replace(/^(?:は|が|を|に|へ|で|の|も|と|、)+/, '').replace(/(?:など|ほか)$/, '').trim();
  if (t.length < 2 || t.length > 32) return '';
  if (NAME_REJECT_RE.test(t) || /【|】|レポート/.test(t)) return '';
  if (/^\d+$/.test(t) || /組$/.test(t)) return '';
  return t;
}

/** テキスト中の「、」区切りアーティスト列挙を抽出する */
function extractLineupNames(text) {
  const names = [];
  const patterns = [
    /([^、。]{2,}(?:、[^、。]{2,}){1,40}?)(?:ら|など)(?:\d+組)?(?:が|の|も)?(?:追加|決定|出演|発表)/g,
    /([^、。]{2,}(?:、[^、。]{2,}){1,40}?)(?:に決定|が出演決定|出演権を獲得|に内定)/g,
    /([^、。]{2,}(?:、[^、。]{2,}){1,40}?)が追加(?:され|決定|発表)/g,
  ];
  for (const re of patterns) {
    let m;
    while ((m = re.exec(text))) {
      for (const tok of m[1].split('、')) {
        const name = cleanNameToken(tok);
        if (name && !names.includes(name)) names.push(name);
      }
    }
  }
  return names.slice(0, 50);
}

// ---------------------------------------------------------------------------
// ソースA: Festival Life
// ---------------------------------------------------------------------------
async function fetchFestivalLife(targetArtists, stats) {
  const events = [];
  const MAX_PAGES = 3;
  const cardsAll = [];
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
    // $ はページごとに使い捨てるので、カード情報（文字列）だけを先に抜いておく
    cards.each((_, el) => {
      const $el = $(el);
      cardsAll.push({
        title: $el.find('.entry-title a').first().text().trim(),
        detailUrl: $el.find('.entry-title a').first().attr('href') ?? '',
        placeText: $el.find('.fest-place').first().text().trim(),
        scheduleText: $el.find('.fest-schedule').first().text().trim(),
      });
    });
  }
  // 詳細ページを並列取得（同時最大3・間隔300msは fetchText 側で制御）
  const detailed = await Promise.all(cardsAll.map(async (card) => {
    const { title, detailUrl, placeText, scheduleText } = card;
    if (!title || !scheduleText) return null;
    const dm = scheduleText.match(/(\d{4})\/(\d{1,2})\/(\d{1,2})/);
    if (!dm) return null;
    const date = toYmd(+dm[1], +dm[2], +dm[3]);
    if (!date || date < todayJst()) return null;

    const placeParts = placeText.split(/[\s　]+/).filter(Boolean);
    let venue = placeText;
    let prefecture = extractPrefecture(placeText);
    if (placeParts.length >= 2 && prefecture && normalize(placeParts[0]) === normalize(prefecture.replace(/[県府都道]$/, ''))) {
      venue = placeParts.slice(1).join(' ');
    }

    let artistNames = [];
    if (detailUrl) {
      try {
        const dHtml = await fetchText(detailUrl);
        const $d = cheerio.load(dHtml);
        const $content = $d('.entry-content');
        // 「最新ニュース」欄（.news-item）から、対象回に関係するものだけを使う。
        // 過去回の記事（例: 2016年開催時の発表）を拾うと誤った出演者になるため、
        // 記事日付が公演日の400日前より古いもの・過去の開催日を明記したものは除外する。
        const newsItems = [];
        $content.find('.news-item').each((_, el) => {
          const $el = $d(el);
          const itemDateRaw = $el.find('.date').first().text().trim();
          const text = $el.text().replace(/\s+/g, ' ').trim();
          newsItems.push({ itemDateRaw, text });
        });
        const eventTime = new Date(`${date}T00:00:00+09:00`).getTime();
        const keptItems = newsItems.filter(({ itemDateRaw, text }) => {
          const im = itemDateRaw.match(/(\d{4})\.(\d{1,2})\.(\d{1,2})/);
          if (im) {
            const itemTime = new Date(`${im[1]}-${pad(+im[2])}-${pad(+im[3])}T00:00:00+09:00`).getTime();
            if (eventTime - itemTime > 400 * 86400000) return false;
          }
          // 過去の開催日（今年より前の公演日）を明記した記事は前回開催の話として除外
          const explicit = extractDates(text, +date.slice(0, 4));
          if (explicit.some((d) => d < todayJst() && d !== date)) return false;
          return true;
        });
        if (keptItems.length) {
          const keptText = keptItems.map((i) => i.text).join(' ');
          artistNames = [
            ...new Set([
              ...matchArtists(keptText, targetArtists),
              ...extractLineupNames(keptText),
            ]),
          ].slice(0, 50);
          const addrPref = extractPrefectureFromAddress($content.text());
          if (addrPref) prefecture = addrPref;
        } else {
          // ニュース欄が無いページは従来方式（本文の対象アーティスト照合）にフォールバック
          const bodyText = $d('body').text();
          artistNames = matchArtists(bodyText, targetArtists);
          const addrPref = extractPrefectureFromAddress(bodyText);
          if (addrPref) prefecture = addrPref;
        }
      } catch (e) {
        log(`A detail fetch failed (${detailUrl}): ${e.message}`);
      }
    }

    const slug = detailUrl.split('/').filter(Boolean).pop() ?? slugify(title);
    return {
      externalEventId: `fl_${slug}_${date.replaceAll('-', '')}`,
      title,
      artistNames,
      date,
      venue,
      prefecture,
      ticketUrl: detailUrl,
    };
  }));
  for (const ev of detailed) if (ev) events.push(ev);
  stats.A.count = events.length;
  stats.A.withArtists = events.filter((e) => e.artistNames.length > 0).length;
  return events;
}

// ---------------------------------------------------------------------------
// ソースG: Google ニュース検索RSS
// ---------------------------------------------------------------------------
function googleNewsUrl(query) {
  return `https://news.google.com/rss/search?q=${encodeURIComponent(query)}&hl=ja&gl=JP&ceid=JP:ja`;
}

function parseRssItems(xml) {
  const $ = cheerio.load(xml, { xml: true });
  const items = [];
  $('item').each((_, el) => {
    const $el = $(el);
    items.push({
      title: $el.find('title').first().text().trim(),
      link: $el.find('link').first().text().trim(),
      pubDate: $el.find('pubDate').first().text().trim(),
      description: $el.find('description').first().text().replace(/<[^>]+>/g, ' ').trim(),
      source: $el.find('source').first().text().trim(),
    });
  });
  return items;
}

/** Googleニュースの記事URLを batchexecute で実URLに解決する（ベストエフォート） */
async function decodeGoogleNewsUrl(gnLink) {
  const idm = gnLink.match(/articles\/([^?]+)/);
  if (!idm) return null;
  const id = idm[1];
  const pageHtml = await fetchText(`https://news.google.com/rss/articles/${id}?oc=5&hl=en-US&gl=US&ceid=US:en`, { timeoutMs: 15000 });
  const ts = pageHtml.match(/data-n-a-ts="([^"]+)"/)?.[1];
  const sg = pageHtml.match(/data-n-a-sg="([^"]+)"/)?.[1];
  if (!ts || !sg) return null;
  const payload = ['garturlreq', [
    ['en-US', 'US', ['FINANCE_TOP_INDICES', 'WEB_TEST_1_0_0'], null, null, 1, 1, 'US:en', null, 180, null, null, null, null, null, 0, null, null, [1608992183, 723341000]],
    'en-US', 'US', 1, [1, 1, 1], 1, 1, null, 0, 0, null, 0, id, ts, sg,
  ]];
  const inner = JSON.stringify(['Fbv4je', JSON.stringify(payload), null, 'generic']);
  const body = new URLSearchParams({ 'f.req': JSON.stringify([[inner]]) });
  await acquireSlot();
  let text;
  try {
    const wait = Math.max(0, lastReqAt + 300 - Date.now());
    if (wait) await sleep(wait);
    lastReqAt = Date.now();
    const res = await fetch('https://news.google.com/_/DotsSplashUi/data/batchexecute?rpcids=Fbv4je', {
      method: 'POST',
      headers: { 'User-Agent': UA, 'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8' },
      body,
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    text = await res.text();
  } finally {
    releaseSlot();
  }
  const urls = text.match(/https?:\/\/[^\s"\\]+/g)?.filter((u) => !u.includes('google.') && !u.includes('gstatic')) ?? [];
  return urls[0] ?? null;
}

const GN_TOUR_KEYWORDS = /全国ツアー|ワンマン|対バン|アリーナツアー|来日公演|Zeppツアー|ホールツアー|ツアー|ライブ|公演|フェス/;
const GN_ANNOUNCE_KEYWORDS = /開催決定|開催が決定|開催を発表|出演決定|日程|追加発表|決定/;

async function fetchGoogleNews(targetArtists, stats) {
  const queries = [
    { q: 'site:natalie.mu/music ("全国ツアー" OR "ワンマン" OR "対バン" OR "アリーナツアー" OR "来日公演")', hint: null },
    { q: '("全国ツアー" OR "Zeppツアー" OR "ホールツアー") ("開催決定" OR "日程")', hint: null },
    ...targetArtists.map((a) => ({ q: `"${a}" ("ツアー" OR "ワンマン" OR "ライブ" OR "出演")`, hint: a })),
  ];
  const byTitle = new Map();
  for (const { q, hint } of queries) {
    try {
      const xml = await fetchText(googleNewsUrl(q));
      const items = parseRssItems(xml);
      log(`G query (${q.slice(0, 40)}...): ${items.length} items`);
      for (const it of items) {
        const key = normalize(it.title);
        if (!key) continue;
        if (!byTitle.has(key)) byTitle.set(key, { ...it, hintArtists: hint ? [hint] : [] });
        else if (hint) byTitle.get(key).hintArtists.push(hint);
      }
    } catch (e) {
      log(`G query failed (${q.slice(0, 40)}...): ${e.message}`);
      stats.G.errors = (stats.G.errors ?? 0) + 1;
    }
  }
  const candidates = [...byTitle.values()]
    .filter((it) => GN_TOUR_KEYWORDS.test(it.title))
    .sort((a, b) => new Date(b.pubDate).getTime() - new Date(a.pubDate).getTime())
    .slice(0, 40);
  log(`G candidates: ${candidates.length} (unique articles ${byTitle.size})`);
  stats.G.candidates = candidates.length;

  const events = [];
  const refYear = new Date().getFullYear();
  let decodeTried = 0;
  let decodeOk = 0;
  for (const it of candidates) {
    const cleanTitle = it.source && it.title.endsWith(` - ${it.source}`) ? it.title.slice(0, -(it.source.length + 3)) : it.title;
    const artists = [...new Set([...(it.hintArtists ?? []), ...matchArtists(`${it.title} ${it.description}`, targetArtists)])];
    // 1) タイトル (+description) からの抽出
    let found = extractEventsFromText({
      title: cleanTitle, text: `${it.title} ${it.description}`, artistNames: artists,
      ticketUrl: it.link, idPrefix: 'gn', refYear,
    });
    // 2) 取れなければ上位10件まで元記事の解決＋本文抽出を試みる
    if (found.length === 0 && decodeTried < 10 && GN_ANNOUNCE_KEYWORDS.test(it.title)) {
      decodeTried++;
      try {
        const realUrl = await decodeGoogleNewsUrl(it.link);
        if (realUrl) {
          decodeOk++;
          const html = await fetchText(realUrl, { timeoutMs: 15000 });
          const $ = cheerio.load(html);
          $('script, style, nav, header, footer').remove();
          const bodyText = $('body').text().replace(/\s+/g, ' ').slice(0, 30000);
          const bodyArtists = [...new Set([...artists, ...matchArtists(bodyText, targetArtists), ...extractLineupNames(bodyText)])].slice(0, 50);
          found = extractEventsFromText({
            title: cleanTitle, text: bodyText, artistNames: bodyArtists,
            ticketUrl: realUrl, idPrefix: 'gn', refYear,
          });
        }
      } catch (e) {
        log(`G decode/article failed (${cleanTitle.slice(0, 40)}): ${e.message}`);
      }
    }
    events.push(...found);
  }
  stats.G.decodeTried = decodeTried;
  stats.G.decodeOk = decodeOk;
  stats.G.count = events.length;
  log(`G google-news: ${events.length} events (decode tried=${decodeTried} ok=${decodeOk})`);
  return events;
}

// ---------------------------------------------------------------------------
// ソースB: 音楽ニュース RSS 直接（ナタリー / Skream!）
// ---------------------------------------------------------------------------
const RSS_SOURCES = [
{ name: 'natalie', url: 'https://natalie.mu/music/feed/news'},
// Skream! は公式RSSが確認できない（/rss.xml, /feed 等は 404）。将来用に候補として残す
{ name: 'skream', url: 'https://skream.jp/rss.xml'},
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
const items = parseRssItems(xml);
log(`B ${source.name}: ${items.length} items`);
let candidates = 0;
for (const it of items) {
const text = `${it.title} ${it.description}`;
const artists = matchArtists(text, targetArtists);
if (artists.length === 0) continue; // 対象アーティスト以外はノイズとして除外
const refYear = it.pubDate? new Date(it.pubDate).getFullYear(): new Date().getFullYear();
const found = extractEventsFromText({
title: it.title, text, artistNames: artists,
ticketUrl: it.link, idPrefix: `rss_${source.name}`, refYear: Number.isNaN(refYear)? new Date().getFullYear(): refYear,
});
candidates += found.length;
events.push(...found);
}
log(`B ${source.name}: ${candidates} event candidates`);
stats.B[source.name] = `ok: ${items.length} items, ${candidates} events`;
stats.B.count = (stats.B.count?? 0) + candidates;
return events;
}

// ---------------------------------------------------------------------------
// ソースR: 公開RSS補完（BARKS）
// ---------------------------------------------------------------------------
// 実在確認済み: BARKS https://www.barks.jp/feed/ （www 付きは 301 → barks.jp/feed/、
// content:encoded に本文全文が入る）。
// 未実装（候補のみ）: SPICE https://spice.eplus.jp/rss は HTML を返す（RSSではない）、
// OTOTOY は /rss/ が応答不安定（タイムアウト実測）、激ロックは RSS URL が全て 404。
const COMPLEMENT_RSS = [
{ name: 'barks', url: 'https://www.barks.jp/feed/'},
];

async function fetchComplementRss(source, targetArtists, stats) {
const events = [];
let xml;
try {
xml = await fetchText(source.url, { timeoutMs: 20000});
} catch (e) {
log(`R ${source.name}: FETCH FAILED (${e.message})`);
stats.R[source.name] = `failed: ${e.message}`;
return events;
}
if (!/^\s*<\?xml|^\s*<rss|^\s*<feed/.test(xml)) {
log(`R ${source.name}: response is not RSS/XML`);
stats.R[source.name] = 'failed: not xml';
return events;
}
const $ = cheerio.load(xml, { xml: true});
const items = [];
$('item').each((_, el) => {
const $el = $(el);
const content = $el.find('content\\:encoded').first().text() || $el.find('description').first().text();
items.push({
title: $el.find('title').first().text().trim(),
link: $el.find('link').first().text().trim(),
pubDate: $el.find('pubDate').first().text().trim(),
bodyText: content.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim(),
});
});
log(`R ${source.name}: ${items.length} items`);
for (const it of items) {
const text = `${it.title} ${it.bodyText}`;
if (!/開催|ツアー|ワンマン|公演|ライブ|フェス|対バン/.test(text)) continue;
const artists = matchArtists(text, targetArtists);
// タイトル冒頭「アーティスト名、…」形式なら主語アーティストも候補にする
const lead = it.title.replace(/^【[^】]*】/, '').match(/^([^、，,]{2,30})[、，,]/)?.[1]?.trim();
if (lead &&!/開催|発表|決定|公開|発売|リリース|＜|＞/.test(lead) &&!artists.includes(lead)) artists.push(lead);
const refYear = it.pubDate? new Date(it.pubDate).getFullYear(): new Date().getFullYear();
const found = extractEventsFromText({
title: it.title, text, artistNames: artists,
ticketUrl: it.link, idPrefix: `rss_${source.name}`, refYear: Number.isNaN(refYear)? new Date().getFullYear(): refYear,
compactPairing: true,
});
events.push(...found);
}
log(`R ${source.name}: ${events.length} events`);
stats.R[source.name] = `ok: ${items.length} items, ${events.length} events`;
stats.R.count = (stats.R.count?? 0) + events.length;
return events;
}

// ---------------------------------------------------------------------------
// マージ / クレンジング
// ---------------------------------------------------------------------------
function mergeEvents(existing, collected, manual) {
const map = new Map();
const keyOf = (ev) => `${ev.date}__${normalize(ev.venue)}`;
const add = (ev) => {
if (!ev ||!ev.date ||!ev.venue ||!ev.title) return;
if (ev.date < todayJst()) return; // 過去は除外
const key = keyOf(ev);
const cur = map.get(key);
if (!cur) {
map.set(key, {...ev, artistNames: [...new Set(ev.artistNames?? [])]});
} else {
cur.artistNames = [...new Set([...(cur.artistNames?? []),...(ev.artistNames?? [])])];
if (!cur.prefecture && ev.prefecture) cur.prefecture = ev.prefecture;
if (!cur.ticketUrl && ev.ticketUrl) cur.ticketUrl = ev.ticketUrl;
}
};
// 既存 → manual → 新規収集 の順。externalEventId の重複もキー統合で吸収する
const byId = new Map();
for (const ev of [...existing,...manual,...collected]) {
if (ev?.externalEventId && byId.has(ev.externalEventId)) {
const prev = byId.get(ev.externalEventId);
byId.set(ev.externalEventId, {...prev,...ev, artistNames: [...new Set([...(prev.artistNames?? []),...(ev.artistNames?? [])])]});
} else if (ev?.externalEventId) {
byId.set(ev.externalEventId, ev);
}
}
for (const ev of byId.values()) add(ev);
return [...map.values()].sort((a, b) => a.date.localeCompare(b.date) || a.title.localeCompare(b.title));
}

async function main() {
const startedAt = Date.now();
const stats = { A: { count: 0, error: null}, G: { count: 0}, B: { count: 0}, R: { count: 0}};
const artistsDoc = JSON.parse(await readFile(ARTISTS_PATH, 'utf8'));
const targetArtists = artistsDoc.artists?? [];
const manual = artistsDoc.manual?? [];
log(`target artists: ${targetArtists.join(', ')} / manual: ${manual.length} / today(JST): ${todayJst()}`);

let existing = [];
if (existsSync(OUT_PATH)) {
try {
existing = (JSON.parse(await readFile(OUT_PATH, 'utf8'))).events?? [];
} catch { log('existing public_events.json is broken; starting empty');}
}

const collected = [];
// ソースA: Festival Life
try {
collected.push(...(await fetchFestivalLife(targetArtists, stats)));
} catch (e) {
log(`A Festival Life: UNEXPECTED ERROR (${e.message}) — continuing`);
stats.A.error = e.message;
}
// ソースG: Google ニュース
try {
collected.push(...(await fetchGoogleNews(targetArtists, stats)));
} catch (e) {
log(`G google-news: UNEXPECTED ERROR (${e.message}) — continuing`);
stats.G.error = e.message;
}
// ソースB: ニュースRSS直接
for (const src of RSS_SOURCES) {
try {
collected.push(...(await fetchRssSource(src, targetArtists, stats)));
} catch (e) {
log(`B ${src.name}: UNEXPECTED ERROR (${e.message}) — continuing`);
stats.B[src.name] = `failed: ${e.message}`;
}
}
// ソースR: 公開RSS補完
for (const src of COMPLEMENT_RSS) {
try {
collected.push(...(await fetchComplementRss(src, targetArtists, stats)));
} catch (e) {
log(`R ${src.name}: UNEXPECTED ERROR (${e.message}) — continuing`);
stats.R[src.name] = `failed: ${e.message}`;
}
}
// ソースC: Bandsintown は app_id なしでは 403（実測）のため未実装

const events = mergeEvents(existing, collected, manual);
const out = { updatedAt: nowJstIso(), events};
await mkdir(path.dirname(OUT_PATH), { recursive: true});
await writeFile(OUT_PATH, JSON.stringify(out, null, 2) + '\n', 'utf8');

const withArtists = events.filter((e) => (e.artistNames?? []).length > 0).length;
const elapsed = ((Date.now() - startedAt) / 1000).toFixed(1);
log(`DONE total=${events.length} withArtists=${withArtists} elapsed=${elapsed}s`);
log(` A festival-life=${stats.A.count} (withArtists=${stats.A.withArtists?? 0})${stats.A.error? ` error=${stats.A.error}`: ''}`);
log(` G google-news=${stats.G.count} (candidates=${stats.G.candidates?? 0}, decode ok/tried=${stats.G.decodeOk?? 0}/${stats.G.decodeTried?? 0})${stats.G.error? ` error=${stats.G.error}`: ''}`);
log(` B rss-direct=${stats.B.count?? 0} ${JSON.stringify(stats.B)}`);
log(` R rss-complement=${stats.R.count?? 0} ${JSON.stringify(stats.R)}`);
log(`wrote ${OUT_PATH}`);
}

main().catch((e) => {
// ここに来るのは保存自体の失敗など致命的な場合のみ（ソース失敗では落ちない設計）
console.error('[fetch-events] FATAL', e);
process.exit(1);
});
