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
| A: Festival Life 一覧 | ✅ **動作・取得できている** | `https://festival-life.com/festival`（＋ `/page/2`, `/page/3`）の `.card-festival` カードからフェス名・日程（初日）・会場・都道府県を抽出。詳細ページ本文に対象アーティスト名が含まれる場合は `artistNames` に補完。初回実測で **54件** 取得 |
| B: 音楽ナタリー RSS | ⚠️ **実装済みだが取得不可** | `https://natalie.mu/music/feed/news` は実在するものの、サーバーからの自動取得に対して AWS WAF の Human Verification が **HTTP 405** を返す（このマシン・通常の fetch とも確認済み）。GitHub Actions からも同様に弾かれる可能性が高い。スクリプトは失敗をログに残して継続する |
| B: Skream! RSS | ❌ **公式RSSが存在しない** | `https://skream.jp/rss.xml`・`/feed`・`/news/feed` 等はいずれも 404、トップページにも RSS の `link rel=alternate` なし。候補URLとしてはコードに残してあるが、現状は取得できない |
| C: Bandsintown | ❌ **未実装** | 公開エンドポイントは `app_id` なしでは **HTTP 403**（explicit deny、実測）。キー不要では叩けないため実装していない |

つまり現時点の実働ソースは **A（Festival Life）のみ** です。そのため `artistNames` が入るのは、詳細ページ本文に対象アーティスト名が載っているフェスだけです（初回実測: 54件中2件 — MERRY ROCK PARADE 2026 → 10-FEET、VIVA LA ROCK 2027 → ELLEGARDEN）。対象アーティストのワンマン公演などは当面 `artists.json` の `manual` で補ってください。

## セットアップ手順（初回だけ）

1. GitHub でリポジトリ `LiveGrid-RealTimeEvent` を作成する（Public 推奨）
2. この一式をリポジトリのルートにそのまま push する
3. リポジトリの **Settings → Actions → General → Workflow permissions** を **Read and write permissions** にして保存する（ワークフロー側にも `permissions: contents: write` を宣言済み）
4. **Actions** タブで `Update LiveGrid events` を開き、**Run workflow** を1回手動実行する
5. `public/data/public_events.json` がコミットされ、件数が増えていることを確認する

定期実行は1日3回（JST 08:00 / 12:00 / 20:00、cron は UTC で `0 23 * * *` / `0 3 * * *` / `0 11 * * *`）。差分がある場合のみ `github-actions[bot]` が自動コミット＆プッシュします。Firebase Hosting への自動デプロイは未連携のため入れていません（ワークフロー内に任意としてコメント記載）。

## ローカルでの実行・テスト

```bash
npm ci
npm run fetch   # = node scripts/fetch-events.mjs
```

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
