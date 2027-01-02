# architecture/

馬可無序（makamujo）のエンジニアリング向け設計・契約ドキュメント置き場。

既存の [`docs/`](../docs/) はランディングページ用の静的資産専用である。ここに Markdown の設計文書を混ぜない。

設計文書は原則このファイルにまとめる。個別の設計 Markdown は増設しない。

## 文書一覧

| ファイル / 領域                                                  | 内容                                                                                                                                                                                                   |
| ---------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| [domain-model-redesign.md](./domain-model-redesign.md)           | 配信エージェント BC 再設計（#463 マージ済）。CommentPipeline / silence / Publication                                                                                                                   |
| [console-domain-model.md](./console-domain-model.md)             | **管理コンソール BC**（Access / Status plan）。UI は `console/src`、純関数は `lib/domain/console`                                                                                                      |
| [統計の読み取り](#統計の読み取り)                                | 配信ページを描画して統計行を読む。視聴者数 / コメント数 / ニコニコ広告ポイント / ギフトポイント                                                                                                        |
| [配信画面の停止回復](#配信画面の停止回復)                        | 配信ページの描画した映像の動きを測り、複数周期静止し続けた合成出力を systemd 再起動で回復する                                                                                                          |
| コメント・番組情報のVPS単体での取得                              | コメントと番組情報を配信ページ（放送者ログイン状態）から読む経路の契約                                                                                                                                 |
| `legacy` vs `main`                                               | orphan main の差分整理と取り込み方針は本 README の実装マップで追跡する（個別文書は持たない）                                                                                                           |
| [legacy-vs-main-integration.md](./legacy-vs-main-integration.md) | **`legacy` vs `main` 差分整理と取り込み方針**（orphan main、port 済み/未着手）                                                                                                                         |
| [markov-cli.md](./markov-cli.md)                                 | **markov CLI**（`tools/markov/`）。git `parse-options` と同じ「1 コマンド 1 ファイル、そのコマンドのオプション表だけ解析する」形。表は `--help` の出力（[表の確認方法](./markov-cli.md#表の確認方法)） |

## 読み方（実装エージェント向け）

1. 振る舞い変更はしない。観測可能な契約は設計書の characterization / observables 節に従う。
2. **配信エージェント**（#463 済）: `lib/Agent/index.test.ts` と CommentPipeline / `speechable` がゴールデン。
3. **管理コンソール**（継続）: `lib/domain/console/*` の純関数 + 既存 `console/src` / integration テストがゴールデン。
4. `docs/` は静的サイト専用。設計 Markdown は `architecture/` のみ。

## 統計の読み取り

視聴者数 / コメント数 / ニコニコ広告ポイント / ギフトポイントを
**配信ページをブラウザで描画し、画面に表示されている値**として読む経路の契約。
タイトル / 開始時刻 / 放送状態 / 番組 URL は対象外で、従来どおり
わんコメ（`POST /api/meta`）の値を公開する。

### なぜレンダリングが必要か（確定）

- 配信ページの統計行は HTML では全て `-` プレースホルダ（`data-blank="true"`）である。
- 実値は unama WebSocket の `dwango.nicolive.chat.data.Statistics`
  （`viewers` / `comments` / `ad_points` / `gift_points`）をページの JS が受けて
  埋める。HTML に `adPoint` / `giftPoint` は **0 箇所**しか存在しない。
- HTTP で完結する統計 API は存在しない。`/api/live/{lv}/program` 等は 404、
  `pollingApiBaseUrl`（`papi.live.nicovideo.jp`）は `/api/relive/notifybox.*` 専用。
- よって「ページが表示している値」は JS 実行後の DOM にしか無い。

### 読む値

| 指標                                            | ページ上の枠         |
| ----------------------------------------------- | -------------------- |
| 視聴者数 → `niconama.meta.total.listeners`      | `watch-count-item`   |
| コメント数 → `commentCount`                     | `comment-count-item` |
| ニコニコ広告ポイント → `niconama.meta.total.ad` | `nicoad-count-item`  |
| ギフトポイント → `niconama.meta.total.gift`     | `gift-count-item`    |

ページが数値を出している項目はそれを公開する。ページが `-` の項目は
PUT / POST（`POST /api/meta`）にある値を消さない。どちらも無い項目は
直前に自己収集した値を残す。一度も値が無い項目だけキーを出さない
（コンソールは `formatMetricValue(undefined) === "-"`、オーバーレイは `0` 扱い）。
`POST /api/meta` が `niconama` を含まない更新は、直前の番組情報を残す。

### モジュール

| モジュール                                           | 層               | 役割                                                                                               |
| ---------------------------------------------------- | ---------------- | -------------------------------------------------------------------------------------------------- |
| `lib/domain/broadcasting/watchPageStatistics.ts`     | domain（純関数） | 統計行の表示テキスト → 数値（`-` / `,` / `万` / `億` 対応）                                        |
| `lib/domain/publication/assemblePublishedPayload.ts` | domain（純関数） | ページの数値だけ統計を更新し、PUT / POST に無い項目は消さない                                      |
| `composition/watchPageBrowser.ts`                    | composition      | ブラウザ実体の契約（`open` / `read` / `isAlive` / `discard`）と生読み取りの変換。Playwright 非依存 |
| `composition/chromiumWatchPageBrowser.ts`            | composition      | Playwright（Chromium）実装。**必要なときだけ動的 import**                                          |
| `composition/watchPageStatisticsSource.ts`           | composition      | 環境変数・採取周期・ブラウザの生存確認と作り直し・失敗ログ。`index.ts` はこれを 1 回呼ぶだけ       |

差し替え口は URL ではなく `createBrowser`（ブラウザ実体そのもの）。

### 環境変数

| 変数                                   | 既定                              | 意味                                                                                                             |
| -------------------------------------- | --------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| `NICONAMA_WATCH_PAGE_READ_INTERVAL_MS` | `30000`                           | 採取周期。ページは 30〜60 秒粒度なのでこれより短くしても無駄                                                     |
| `NICONAMA_WATCH_PAGE_URL`              | `DEFAULT_NICONAMA_WATCH_PAGE_URL` | **テスト専用の差し替え口**。本番で読むページはコードに固定している                                               |
| `NICONAMA_WATCH_PAGE_DISABLED`         | （未設定 = 有効）                 | `1` でブラウザ経路を起動しない。ブラウザを使わないテストが設定する（無効時は `POST /api/meta` へフォールバック） |

### ブラウザ操作の契約

- ページは**一度だけ開き、以降は開いたまま**統計行の表示テキストを読み直す
  （ページ自身が WebSocket で更新するため）。採取周期ごとに再読み込みはしない。
- **読み取りに失敗しても開いたページは捨てない。** 普通に視聴するときと同じで、
  ページは開いたら開きっぱなしにする。失敗はログに出し、公開中の値は直前の
  ものを保つ。次の採取では開いたままのページを読み直す。
- ブラウザ実体（Chromium プロセス / ページが落ちた）か、`open` に失敗したとき
  だけ作り直す。実体の生死は `WatchPageBrowser.isAlive()`（`open` / `read` /
  `discard` と同じ契約）で判定し、`open` に失敗した実体は source 側が破棄する。
  作り直しのときだけページを開くので、生きている間は開き直さない。
- 統計行そのものが無いページ（空 / エラーページ / JS 実行前）では `read()` が
  throw し、値を出さない。空の読み取りを「配信終了」と誤解させないため。
- 失敗ログは source 側でスロットルする（1 回目の直後と、その後は 10 回ごと）。

### 検証

- 純関数と採取ループは単体テストで覆う（ブラウザ不要）。
- 配信ページの描画経路は `tests/integration/watch-page-statistics.test.ts`。
  配信ページの代わりにローカル HTTP サーバを立て、JS が値を描き換える実際の
  ページと同じ挙動を再現する。Chromium が起動できない環境では skip する
  （CI は `pretest:e2e` 相当で Chromium を用意している）。

## コメント・番組情報のVPS単体での取得

issue #1741: コメントと番組情報を、放送者としてログインした配信ページを
Chromium 実ブラウザで開いて VPS 単体で読む。既存のコメントパイプライン
（`CommentApplicationService.listen`）へそのまま流す。コメントの
投稿 / 放送者操作の自動化は非対象。

### 調査結果（実装前提。実機未検証項目あり）

- **読める `CommentData` 相当**（`lib/domain/comments/watchPageComments.ts`
  の `toWatchPageCommentData`）: `comment`（NFC 正規化 + trim）、`anonymity`、
  `name`、`userId`、`no`、`hasGift`、`isOwner`、ギフトの贈り主
  （`origin.message.gift.advertiserName`）。匿名コメントは `anonymity: true`
  で `userId` を保存しない（既存ポリシーのまま）。ページが匿名フラグを出す
  場合は `a:` ハッシュの `userId` 自体を読まない。DOM フォールバック時は
  名前 / `userId` が取れないので匿名として扱い、警告を 1 回出す。
- **システムメッセージの判別**: 行の `data-comment-type`（`nicoad` / `gift` /
  `operator` など）と本文の併用。クルーズ / 終了1分前 / 広告完了は NFKC 正規化 +
  空白圧縮後にパターン照合する（表記ゆれを吸収するが、実ページ文面は未検証）。
  判別したものは `userId: "onecomme.system"` を付け、既存のシステム発話処理
  （`lib/domain/comments/SystemSpeechScripts.ts`）に委譲する。判別できない型は
  `chat` として本文をそのまま渡し、未知の型名は 1 種類につき 1 回 warn する
  （黙って `system` 扱いしない）。
- **番組情報**: 配信ページの `<script id="embedded-data" data-props="...">`
  の JSON から `program`（`nicoliveProgramId` / `title` / `status` / 開始時刻 /
  `watchPageUrl` / `supplier.programProviderId`）と `user.isLoggedIn` を読む。
  `status === "ON_AIR"` を `isLive === true`、明示的な非 `ON_AIR` を
  `isLive === false`、`status` 欠落/空は `isLive === undefined`（既存状態を
  壊さない）とする。開始時刻の単位は未検証（現実装は Unix 秒を想定）。
- **コメント行の読取**: 行は React 描画で、生 HTML に本文が無い。行の祖先
  React fiber が持つ `resource`（`text` / `name` / `no` / `time` / `type` /
  `isNew` / `userId` / `id` などの accessor）から読む。壊れたときだけ DOM の
  `.comment-text` / `.comment-number` へフォールバックする（名前 / ユーザー ID は取れない）。
  行数と列挙できたコメント数の乖離、DOM フォールバック、未知の型は warn で
  可視化する。
- **未検証（実機確認が必要）**: signed-in DOM の実構造、React fiber の
  `resource` 形状、`data-comment-type` の実値、埋め込み JSON の項目名・開始時刻
  の単位、コメント一覧の仮想化/自動スクロール/MutationObserver の要否、
  番組切り替え時のページ挙動（同一タブ遷移 / 開き直し要否）。

### 契約（モジュール）

| モジュール                                           | 層               | 役割                                                                                                                                                                                                                                               |
| ---------------------------------------------------- | ---------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `lib/domain/broadcasting/watchPageProgram.ts`        | domain（純関数） | `parseWatchPageProgram` / `watchPageProgramKey` / `normalizeProgramUrl`。埋め込み JSON から番組情報を取り出す                                                                                                                                      |
| `lib/domain/comments/watchPageComments.ts`           | domain（純関数） | `RawWatchPageComment`、分類（`classifyWatchPageComment`）、`CommentData` 変換（`toWatchPageCommentData` / `toWatchPageAgentComments`）、`advanceCommentCursor` / カーソル型                                                                        |
| `lib/application/commentCursorStore.ts`              | application      | コメントカーソルの `var/comment-cursor.json` へのロード / アトミック保存                                                                                                                                                                           |
| `composition/commentPageBrowser.ts`                  | composition      | ブラウザ実体の契約（`open` / `read` / `isAlive` / `discard`）                                                                                                                                                                                      |
| `composition/chromiumCommentPageBrowser.ts`          | composition      | Playwright 実装。永続プロファイルと Chromium プロセスの所有者。headed で表示 `:11` に起動し、CDP エンドポイントを `var/` に公開する。React fiber の `resource` から読む（DOM フォールバック付き）。サインアウト検知                                |
| `lib/Browser/commentBrowserEndpoint.ts`              | lib              | 常駐コメントブラウザの CDP エンドポイント（`var/niconama-comment-browser.json`、localhost のみ）の読み書きと、同一プロファイル / 生存 PID / `DevToolsActivePort` の検証                                                                            |
| `composition/niconamaCommentSource.ts`               | composition      | 採取ループ。ページは開いたまま読み直し、読み取り失敗しても開いたまま。ブラウザ実体 / `open` 失敗で作り直し。オフライン / 未読の間は指数バックオフで開き直し。カーソル進捗を永続化し、新着コメントを `onComments` へ渡す。番組変化は `onProgram` へ |
| `lib/domain/publication/assemblePublishedPayload.ts` | domain（純関数） | `watchPageProgramToPublished` / `mergeWatchPageProgramInfo` / `mergePublishedProgramInfo`。watch ページの番組情報を公開ペイロードの `niconama` へ反映                                                                                              |

`index.ts` が `startNiconamaCommentSource` を 1 回呼び、新着コメントは
`AgentComment[]`（各要素の `data` が `CommentData`）にして
`agent.postComments` へ渡す。これは PUT / と同じ経路で
`CommentApplicationService.listen` に届く。番組情報は
`streamer.applyProgramInfo` と公開ペイロードへ反映する。`onProgram` で読めた番組情報は
`getCurrentStreamPayload` でもマージされる（`POST /api/meta` が持たない
項目を補う）。

### 実機確認チェックリスト（デプロイ後に実放送で確認）

本番 unit は `NICONAMA_COMMENT_SOURCE_ENABLED=1` を設定済みなので、
マージ＝デプロイで有効になる。以下はデプロイ後の実放送で確認し、結果を
この節へ追記する運用にする（コードの既定は無効のままで、有効化は unit が
明示的に行う）。

- [ ] 放送者ログイン状態の配信ページでコメント一覧 DOM から `CommentData` 各項目が取れるか（`comment` / `no` / `name` / `anonymity` / `isOwner` / `userId` / `hasGift`）
- [ ] 匿名コメントで `a:` ハッシュ等の個人識別情報を保存しないこと（現行挙動維持）
- [ ] システムメッセージ（ニコニ広告完了/広告主名、ギフト/贈り主名、クルーズ、終了1分前）の実文面と `data-comment-type` 実値
- [ ] 番組情報（タイトル/番組URL・ID/開始時刻/放送中判定）が埋め込み JSON から取れるか、開始時刻の単位
- [ ] コメント一覧の仮想化・古いコメント間引き・自動スクロール要否・MutationObserver で追従できるか
- [ ] 番組切り替え（同一タイトル次枠）時のページ挙動（自動遷移/開き直し要否）
- [ ] `reserve.ts` が常駐ブラウザへ CDP 接続して実行でき、実行中もコメント取得が止まらない（終了後も常駐ブラウザとコメントタブが残る）
- [ ] signed-out 検知後、noVNC（`:11`）の同じブラウザで新しいタブを開いて再ログインすると、コメントタブはそのまま取得を再開し、サインイン復帰後に noVNC ビューアだけが止まる（表示 `:11` と常駐ブラウザは残る）
- [ ] 既存 PUT コメント投入経路との二重処理が起きないこと（本機能有効時は PUT を無効化）

**結果（2026-12-12 時点）**: 未実施。デプロイ後に実放送で上記を確認し、
結果をここへ追記する。問題が出た場合は下の「切り戻し」で PUT / 経路へ戻す。

### カーソル契約

- カーソルは `var/comment-cursor.json`（`COMMENT_CURSOR_BASENAME`）に
  `{ programId?, latestCommentNo, recentCommentIds[] }` で永続化する。
  壊れたファイルは warn して新規扱い（再処理を防ぐ保証はしない）。
- 永続カーソルがまったく無い（初回起動）ときは backlog（画面に残っている
  コメント）を無視し、カーソルだけ現在位置へ進める。ページが新着印
  （`isNew`）を付けた行だけは拾う。
- 番組が切り替わった（別番組のカーソルが残っている）ときは、画面に残って
  いるコメントは新しい番組のものなので、最初の一群も落とさずに流す。
- 同じ番組では、コメント番号がカーソルより大きい行、または新着印
  （`isNew`）の行を新着として DOM の並び順で流す。番号を持たないシステム
  メッセージは `recentCommentIds` で重複を防ぐ。`recentCommentIds` は
  最大 1024 件で、**新しい側**を残す。
- 行は描画済みなのに `resource` が空、という周期ではカーソルを番組へ
  結び付けない。次に列挙できた最初の一群は、ページを開いた後に届いたもの
  として流す（最初のコメントを取りこぼさない）。
- カーソルは配信より先に永続化する。保存に失敗したらその周期は配信しない
  （次周期で再試行できる）。配信に失敗したらカーソルを保存前へ戻して次周期で
  拾い直す。
- カーソルの保証は **at-most-once 寄り**: 保存後・配信前のクラッシュではその
  一群が失われ得る。`onComments` が部分処理後に例外を投げた場合はカーソルを
  戻すため、再試行で二重処理になり得る。二重学習・二重発話を避けることを
  優先した設計で、厳密な exactly-once は保証しない。
- コメントは数秒程度の遅延で拾う（既定 2 秒）。次枠はページの WebSocket
  更新で増えるため、次の周期で拾う。コメント番号は単調増加とは限らない。

### プログラム遷移

- プログラムの signature（`watchPageProgramKey` + `isLive` + `title` +
  `url` + `startTime`）が変わったときだけ `onProgram` を呼ぶ。
- オンライン中のみコメント処理する。明示的にオフライン（`isLive=false`）では
  `streamer.applyProgramInfo` が現在の番組を閉じる。`status` が読めない
  （`isLive=undefined`）周期では閉じない。
- ページが読めない（ログインページ / エラーページ / JS 実行前、埋め込み
  番組情報なし）ときは `onProgram` を呼ばず、既存の番組状態を壊さない。
- 公開ペイロードへの反映は `mergeWatchPageProgramInfo` で、POST /api/meta が
  持たない項目だけを補う。番組 URL が変わったときだけページ側の値を採用する。
  数値統計（`total`）は落とさない。
- オフライン表示中 / ページが読めない間はページを開き直して次枠を待つが、
  再オープンが続くと間隔を 2 倍ずつ指数バックオフする（初期 120 秒、上限
  60 分）。生放送を読めた時点で初期間隔へ戻す（#1931: 高負荷下での
  再読込 111 回がさらに負荷を上げるループを断つ）。

### プロファイル共有とサインアウト検知

- **常駐コメントブラウザが永続プロファイルと Chromium プロセスの唯一の所有者**
  になる。プロファイルは既定 `./playwright/.auth/`
  （`NICONAMA_COMMENT_PROFILE_DIR` で上書き可）。起動 / 破棄は
  `composition/chromiumCommentPageBrowser.ts` が管理し、`bin/x/reserve.ts`
  はプロファイルを開かない。
- ブラウザは **headed** で表示 `:11`
  （`makamujo-login-xvfb.service` / noVNC）に起動する。表示 `:10`（配信）は
  OBS とゲームのためのものなので共有しない。コメントのタブは開いたまま、
  人間は同じブラウザの**新しいタブ**で再ログインする。
- ブラウザは CDP エンドポイントを `var/niconama-comment-browser.json`
  （`127.0.0.1` のみ、mode 0600）に公開する。内容は `serverPid` /
  `profileDir` / `port` / `browserWSPath`。`bin/x/reserve.ts` は
  同一プロファイル・生存 PID を確認してから `connectOverCDP` する。別
  プロファイルや stale なファイルへは接続しない。`DevToolsActivePort` が
  一時的にずれていても、所有者が生きていれば接続を試す（standalone 起動で
  同じプロファイルを二重に開かないため）。
- `bin/x/reserve.ts` は接続したブラウザに自分のページを 1 枚開き、終了時は
  **そのページだけ**を閉じる。ブラウザ / コンテキストは閉じず、例外時も
  殺さない。コメントのタブは開いたままなので取得は止まらない。
  noVNC は reserve の実行中だけ起動し、終了時に止める。
- CDP 接続は Playwright 同梱の `ws` が `node:http` の client `upgrade`
  イベントに依存するため、Bun 1.4.5 以上を要求する。1.4.5 未満は 101 の
  直後にソケットを閉じる（[oven-sh/bun#32526](https://github.com/oven-sh/bun/issues/32526)）。
  さらに jsdom 31.1 以降の単体テストは Bun 1.5.0 の
  `undici.interceptors.decompress` を要求するため、プロジェクト全体の下限は
  Bun 1.5.0 である。デプロイは `ansible/playbooks/tasks/ensure_bun.yml` で
  初期構築と CD の両方からこの下限を検証し、`bin/x/reserve.ts` も古い Bun
  では CDP 接続を試す前にアップグレードを促す（単体起動へは落ちない）。
- **noVNC の停止はビューア（x11vnc / websockify）だけに閉じる。** 表示 `:11`
  を所有する `makamujo-login-xvfb.service` に
  `PartOf=makamujo-novnc.service` を付けない。付けると reserve や
  サインイン復帰時の noVNC 停止が Xvfb を止め、その上の常駐ブラウザごと
  落ちる。`makamujo-login-xvfb.service` の更新は CD の
  `ansible/playbooks/2_makamujo.yml` でも配備する。
- 常駐ブラウザが動いていないとき（エンドポイント無し / プロセス不在 /
  別プロファイル、機能有効化前 / dev シェル）は、従来どおり reserve が
  自分で永続プロファイルを開いて単体で動く。この場合だけ終了時に
  コンテキストを閉じる。**エンドポイントが生きているのに接続へ失敗した
  場合は単体起動へ落ちず、エラーとして表面化させる。**
- handover marker（`.makamujo-profile-handover`）によるプロファイルの
  明け渡しは**廃止**した。所有権を常駐ブラウザへ固定し、reserve は CDP で
  相乗りするため、プロファイルを開き直す必要がない。
- `launchPersistentContext` は ProcessSingleton / SingletonLock で失敗しても
  一時プロファイルへフォールバック**しない**（signed-out の別プロファイルに
  黙って切り替わると再ログインが必要になるため）。ロックファイルを消すのは
  所有 PID が生存していない stale lock のときだけ。
- サインアウト検知は cookie（`hasNiconicoSession`）を優先し、cookie が
  読めないときだけ埋め込みの `user.isLoggedIn` を使う
  （`resolveNiconicoLoginState`）。新しいタブでのログインは cookie に即反映
  され、開いたままのコメントタブが持つ古い埋め込み値に引きずられない。
- signed-out を検知したら noVNC（`:11`）を用意し、新しいタブでの再ログインを
  促す。`composition/signInViewer.ts` は 1 分間隔で起動を試し、サインインに
  戻ったら**自分が起動したビューアだけ**を止める（reserve が別途起動した
  ビューアや、表示 :11・常駐ブラウザには触れない）。
- **所有確認と noVNC 停止の間にも競合窓を残さない。** reserve は起動前に
  `var/novnc-reserve-owner` を書き、常駐側はサインイン復帰時にそのマーカーを
  見て停止を諦める。確認と停止を別々に行うと、その隙に reserve がマーカーを
  書いて起動を完了したビューアを止めうる。そこで両者は
  `var/novnc-reserve-owner.lock` の排他ロック（`lib/Browser/noVncViewerLock.ts`）
  を共有し、reserve はマーカー書き込みを、常駐側はマーカー確認と
  `systemctl stop` を同じロック内で行う。reserve が先にロックを取れば停止側は
  マーカーを見て止めず、停止側が先に取れば reserve は停止完了後にマーカーを
  書いて起動するため、停止が reserve の起動後に入り込むことはない。ロック
  保持者が死んだ場合は stale ロックとして回収する。
- 統計用ブラウザとは別実体にする。ログイン状態にすると広告の出方が変わり、
  freeze watchdog が測る映像の動きに影響しうるため。
- `stop()` は読み取り中でも安全に呼べる。ブラウザを先に破棄して wedged な
  `page.evaluate` を解消し、進行中の読み取りは上限付きで待つ。作成中の
  ブラウザが stop 後に取り残されないよう、生成側でも `stopped` を確認して
  破棄する。

### 実機（signed-in VPS）での確認チェックリスト

本番は `etc/systemd/makamujo-screen.service` で
`NICONAMA_COMMENT_SOURCE_ENABLED=1` を設定して有効化する（マージ=デプロイ）。
デプロイ後に実放送で以下を確認し、結果をこの節に追記する。問題が出た場合は
「切り戻し」で PUT / 経路へ戻す。

- [ ] reserve を実行してもコメント取得が止まらない（CDP で相乗りし、自分の
      ページだけを閉じる）。reserve 終了後も常駐ブラウザとコメントタブが残る。
- [ ] reserve が `var/niconama-comment-browser.json` の CDP エンドポイントを
      検証して接続する。別プロファイル / stale ファイルへは接続せず、外部から
      エンドポイントへ到達できない（`127.0.0.1` のみ）。
- [ ] 常駐ブラウザが無い状態（機能有効化前 / dev）でも reserve が単体で動く。
- [ ] noVNC（`:11`）の同じブラウザで新しいタブを開いて再ログインすると、
      コメントタブはそのままで signed-out 警告が signed-in に戻り、取得が再開する。
- [ ] 実ページでクルーズ開始 / 配信終了1分前 / ニコニコ広告 / ギフトの本文が
      想定どおりシステム発話になる（表記ゆれ含む）。
- [ ] 匿名ギフトで贈り主名を出さない。`a:` ハッシュの `userId` を保存しない。
- [ ] 番組開始直後 / 次枠移行直後の最初のコメント群を取りこぼさない。
- [ ] 行数と列挙数の乖離 / DOM フォールバック / 未知の型が warn で出る。
- [ ] 読み取り中に SIGTERM / stop しても Chromium が残らず、プロファイルが
      解放される（`page.evaluate` が固まった場合も再作成できる）。
- [ ] PUT /（わんコメ）と同時に有効化しても二重学習 / 発話 / 記録が起きない
      （有効時は PUT 側のコメント転送を止める）。

結果（未実施）: 実機確認はまだ実施していない。上記は未検証の前提であり、
デプロイ後の実放送で確認して結果を追記する。

### 環境変数

| 変数                                          | 既定                              | 意味                                                                                                                           |
| --------------------------------------------- | --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `NICONAMA_COMMENT_SOURCE_ENABLED`             | （未設定 = 無効。unit では `1`）  | `1` でコメント取得を有効化。有効時は PUT / のコメント転送を止める（二重処理防止）。本番は systemd unit で有効化                |
| `NICONAMA_WATCH_PAGE_DISABLED`                | （未設定 = 有効）                 | `1` でコメント取得も無効化（統計と同じ無効化）                                                                                 |
| `NICONAMA_COMMENT_READ_INTERVAL_MS`           | `10000`                           | コメント採取周期（高負荷時の fiber 走査を抑えるため 2027-01-01 に 2 秒から延長）                                               |
| `NICONAMA_COMMENT_OFFLINE_RELOAD_INTERVAL_MS` | `120000`                          | オフライン / 読めない表示中の再オープン間隔の初期値。失敗が続くと 2 倍ずつ指数バックオフ（上限 60 分）、生放送を読むとリセット |
| `NICONAMA_COMMENT_PROFILE_DIR`                | `./playwright/.auth/`             | コメント用ブラウザの永続プロファイルディレクトリ                                                                               |
| `NICONAMA_WATCH_PAGE_URL`                     | `DEFAULT_NICONAMA_WATCH_PAGE_URL` | 読み取る配信ページ URL（テスト専用の差し替え口）                                                                               |

### デプロイ後の確認と切り戻し

- デプロイ直後に journal で有効化・signed-in 状態を確認する:
  - `journalctl -u makamujo-screen.service -n 200 --no-pager | grep 'niconama comment'`
  - 有効なら `[INFO] niconama comment source started: ...` が出る。無効なら `niconama comment source is disabled ...; comments stay on the PUT route` が出る。
  - signed-in なら `[INFO] niconama comment source is signed in`、signed-out なら reserve/noVNC 再ログイン案内の WARN が出る。
- 実放送でコメントが取得され、既存 PUT 経路と二重処理にならないことを確認する（有効時は PUT / のコメント転送は無効化される）。
- 切り戻し（問題が出た場合）:
  1. `etc/systemd/makamujo-screen.service` から `Environment=NICONAMA_COMMENT_SOURCE_ENABLED=1` を外す（または `=0` にする）か、この変更を revert して再デプロイする。Ansible デプロイが repo の unit を `/etc/systemd/system/` へコピーして `makamujo-screen.service` を再起動する。
  2. 再デプロイ後、journal で `niconama comment source is disabled ...; comments stay on the PUT route` を確認する。コメントは既存の PUT /（わんコメ）経路へ戻る。
  3. VPS 上で unit を手動編集しただけでは次回デプロイで上書きされるため、恒久的な切り戻しは repo 側の変更/revert で行う。

### 検証

- 純関数（分類 / 変換 / カーソル）と採取ループは単体テストで覆う
  （`lib/domain/broadcasting/watchPageProgram.test.ts`、`lib/domain/comments/watchPageComments.test.ts`、
  `lib/application/commentCursorStore.test.ts`、`lib/Agent/index.test.ts`、
  `lib/domain/publication/assemblePublishedPayload.test.ts`、
  `composition/niconamaCommentSource.test.ts`）。次の回帰を固定している:
  - 初回起動では backlog を捨てるが、番組遷移直後の最初の一群は落とさない。
  - 一覧の行はあるが resource が空の周期ではカーソルを結び付けない。
  - カーソル保存に失敗した周期は配信せず、配信失敗時はカーソルを戻す。
  - `recentCommentIds` は新しい側を残す。
  - status 不明（`isLive=undefined`）で番組状態を閉じない。
  - signed-out -> signed-in の遷移で `onSignedIn` を 1 回だけ呼ぶ。
- 外部依存（systemd / noVNC / Xvfb / CDP / ブラウザ / サインイン状態）は
  テストダブルで CI に載せる。`bun run test` は `tests/` 配下を
  `e2e` / `integration` 以外すべて拾う（`ansible-novnc` / `systemd-obs-xvfb`
  も含む）。次の回帰を固定している:
  - `makamujo-login-xvfb.service` に `PartOf=makamujo-novnc.service` が無く、
    表示そのものは noVNC 停止で落ちない。CD のデプロイ経路でも配備される。
  - `openReservationSession` は接続時に自分のページだけを閉じ、standalone 時
    だけコンテキストを閉じる。CDP 接続失敗やコンテキスト不在では単体起動へ
    落ちず reject する（`lib/Browser/reservationSession.test.ts`）。
  - 同一プロファイルの所有者が生きていれば、公開ポートが一時的にずれていても
    「使用中」と判定する（`lib/Browser/commentBrowserEndpoint.test.ts`）。
  - サインイン用ビューアは signed-out で起動し、signed-in 復帰時に自分が
    起動した場合だけ止める（`composition/signInViewer.test.ts`）。所有確認後に
    reserve がマーカーを書いた場合も停止しない。
  - reserve のマーカー書き込みと常駐側の確認・停止は同じロックで直列化され、
    ロック保持中は reserve がマーカーを書けない（`lib/Browser/noVncViewerLock.test.ts`、
    `lib/Browser/niconicoSession.test.ts`）。ロック保持者が死んだ stale
    ロックは回収する。
- 実ページの signed-in DOM 挙動、仮想化、プログラム遷移の実挙動は本環境では
  未検証。単体テストはモック DOM で固定値として担保する。本番は unit で
  有効化するため、デプロイ後に実放送で確認して結果を追記する。

## 配信画面の停止回復

配信画面の**合成出力**（XSHM キャプチャ → x264 エンコード → RTMP の
配信側機構）が固まり続けると、配信ページ経由で見える配信画面だけが
静止する。配信映像・音声の外部検知は `scripts/check-stream.ts` が担う
（改変しない: owner 契約 #807）。ここで扱うのはプロセス内の**回復**と、
どちらも届かなかったときに**人間に通知する**経路で、セッション内監視
（gameStall / compositorHeartbeat / Aw, Snap! watchdog は Chromium 内しか
見えない）の管轄外にあたる。

### 長時間異常の通知と外部からの監視

回復しない判断（曖昧な静止）も、回復が失敗した判断（最深ラング後も静止）も、
journal だけでなく人間へ届けなければ意味がない。2026-12-16 は両方の通知が
欠けていた。契約は次のとおり:

- 純関数 `lib/domain/broadcasting/AnomalyAlertPolicy.ts` が「同じ異常がいつから
  続いているか」を折りたたむ。`prolonged-static`（非黒のメニュー静止）は
  `BROADCAST_FREEZE_PROLONGED_ALERT_MS`（既定 300000 = 5 分）で最初の通知、
  以降は `BROADCAST_FREEZE_ALERT_REPEAT_MS`（既定 300000）ごとに再通知する。
  絵が動けばアンカーは消え、次の異常はゼロから数える。回復ラングの状態とは
  別に `var/anomaly-alert-state.json` に原子的に永続化するので、11 分ごとの
  サーバー再起動をまたいでも成立時間を失わない。
- `lib/application/healthNotification.ts` の `HealthNotifier` が通知口。
  `MAKAMUJO_HEALTH_WEBHOOK_URL` が設定されていれば Discord / Slack 形式の
  incoming webhook へ POST し、未設定でも `[HEALTH-ALERT]` マーカーを journal
  に残す。URL は Discord / Slack 以外の origin では無視される。
  ネットワーク失敗はログするだけで watchdog を止めない。webhook は
  任意で、未設定でも下の外部監視が GitHub issue を立てて人間に届ける。
- 外部からの監視は `.github/workflows/stream-health.yml`（15 分ごと +
  `workflow_dispatch`）。`bin/remote-health-check.ts` が Tailscale 経由で SSH と
  アプリ unit（`screen` / `browser` / `obs`）の `is-active` を調べ、
  `ssh-unreachable` / `service-down` を通知する。`service-down`（SSH は通るが
  unit が inactive）のときは、`bin/remote-restart-units.ts` が共有前提
  (`makamujo-xvfb.service` / `makamujo-pipewire.service`) の failed 状態を
  消して起動してから対象の app unit だけを SSH 経由で `systemctl restart` し、
  次の 15 分周期も同じ条件なら再試行する。アプリ三連は pipewire に
  `Requires=` / `PartOf=` で結ばれており、pipewire が start-limit burst で
  `failed` に落ちると三つまとめて inactive になるため（2026-12-30 の #1874）、
  `makamujo-pipewire.service` は `StartLimitIntervalSec=0` で再試行を続ける。
  一方 CD（`ansible/playbooks/2_makamujo.yml`）が共有前提を再起動する間は、
  アプリ三連を意図的に `stopped` にしてから起動し直すため、15 分周期の健診が
  その窓に重なると偽の `service-down` を通知し、`remote-restart-units.ts` の
  復旧が CD と競合する（2026-12-31 13:21 の #1899）。CD はアプリ停止前に
  `/run/makamujo-deploy-in-progress` へ Unix epoch を書き、起動完了後に
  `always` で消す。途中で失敗してアプリ三連が stopped のままになると、
  停止したままの配信が外部復旧まで真っ黒になり得るため、マーカーを消す前に
  `always` で三つを `started` に戻し、CD のリトライと健診の復旧が競合しない
  ようにする（2026-12-31 14:49 の #1906、2026-12-31 の #1908；既に起動中の
  unit は no-op）。#1908 では Flatpak OBS の Pulse ソケット検証が
  `PULSE_SERVER` 未設定で `test -S ""` となり 12 回連続で失敗して CD が
  中断した。Tailscale SSH 経由の Ansible 接続には PAM 由来の
  `XDG_RUNTIME_DIR` / `PULSE_*` が無いため、playbook の `environment` と
  検証タスクの双方で `makamujo-obs.service` と同じ
  `PULSE_SERVER=unix:/run/user/0/pulse/native` / `XDG_RUNTIME_DIR=/run/user/0`
  を明示する。`composition/remoteHealthCheck.ts` は unit の `is-active` と
  同じ SSH 往復でこのマーカーを読み、直近 10 分以内の deploy 窓では
  `service-down` を報告せず復旧も走らせない。マーカーが読めない／古い場合は
  従来どおり報告する（fail-open）。`/run` は tmpfs なので再起動で stale な
  マーカーは残らない。
  さらに、失敗した CD を `cd-rerun-failed.yml` が同じ `head_sha` で延々と
  再実行すると、main に修正が入った後も古い playbook でアプリ三連を停止し
  直すため、2026-12-31 15:49 の #1910 のように `service-down` が繰り返し
  発生する。`cd-rerun-failed.yml` と `cd.yml` の deploy は実行前に
  `main` の HEAD と run の SHA を比較し、古いコミットなら再実行もデプロイも
  行わず静かに抜ける。
  `scripts/check-stream.ts` の
  結果は `bin/report-health-incident.ts` が `stream-unhealthy`（無音・静止を含む）
  として通知する。`check-stream.ts` 自身は変更しない（#807）。
  `ssh-unreachable` は raw error だけでは「電源か Tailscale か sshd か」を
  切り分けられないので、`composition/sshFailureDiagnosis.ts` が
  `banner-timeout` / `tcp-timeout` / `dns-failure` / `authentication` /
  `host-key` / `tailnet-policy` を分類して、次に確認すべきことを alert detail
  に添える。workflow が `tailscale status --json` を best effort で拾い、
  peer の online / last seen も同じ alert に載せる（取得失敗は障害にしない）。
  `tailnet-policy` は CI が `tag:ci` で参加し `-i` のデプロイ鍵を
  Tailscale SSH が無視するため、tailnet ACL で `tag:ci` を許可する案を出す
  （2026-12-26 の #1851、#1853、2026-12-31 の #1904 で再発）。
  ホスト側で `tailscale set --ssh=false` にして sshd の鍵認証へ戻す案は
  出さない：Tailscale SSH 経由の Ansible では `--accept-risk=lose-ssh` が
  無く `aborted, no changes made` で失敗し、成功しても CI のセッションと
  ユンのアクセスが切れるため。`tailscale status --json` の
  `SSH` フィールドも peer 状態として読み、ノードが Tailscale SSH を
  広告中かどうかと次の一手を診断に出す。`0_tailscale.yml` と CD の
  `2_makamujo.yml` の両方が `ansible/playbooks/tasks/ensure_tailscale_ssh_on.yml`
  を実行して `tailscale set --ssh=true --accept-risk=lose-ssh` を保ち、
  旧来の `makamujo-tailscale-ssh-off.timer` / `.service` を停止・削除する
  （導入確認は `ansible.builtin.command` がシェル builtin の `command -v` を
  実行できず全 task を黙って飛ばしていたため `tailscale version` に修正）。
  `delivered-stream` job も
  `tailscale status --json` を best effort で拾い、
  `composition/tailnetPeer.ts` 経由で回復失敗コメントに peer 状態を添える。
  恒久的な SSH 認証拒否
  （`tailnet-policy` / `authentication` / `host-key` / `dns-failure`）は
  `composition/sshFailureDiagnosis.ts` の `isPermanentSshFailure` で
  初回で打ち切り、同じエラーを 3 回試行しない。
- `lib/application/healthIssueNotifier.ts` が同じ種類の異常について既存の
  open issue にコメントし、無ければ 1 件だけ作る（マーカーで dedupe）。
  監視は 15 分ごとに失敗するので、単純に issue を作ると同じ障害で何十件も
  issue が並び、かえって信号が埋もれる。新規 issue を作ったときだけ notifier が
  issue 番号を返し、`bin/remote-health-check.ts` /
  `bin/report-health-incident.ts` が `GITHUB_OUTPUT` に書き出す。
  `.github/workflows/stream-health.yml` がその出力を見て
  `gh workflow run auto-drive.yml` で auto-drive を起動する。既存 issue への
  コメントだけのときは番号を出さないので dispatch しない（同じ障害で重複起動しない）。
  健診が pass したときは `bin/resolve-health-issues.ts`（`healthIssueNotifier.ts` の
  `createHealthIssueResolver`）が、`<!-- makamujo-health-alert: <kind> -->` マーカーを
  持つ open issue だけをコメント付きで close する（stream-health が作った issue 以外は
  閉じない）。reachability pass では `ssh-unreachable` / `service-down`、
  `stream-check` pass または再測定で回復（`recovered=true`）では `stream-unhealthy` を閉じる。
  `bin/remote-recover-stream.ts` は外部健診が `stream-check` で異常を検知した
  たびに走る（新規 issue のときだけではない）。いちどの再起動で戻らない停止も
  次の 15 分周期で再度回復を試みられる。スクリプト自身が、音声と media clock
  が進んだまま映像の一部または全体が健全なフレームレート（24 fps）を下回った
  「測定済みの異常」だけを再起動対象にするため、健康な配信や未測定の異常には
  触らない。実行は SSH で
  表示 (`makamujo-xvfb`) → ゲームブラウザ (`makamujo-browser`) → OBS
  (`makamujo-obs`) → 配信サーバ (`makamujo-screen`) を再起動する。プロセス内の
  watchdog は曖昧な静止を回復しない方針を維持したまま、外から測った本物の異常
  だけを即時の回復に使う。unit 列は watchdog の deepest rung と同じで、
  `composition/streamRecovery.ts` が判定と SSH コマンドの組み立てを純関数にする。
  配信サーバは末尾（watchdog は自プロセス内なので最後にしか触れないが、SSH 経路
  では安全に再起動できる）。SSH の認可拒否（`tailnet-policy` /
  `authentication` / `host-key` / `dns-failure`）はどの unit でも同じ経路で
  繰り返されるため最初の拒否で打ち切り、`composition/sshFailureDiagnosis.ts`
  と同じ分類で回復ログと `stream-unhealthy` の issue へ診断をコメントする
  （2026-12-27 04:36 の #1847 では黒画面の検知は正しかったが、外部回復が
  Tailscale SSH の ACL 拒否で止まっていた）。`delivered-stream` job でも
  `tailscale status --json` を best effort で取得し、拒否時のコメントに
  peer の online / Tailscale SSH 広告状態を添える。ただし CD や回復でアプリ unit を
  起動し直した直後は
  新しい OBS / ブラウザが立ち上がる途中で 24 fps に届かず、音声と media clock だけ
  が進む「暖機中の低 fps」になる（2026-12-18 01:50 の #1815 は CD が unit を
  起動して 25 秒後に測った 9〜14 fps を異常と誤検知し、そのまま再起動を重ねた）。
  `composition/restartWarmup.ts` が unit の `ActiveEnterTimestamp` を SSH で読み、
  全 unit が active かつ直近 3 分以内に起動していれば健診の検知を報告も回復も
  せず次の 15 分周期に送る（`bin/check-stream-warmup.ts` が `defer=true` を書き、
  `.github/workflows/stream-health.yml` が report / recover を抑止する）。
  読み取りに失敗したときは `defer` を書かず従来どおり報告する（本当の異常を
  隠さない）。ただし 2026-12-30 の #1880 では、プロセス内 watchdog が壊れた
  合成を 30 秒ごとに再起動し続けたため unit の起動時刻がつねに 3 分以内に
  更新され、両領域とも 0/0.1 fps の真っ黒な配信なのに 2 時間以上 `defer=true`
  で外部への報告と回復が止まった。`shouldDeferStreamCheck` は failed check の
  測定値も受け取り、`isWarmupSignature` が暖機でないと判定する崩壊・無音・
  再生位置停止・測定不能なら直近再起動があっても延期しない（結果が読めない
  ときも報告側へ倒す）。暖機の低 fps（#1815 / #1828）は従来どおり延期する。
  ただし workflow 定義は run が作られた時点の default branch から
  固定的に読まれるので、マージ直前に作られた scheduled run にはこの step が
  入らない。2026-12-18 19:09 の #1820 は d96e1f7 のマージ 14 秒前に作られた
  run が、CD で起動し直した直後の 5 fps（音声と media clock は進行）を測って
  再び issue と再起動を重ねた。`composition/streamHealthConfirmation.ts` が
  暖機シグネチャ（黒画面ではなく、音声・再生位置が進むのに 24 fps に届かない
  測定）を判定すると、`bin/confirm-stream-health.ts` が暖機ウィンドウの
  3 分を待って同じ測定をもう一度行い、二度目も異常のときだけ報告と回復を
  通す（健全なら `skip=true` を書き workflow が両 step を飛ばす）。SSH や
  run の workflow バージョンに依存しない二度目の測定が、マージと scheduled
  run の競合を塞ぐ。黒画面・無音・再生位置停止・測定不能は暖機ではないので
  待たずに即報告し、再測定が失敗したときも報告を残す（fail-open）。
  2026-12-19 03:39 の #1822 では二度目の測定が 1 -> 5 fps と回復しつつまだ
  24 fps に届かず、そのまま報告・再起動したためエンコーダが同じ暖機を
  やり直した。`composition/streamHealthConfirmation.ts` の
  `isRecoveringWarmup` が両領域の平均 fps の改善（1 秒バケットの揺れを超える
  2 fps 以上）を判定すると、`skip=true` で次の 15 分周期に委ねる。
  2026-12-19 09:27 の #1826 では二度目の測定も 3-5 fps で横ばいのまま
  24 fps 未満だったが、音声と media clock は進み両領域の最小 fps も 0 では
  なかった（崩壊・黒画面ではなく「遅いが生きている」）。再起動はエンコーダを
  同じランプの先頭に戻すだけなので、`isSlowButAliveWarmup` が
  最小/平均 fps がいずれも 0 超かつ平均 fps が下限（3 fps）以上の
  暖機シグネチャを同じく `skip=true` で延期する。横ばい・悪化でも
  平均 fps が読めない / 0 近傍に崩れた測定は改善でも生存でもないので
  即報告する（fail-open）。再測定が結果を書き直さなかったときは、元の結果を
  二手目として読まない（元のファイルは報告用に残す）。
  2026-12-20 03:21 の #1828 は `blackScreen=true` だったが、最小 fps が 0 なだけで
  平均は 1.2 / 0.9 fps で両領域ともフレームの変化が測れていた（真っ黒なら平均も
  0）。`check-stream.ts` の `blackScreen` は 1 秒バケットの最小値から付くフラグで
  輝度の測定ではないため、`streamHealthConfirmation.ts` の
  `isWarmupSignature` / `isSlowButAliveWarmup` が「平均 0.5 fps 以上の変化が両領域
  で測れている」場合だけ暖機として再測定へ回す。再測定で回復／まだ描画があるなら
  `skip=true` で延期し、平均が 0 に崩れた本当の黒画面は即報告する。
  ただし「平均が読める」こと自体は生存の証拠にならない（2026-12-30 の #1869）。
  15:49 回の再測定は両領域とも最小 0 / 平均 18.3・18.7 fps
  （`blackScreen=true`）で、1 秒まるごと絵が消える瞬間が健全なフレームの間に
  混じっていたのに、平均が上がっていたため「改善中」として 15 分延期され、
  21 分後に真っ黒へ崩れた。暖機のランプは最小と平均が一緒に上がるのに対し、
  高平均かつ両領域の最小が 0 の窓は composite が間欠的に消えている故障である。
  `isIntermittentCollapse`（両領域の最小 0 かつ平均 5 fps 以上）に当たる再測定は
  `isRecoveringWarmup` / `isSlowButAliveWarmup` の延期対象から外し、即報告と
  外部回復へ回す（`shouldDeferStreamCheck` も同じ判定で再起動直後の延期を止める）。
  2026-12-31 の #1892 では 15:17 の 17.5 / 19.2 fps に対し 15:20 の再測定が
  最小 0/0・平均 6.8 / 7.2 fps へ落ちていたのに、当初の 10 fps 基準を下回って
  「遅いが生存」と延期され、その後の延期を経て 15:55 に 0 / 0 fps の真っ黒へ
  崩れた。5 fps なら #1828 の 1.2 / 0.9 fps（本当に遅い静止）は守りつつ、
  健全なバーストと全停止が混じる中間帯の間欠崩壊を即検知できる。
- SSH・systemctl・`gh`・webhook の呼び出しはすべてポート（差し替え口）に閉じ、
  `composition/remoteHealthCheck.test.ts` / `lib/application/*.test.ts` が
  実プロセス・実ネットワーク抜きで分岐を固定する。CI で検証でき、
  ローカルで実放送や VPS に触れる必要はない。

`actions-failed-issue.yml` の `!Stream Health Check` 除外は、監視を復活させた
今は不要なので削除した（workflow 自身が通知を行い、失敗した job から重複
issue が作られないように `continue-on-error` を使う）。

外からの検知は「配信映像が 1 秒間まったく変わらない」ことを停止とみなす
（`videoMinFps` / `gameMinFps`）。ゲームが結果画面やフリートークで止まって
いる間は、コメントも発話も無いとオーバーレイまで静止し、合成出力が**本当に**
全フレーム同一になる（2026-10-21 22:27 の停止は音声と media clock が進んだ
まま `videoMinFps` / `gameMinFps` が 0 だった）。これは合成経路の故障では
ないので再起動では直らない。

以前はこの誤検知を避けるため、配信オーバーレイに薄い走査線の鼓動を常に
重ねていた。ヘルスチェックを外部の見守りに任せるようになったため、走査線
表示は撤去した。発話が無い間の浮遊キャプション（`SilentCaption`）は残る。

### 判定の契約

- 配信ページを描画する統計用ブラウザが、開いたままのページで 1 窓だけ
  映像の動きを測る（`WatchPageBrowser.measurePictureMotion`）。動画の選別・
  広告の除外・ピクセルの比較の根拠は `scripts/check-stream.ts` の
  unit test 済み関数（`isCapturableMediaSource`, `isInAdContainer`）を
  文字列化して注入して借りる。判定は
  `composition/watchPageBrowser.ts` の `judgePictureMotion`:
  changed fps が `PICTURE_STILL_FPS_THRESHOLD`（既定 8）を下回る窓が `still`。
  2027-01-01 の高負荷（load 18-25）では配信が 10〜16 fps で動き続けたため、
  従来的な 24 fps しきい値は「動いている絵」を静止と判定してフルスタック再起動を
  繰り返し、コメント用 Chromium の再起動 60 回・watch page 再読込 111 回を
  引き起こした（#1931）。しきい値を 8 fps へ下げ、さらに実負荷を下げるため
  コメント / 統計ブラウザを 1280x720 + `--disable-gpu` + `--mute-audio` に揃え、
  コメント採取周期を 10 秒へ延ばした。
  2027-01-02 も :10 が 1280x720 のまま load 15 前後で still / degraded が続いた
  ため（#1953）、根拠となる実負荷をさらに下げた: ゲームブラウザにも
  `--disable-gpu` を付け（Xvfb :10 の llvmpipe GPU プロセスを無くす）、OBS の
  CEF overlay source（`browser_source`）を 30 fps から 10 fps へ絞り、
  `makamujo-browser.service` を `CPUQuota=200% / Nice=-10`、
  `makamujo-obs.service` を `CPUQuota=300%` として、絵を生む側が OBS の
  ソフトウェア合成・エンコードに飢えないようにした。
  それでも #1956 / #1958 で still / 0 fps が続いたのは、`Nice` だけ揃えて
  cgroup v2 の `CPUWeight` をゲームブラウザ側の既定値 100 のまま
  OBS の 1000 に対して残していたためだった。CPU が飽和すると weight 比で
  配分されるので、絵を生むブラウザは OBS の 1/10 の CPU しか得られず、
  音声と media clock は進むのに映像だけが 0〜20 fps へ落ち、外部チェックの
  スタック再起動が 1 日 96 回に達した。ブラウザの `CPUWeight` を OBS と同じ
  1000 へ揃え、OBS の XSHM 取得が同期待ちする単一スレッドの :10 Xvfb にも
  `CPUAccounting=yes / CPUWeight=1000 / Nice=-10` を与え、監視用の x11vnc を
  下方へ離すことで CPU 配分を絵を生む側へ戻した（#1958）。
  測れない窓（広告が流れた、tainted、比較が少なすぎる）は判定できない。
  同じ測定が、対象 `<video>` の media clock（`currentTime`）が窓の間に進んだ
  秒数 `clockAdvancedSeconds` も返す。放映中かはこの前進（
  `CLOCK_ADVANCE_MIN_SECONDS` 超）で判断する（`isOnAirFromClock`）。合成出力が
  固まっていても hls.js はセグメントを再生し続けるので clock は進むため、
  「配信画面は静止しているのに放映中」を検知できる。clock が止まっていても、
  完全に静止した絵（changedFrames = 0）か、窓がほぼ丸ごと真っ黒な絵
  （`isPictureBlack`）を放映中とみなす。黒画面はエンコードノイズで隣接
  フレームがわずかに変わり、24fps 未満の「微動」に見えることがある。動き
  だけを根拠にすると、black なのに clock も止まっている状態（2026-12-14 朝）
  を放映外の一枚絵と区別できず、回復対象から外してしまう。そこでサンプラー
  は各フレームの平均輝度も測り、`PICTURE_BLACK_LUMINANCE_THRESHOLD` 以下の
  フレームが `PICTURE_BLACK_FRAME_RATIO` 以上なら `isPictureBlack` で黒と
  判定する。`judgePictureMotion` も黒い窓を `still` に倒す（広告中・tainted
  は従来どおり判定不能）。音声 / media clock は進むのに映像トラックが 1 枚も
  描画されない「映像のみ黒」では `sampledFrames` が 0 のままで、#1770 の
  黒判定（`sampledFrames >= 2`）はこの窓を判定不能として捨てていた。そのため
  2026-12-14 夜は音声が生きているのに回復ラングが上がらず黒画面が続いた。
  clock が進む窓で描画フレームが 1 枚以下なら `still` として回復の根拠にする
  （clock が止まった放映外の一枚絵は従来どおり対象外）。さらに 2026-12-15 朝の
  ようにプレイヤー要素は残るがフレームが 1 枚も出ず clock も進まない
  （LIVE 表示と経過時間だけ進み、映像・音声は止まったまま復旧ボタンも効かない）
  状態は、純粋な判定では放映外/判定不能に落ちて回復が走らなかった。そこで
  以前に一度でも計測できていたブラウザがこの「描画も再生も進まない」窓を観測
  したとき（`isUnresponsivePlaybackMotion`）は `still` として扱い、通常の
  ラング昇格（obs → xorgAndObs → browserAndBroadcastStack）を起こす。
  いっぽう「フレームは描画され・非黒で clock も進むが内容が動かない」静止画は
  曖昧で、正当なメニュー/タイトル/チュートリアル/リザルト待機と、非黒のまま
  固まった本物の停止を watch ページの映像だけでは区別できない。後者に賭けて
  再起動すると前者で黒画面とメニュー往復のループになりゲームが進まなくなる
  （2026-12-16）ため、`isAmbiguousStaticPicture` に当たる静止は回復の根拠にせず
  ログだけ残す。黒画面・フレーム未描画・再生無応答など描画/再生自体が壊れている
  静止は曖昧でないので従来どおり回復する。
  ただし「曖昧」は本当に止まった絵（エンコードノイズ・点滅カーソル程度の
  2 fps 以下の微動）に限る（2026-12-30 の #1863）。2 fps を超えて実際に
  動いているのに 24 fps に届かない非黒の窓は、正当なメニューではなく
  劣化した配信（`isDegradedPictureMotion`）として `DEGRADED_CYCLES_REQUIRED`
  （12 窓）連続で観測すると警告ログを出す。2026-12-30 は 2〜23 fps の劣化が
  ほぼ終日続いた末に真っ黒へ崩れたため、2027-01-01 は連続劣化を回復ラングへ
  渡していたが、GPU の無い VPS では load 18-25 の CPU 飢餓そのものが劣化を
  生み、最深ラングが OBS / Xorg / コメント用 Chromium / 配信ページを再起動・
  再読込するたびにさらに負荷が上がる正のフィードバックになった（#1931:
  再起動 60 回・再読込 111 回、#1956: 再起動 96 回・再読込 161 回で still
  判定が継続）。いまは劣化ストリークでは再起動せず警告のみとし、ラングも
  進めない。真っ黒 / 0 fps / 再生無応答の明確な故障は従来どおり 1 窓で
  回復ラングへ渡す。

  **なぜ 2026-12-16 は回復しなかったか（再発防止の結論）**: 12:45 回以降見えて
  いたのは非黒のメニュー静止だったので、上の判定は「曖昧」として回復を止めた。
  誤った再起動（黒画面とメニュー往復のループ）を避ける判断自体は正しかったが、
  **通知が無かった**ため数時間気づかれなかった。同じ日 09:03 に
  `.github/workflows/stream-health-check.yml` と `ssh-connectivity-check.yml` が
  削除され（PR #1782）、外からの静止・無音検知と SSH 到達性チェックも消えて
  いた。SSH がタイムアウトしたため CD からの復旧も届かず、手動再起動になった。
  よって「曖昧な静止では回復しない」は維持し、そこに (1) 長時間静止の通知、
  (2) 外からの検知と到達性監視の復活、(3) 再起動後の自動起動順序の保証、を足す。
  合成出力の停止では hls.js 側のセグメント再生も止まるため、clock だけを根拠にすると
  本物の停止を回復対象から外してしまう。0.1 fps ほどの微かな動きがある停止
  は clock が止まっている限り放映外とし、健康とはみなさない（要件は
  `videoAvgFps >= 24`）。わんコメの
  `POST /api/meta` が張ったセッション（`streamState`）を放映中の根拠には
  しない: cron の再起動直後は undefined で、わんコメの接続が切れていると
  一度も定義されず、その間 watchdog が毎周期を放映外とみなして測定すら行わず、
  本物の合成出力の停止を放置する（issue #929/#933: 音声と media clock は進み
  続け、外からの健康チェックだけが停止を繰り返し検知していた）。
  サンプラーは再生中の `<video>` しか選ばないため、統計用ブラウザは
  `--autoplay-policy=no-user-gesture-required` で起動し、ページを開いた直後と
  計測のたびに `startVideoPlayback` で全 `<video>` をミュート再生させる。
  これが無いと headless では要素が paused のままになり、観測が永久に
  `unknown` になって回復が一度も走らない（`check-stream.ts` と同じ扱い）。
  窓を開く前に、計測できる `<video>`（`videoWidth > 0` / `readyState >= 2` /
  再生中）が戻り、media clock が `MEASURABLE_VIDEO_ADVANCE_SECONDS` 以上進む
  のを待つ（`check-stream.ts` の `waitForMeasurableVideo` と同じ）。プレイヤーは
  中割り広告の明けや hls.js の復帰で `<video>` を作り直す。作り直し直後は
  静止した一枚絵を出すので、待たずに測ると本物の停止と区別できない。さらに
  開始時に要素が無いと空測定（判定不能）になり streak が途切れる。実際の
  停止中は hls.js が復帰を試み続けて作り直しが重なるため、ここを待たないと
  回復のラングが上がらない（2026-10-20 の停止では観測周期の約 2 割が空測定
  だった）。窓の途中で要素が入れ替わったらピクセル比較を切り、
  `clockAdvancedSeconds` は同じ要素の間の正の前進を足し上げる（作り直しで
  `currentTime` が 0 付近へ戻っても放映中の根拠を失わない）。
  中割り広告で `<video>` が止まると窓は静止に見えて判定不能（`unknown`）に
  なり、`CompositeFreezePolicy` の streak をリセットする。統計用ブラウザは
  サインアウトのまま長く開いておくので中割りが繰り返され、待たずに測ると
  清潔な窓がほとんど取れず本物の合成停止が回復に達しない。そこで測定の前に
  `waitForAdvertisementEnd` で流れる広告が終わるのを待つ（`check-stream.ts`
  の `waitForAdvertisementEnd` と同じ考え方。上限まで待っても流れていたら
  測定を続行し、その窓は判定不能として破棄される）。
- 広告かどうかは「プレイヤーを占拠しているか」で決める
  （`composition/watchPageBrowser.ts` の `isPlayerAdvertisement`）。配信ページは
  プレイヤーの外側に `___ad-sticky-video___` の常設広告面を持ち、そこでは
  クロスオリジンの広告動画がページを開いている間ずっと再生され続ける
  （2026-10-20 に 95 秒以上の連続再生を実測）。クロスオリジンというだけで
  広告と数えると、統計用ブラウザの測定は毎窓 `sawAdvertisement` になり、全ての
  窓が判定不能になって streak が永久に伸びず、合成出力が固まっていても回復
  ラングが一度も走らない（issue #946）。広告面の中にある要素は番組を止めない
  ので数えない。プリロール / 中割り広告はプレイヤー側に差し込まれて広告面の
  外に出るので、従来どおり広告として扱う。
- 測定は機会良く（開いたままのページがあるときだけ）。ページを作り直さない。
- 純ポリシー `lib/domain/broadcasting/CompositeFreezePolicy.ts` が、周期ごとの
  観測（`still` / `moving` / `unknown`）を折りたたむ:
  - `still` が `cyclesRequired`（既定 1）周期連続したら、回復ラングを打つ。
    測定の 1 窓（3 秒）は観測周期よりずっと短く、番組は止まっていなければ
    24 fps 以上で動く。`videoMinFps=0` の窓が 1 つ出た時点で合成出力は
    止まっている（2026-10-21 08:22:54 の停止: `videoMinFps=0` /
    `videoAvgFps=0.1` が 1 時間ごとの外部検知に繰り返し捉えられた）。
    既定 3 のときは回復を分単位で遅らせるだけで、その間に外部検知が
    issue を作り続けた。放映外の静止（番組終了の一枚絵）は media clock が
    進まないので `isOnAirFromClock` が上映外として先に除き、長さの
    ガードにはならない。よって streak は 1 周期で足りる。
  - `moving` は streak・ラング・クールダウンをすべてリセットする。映像が動いた
    以上、合成出力は回復しており、次の停止は最初のラングから始まる。
  - `unknown` は streak のみリセットする。測れなかった周期は「止まっていない」
    証拠ではないので、ラングとクールダウンは消さない
    （中割り広告が `<video>` を止めて静止に見えて streak を伸ばさない、は維持）。
    ここを全消しにすると、周期ごとに測れない本番（中割り広告・要素の再構築・
    プロセス再起動後の最初の周期）ではラングが `obs` のまま進まず、
    OBS を繰り返し落とすだけで合成出力が回復しなかった（issue #889）。
  - 回復の間隔は `recoveryCooldownMs`（既定 30 秒）。連続回復を防ぎつつ、
    ラングを 1 分ほどで最深まで上げる。以前の 60 秒は、深いラングへ移るたびに
    丸 1 分を空費し、黒画面のまま数分間視聴者へ届いた（2026-12-14 朝）。
  - ラングは `obs` → `xorgAndObs` → `browserAndBroadcastStack` の順に深くなり
    最深で留まる。やることは systemd restart:
    `composition/broadcastFreezeWatchdog.ts` の `RECOVERY_SERVICES`。
    配信画面 `:10` の実体は ansible が導入する `makamujo-xvfb.service` を指す
    （リポジトリ同梱の `xorg10.service` は本番に無い。誤るとラングが進まない）。
    最深ラングは ansible が束ねるアプリ三連（`makamujo-screen.service` /
    `makamujo-browser.service` / `makamujo-obs.service`）+ xvfb。画面を生成する
    配信サーバ（`makamujo-screen.service`）を落とさないと、そこで起因する静止は
    最深ラングでも回復しない（2026-10-21 03:31 の停止: 音声と media clock は
    進み続け、映像全体が 0 fps のまま外部検知に繰り返し捉えられた）。watchdog
    自身がこの unit のプロセス（`bun start`）の中で動くので、再起動すると
    自プロセスが落ちて残りの unit に届かない。リストの最後に置いて、他の unit
    の再起動が済んでから触る（ポリシー状態は recover の前に永続化してあるので、
    次に起動したプロセスは最深のラングから観測を再開できる）。深いラングの中で
    自プロセスを落とすのは screen だけにする。systemd の `Requires=` は明示的な
    restart も下流に伝播する（systemd.unit(5)）ので、screen が xvfb を
    `Requires=` していると `xorgAndObs` ラング（xvfb → obs）の xvfb 再起動の
    時点で screen も再起動され、watchdog が落ちて、そのあとに並ぶ
    `makamujo-obs.service` の再起動がまったく実行されない。X の再起動の後に
    settle をはさんで OBS を作り直す一手しか、XSHM 側で固まった合成出力を
    回復する手段はなく、ここが欠けると回復ラングを上がっても停止が直らない
    （2026-10-21 06:25 の停止: 音声は流れ続け、映像全体とゲーム画面部分が
    0 fps のまま外部検知に繰り返し捉えられた）。そこで screen の xvfb 依存は
    `Wants=` にして伝播を断つ（`etc/systemd/makamujo-screen.service`。起動時に
    は引き続き `After=` で :10 を先に開く）。
- ポリシーの状態は `var/broadcast-freeze-state.json` に残して引き継ぐ
  （`lib/application/compositeFreezeStateStore.ts`）。サーバーは cron に
  11 分ごとに殺され start されるので、メモリだけの状態では最深のラングに
  届く前に毎回 `obs` からやり直しになる。原子的な書換え（一時ファイル → rename）で
  書き、壊れたファイルは新規扱いで起動する（`var/stream-baseline.json` と同じ）。
- 番組が放映外の間は観測をしない（番組終了の一枚絵を回復の対象にしない）。
  放映中かは測定した `<video>` の media clock の前進（`isOnAirFromClock`）で
  判断する。clock が進まない周期（番組終了の一枚絵 / paused）と測定不能な周期
  （ページ未オープン / 広告 / tainted）は、ポリシーに `unknown` として投入して
  streak をリセットするだけで、ラングとクールダウンは消さない。サーバーは cron に
  11 分ごとに殺され start されるたびに、起動直後の最初の周期は配信ページの開設が
  間に合わず測定不能に当たる。放映外 / 測定不能で状態を全消ししていた間は、
  永続化した状態が毎回の起動直後に消えてラングが `obs` のまま深まらず、合成出力が
  止まったままだった（#927）。放映中の根拠にわんコメのセッションを使うと、
  cron 再起動直後やわんコメ切断時に毎周期が放映外になり、測定すら走らない
  （#929/#933）。
- 観測周期の tick は例外を外へ漏らさない（`tick` の else で `log.error` して
  finally で続行）。漏らすと以降の周期が静かに止まり、回復の機会が失われる
  （issue #931）。
- 1 周期の測定にも上限を置く（`BROADCAST_FREEZE_MEASUREMENT_TIMEOUT_MS`）。
  例外は握れても、レンダラが固まったときの `page.evaluate` は解決せず、
  tick が `ticking` のまま残ると以降の周期がすべて素通りして回復が永久に
  走らなくなる。外からの健康チェックだけが停止を検知し続け、最深ラングに
  届いた後も回復しない。上限を超えた周期は測定不能 (`unknown`) として捨てて
  streak をリセットし、次の周期へ進む。`composition/chromiumWatchPageBrowser.ts`
  側でもセレクタ注入・広告確認・`<video>` 状態の読み取りを個別に打ち切る。
- 最深ラングの再起動順は 表示 (`makamujo-xvfb.service`) → ブラウザ → OBS →
  配信サーバ。ブラウザ / OBS / 配信サーバは `DISPLAY=:10` に描くので、Xorg を
  後から落とすと再起動したブラウザが表示を失ったまま残り、静止が回復しない。
- **ブラウザを restarted したときはゲームを開き直す**。ゲーム用ブラウザ実体
  （`makamujo-browser.service`）は再起動するたびに開いていたページを失う
  （`bin/x/browser.ts` の自動再起動、停止監視からのセッション終了、このラングの
  再起動）。そのページを開き直すのは配信エージェント側
  （`lib/Agent/index.ts` の `MakaMujo`）の責務で、
  ブラウザセッションが（再）接続したときの `initialized` 状態を合図に、
  ソルバを作り直して最初の action（`open`）を返す。放任するとソルバは
  `initialized` を通常の sight として受け取って鍵を押すだけで、ゲームは戻らない:
  表示は空のまま、配信映像は静止したままになる。空の画面は配信異常検知から
  「映像全体 / ゲーム画面部分が停止し続けています」として報告される
  （issue #993）。**回復ラングのブラウザ再起動は、この開き直しが動いて初めて
  効く**。

### OBS の二重起動とダイアログ映り込み

`makamujo-obs.service` の `Restart=always` や回復ラングの `systemctl restart`
で OBS を作り直すとき、Flatpak の OBS が unit の control group を抜けて生き
残り、`@/com/obsproject <pid> <version>` の abstract unix socket を握ったまま
になることがある。OBS はこれを起動時の単一インスタンス判定で見つけると
"OBS is already running" ダイアログ（Launch Anyway / Cancel）を出す
（`frontend/utility/platform-x11.cpp` の `CheckIfAlreadyRunning`）。ダイアログ
は :10 の中央に開くため、XSHM Display Capture が切り出している右上領域
（`cut_left=1280`, `cut_top=40`, y 40–760）に重なり、配信映像へ映り込む。
`bin/start` は OBS 本体のウィンドウだけ左下へ逃がすが、起動前のダイアログには
効かない。ダイアログが開いている間は新しい OBS が初期化されないので、配信は
止まったまま（黒）になる。

`bin/x/obs` は OBS を起動する前に `composition/obsSingleInstanceGuard.ts`
（CLI: `bin/x/obs-single-instance.ts`）で socket を握っている生きた
インスタンスを確認する。無ければそのまま起動し、あれば消えるまで待ってから
起動する（待つ間に起動しなければ OBS 自身の判定は走らず、ダイアログも出ない）。
待ちきれない場合、systemd から起動されたとき（unit の
`OBS_RECLAIM_STALE_INSTANCE=1`）だけ TERM → KILL で残骸を排除して起動を
奪う。手動起動では既存の配信を勝手に落とさず `deferred`（起動見送り）にし、
`Restart=` の再試行へ返す。判定不能（`/proc` が読めない等）は従来どおり
起動する: 門番の故障で配信が永久に始まらない方が被害が大きい。

- 待機上限 `OBS_SINGLE_INSTANCE_WAIT_MS`（既定 10000）と reclaim の猶予
  `OBS_SINGLE_INSTANCE_RECLAIM_GRACE_MS`（既定 5000）は環境変数で調整する。
- `/proc/net/unix`・PID の生死・シグナル・時間は
  `ObsSingleInstanceGuardPorts` の差し替え口に閉じ、ユニットテストは
  実プロセスを触らずに待機・見送り・TERM/KILL の分岐を固定する
  （`composition/obsSingleInstanceGuard.test.ts`）。
- unit が `OBS_RECLAIM_STALE_INSTANCE=1` を持つことと、wrapper が guard を
  OBS 起動より前に呼ぶことは `tests/systemd-obs-xvfb.test.ts` で固定する。

単一インスタンスの門番は既知のダイアログを出さないための対策で、クラッシュ
復帰の確認など別の OBS ダイアログは依然として :10 の中央に開き、切り出し領域に
重なる。最終防衛として `bin/x/obs` は OBS 起動前に
`composition/streamDisplayGuard.ts`（CLI: `bin/x/obs-window-guard.ts`）を
バックグラウンドで走らせる。1 秒ごとに `xdotool` で可視の OBS ウィンドウを
列挙し、切り出し領域（`STREAM_DISPLAY_CAPTURE_REGION`、シーン設定の
`cut_left`/`cut_top` と一致）に重なるものを領域外の左下
（`STREAM_DISPLAY_SAFE_POSITION`）へ移す。OBS の画面は VNC で見られる場所に
残るので遠隔監視を妨げず、ゲーム用ブラウザ（Chromium）には触れない。
列挙・移動・時刻は `StreamDisplayGuardPorts` の差し替え口に閉じ、
`composition/streamDisplayGuard.test.ts` が実 X を起動せずに判定と xdotool の
引数を固定する（外部依存のテストダブル）。`xdotool` が無い / X が落ちている
間は OBS を止めず、同じ失敗のログを 60 秒に 1 回へ間引く。

### モジュールと配線

| モジュール                                         | 層               | 役割                                                                  |
| -------------------------------------------------- | ---------------- | --------------------------------------------------------------------- |
| `lib/domain/broadcasting/CompositeFreezePolicy.ts` | domain（純関数） | 周期観測 → 回復ラングの決定                                           |
| `composition/watchPageBrowser.ts`                  | composition      | 映像の動き・黒画面の型と判定（Playwright 非依存）                     |
| `composition/chromiumWatchPageBrowser.ts`          | composition      | 1 窓の映像の動きを測る実装。rAF が来ない環境でも上限で帰る            |
| `composition/watchPageStatisticsSource.ts`         | composition      | 開いたままのページでの測定の代理。無効時 / 未オープン時は `undefined` |
| `composition/broadcastFreezeWatchdog.ts`           | composition      | 採取の周期、ポリシーへの投入、systemd 回復の実行口                    |
| `composition/obsSingleInstanceGuard.ts`            | composition      | OBS 起動前の単一インスタンス判定と残骸の reclaim                      |
| `composition/streamDisplayGuard.ts`                | composition      | 切り出し領域に重なる OBS ウィンドウを領域外へ移す                     |
| `lib/application/compositeFreezeStateStore.ts`     | application      | ポリシー状態の `var/` への永続化（壊れたファイルは新規扱い）          |
| `lib/domain/broadcasting/AnomalyAlertPolicy.ts`    | domain（純関数） | 長時間異常の継続時間と通知間隔の決定                                  |
| `lib/application/anomalyAlertStateStore.ts`        | application      | 通知アンカーの `var/` への原子的な永続化                              |
| `lib/application/healthNotification.ts`            | application      | webhook / journal への人間向け通知（失敗は握りつぶす）                |
| `lib/application/healthIssueNotifier.ts`           | application      | 同種の異常を 1 件の open issue にまとめる                             |
| `composition/remoteHealthCheck.ts`                 | composition      | SSH 到達性と systemd unit の外部プローブ（コマンドは差し替え口）      |

`index.ts` が統計の採取と同じ場所で 1 回だけ配線する。回復口は
`NODE_ENV=production` のときだけ systemd に触り、それ以外は dry run
（ログだけ）にする。テスト / E2E は統計の読み取り自体を
`NICONAMA_WATCH_PAGE_DISABLED=1` で無効化しているため、そもそも観測が流れない。
起動時に前プロセスの状態を引き継いだら journal に
`resumed the composite freeze state` を残す（どのラングまで進んでいたかの根拠）。
同じ場所で `MAKAMUJO_HEALTH_WEBHOOK_URL` 付きの `HealthNotifier` と、
`var/anomaly-alert-state.json` を読むアンカーも配線する。外部監視はリポジトリの
`bin/` から別ジョブとして起動するが、こちらも同じ通知口を共用する。

- 観測周期は 20 秒（`BROADCAST_FREEZE_CHECK_INTERVAL_MS`）。以前は 60 秒で、
  停止してから次の観測まで最大 1 分待つ間に黒い配信が届き続けた。測定の窓は
  3 秒と周期よりずっと短く、tick は `ticking` で重複を防ぐので、短縮しても
  測定が重なることはない。
- 最深ラングを打っても絵が戻らない状態は、黙って再試行し続けず `[ERROR]` で
  journal に残す。`CompositeFreezeState.stalledSinceMs` が「今の静止が始まった
  時刻」を回復の streak リセットをまたいで保持し（`var/` にも永続化する）、
  最深ラング到達後 `BROADCAST_FREEZE_UNRECOVERED_ALERT_MS`（既定 120 秒）
  経っても `still` なら `the delivered picture has stayed black / still for ...`
  を出す。`moving` と放映外（clock が進まない一枚絵）ではアンカーを消すので、
  前夜の停滞を翌朝の番組へ持ち越さない。回復コマンド自体の失敗も
  `N consecutive failure(s)` として数える。ここでも journal に留めず
  `HealthNotifier` で `unrecovered-freeze` を人間へ届ける（webhook と issue）。

### 環境変数

| 変数                                         | 既定     | 意味                                                |
| -------------------------------------------- | -------- | --------------------------------------------------- |
| `BROADCAST_FREEZE_CHECK_INTERVAL_MS`         | `20000`  | 観測周期                                            |
| `BROADCAST_FREEZE_MEASUREMENT_TIMEOUT_MS`    | `180000` | 1 周期の測定の上限。超えたら測定不能として次へ進む  |
| `BROADCAST_FREEZE_CYCLES`                    | `1`      | 回復を打つまでに必要な `still` の連続周期           |
| `BROADCAST_FREEZE_RECOVERY_COOLDOWN_MS`      | `30000`  | 二つの回復の最短間隔                                |
| `BROADCAST_FREEZE_UNRECOVERED_ALERT_MS`      | `120000` | 最深ラング後も静止が続くときに `[ERROR]` を出す閾値 |
| `BROADCAST_FREEZE_PROLONGED_ALERT_MS`        | `300000` | 曖昧な静止を人間へ通知するまでの継続時間            |
| `BROADCAST_FREEZE_ALERT_REPEAT_MS`           | `300000` | 同じ異常を再通知する最短間隔                        |
| `MAKAMUJO_HEALTH_WEBHOOK_URL`                | （無し） | 設定時に健康異常を webhook へも通知する             |
| `STREAM_DISPLAY_GUARD_INTERVAL_MS`           | `1000`   | OBS ウィンドウの列挙周期                            |
| `STREAM_DISPLAY_GUARD_ERROR_LOG_INTERVAL_MS` | `60000`  | 同じ失敗をログに出し直す最短間隔                    |
| `OBS_SINGLE_INSTANCE_WAIT_MS`                | `10000`  | 既存 OBS の終了を待つ上限                           |
| `OBS_SINGLE_INSTANCE_RECLAIM_GRACE_MS`       | `5000`   | reclaim で TERM から KILL へ進む猶予                |
| `OBS_RECLAIM_STALE_INSTANCE`                 | （unit） | `1` のとき残骸を終了させて起動を奪う                |

## エージェント主体の番組運営（issue #1790）— 全体設計（提案）

**主体は MakaMujo（`lib/Agent/index.ts`）そのもの** である。`index.ts` /
`composition/` / console は MakaMujo にポートを渡すか、MakaMujo のメソッドを呼ぶ
だけであり、番組運営の状態・判定・進行を自分では持たない。立案 → 準備 → 告知 →
実施 → 振り返り → 完了は MakaMujo が進め、人間が関わるのは後述の承認ゲートだけ
とする。

`lib/Agent/index.ts` はバレルではなくプロジェクトの中核実装である。コメント応答・
配信状態・ゲーム進行・番組運営の決定と状態遷移は、このファイルの `MakaMujo`
クラスが直接所有する（補助的な状態・キューは `AgentSession` / `SpeechQueue` に
置く）。状態遷移・スケジュール判定・発表文・報告文は `lib/domain/program/` の
純関数に置き、永続化・発話・公開・通知はポートに閉じる。番組運営専用の
application service や別の manager クラスは作らず、企画レコードの所有と
進行の判断は `MakaMujo` のフィールドとメソッドが持つ。

### 有効化と所有権

- 有効 / 無効を決めるのは **MakaMujo 自身** で、`MakaMujoOptions` に注入する
  `programOperationsPolicy` に従う。既定は「承認済みの企画だけ進める」で、
  ゲートを人間以外が開けないことで保証する。「配信中だけ」という判定は段階 3 で
  `enabled` ポリシーとして注入する。`PROGRAM_OPERATIONS_ENABLED` のような環境変数を
  systemd / Ansible / `index.ts` に追加しない。人間が毎回有効化する操作も作らない。
- `index.ts` は既存の `MakaMujo.fromBaseline(...)` と同じ場所で、`now` / store /
  publish / report（`HealthNotifier`）のポートを渡すだけ。unit ファイルや CI の
  環境変数は増やさない。テストは fake ポリシーを渡して MakaMujo を生成する。
- 再起動時は store の企画レコードとポリシーから再開する。未承認の企画や期限切れ
  の企画を、再起動を理由に勝手に進めない。

| 関心事 | MakaMujo の持ち方                                                                                   | 再利用する既存機構                                                 |
| ------ | --------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| 状態   | `MakaMujo`（`lib/Agent/index.ts`）が企画レコードと履歴を直接所有し、書き込みはそのメソッド経由だけ  | `AgentSession` / baseline と同じ永続化口                           |
| 周期   | `tickProgramOperations(now)` を公開し、進行判定は MakaMujo の中。timer は呼ぶだけ                   | `idleSpeechTimer` と同じ classic `setInterval`                     |
| 発話   | 自分自身の `speech()` を呼ぶ。番組運営用の別キューを作らない                                        | `SpeechQueue` / 沈黙ポリシー                                       |
| 発表   | 公開ペイロードへ TTL 付きで載せる口を注入                                                           | `PublishedStreamPayload` → `AgentContext` → 配信画面のオーバーレイ |
| 報告   | 必要なときに report ポートを呼ぶ                                                                    | `HealthNotifier`（webhook / journal / issue）                      |
| 承認   | `approveProgramOperation(id, gate)` / `cancelProgramOperation(id)` を公開。console はこれを呼ぶだけ | 認証済みコンソール API                                             |

### 設計の原則

- 既存の仕組みを再利用する。周期駆動は `idleSpeechTimer` と同じ classic
  `setInterval`、発話は MakaMujo 自身の `speech()` → 既存 `SpeechQueue`、発表は
  `PublishedStreamPayload` → `AgentContext` → 配信画面のオーバーレイ、
  人間への通知は `HealthNotifier`（webhook / GitHub issue）をそのまま使う。
- 時刻・永続化・発話・画面表示・報告・承認はすべてポートに閉じる。状態遷移、
  スケジュール判定、発表文、報告文は純関数として別レイヤに置くが、それらを
  呼んで状態を進めるのは `MakaMujo` 自身のメソッドだけである。
- 実装は段階分けし、中核・永続化ポート・ランタイム配線までをこの設計の対象とする。
  認証済みコンソール配下の承認 API と配信画面の発表パネルは接続済みで、
  コンソールに専用の承認画面を置くことは残作業とする。

### ライフサイクルと承認ゲート

| ゲート         | 開けるフェーズ  | 遷移先      | 人間の判断         |
| -------------- | --------------- | ----------- | ------------------ |
| `plan`         | `planning`      | `preparing` | 企画をやるか       |
| `announcement` | `preparing`     | `announced` | 告知文を出すか     |
| `report`       | `retrospective` | `completed` | 結果で閉じてよいか |

- MakaMujo はゲートを自分で開けない。ゲートへの遷移は `approvalRequired`
  として止め、`approveProgramOperation` を通した人間の承認だけが開ける。
- `pending` は独立した状態にせず、現在のフェーズから導出する。承認時刻と
  履歴は企画レコードに残す。
- 未承認の告知下書きは MakaMujo が公開ペイロードへ出さない。`cancelled` /
  `completed` は終端状態で、人間は `cancelProgramOperation` からゲートに
  関係なく中止できる。

### スケジュールと定例企画

- 年次ルールは JST（固定 UTC+9）の月日で持ち、期限の算出と処理済み key の
  dedupe は純関数にする。存在しない日はその年を飛ばし、長期停止後は古い
  開始を遡及しない。MakaMujo が `ProgramScheduleRule` を評価して企画を立てる。
- ルールは MakaMujo へ注入する。年末の流行語大賞の年次スケジュールと
  候補・大賞の決定は **#1792（`annualBuzzwordAward`）が唯一のオーナー** とし、
  本設計は `ProgramScheduleRule` の契約だけを定義する。本 PR が持つルールは
  テスト用のフィクスチャだけで、本番の年次ルールは持たない。同じ schedule key
  の企画は二重に作らない。
- 日時・長さ・演出の未決定事項（12/31 21:00、30 分、「視聴者と一緒に表彰
  する企画」など）は仕様に含めない。投票せずデータで決める前提も #1792 に
  委ね、ここでは固定しない。

### 発話・発表・報告

- 発話は MakaMujo 自身の `speech()` から既存 `SpeechQueue` を通す。沈黙ポリシー
  と発話の直列化をそのまま通し、番組運営ための別経路を作らない。
- 発表は MakaMujo が `PublishedStreamPayload.programOperation` に TTL 付きで
  載せ、配信画面側の既存パネル機構で描画する。TTL 経過後は公開しない。
- 報告と承認待ちは MakaMujo が report ポートを呼び、journal だけに留めず
  `HealthNotifier` 経由で webhook や GitHub issue として人間に届ける。
  コンソールは補助的な表示先であり、唯一の通知先にはしない。同じ承認待ち ID
  は一度だけ通知する。

### ポートとテストダブル

| ポート    | 本番の接続先                                   | テストダブル              |
| --------- | ---------------------------------------------- | ------------------------- |
| `now`     | システム時計（JST 変換は純函数）               | 固定時刻                  |
| `store`   | `var/` のアトミックファイルストア              | インメモリストア          |
| `speak`   | `SpeechQueue`                                  | 発話の記録だけをする fake |
| `publish` | `PublishedStreamPayload`                       | 発表の記録だけをする fake |
| `report`  | `HealthNotifier`（webhook / issue）            | 報告の記録だけをする fake |
| `approve` | 認証済みコンソール → `approveProgramOperation` | 承認を即座に返す fake     |

CI は実ファイル・TTS・ブラウザ・ネットワークなしで、fake ポートを渡した
**MakaMujo インスタンス**に対して「承認を待たずに開始しない」「開始期限を
過ぎたら MakaMujo が異常を報告する」「発話が失敗しても状態と発表は保つ」
「再起動後にスケジュールを再生しない」「承認待ちが人間に届く」を単体テストで
固定する。テストは番組運営用の別サービスではなく MakaMujo を生成する。

### 段階的な実装

1. **中核（済）**: `lib/domain/program/` の純関数（ライフサイクル、スケジュール、
   発表文、報告文、状態）と単体テスト、および `MakaMujo`（`lib/Agent/index.ts`）
   への組み込み。企画レコードの所有・状態遷移の適用・進行判定は `MakaMujo` が
   直接持ち、`tickProgramOperations` / `approveProgramOperation` /
   `cancelProgramOperation` / `getProgramOperationsSnapshot` を公開する。発話は
   `MakaMujo.speech()` を通す。fake ポートを渡した MakaMujo に対する単体テストで
   承認ゲート・期限・再起動・発表 TTL・報告を固定する。番組運営専用の
   application service / manager は作らない。
2. **永続化ポート（済）**: `var/` のアトミックファイルストア
   （`createProgramOperationFileStore`）と単体テスト。実装も `lib/Agent/index.ts`
   に置き、application 側に散らさない。
3. **ランタイム配線（済）**: `index.ts` は既存の `MakaMujo.fromBaseline(...)` と
   同じ場所で `createProgramOperationWiring` から得たポリシー（store・publish・
   report）を渡すだけ。`MakaMujo.startProgramOperationTick()` の timer は
   `tickProgramOperations` を呼ぶだけにする。発表は
   `PublishedStreamPayload.programOperation` → `AgentContext` →
   `src/components/ProgramAnnouncementPanel.tsx` → `GamePanel` へ接続し、
   報告は `HealthNotifier` へ接続する。TTL 経過の発表は描画しない。
4. **承認 API（済） / 承認画面（残作業）**: 認証済みコンソール配下に
   `GET /console/api/program-operations` と `approve` / `cancel` を
   `routes/console/api/program-operations.ts` から配線し、放送側の
   `approveProgramOperation` / `cancelProgramOperation` を呼ぶだけにする。
   コンソールの専用承認画面は残作業で、現時点ではこの API と通知から承認する。

#1792 の年次企画とはルールの所有権を分けたまま、`ProgramScheduleRule` を通して
接続する。

## 実装マップ

| 領域                                      | パス                                                                                                                                                                                                                                                         | 状態                        |
| ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------- |
| NGram / Silence / Topic / Scripts         | `lib/domain/*`                                                                                                                                                                                                                                               | 済                          |
| 統計のページ読み取り                      | `lib/domain/broadcasting/watchPageStatistics.ts`                                                                                                                                                                                                             | 済                          |
| Publication assemble                      | `lib/domain/publication/`                                                                                                                                                                                                                                    | 済                          |
| AgentSession + services                   | `lib/application/`                                                                                                                                                                                                                                           | 済                          |
| 統計のブラウザ読み取り                    | `composition/watchPageBrowser.ts`, `composition/chromiumWatchPageBrowser.ts`, `composition/watchPageStatisticsSource.ts`                                                                                                                                     | 済                          |
| 配信画面の停止回復                        | `lib/domain/broadcasting/CompositeFreezePolicy.ts`, `composition/broadcastFreezeWatchdog.ts`                                                                                                                                                                 | 済                          |
| OBS の二重起動防止                        | `composition/obsSingleInstanceGuard.ts`, `bin/x/obs`, `bin/x/obs-single-instance.ts`                                                                                                                                                                         | 済                          |
| OBS ウィンドウの配信映り込み防止          | `composition/streamDisplayGuard.ts`, `bin/x/obs`, `bin/x/obs-window-guard.ts`                                                                                                                                                                                | 済                          |
| コメント・番組情報のVPS単体での取得       | `lib/domain/broadcasting/watchPageProgram.ts`, `lib/domain/comments/watchPageComments.ts`, `lib/application/commentCursorStore.ts`, `composition/commentPageBrowser.ts`, `composition/chromiumCommentPageBrowser.ts`, `composition/niconamaCommentSource.ts` | 済                          |
| Console access / status plan / SSE frames | `lib/domain/console/`                                                                                                                                                                                                                                        | 済（Basic auth 純関数含む） |
| systemd / make install（main から port）  | `Makefile`, `etc/systemd/`                                                                                                                                                                                                                                   | 済                          |
| Outer console WS bridge                   | `composition/consoleOuterWebSocket.ts`                                                                                                                                                                                                                       | 済                          |
| エージェント主体の番組運営                | `lib/domain/program/`, `lib/Agent/index.ts`, `composition/programOperationWiring.ts`, `src/components/ProgramAnnouncementPanel.tsx`, `routes/console/api/program-operations.ts`（コンソールの承認画面は残作業）                                              | 中核・配線済み              |
| Console UI                                | `console/src/AgentStatus/`                                                                                                                                                                                                                                   | ファサード維持              |

## 関連

- プロジェクト指示: [`AGENTS.md`](../AGENTS.md)
- 中核実装: [`lib/Agent/index.ts`](../lib/Agent/index.ts)、[`lib/streamState.ts`](../lib/streamState.ts)、[`index.ts`](../index.ts)
