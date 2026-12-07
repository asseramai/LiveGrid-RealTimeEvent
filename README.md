# LiveGrid-RealTimeEvent（LiveGrid 公演フィード自動収集）

LiveGrid アプリの共通公演データ `public/data/public_events.json` を、**外部AI API・有料APIキー一切なし**で自動更新するリポジトリです。収集は GitHub Actions 上の Node.js（標準 `fetch` + `cheerio`）だけで完結します。**GitHub Secrets の登録は不要です。**

## 出力フォーマット（LiveGrid アプリ実形式）

アプリ側 `eventSyncService.ts` の `PublicEventItem` に合わせています。

```json
{
  "updatedAt": "2026-12-08T00:22:01+09:00",
  "events": [
    {
      "externalEventId": "fl_go_out_newyear_2026_20261211",
      "title": "GO OUT CAMP 冬 2026",
      "artistNames": [],
      "date": "2026-12-11",
      "venue": "ふもとっぱら",
      "prefecture": "静岡県",
      "ticketUrl": "https://festival-life.com/festival/go_out_newyear_2026"
    }
  ]
}
```

クレンジング規則（`scripts/fetch-events.mjs` 内で実施）:

- 実行日（JST）より過去のイベントは除外し、`date` 昇順でソート
- 重複は「date ＋ 正規化した venue」が一致したら1件に統合し、`artistNames` を重複なくマージ
- 一部ソースが失敗しても全体は止めず、既存 `public_events.json` の有効な未来イベントとマージしてから保存（再実行しても重複しません）

## 収集ソースの実装状況（2026-12-08 実測・正直な記録）

| ソース | 状況 | 内容 |
|---|---|---|
| A: Festival Life 一覧＋詳細 | ✅ **動作** | 一覧 `.card-festival` からフェス名・日程（初日）・会場・都道府県を抽出。詳細ページには出演者一覧の構造化欄が無いため、「最新ニュース」欄のうち対象回の記事（記事日付が公演日の400日以内・過去回の開催日を明記したものを除外）から「A、B、CらN組」等のリスト表記を抽出し、出演アーティストを可能な限り全員 `artistNames` に格納。実測 **54件中17件** にアーティスト入り |
| G: Google ニュース検索RSS | ⚠️ **RSS取得は動作・元記事解決が不可** | クエリ3系統（site:natalie.mu / ツアー汎用 / アーティスト別×6）で記事一覧は取得できる（重複除き765件→候補40件）。しかし元記事URLの解決（batchexecute デコード）が **HTTP 400** で失敗し（curl・fetch とも実測）、タイトルだけでは日付＋会場が確定できる記事が無かったため、登録は **0件**。Actions 環境で解決できる可能性に賭けてコードは残してある |
| B: 音楽ナタリー RSS | ⚠️ **実装済みだが取得不可** | `https://natalie.mu/music/feed/news` は実在するものの、サーバーからの自動取得に対して AWS WAF の Human Verification が **HTTP 405** を返す。スクリプトは失敗をログに残して継続する |
| B: Skream! RSS | ❌ **公式RSSが存在しない** | `https://skream.jp/rss.xml` 等はいずれも 404。候補URLとしてコードに残してある |
| R: BARKS RSS | ✅ **動作** | `https://www.barks.jp/feed/`（content:encoded 本文あり）から、本文中の「日付＋既知会場」が近接するペアを公演として抽出。実測 **18件**（10記事から）。記事本文には公演以外の日付も多いため、ペアリングは近接条件で絞っているが、過去公演の日付が年補完で混ざる等の誤りが残る場合がある |
| R: SPICE / OTOTOY / 激ロック | ❌ **未実装** | SPICE `https://spice.eplus.jp/rss` は HTML を返す（RSSではない）、OTOTOY は `/rss/` が応答不安定（タイムアウト実測）、激ロックは RSS URL が全て 404 |
| C: Bandsintown | ❌ **未実装** | 公開エンドポイントは `app_id` なしでは **HTTP 403**。キー不要では叩けない |

実働ソースは **A（Festival Life）＋ R（BARKS）** です。合計実測（2026-12-08）: **72件 / artistNames 入り 36件 / 実行約22秒**。
対象アーティストのワンマン公演など拾いきれない分は `artists.json` の `manual` で補ってください。

各ソースの成功/失敗と件数がログに出ます。終了コードは、保存自体が失敗した場合のみ非ゼロです。

## 対象アーティストと手入力（artists.json）

- `artists`: RSS記事の公演候補フィルタと、Festival Life 詳細ページでの出演補完に使う名前リスト。追加すれば次回実行から対象になります
- `manual`: API/サイトに載らない公演の手入力補完。形式は出力と同じ `PublicEventItem` 形式で、未来日のものだけがマージされます

```json
{
  "externalEventId": "manual-ellegarden-2027-01-10",
  "title": "ELLEGARDEN ONE MAN LIVE",
  "artistNames": ["ELLEGARDEN"],
  "date": "2027-01-10",
  "venue": "Zepp Nagoya",
  "prefecture": "愛知県",
  "ticketUrl": "https://example.com/"
}
```

## アプリ側「ワンタップ更新」用の PAT 発行手順

LiveGrid アプリの「アーティスト・保存」タブから Actions を手動起動するために使う、**このリポジトリ専用**の Fine-grained PAT の発行手順です（PAT は端末内 IndexedDB に保存し、サーバーには送りません）。

1. GitHub の **Settings → Developer settings → Personal access tokens → Fine-grained tokens → Generate new token**
2. Token name は任意（例: `livegrid-app-dispatch`）、**Expiration は期限付き（90日等）を推奨**
3. **Resource owner** は自分のアカウント、**Repository access** は **Only select repositories** で `LiveGrid-RealTimeEvent` のみを選択
4. **Permissions → Repository permissions → Actions: Read and write** を付与（ワークフローの手動起動＝ workflow_dispatch に必要）
5. 発行されたトークンをアプリ側の設定欄に貼り付ける。トークンはこの README やリポジトリ内には絶対に書かないこと
