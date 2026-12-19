#!/usr/bin/env node
/**
 * LiveGrid 公演フィード収集スクリプト（APIキー完全不要 / Node ESM + cheerio のみ）
 *
 * 収集方針（2026-12-08 最終整理）:
 * 一般公開アプリとして「世の中のライブ・フェス情報をフェアに網羅収集する」ことに
 * 統一し、特定アーティストの個別検索（旧ソースE: artists.json の登録13組を
 * イープラスで個別検索する処理）は完全廃止した。artists.json はもう読み込まない。
 * 収集ソースは無限定・網羅の3本のみ:
 *
 * A: Festival Life フェス一覧 (https://festival-life.com/festival) + 詳細ページ。
 *    一覧は開催日順のため上限9ページまで読み、ページ内の最古日が収集
 *    ウィンドウ（183日）の終端を超えたら打ち切る（先頭3ページだけでは
 *    春以降のフェスが漏れる。2026-12-19実測で拡大）。
 *    全フェスを無限定で登録する。詳細ページには出演者一覧の構造化欄が無いため、
 *    「最新ニュース」欄のうち対象回のものだけから出演者リスト表記
 *    （「A、B、CらN組」等）を抽出して artistNames に付ける。
 *    高速化: 既存JSONに artistNames 入りで存在するイベントは、開催日が
 *    直近2週間以内でない限り詳細ページの再取得をスキップし、キャッシュ値を引き継ぐ。
 * G: イープラス 一般公演一覧（主軸）。sf/search に p_genre_filter=100
 *    （ライブ・コンサート）+ koenKind=1（公演のみ・配信を除外）を付けた
 *    無キーワード検索で、埋め込みJSONから全国の公演を日付順に取得する。
 *    混雑日は先頭20件までしか取れない（HTML検索にページ送り手段が無いため）。
 *    近日は日次で密に、遠日は7〜14日ストライドでサンプリングし、
 *    件数・期間に上限を設ける（定数 EPLUS_GENERAL_* を参照）。
 *    遠日のストライド分は開始日が先に決まるため並列取得する。
 *    ジャンル付与: 検索レコード内にジャンル情報が無い（kanren_genre_list は
 *    null）ため、子ジャンル絞り込み c_genre_filter の和集合検索を別途回し、
 *    detail URL の slug で照合してイープラス公演に genre を付ける。
 *    6ジャンル群を4ビットの重み2符号に割り当て、ビットごとの和集合検索
 *    （c_genre_filter の複数指定は OR になることを実測確認済み）4本で
 *    1アンカー日分のジャンルを特定する。アンカー日は既存JSONで genre 未付与の
 *    イープラス公演が多い日付から選び、実行のたびに対象日が移るため、
 *    回を重ねるほど付与率が上がる。対象外ジャンル（洋楽・K-POP・
 *    ヴィジュアル系・ジャズ等）の公演と Festival Life / BARKS 由来の公演には
 *    genre を付けない（アプリ側で「その他」/タグ判定に回る）。
 * R: 公開RSS補完。BARKS (https://www.barks.jp/feed/) は content:encoded に
 *    本文が入るため日程・会場抽出が可能（実在確認済み）。タイトルが
 *    ライブレポート/MV/リリース等の記事はノイズとして除外する。
 *    SPICE は /rss が HTML を返すため未実装、OTOTOY は応答不安定、
 *    激ロックは RSS URL が 404 のため未実装（いずれも候補としてログのみ）。
 * （旧ソースB: 音楽ナタリーは AWS WAF で取得不可、Skream! は公式RSSなし。
 *   旧ソースC: Bandsintown は app_id 必須（実測 403）。いずれも廃止/未実装。
 *   旧ソースG: Google ニュース検索RSS は元記事URLを解決できず廃止した。）
 *
 * 出力: public/data/public_events.json（LiveGrid アプリ PublicEventItem 形式）
 * { updatedAt, events: [{ externalEventId, title, artistNames, date, venue, prefecture, ticketUrl, genre? }]}
 * （genre はジャンルが確定したイープラス公演にのみ付く任意フィールド）
 *
 * ルール:
 * - 実行日 (JST) より過去のイベントは除外、date 昇順ソート
 * - 重複は「date + 正規化 venue」が一致したら1件に統合し artistNames をマージ
 * - 一部ソースが失敗しても全体は止めない。既存JSONの未来イベントとマージして保存
 * - リクエストはドメイン別スロットル（同ドメイン最大3並列・開始間隔180ms）
 * - 3系統（A/G/R）は Promise.all で並列実行する
 */
import * as cheerio from 'cheerio';
import { readFile, writeFile, mkdir} from 'node:fs/promises';
import { existsSync} from 'node:fs';
import path from 'node:path';
import { fileURLToPath} from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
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
/** YYYY-MM-DD に n 日を加える */
function addDaysYmd(ymd, n) {
const dt = new Date(Date.UTC(+ymd.slice(0, 4), +ymd.slice(5, 7) - 1, +ymd.slice(8, 10) + n));
return `${dt.getUTCFullYear()}-${pad(dt.getUTCMonth() + 1)}-${pad(dt.getUTCDate())}`;
}
/** YYYY-MM-DD → YYYYMMDD */
function ymdCompact(ymd) { return ymd.replaceAll('-', ''); }

// ---------------------------------------------------------------------------
// ドメイン別スロットル付き fetch（同ドメイン最大3並列・開始間隔180ms）
// ドメインごとに制御するので、別ドメイン同士のリクエストは並列に進む
// ---------------------------------------------------------------------------
const DOMAIN_MAX_CONCURRENT = 3;
const DOMAIN_MIN_INTERVAL_MS = 180;
const domainGates = new Map();
function gateFor(host) {
  if (!domainGates.has(host)) {
    domainGates.set(host, { active: 0, lastStart: 0, waiters: [], startChain: Promise.resolve() });
  }
  return domainGates.get(host);
}
async function acquireSlot(host) {
  const g = gateFor(host);
  if (g.active >= DOMAIN_MAX_CONCURRENT) {
    // 空きが出たら releaseSlot が起こす。そのまま枠を引き継ぐので active は変えない
    await new Promise((resolve) => g.waiters.push(resolve));
  } else {
    g.active++;
  }
  // リクエスト開始時刻をドメイン内で直列化し、最小間隔を空ける
  const turn = g.startChain.then(async () => {
    const wait = Math.max(0, g.lastStart + DOMAIN_MIN_INTERVAL_MS - Date.now());
    if (wait) await sleep(wait);
    g.lastStart = Date.now();
  });
  g.startChain = turn.catch(() => {});
  await turn;
}
function releaseSlot(host) {
  const g = gateFor(host);
  const next = g.waiters.shift();
  if (next) next(); // 待機中の取得に枠を引き継ぐ（active は減らさない）
  else g.active--;
}
async function fetchText(url, { timeoutMs = 15000 } = {}) {
  const host = new URL(url).hostname;
  await acquireSlot(host);
  try {
    const res = await fetch(url, {
      headers: { 'User-Agent': UA, Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8', 'Accept-Language': 'ja,en;q=0.7' },
      signal: AbortSignal.timeout(timeoutMs),
      redirect: 'follow',
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.text();
  } finally {
    releaseSlot(host);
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
'O-EAST': '東京都', 'O-WEST': '東京都', 'Pangea': '大阪府', 'ANIMA': '大阪府',
};
const VENUE_NAMES = Object.keys(VENUE_PREFECTURE).sort((a, b) => b.length - a.length);

/** 都市名 → 都道府県（会場文字列が「高松DIME/他」のような複数会場表記で
 *  todofuken_name が空の場合のフォールバック用） */
const CITY_PREFECTURE = {
'高松': '香川県', '広島': '広島県', '札幌': '北海道', '仙台': '宮城県',
'名古屋': '愛知県', '大阪': '大阪府', '神戸': '兵庫県', '京都': '京都府',
'福岡': '福岡県', '金沢': '石川県', '新潟': '新潟県', '静岡': '静岡県',
'岡山': '岡山県', '熊本': '熊本県', '鹿児島': '鹿児島県', '那覇': '沖縄県',
'沖縄': '沖縄県', '松山': '愛媛県', '徳島': '徳島県', '高知': '高知県',
'佐賀': '佐賀県', '長崎': '長崎県', '大分': '大分県', '宮崎': '宮崎県',
'盛岡': '岩手県', '秋田': '秋田県', '山形': '山形県', '郡山': '福島県',
'福島': '福島県', '水戸': '茨城県', '宇都宮': '栃木県', '前橋': '群馬県',
'甲府': '山梨県', '長野': '長野県', '富山': '富山県', '福井': '福井県',
'岐阜': '岐阜県', '津': '三重県', '大津': '滋賀県', '奈良': '奈良県',
'和歌山': '和歌山県', '鳥取': '鳥取県', '松江': '島根県', '山口': '山口県',
'横浜': '神奈川県', '川崎': '神奈川県', '千葉': '千葉県', 'さいたま': '埼玉県',
};

/** 会場文字列から都道府県を推定する。複数会場表記は先頭の会場だけを見る。
 *  (a) 先頭会場トークンを切り出し (b) 会場辞書で部分一致照合
 *  (c) 都市名→都道府県の対応表で照合（先頭一致を優先し、1文字都市は先頭一致のみ） */
function resolvePrefectureFromVenue(venue) {
  if (!venue) return '';
  const first = String(venue).split(/[／\/]/)[0].replace(/他.*$/, '').trim();
  for (const name of VENUE_NAMES) {
    if (first.includes(name)) return VENUE_PREFECTURE[name];
  }
  for (const [city, pref] of Object.entries(CITY_PREFECTURE)) {
    if (first.startsWith(city)) return pref;
  }
  for (const [city, pref] of Object.entries(CITY_PREFECTURE)) {
    if (city.length >= 2 && first.includes(city)) return pref;
  }
  return '';
}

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

/**
* テキスト（記事本文など）から「日付×会場」ペアを展開してイベント化する。
* 日付ごとに、その日付の直後〜次の日付までの範囲にある会場を対応付ける。
* 会場が1つしか無い場合は全日程にその会場を適用する。
*/
function extractEventsFromText({ title, text, artistNames, ticketUrl, idPrefix, refYear, dictVenuesOnly = false, fullDatesOnly = false, compactPairing = false, notBeforeYmd = null }) {
let dates = extractDateMentions(text, refYear).filter((d) => d.ymd >= todayJst());
if (notBeforeYmd) {
// 記事の公開日より前の日付は採用しない（過去公演の言及を拾わないためのガード）
dates = dates.filter((d) => d.ymd >= notBeforeYmd);
}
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
const NAME_REJECT_RE = /開催|発表|決定|追加|公演|日程|会場|チケット|主催|公式|特設|サイト|ツアー|フェス|ライブ|対バン|ワンマン|アリーナ|ホール|スタジアム|ドーム|イベント|プロジェクト|オーディション|優勝|獲得|決定権|第\d+弾|主題歌|ドラマ|放送|配信スタート|^(今年|今回|昨年|来年|本日|当日|同日)は?$|特徴で|並ぶのが|ラインナップに/;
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
// 詳細ページの再取得スキップ: 既存JSONに artistNames 入りで存在するイベントは、
// 開催日が直近2週間以内でない限り詳細ページを取り直さず、キャッシュした
// artistNames（と都道府県）を引き継ぐ。直近分は出演者情報が更新されやすいため再取得する
const FL_DETAIL_CACHE_FRESH_DAYS = 14;
// 一覧は開催日順。先頭3ページだけでは春以降のフェスが漏れるため
// （2026-12-19実測: 2ページ目=2027年1〜2月、6ページ目=4月中旬〜5月、
// DEAD POP FESTiVAL 2027（4/10-11）は5ページ目付近）、上限9ページまで
// 読み、ページ内の最古日が収集ウィンドウ（イープラスと同じ183日）の
// 終端を超えたら打ち切る。応答が遅いことがあるため一覧取得は
// タイムアウト30秒・ページ単位リトライ1回・失敗しても次ページへ継続し、
// 3ページずつ並列に取る（ドメイン別スロットル最大3並列の範囲内）
const FL_MAX_PAGES = 9;
const FL_WINDOW_DAYS = 183;
const FL_LIST_TIMEOUT_MS = 20000;
// 詳細ページ取得は1実行あたり上限を設ける（定期実行は10分まで許容）。
// artistNames 空の公演を最優先し、日付シードのハッシュ順で回すことで
// 遠い日付のフェスも回を重ねれば試行が行き渡る。直近分の再取得
// （キャッシュあり・14日以内）は後回し。全体の時間予算を超えたら打ち切る
const FL_DETAIL_MAX_FETCH = 150;
const FL_DETAIL_TIMEOUT_MS = 20000;
const FL_NEWS_MAX_FETCH = 60; // 詳細ページ内ニュース記事本文の取得上限
const RUN_BUDGET_MS = 540000; // 定期実行10分枠に対する全体予算（書き出し余裕込み）
let runStartedAtMs = Date.now();
function withinBudget(marginMs = 30000) {
  return Date.now() - runStartedAtMs < RUN_BUDGET_MS - marginMs;
}
function rotationKey(str) {
  // 日付シード付き簡易ハッシュ。実行日ごとに順序が回る
  const s = `${todayJst()}|${str}`;
  let h = 0;
  for (let i = 0; i < s.length; i++) h = ((h * 31) + s.charCodeAt(i)) >>> 0;
  return h;
}

async function fetchFestivalLife(stats, flCache) {
  const events = [];
  const cardsAll = [];
  const windowEnd = addDaysYmd(todayJst(), FL_WINDOW_DAYS);
  let pagesFetched = 0;
  outer:
  for (let batchStart = 1; batchStart <= FL_MAX_PAGES; batchStart += 3) {
    const batchPages = [batchStart, batchStart + 1, batchStart + 2].filter((p) => p <= FL_MAX_PAGES);
    const batchHtml = await Promise.all(batchPages.map(async (page) => {
      const url = page === 1 ? 'https://festival-life.com/festival' : `https://festival-life.com/festival/page/${page}`;
      for (let attempt = 1; attempt <= 2; attempt++) {
        try {
          return await fetchText(url, { timeoutMs: FL_LIST_TIMEOUT_MS });
        } catch (e) {
          log(`A Festival Life page${page}: FETCH FAILED attempt${attempt} (${e.message})`);
          if (attempt === 2) { stats.A.error = e.message; return null; }
          await sleep(1000);
        }
      }
      return null;
    }));
    for (let i = 0; i < batchPages.length; i++) {
      const page = batchPages[i];
      const html = batchHtml[i];
      if (!html) continue; // 取得失敗ページは飛ばして次ページへ（全体は落とさない）
      pagesFetched++;
      const $ = cheerio.load(html);
      const cards = $('.card-festival');
      // $ はページごとに使い捨てるので、カード情報（文字列）だけを先に抜いておく
      const pageCards = [];
      cards.each((_, el) => {
        const $el = $(el);
        pageCards.push({
          title: $el.find('.entry-title a').first().text().trim(),
          detailUrl: $el.find('.entry-title a').first().attr('href') ?? '',
          placeText: $el.find('.fest-place').first().text().trim(),
          scheduleText: $el.find('.fest-schedule').first().text().trim(),
        });
      });
      const pageDates = pageCards
        .map((c) => c.scheduleText.match(/(\d{4})\/(\d{1,2})\/(\d{1,2})/))
        .filter(Boolean)
        .map((m) => toYmd(+m[1], +m[2], +m[3]))
        .filter(Boolean)
        .sort();
      log(`A Festival Life page${page}: ${cards.length} cards dates=${pageDates[0] ?? '?'}..${pageDates[pageDates.length - 1] ?? '?'}`);
      if (cards.length === 0) break outer;
      cardsAll.push(...pageCards);
      // 開催日順のため、ページ内の最古日がウィンドウ終端を超えたら以降は対象外
      if (pageDates.length && pageDates[0] > windowEnd) {
        log(`A Festival Life: page${page} earliest ${pageDates[0]} > windowEnd ${windowEnd}, stop paging`);
        break outer;
      }
    }
  }
  stats.A.pages = pagesFetched;
  // カードを公演情報へ変換し、詳細取得の優先順位を付ける。
  // 優先度1: artistNames 空（キャッシュなし）— 日付シードのハッシュ順で回し、
  //          遠い日付のフェスも回を重ねれば試行が行き渡る
  // 優先度2: キャッシュありだが開催直近（14日以内）の再取得
  // キャッシュあり・直近でない公演は詳細を再取得しない
  const freshLimit = addDaysYmd(todayJst(), FL_DETAIL_CACHE_FRESH_DAYS);
  const infos = [];
  for (const card of cardsAll) {
    const { title, detailUrl, placeText, scheduleText } = card;
    if (!title || !scheduleText) continue;
    const dm = scheduleText.match(/(\d{4})\/(\d{1,2})\/(\d{1,2})/);
    if (!dm) continue;
    const date = toYmd(+dm[1], +dm[2], +dm[3]);
    if (!date || date < todayJst()) continue;
    const placeParts = placeText.split(/[\s　]+/).filter(Boolean);
    let venue = placeText;
    let prefecture = extractPrefecture(placeText);
    if (placeParts.length >= 2 && prefecture && normalize(placeParts[0]) === normalize(prefecture.replace(/[県府都道]$/, ''))) {
      venue = placeParts.slice(1).join(' ');
    }
    const slug = detailUrl.split('/').filter(Boolean).pop() ?? slugify(title);
    const externalEventId = `fl_${slug}_${date.replaceAll('-', '')}`;
    const cached = flCache.get(externalEventId);
    infos.push({ title, detailUrl, date, venue, prefecture, externalEventId, cached });
  }
  const queue = infos
    .filter((i) => i.detailUrl && (!i.cached || i.date <= freshLimit))
    .sort((a, b) => {
      const pa = a.cached ? 1 : 0;
      const pb = b.cached ? 1 : 0;
      if (pa !== pb) return pa - pb;
      if (pa === 0) return rotationKey(a.externalEventId) - rotationKey(b.externalEventId);
      return a.date.localeCompare(b.date);
    });
  let detailFetched = 0;
  let detailSkipped = 0;
  let detailDeferred = 0;
  let newsFetched = 0;
  const results = new Map();
  const toEvent = (info, artistNames, prefecture) => ({
    externalEventId: info.externalEventId,
    title: info.title,
    artistNames,
    date: info.date,
    venue: info.venue,
    prefecture,
    ticketUrl: info.detailUrl,
  });
  // 詳細取得が不要な公演（キャッシュで賄える／詳細URLなし）は即確定
  const queueIds = new Set(queue.map((i) => i.externalEventId));
  for (const info of infos) {
    if (queueIds.has(info.externalEventId)) continue;
    if (info.cached) detailSkipped++;
    results.set(info.externalEventId, toEvent(info, info.cached ? [...info.cached.artistNames] : [], info.cached?.prefecture || info.prefecture));
  }
  // 詳細取得は3ワーカーでキューを処理し、取得開始前に時間予算を確認する
  // （全件を一斉に投入すると予算チェックが投入時点で通過してしまうため）
  const fetchQueue = queue.slice(0, FL_DETAIL_MAX_FETCH);
  for (const info of queue.slice(FL_DETAIL_MAX_FETCH)) {
    detailDeferred++;
    results.set(info.externalEventId, toEvent(info, info.cached ? [...info.cached.artistNames] : [], info.cached?.prefecture || info.prefecture));
  }
  let qIndex = 0;
  async function detailWorker() {
    while (qIndex < fetchQueue.length) {
      const info = fetchQueue[qIndex++];
      const { detailUrl, date, cached } = info;
      let prefecture = info.prefecture;
      let artistNames = cached ? [...cached.artistNames] : [];
      if (!withinBudget()) {
        detailDeferred++;
        results.set(info.externalEventId, toEvent(info, artistNames, cached?.prefecture || prefecture));
        continue;
      }
      detailFetched++;
      let dHtml = null;
      for (let attempt = 1; attempt <= 2 && !dHtml; attempt++) {
        try {
          dHtml = await fetchText(detailUrl, { timeoutMs: FL_DETAIL_TIMEOUT_MS });
        } catch (e) {
          log(`A detail fetch failed (${detailUrl}) attempt${attempt}: ${e.message}`);
          if (attempt === 1 && withinBudget()) await sleep(1000);
        }
      }
      if (dHtml) {
        const $d = cheerio.load(dHtml);
        const $content = $d('.entry-content');
        // 「最新ニュース」欄から対象回に関係するものだけを使う（過去回記事の除外条件は従来どおり）
        const newsItems = [];
        $content.find('.news-item').each((_, el) => {
          const $el = $d(el);
          const itemDateRaw = $el.find('.date').first().text().trim();
          const text = $el.text().replace(/\s+/g, ' ').trim();
          const href = $el.find('a').first().attr('href') ?? $el.closest('a').attr('href') ?? '';
          newsItems.push({ itemDateRaw, text, href });
        });
        const eventTime = new Date(`${date}T00:00:00+09:00`).getTime();
        const keptItems = newsItems.filter(({ itemDateRaw, text }) => {
          const im = itemDateRaw.match(/(\d{4})\.(\d{1,2})\.(\d{1,2})/);
          if (im) {
            const itemTime = new Date(`${im[1]}-${pad(+im[2])}-${pad(+im[3])}T00:00:00+09:00`).getTime();
            if (eventTime - itemTime > 400 * 86400000) return false;
          }
          const explicit = extractDates(text, +date.slice(0, 4));
          if (explicit.some((d) => d < todayJst() && d !== date)) return false;
          return true;
        });
        let extracted = [];
        if (keptItems.length) {
          extracted = extractLineupNames(keptItems.map((i) => i.text).join(' ')).slice(0, 50);
          const addrPref = extractPrefectureFromAddress($content.text());
          if (addrPref) prefecture = addrPref;
          // ニュース見出しだけで取れなければ記事本文まで追う（上限・予算内のみ）
          if (extracted.length === 0) {
            for (const item of keptItems.slice(0, 2)) {
              if (!item.href || newsFetched >= FL_NEWS_MAX_FETCH || !withinBudget()) break;
              newsFetched++;
              try {
                const aHtml = await fetchText(item.href, { timeoutMs: FL_DETAIL_TIMEOUT_MS });
                const $a = cheerio.load(aHtml);
                const bodyText = $a('.entry-content').text().replace(/\s+/g, ' ');
                // 誤紐付け防止: 記事本文に公演名（年号除く）か開催日が含まれ、
                // かつ開催年と異なる年の日付だけを扱う記事（過去回・まとめ記事）は除外する
                // 年号込みの公演名か開催日そのものが本文にある場合のみ対象回とみなす
                // （前回開催やまとめ記事の出演者を拾わないため）
                const fullTitle = normalize(info.title);
                const bodyDates = extractDates(bodyText, +date.slice(0, 4));
                const mentionsEvent = (fullTitle.length >= 5 && normalize(bodyText).includes(fullTitle))
                  || bodyDates.includes(date);
                const wrongYearOnly = bodyDates.length > 0
                  && !bodyDates.some((d) => d.slice(0, 4) === date.slice(0, 4));
                if (!mentionsEvent || wrongYearOnly) {
                  log(`A news article skipped (no event mention/wrong year): ${item.href} for ${info.title}`);
                  continue;
                }
                const names = extractLineupNames(bodyText).slice(0, 50);
                if (names.length) { extracted = names; break; }
              } catch (e) {
                log(`A news fetch failed (${item.href}): ${e.message}`);
              }
            }
          }
        } else {
          extracted = extractLineupNames($content.text()).slice(0, 50);
          const addrPref = extractPrefectureFromAddress($d('body').text());
          if (addrPref) prefecture = addrPref;
        }
        if (extracted.length) {
          artistNames = [...new Set([...artistNames, ...extracted])].slice(0, 50);
        }
      }
      results.set(info.externalEventId, toEvent(info, artistNames, prefecture));
    }
  }
  await Promise.all([detailWorker(), detailWorker(), detailWorker()]);
  const detailed = infos.map((i) => results.get(i.externalEventId)).filter(Boolean);
  for (const ev of detailed) if (ev) events.push(ev);
  stats.A.count = events.length;
  stats.A.withArtists = events.filter((e) => e.artistNames.length > 0).length;
  stats.A.detailFetched = detailFetched;
  stats.A.detailSkipped = detailSkipped;
  stats.A.detailDeferred = detailDeferred;
  log(`A Festival Life: detail pages fetched=${detailFetched} skipped(cache)=${detailSkipped} deferred(cap/budget)=${detailDeferred} newsFetched=${newsFetched}`);
  return events;
}

// ---------------------------------------------------------------------------
// ユーティリティ（イープラス埋め込みJSONのデコード／日付セグメント抽出）
// ※ 旧ソースE「アーティスト別キーワード検索」は 2026-12-08 の最終整理で廃止した
// ---------------------------------------------------------------------------
function decodeHtmlEntities(s) {
  return String(s ?? '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&yen;/g, '¥')
    .replace(/&amp;/g, '&');
}

/** 出演者テキストに日付マーカー（■12/12、12月19日 等）が複数ある場合は
 *  対象日のセクションだけを切り出す（別日の出演者を誤登録しないため）。
 *  マーカーが無ければ全文をそのまま返す */
function extractDaySegment(text, ymd) {
  const mo = +ymd.slice(5, 7);
  const d = +ymd.slice(8, 10);
  const markerRe = /(\d{1,2})[/月](\d{1,2})日?/g;
  const marks = [];
  let m;
  while ((m = markerRe.exec(text))) marks.push({ mo: +m[1], d: +m[2], index: m.index });
  if (marks.length < 2) return { scoped: false, text };
  const idx = marks.findIndex((x) => x.mo === mo && x.d === d);
  if (idx < 0) return { scoped: true, text: '' };
  const end = idx + 1 < marks.length ? marks[idx + 1].index : text.length;
  return { scoped: true, text: text.slice(marks[idx].index, end) };
}

// ---------------------------------------------------------------------------
// ソースG: イープラス 一般公演一覧（主軸・無限定の網羅収集）
// ---------------------------------------------------------------------------
// sf/search はキーワード無しでも埋め込みJSONを返す。p_genre_filter=100
// （ライブ・コンサート親ジャンル）+ koenKind=1（公演のみ。配信 Streaming+
// レコードを除外できる）を付けると、実会場の単日公演が日付昇順で並ぶ
// （実測: 対象 10,526 件）。HTML検索にはページ/オフセット指定が無く、
// 1回の検索で取れるのは先頭20件だけのため、koen_from_filter を進めながら
// 日付順にサンプリングする:
// - 実行日から30日以内: 日次で密に進める（混雑日は先頭20件まで）
// - 31〜90日: 7日ストライド / 91日以降: 14日ストライド
// 取り込み上限と対象期間（約6ヶ月）で総量を制御する。他ソース（A/R）の
// 件数はこの上限とは別枠で、既存イベントが上限で押し出されることは無い。
const EPLUS_GENERAL_MAX_EVENTS = 480; // 一般一覧からの取り込み上限（件）
const EPLUS_GENERAL_MAX_PAGES = 90; // 検索ページ数の上限
const EPLUS_GENERAL_WINDOW_DAYS = 183; // 実行日から約6ヶ月先まで
const EPLUS_GENERAL_DENSE_BUDGET = 260; // 近日（密）フェーズの取り込み上限。
// 12月のような繁忙期は密フェーズだけで上限を使い切り遠日が取れなくなるため、
// 予算を使い切ったら残りをストライド（遠日サンプリング）に回す

/** ライブ公演ではない定番ノイズ（イープラス genre=100 にはアイドル等の
 *  ファンイベントも混ざる）。一般一覧ソースでのみタイトルで除外する */
const NON_CONCERT_TITLE_RE = /撮影会|握手会|特典会|サイン会|お渡し会|上映会|舞台挨拶|ファンミーティング/;

/** 出演者テキスト（一般公演用）から出演者名を抽出する。
 *  日別ラインナップ表記は対象日のセクションだけを使い、【…】見出しや
 *  (O.A.) / Guest: 等の注記は取り除く。長文は列挙パターン抽出に切り替える */
function parsePerformerNames(shutuRaw, ymd) {
if (!shutuRaw) return [];
const { text } = extractDaySegment(shutuRaw, ymd);
if (!text) return [];
if (text.length > 1500) return extractLineupNames(text);
const cleaned = text
.replace(/【[^】]*】/g, ' ')
.replace(/[（(]\s*O\.A\.\s*[）)]/gi, ' ')
.replace(/出演者は[^。\n]*[。\n]?/g, ' ');
const names = [];
for (const tok of cleaned.split(/[\n、,，／\/・･＆&]+/)) {
const t = tok.trim().replace(/^(?:Guest|GUEST|ゲスト|出演者?)\s*[:：]\s*/, '').trim();
if (/ください|ご確認|http|オフィシャル|変更となる場合/.test(t)) continue;
// 役割略語だけのトークン（vo/cho/ba/gt/dr/key）や閉じていない括弧を含む断片は落とす
if (/^(?:vo|cho|ba|gt|dr|key)[.．]?$/i.test(t)) continue;
if (/[（(]/.test(t) && !/[）)]/.test(t)) continue;
const name = cleanNameToken(t);
if (/^(?:vo|cho|ba|gt|dr|key)$/i.test(name)) continue;
if (name && !names.includes(name)) names.push(name);
}
return names.slice(0, 30);
}

/** イープラス一般一覧の公演レコード1件をイベントに変換する（対象外なら null） */
function eplusGeneralRecordToEvent(rec, windowEnd) {
const venue = rec.kanren_venue?.venue_name?.trim();
if (!venue || venue === 'Streaming+') return null; // 会場の無い公演（配信のみ等）は対象外
const dm = String(rec.koenbi_term ?? '').match(/^(\d{4})(\d{2})(\d{2})/);
if (!dm) return null;
const date = toYmd(+dm[1], +dm[2], +dm[3]); // 期間公演は初日を採用（単日レコードとマージされる）
if (!date || date < todayJst() || date > windowEnd) return null;

const kogyoName = rec.kanren_kogyo_sub?.kogyo_name_1?.trim() ?? '';
const kogyoName2 = rec.kanren_kogyo_sub?.kogyo_name_2?.trim() ?? '';
const tourName = rec.kanren_tour?.tour_name?.trim() ?? '';
const title = tourName || kogyoName;
if (title && NON_CONCERT_TITLE_RE.test(title)) return null;

const shutuRaw = (rec.kanren_uketsuke_koen_list ?? [])
.map((u) => decodeHtmlEntities(u.shutsuensha ?? ''))
.filter(Boolean)
.join('\n');
const artistNames = parsePerformerNames(shutuRaw, date);
// 出演者欄が空なら、興行名が「空白なしの短い名前」の場合に限りアーティスト名として使う
// （ワンマン公演では興行名＝アーティスト名のことが多い。スペースを含むものは
// イベント名・フェス名の可能性が高いので使わない）
if (artistNames.length === 0 && kogyoName && !/\s/.test(kogyoName)) {
const n = cleanNameToken(kogyoName);
if (n) artistNames.push(n);
}

const slug = String(rec.koen_detail_url_pc ?? '').split('/').filter(Boolean).pop() ?? slugify(title || venue);
return {
externalEventId: `ep_${slug.replace(/[^A-Za-z0-9-]+/g, '-')}`,
title: title || artistNames[0] || venue,
artistNames: [...new Set(artistNames)].slice(0, 30),
date,
venue,
prefecture: rec.kanren_venue?.todofuken_name || resolvePrefectureFromVenue(venue),
ticketUrl: `https://eplus.jp${rec.koen_detail_url_pc}`,
};
}

async function fetchEplusGeneral(stats) {
  const events = [];
  const seenUrls = new Set();
  const today = todayJst();
  const windowEnd = addDaysYmd(today, EPLUS_GENERAL_WINDOW_DAYS);
  const denseUntil = addDaysYmd(today, 30);
  const midUntil = addDaysYmd(today, 90);
  let pages = 0;

  // 1ページ分（開始日 fromYmd 以降の先頭20件）を取得してイベント化する。
  // 失敗時は null、レコード0件なら空の結果を返す
  async function fetchPage(fromYmd) {
    const url = 'https://eplus.jp/sf/search?p_genre_filter=100&koenKind=1'
      + `&koen_from_filter=${ymdCompact(fromYmd)}`;
    let html;
    try {
      html = await fetchText(url, { timeoutMs: 20000 });
    } catch (e) {
      log(`G eplus-general (from=${fromYmd}): FETCH FAILED (${e.message})`);
      stats.G.error = e.message;
      return null;
    }
    const jm = html.match(/<script id="json"[^>]*>([\s\S]*?)<\/script>/);
    if (!jm) { log('G eplus-general: embedded JSON not found'); return null; }
    let data;
    try {
      data = JSON.parse(jm[1].trim()).data;
    } catch { log('G eplus-general: embedded JSON parse failed'); return null; }
    pages++;
    if (pages === 1) stats.G.soKensu = data?.so_kensu ?? 0;
    const records = data?.record_list ?? [];
    stats.G.scanned = (stats.G.scanned ?? 0) + records.length;
    if (records.length === 0) return { records, starts: [], newEvents: 0 };
    const starts = records
      .map((r) => {
        const m = String(r.koenbi_term ?? '').match(/^(\d{4})(\d{2})(\d{2})/);
        return m ? toYmd(+m[1], +m[2], +m[3]) : null;
      })
      .filter(Boolean)
      .sort();
    if (starts.length === 0) return { records, starts, newEvents: 0 };
    let newEvents = 0;
    for (const rec of records) {
      if (events.length >= EPLUS_GENERAL_MAX_EVENTS) break;
      const detailPath = rec.koen_detail_url_pc ?? '';
      if (!detailPath || seenUrls.has(detailPath)) continue;
      seenUrls.add(detailPath);
      const ev = eplusGeneralRecordToEvent(rec, windowEnd);
      if (ev) { events.push(ev); newEvents++; }
    }
    log(`G eplus-general page${pages} (from=${fromYmd}): records=${records.length} range=${starts[0]}..${starts[starts.length - 1]} newEvents=${newEvents} total=${events.length}/${EPLUS_GENERAL_MAX_EVENTS}`);
    return { records, starts, newEvents };
  }

  // フェーズ1（近日・密）: 次ページの開始日が前ページの結果に依存するため逐次進める
  let fromYmd = today;
  while (pages < EPLUS_GENERAL_MAX_PAGES && events.length < EPLUS_GENERAL_MAX_EVENTS) {
    if (fromYmd >= denseUntil) break;
    if (events.length >= EPLUS_GENERAL_DENSE_BUDGET) {
      log(`G eplus-general: dense budget (${EPLUS_GENERAL_DENSE_BUDGET}) reached, switching to stride sampling from ${denseUntil}`);
      break;
    }
    const r = await fetchPage(fromYmd);
    if (!r || r.records.length === 0 || r.starts.length === 0) break;
    const maxStart = r.starts[r.starts.length - 1];
    if (r.starts[0] > windowEnd) {
      log(`G eplus-general: reached window end (${r.starts[0]} > ${windowEnd})`);
      break;
    }
    // 次の開始日: 混雑日は先頭20件で埋まるため最終公演日から再開し、同日だけなら翌日へ
    const allSameDay = r.starts.every((s) => s === maxStart);
    let nextYmd = allSameDay && r.records.length >= 20 ? addDaysYmd(maxStart, 1) : maxStart;
    if (nextYmd <= fromYmd) nextYmd = addDaysYmd(fromYmd, 1);
    fromYmd = nextYmd;
  }

  // フェーズ2（遠日・ストライド）: 開始日は 7日/14日ストライドで先に決まるため並列取得する
  // （ドメイン別スロットルで eplus.jp は最大3並列・間隔180ms に収まる）
  if (events.length < EPLUS_GENERAL_MAX_EVENTS && pages < EPLUS_GENERAL_MAX_PAGES) {
    const strideStarts = [];
    let d = denseUntil;
    while (d <= windowEnd && pages + strideStarts.length < EPLUS_GENERAL_MAX_PAGES) {
      strideStarts.push(d);
      d = addDaysYmd(d, d < midUntil ? 7 : 14);
    }
    await Promise.all(strideStarts.map((s) => fetchPage(s)));
  }

  stats.G.pages = pages;
  stats.G.count = events.length;
  stats.G.withArtists = events.filter((e) => e.artistNames.length > 0).length;
  log(`G eplus-general: ${events.length} events (pages=${pages}, scanned=${stats.G.scanned ?? 0}, so_kensu=${stats.G.soKensu ?? '?'}, window=${today}..${windowEnd})`);
  return events;
}


// ---------------------------------------------------------------------------
// イープラス ジャンル付与（c_genre_filter 和集合検索による照合）
// ---------------------------------------------------------------------------
// アプリのジャンル区分6群への対応。配列順が複数該当時の優先順位
// （特化したジャンルを優先し、ロック/ポップスのような広い区分は後回し）。
// bits は4ビットの重み2符号: 各群にちょうど2ビットを割り当て、ビットごとの
// 和集合検索4本のヒット有無で群を特定する。単一ジャンルの公演は正確に特定でき、
// 複数ジャンル該当（実測で全体の約1%）は候補群の中から優先順位で選ぶ。
// ビット割り当ては、ビットごとの和集合検索の対象総数が偏らないよう
// 大ジャンル（ロック/ポップス）を互いに素なビットに置いて調整してある
// （偏ると密な和集合の先頭20件から小ジャンルの公演が押し出されて拾えない）
const EPLUS_GENRE_GROUPS = [
  { genre: 'パンク・ラウド', codes: [113, 116], bits: 0b1010 }, // パンク･スカ / メタル･ハードコア
  { genre: 'アニソン・声優', codes: [103, 108], bits: 0b0101 }, // アニソン･歌い手･ボカロ / 声優ライブ
  { genre: 'ヒップホップ', codes: [114], bits: 0b0110 }, // ヒップホップ･ラップ
  { genre: 'アイドル', codes: [102], bits: 0b1001 },
  { genre: 'ロック', codes: [112], bits: 0b1100 }, // ロック･バンド･インディーズ
  { genre: 'ポップス', codes: [111], bits: 0b0011 }, // J-POP
];
const EPLUS_GENRE_MAX_ANCHORS = 12; // アンカー日数の上限（×4ビット検索 = 最大48ページ）

/** ジャンル検索のアンカー日を選ぶ。既存JSONで genre 未付与のイープラス公演が
 *  多い日付を優先する（同数なら近い日付）。付与済み日付は次回以降の対象から
 *  外れるため、定期実行を重ねるほど未付与の日付へ対象が移っていく。
 *  既存データが無い初回は実行日からの固定オフセットを使う */
function selectGenreAnchorDates(existing, maxAnchors) {
  const counts = new Map();
  for (const ev of existing) {
    if (!ev?.externalEventId?.startsWith('ep_') || ev.genre) continue;
    if (!ev.date || ev.date < todayJst()) continue;
    counts.set(ev.date, (counts.get(ev.date) ?? 0) + 1);
  }
  const sorted = [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  if (sorted.length > 0) return sorted.slice(0, maxAnchors).map(([d]) => d).sort();
  return [0, 2, 4, 7, 10, 14, 20, 28, 40, 60, 90, 130]
    .slice(0, maxAnchors)
    .map((n) => addDaysYmd(todayJst(), n));
}

/** アンカー日ごとにビット別和集合検索を回し、externalEventId -> genre の
 *  Map を返す。検索はアンカー日以降の先頭20件が対象のため、アンカー日当日の
 *  公演は確実に拾えるが、それ以外の日付の公演はページ範囲に入った場合のみ
 *  拾える（1ビットだけのヒットは特定不能として捨てる） */
async function fetchEplusGenres(stats, anchorDates) {
  const bitQueries = [0b1000, 0b0100, 0b0010, 0b0001].map((bit) => ({
    bit,
    codes: EPLUS_GENRE_GROUPS.filter((g) => g.bits & bit).flatMap((g) => g.codes),
  }));
  const observed = new Map(); // externalEventId -> 観測ビット
  let pages = 0;
  const jobs = [];
  for (const anchor of anchorDates) {
    for (const { bit, codes } of bitQueries) {
      jobs.push((async () => {
        const url = 'https://eplus.jp/sf/search?p_genre_filter=100&koenKind=1'
          + codes.map((c) => `&c_genre_filter=${c}`).join('')
          + `&koen_from_filter=${ymdCompact(anchor)}`;
        let html;
        try {
          html = await fetchText(url, { timeoutMs: 20000 });
        } catch (e) {
          log(`Genre eplus-genre (anchor=${anchor} bit=${bit.toString(2)}): FETCH FAILED (${e.message})`);
          return;
        }
        const jm = html.match(/<script id="json"[^>]*>([\s\S]*?)<\/script>/);
        if (!jm) { log(`Genre eplus-genre (anchor=${anchor}): embedded JSON not found`); return; }
        let data;
        try {
          data = JSON.parse(jm[1].trim()).data;
        } catch { log(`Genre eplus-genre (anchor=${anchor}): embedded JSON parse failed`); return; }
        pages++;
        for (const rec of data?.record_list ?? []) {
          const slug = String(rec.koen_detail_url_pc ?? '').split('/').filter(Boolean).pop();
          if (!slug) continue;
          const id = `ep_${slug.replace(/[^A-Za-z0-9-]+/g, '-')}`;
          observed.set(id, (observed.get(id) ?? 0) | bit);
        }
      })());
    }
  }
  await Promise.all(jobs);

  const genreMap = new Map();
  for (const [id, bits] of observed) {
    const hit = EPLUS_GENRE_GROUPS.find((g) => (bits & g.bits) === g.bits);
    if (hit) genreMap.set(id, hit.genre);
  }
  stats.Genre.anchors = anchorDates.length;
  stats.Genre.pages = pages;
  stats.Genre.observed = observed.size;
  stats.Genre.resolved = genreMap.size;
  log(`Genre eplus-genre: anchors=${anchorDates.length} pages=${pages} observed=${observed.size} resolved=${genreMap.size}`);
  return genreMap;
}

// （旧ソースB「音楽ニュースRSS直接」は 2026-12-08 の最終整理で廃止。RSSは BARKS のみに統一）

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

/** ニュース記事タイトルが「公演発表」ではなくレポート/MV/リリース等の
 *  ノイズ記事かどうか。過去公演の日付が本文に並ぶこれらの記事からは、
 *  年補完で未来化した誤イベントが生まれるためタイトル段階で除外する。
 *  ただし「リリースツアー開催決定」のような公演発表は落とさない */
function isNoiseNewsTitle(title) {
if (/ライブレポート|レポート|インタビュー/.test(title)) return true;
if (/主題歌|ドラマ/.test(title) && !/ツアー|ワンマン|公演|ライブ|フェス|開催/.test(title)) return true;
if (title.includes('MV') || title.includes('リリース')) {
const isAnnouncement = /ツアー|ワンマン|対バン|公演|開催決定|開催を発表/.test(title);
return !isAnnouncement;
}
return false;
}

/** RFC822 等の日付文字列を JST の YYYY-MM-DD に変換する */
function toJstYmd(dateStr) {
const dt = new Date(dateStr);
if (Number.isNaN(dt.getTime())) return null;
return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Tokyo' }).format(dt);
}

async function fetchComplementRss(source, stats) {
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
let droppedByTitle = 0;
let keptItems = 0;
for (const it of items) {
// レポート/MV/リリース等のノイズ記事はタイトルで除外（公演発表は残す）
if (isNoiseNewsTitle(it.title)) {
droppedByTitle++;
log(`R ${source.name}: dropped by title filter: ${it.title.slice(0, 60)}`);
continue;
}
keptItems++;
const text = `${it.title} ${it.bodyText}`;
if (!/開催|ツアー|ワンマン|公演|ライブ|フェス|対バン/.test(text)) continue;
const artists = [];
// タイトル冒頭「アーティスト名、…」形式なら主語アーティストも候補にする
const lead = it.title.replace(/^【[^】]*】/, '').match(/^([^、，,]{2,30})[、，,]/)?.[1]?.trim();
if (lead &&!/開催|発表|決定|公開|発売|リリース|＜|＞/.test(lead) &&!artists.includes(lead)) artists.push(lead);
// artistNames は付加情報: 本文中の出演者列挙（「A、B、CらN組」等）も拾う
// （登録はアーティストで絞り込まない。絞り込みはアプリ側の表示切替で行う）
for (const n of extractLineupNames(text)) if (!artists.includes(n)) artists.push(n);
const refYear = it.pubDate? new Date(it.pubDate).getFullYear(): new Date().getFullYear();
const found = extractEventsFromText({
title: it.title, text, artistNames: artists,
ticketUrl: it.link, idPrefix: `rss_${source.name}`, refYear: Number.isNaN(refYear)? new Date().getFullYear(): refYear,
compactPairing: true,
// 記事の公開日より前の日付は採用しない（過去公演への言及を拾わないガード）
notBeforeYmd: it.pubDate? toJstYmd(it.pubDate): null,
});
events.push(...found);
}
log(`R ${source.name}: ${events.length} events (title filter: dropped=${droppedByTitle}, kept=${keptItems}/${items.length})`);
stats.R.droppedByTitle = (stats.R.droppedByTitle?? 0) + droppedByTitle;
stats.R.keptItems = (stats.R.keptItems?? 0) + keptItems;
stats.R[source.name] = `ok: ${items.length} items (kept ${keptItems}), ${events.length} events`;
stats.R.count = (stats.R.count?? 0) + events.length;
return events;
}

// ---------------------------------------------------------------------------
// マージ / クレンジング
// ---------------------------------------------------------------------------
/** artistNames からゴミトークンを落とす（旧JSONの残存ノイズ対策）。
 *  主題歌/ドラマ系・役割略語のみ・閉じていない括弧を含む断片を除去する */
function scrubArtistNames(names) {
  return [...new Set((names ?? []).filter((n) => {
    const t = String(n ?? '').trim();
    if (!t) return false;
    if (NAME_REJECT_RE.test(t)) return false;
    if (/^(?:vo|cho|ba|gt|dr|key)$/i.test(t)) return false;
    if (/[（(]/.test(t) && !/[）)]/.test(t)) return false;
    return true;
  }))];
}

function mergeEvents(existing, collected) {
const map = new Map();
const keyOf = (ev) => `${ev.date}__${normalize(ev.venue)}`;
const add = (ev) => {
if (!ev ||!ev.date ||!ev.venue ||!ev.title) return;
if (ev.date < todayJst()) return; // 過去は除外
const key = keyOf(ev);
const cur = map.get(key);
const names = scrubArtistNames(ev.artistNames);
if (!cur) {
map.set(key, {...ev, artistNames: names});
} else {
cur.artistNames = [...new Set([...(cur.artistNames?? []), ...names])];
if (!cur.prefecture && ev.prefecture) cur.prefecture = ev.prefecture;
if (!cur.ticketUrl && ev.ticketUrl) cur.ticketUrl = ev.ticketUrl;
if (!cur.genre && ev.genre) cur.genre = ev.genre;
}
};
// 既存 → 新規収集 の順。externalEventId の重複もキー統合で吸収する
const byId = new Map();
for (const ev of [...existing,...collected]) {
if (ev?.externalEventId && byId.has(ev.externalEventId)) {
const prev = byId.get(ev.externalEventId);
byId.set(ev.externalEventId, {...prev,...ev, artistNames: [...new Set([...(prev.artistNames?? []),...(ev.artistNames?? [])])]});
} else if (ev?.externalEventId) {
byId.set(ev.externalEventId, ev);
}
}
for (const ev of byId.values()) add(ev);
const merged = [...map.values()];
// BARKS等のニュース記事由来イベントが既存公演の発表記事である場合、
// 記事タイトルに公演名（正規化6文字以上）が含まれ開催日が一致すれば、
// 記事から抽出した出演者を該当公演へ付与する（誤紐付け防止に日付一致を必須とする）
let rssAttached = 0;
for (const ev of merged) {
  if (!ev.externalEventId?.startsWith('rss_') || !(ev.artistNames ?? []).length) continue;
  const rssTitle = normalize(ev.title);
  for (const target of merged) {
    if (target === ev || target.externalEventId?.startsWith('rss_')) continue;
    if (target.date !== ev.date) continue;
    const t = normalize(target.title);
    if (t.length >= 6 && rssTitle.includes(t)) {
      const before = (target.artistNames ?? []).length;
      target.artistNames = [...new Set([...(target.artistNames ?? []), ...ev.artistNames])];
      if (target.artistNames.length > before) rssAttached++;
    }
  }
}
if (rssAttached) log(`merge: rss artistNames attached to ${rssAttached} existing events`);
return merged.sort((a, b) => a.date.localeCompare(b.date) || a.title.localeCompare(b.title));
}

async function main() {
  const startedAt = Date.now();
  runStartedAtMs = startedAt;
  const stats = { A: { count: 0, error: null }, G: { count: 0 }, R: { count: 0 }, Genre: {} };
  log(`today(JST): ${todayJst()}`);

  let existing = [];
  if (existsSync(OUT_PATH)) {
    try {
      const rawExisting = (JSON.parse(await readFile(OUT_PATH, 'utf8'))).events ?? [];
      // 既存ファイルに残っている可能性があるノイズ（都道府県が空・ノイズタイトル）を
      // 落としてからマージする（旧ノイズの残存防止）
      const droppedExisting = rawExisting.filter((ev) => !ev?.prefecture || isNoiseNewsTitle(ev?.title ?? ''));
      if (droppedExisting.length) log(`sanitized existing JSON: dropped ${droppedExisting.length} stale/noise events`);
      existing = rawExisting.filter((ev) => ev?.prefecture && !isNoiseNewsTitle(ev?.title ?? ''));
    } catch { log('existing public_events.json is broken; starting empty'); }
  }

  // Festival Life 詳細ページの再取得スキップ用キャッシュ（既存JSONから構築する）
  const flCache = new Map();
  for (const ev of existing) {
    if (ev?.externalEventId?.startsWith('fl_') && (ev.artistNames ?? []).length > 0) {
      flCache.set(ev.externalEventId, { artistNames: ev.artistNames, prefecture: ev.prefecture ?? '' });
    }
  }
  log(`FL detail cache: ${flCache.size} events with artistNames`);

  // ソースA/G/R は互いに独立（stats もキー別）のため Promise.all で並列実行する。
  // collected への push 順は A → G → R に保つ
  const collected = [];
  const tAll = Date.now();
  // ジャンル検索のアンカー日は既存JSONから決まるため、3ソースと並列に回せる
  // （eplus.jp のドメインスロットルは一般収集と共有する）
  const genreAnchors = selectGenreAnchorDates(existing, EPLUS_GENRE_MAX_ANCHORS);
  log(`Genre anchors: ${genreAnchors.join(', ')}`);
  const [aEvents, gEvents, rEvents, genreMap] = await Promise.all([
    (async () => {
      try { return await fetchFestivalLife(stats, flCache); }
      catch (e) { log(`A Festival Life: UNEXPECTED ERROR (${e.message}) — continuing`); stats.A.error = e.message; return []; }
    })(),
    (async () => {
      try { return await fetchEplusGeneral(stats); }
      catch (e) { log(`G eplus-general: UNEXPECTED ERROR (${e.message}) — continuing`); stats.G.error = e.message; return []; }
    })(),
    (async () => {
      const evs = [];
      for (const src of COMPLEMENT_RSS) {
        try { evs.push(...(await fetchComplementRss(src, stats))); }
        catch (e) { log(`R ${src.name}: UNEXPECTED ERROR (${e.message}) — continuing`); stats.R[src.name] = `failed: ${e.message}`; }
      }
      return evs;
    })(),
    (async () => {
      try { return await fetchEplusGenres(stats, genreAnchors); }
      catch (e) { log(`Genre eplus-genre: UNEXPECTED ERROR (${e.message}) — continuing`); stats.Genre.error = e.message; return new Map(); }
    })(),
  ]);
  collected.push(...aEvents, ...gEvents, ...rEvents);
  log(`all sources elapsed ${((Date.now() - tAll) / 1000).toFixed(1)}s`);

  let events = mergeEvents(existing, collected);
  // イープラス公演の出演者補足: 詳細ページに静的な出演者情報が無いため、
  // タイトル自体がアーティスト名／対バン表記の場合に限り補う。
  // イベント系キーワードを含むタイトルは対象外（誤認防止）
  const EP_TITLE_EVENT_RE = /ツアー|フェス|FES|FEST|LIVE|ライブ|公演|presents|祭|202\d|ワンマン|ONEMAN|コンサート|PARTY|パーティー|生誕|周年|発表会|EXPO|SUMMIT|JAM|SONIC|COUNTDOWN|CIRCUIT|サーキット|対バン|vs|VS|〜|～|「|」|「|」|\(|（|\/|・|tour|Tour|TOUR|Show|SHOW|Night|NIGHT|Vol|vol|第\d|記念|特別|単独|来日|凱旋|卒業|引退|デビュー|リリース|発売|映画|舞台|朗読|落語|お笑い|寄席|演劇|ミュージカル|バレエ|オペラ|交響|管弦|ピアノ|リサイタル|歌謡|演歌|民謡|ジャズ|JAZZ|クラシック|個展|イベント|MARKET|フィルム|歌劇|Prod\.|20th|PLUS|Christmas|クリスマス|Birthday|Anniversary|anniversary|Premium|PREMIUM|Billboard|Dinner|ディナー/i;
  let epTitleFilled = 0;
  for (const ev of events) {
    if (!ev.externalEventId?.startsWith('ep_')) continue;
    const title = String(ev.title ?? '').replace(/\s+/g, ' ').trim();
    const names = ev.artistNames ?? [];
    // 対バン表記「A × B」で片方しか入っていないケースを補う
    const xm = title.match(/^(.{2,30}?)\s+×\s+(.{2,30})$/);
    if (xm && !EP_TITLE_EVENT_RE.test(title)) {
      const parts = [xm[1].trim(), xm[2].trim()].map((p) => cleanNameToken(p)).filter(Boolean);
      if (parts.length === 2) {
        const mergedNames = [...new Set([...names, ...parts])];
        if (mergedNames.length > names.length) { ev.artistNames = mergedNames; epTitleFilled++; continue; }
      }
    }
    if (names.length === 0 && title.length >= 2 && title.length <= 32 && !EP_TITLE_EVENT_RE.test(title)) {
      const n = cleanNameToken(title.replace(/&amp;/g, '&'));
      if (n) { ev.artistNames = [n]; epTitleFilled++; }
    }
  }
  if (epTitleFilled) log(`ep title fallback: filled artistNames for ${epTitleFilled} events`);
  // 最終ガード: 都道府県が空のイベントは書き出さない
  const droppedNoPref = events.filter((e) => !e.prefecture);
  if (droppedNoPref.length) {
    log(`dropped ${droppedNoPref.length} events with empty prefecture: ${droppedNoPref.map((e) => `${e.date} ${e.venue}`).join(' / ')}`);
    events = events.filter((e) => e.prefecture);
  }
  // ジャンル付与: 確定したイープラス公演にのみ genre を付ける。
  // 既存JSONから引き継いだ genre は保持し、他ソース由来には付けない
  let genreTaggedNow = 0;
  for (const ev of events) {
    if (!ev.externalEventId?.startsWith('ep_')) { delete ev.genre; continue; }
    if (!ev.genre && genreMap.has(ev.externalEventId)) {
      ev.genre = genreMap.get(ev.externalEventId);
      genreTaggedNow++;
    }
    if (!ev.genre) delete ev.genre;
  }
  const out = { updatedAt: nowJstIso(), events };
  await mkdir(path.dirname(OUT_PATH), { recursive: true });
  await writeFile(OUT_PATH, JSON.stringify(out, null, 2) + '\n', 'utf8');

  const withArtists = events.filter((e) => (e.artistNames ?? []).length > 0).length;
  const elapsed = ((Date.now() - startedAt) / 1000).toFixed(1);
  log(`DONE total=${events.length} withArtists=${withArtists} elapsed=${elapsed}s`);
  log(` A festival-life=${stats.A.count} (withArtists=${stats.A.withArtists ?? 0}, pages=${stats.A.pages ?? 0}, detailFetched=${stats.A.detailFetched ?? 0}, detailSkipped=${stats.A.detailSkipped ?? 0})${stats.A.error ? ` error=${stats.A.error}` : ''}`);
  log(` G eplus-general=${stats.G.count} (withArtists=${stats.G.withArtists ?? 0}, pages=${stats.G.pages ?? 0}, scanned=${stats.G.scanned ?? 0}, so_kensu=${stats.G.soKensu ?? '?'})${stats.G.error ? ` error=${stats.G.error}` : ''}`);
  log(` R rss-complement=${stats.R.count ?? 0} ${JSON.stringify(stats.R)}`);
  const epEvents = events.filter((e) => e.externalEventId?.startsWith('ep_'));
  const epWithGenre = epEvents.filter((e) => e.genre);
  const genreCounts = {};
  for (const e of epWithGenre) genreCounts[e.genre] = (genreCounts[e.genre] ?? 0) + 1;
  const genreRate = epEvents.length ? ((epWithGenre.length / epEvents.length) * 100).toFixed(1) : '0.0';
  log(` Genre eplus-genre=${JSON.stringify(genreCounts)} taggedNow=${genreTaggedNow} epWithGenre=${epWithGenre.length}/${epEvents.length} (${genreRate}%) anchors=${stats.Genre.anchors ?? 0} pages=${stats.Genre.pages ?? 0}${stats.Genre.error ? ` error=${stats.Genre.error}` : ''}`);
  log(`wrote ${OUT_PATH}`);
}

main().catch((e) => {
// ここに来るのは保存自体の失敗など致命的な場合のみ（ソース失敗では落ちない設計）
console.error('[fetch-events] FATAL', e);
process.exit(1);
});
