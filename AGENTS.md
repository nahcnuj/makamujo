# AGENTS.md

このファイルはAIエージェント専用の指示書です。作業前に一読し、コマンドや契約に従ってください。

## 実行環境

- Bun プロジェクト。作業開始時に `bun --version` で利用可否を確認する。使えない場合は実行を繰り返さず、原因（環境初期化不足）を解消してから進める。
- **Bun は 1.5.0 以上を使う。** 1.4.5 未満は Playwright 同梱 `ws` の `node:http` upgrade を処理できず、`bin/x/reserve.ts` の `connectOverCDP` が 101 の直後に切れ、1.5.0 未満は jsdom 31.1 以降が要求する `undici.interceptors.decompress` が無くて単体テストが失敗する（`package.json` と `ansible/playbooks/tasks/ensure_bun.yml` が保証する）。
- 依存関係は lockfile 準拠の `bun ci` で導入する（`bun install` は lockfile を更新しうるため基本使わない）。
- 環境初期化は `bun run setup`（`bun --version && bun ci && bun run typecheck`）でも可。

## コマンド

| コマンド                   | 内容                                                                       |
| -------------------------- | -------------------------------------------------------------------------- |
| `bun run dev`              | 開発サーバー: `bun --hot index.ts --port=8777`                             |
| `bun run start`            | 本番: `NODE_ENV=production bun index.ts --port=7777`（POSIX シェル必需）   |
| `bun run typecheck`        | `tsc --noEmit`                                                             |
| `bun run lint`             | Biome（`--error-on-warnings .`）                                           |
| `bun run format`           | Biome 自動修正（`--write .`）                                              |
| `bun run test`             | 単体テスト（lib/src/routes/console/src など）。単発は `bun test <path>`    |
| `bun run test:integration` | `bun test tests/integration/`                                              |
| `bun run test:bin`         | `tests/bin/*.sh` のシェルテスト（bash 必需）                               |
| `bun run test:e2e`         | Playwright E2E（要 `pretest:e2e`、HTTPS 443）                              |
| `bash tests/vrt-rtmps.sh`  | Visual Regression Testing（RTMPS の実配信フレームを baseline と SSIM比較） |

その他スクリプト（`browser` / `generate-ogp` / `screenshot:console-agent-status` / `markov` 等）は `package.json` 参照。

### 動作確認の順序

1. `bun run lint`
2. `bun run typecheck`
3. `bun run test`
4. `bun run test:integration`

シェルスクリプト変更は `bun run test:bin`、UI 変更は `bun run test:e2e` も追加する。作業完了はすべてこの確認が通った時点。

### git hooks

- `.githooks/` に pre-commit（`bun run format`）と pre-push（typecheck / unit / integration / e2e）がある。
- ただし `core.hooksPath` は devcontainer 用のパス（`/workspaces/makamujo/.githooks`）に設定されており、手元の環境では hooks が走らないことがある。**チェックは明示的に手動実行する**こと。

## 技術構成（変更前に把握すること）

- サーバーは **Hono + Bun**。単一入口 `index.ts` が配信画面（`routes/`、`src/`）と管理コンソール（`console/`）の両方を serve し、`composition/` が broadcast / agent 配線 / idle speech timer を組み立てる。
- **フロントエンドは React ではない**。`package.json` の `imports` が `react` → `hono/jsx/dom` に、`tsconfig.json` の `jsxImportSource` が `"hono/jsx"` にリマップされている。DOM JSX は関数コンポーネントで書く。
- `automated-gameplay-transmitter` は **npm 依存**（`^0.6.4`）。ソースを改変するなら隣接リポジトリ `~/ghq/github.com/nahcnuj/automated-gameplay-transmitter` を見る。
- ディレクトリ:
  - `lib/domain/**` — 純関数ポリシー / `lib/application/` — アプリ層（例: SpeechQueue） / `lib/Agent/` — 配信エージェント
  - `architecture/` — 設計・契約ドキュメント（索引: `architecture/README.md`）。`docs/` はランディング用静的資産専用で、設計 Markdown はここに置かない
- ドメイン再設計・`MakaMujo` 分割・配信状態ペイロード変更では、先に `architecture/domain-model-redesign.md` の契約（CommentPipeline・沈黙ポリシー・PublishedStreamPayload）を確認し、観測可能な振る舞いを変えないこと。
- 統計（視聴者数 / コメント数 / ニコニコ広告ポイント / ギフトポイント）は **わんコメではなく、配信ページをブラウザで描画した画面**から読む。値は unama WebSocket 経由でしか画面に無いため HTML からの取得はできない。読むページは本番ではコードに固定（`DEFAULT_NICONAMA_WATCH_PAGE_URL`）。ブラウザ経路を使わないテストは `NICONAMA_WATCH_PAGE_DISABLED=1` を設定する（その場合は `POST /api/meta` の値をそのまま公開する）。契約は `architecture/README.md` の「統計の読み取り」節。

## テスト

- 新規に作成する公開関数には必ず単体テストを作成する。
- テストフレームワークは Bun（`bun:test`、Jest 互換）。`bunfig.toml` で coverage が常時有効（`bun test` はカバレッジ計測つきで若干遅い）。
- 配置: 単体テストは実装と同階層 `*.test.{ts,tsx}` / 統合 `tests/integration/` / E2E `tests/e2e/` / シェル `tests/bin/`。
- VRT: 合成画像や example ケースは使わない。`tests/vrt-rtmps.sh` が再現環境の OBS から RTMPS 経由で配信された実際の vigilant-fiesta ゲーム画面をキャプチャし、`tests/vrt-rtmps/baseline/` のコミット済み画像と SSIM で比較する。CI の `rtmps` job は `compose.yml` で `makamujo` / `mediamtx` / `vrt` を同じ Docker ネットワークに起動し、`vrt` サービスが `rtmps://mediamtx:1936/live/stream` をネットワーク内からキャプチャして比較する。キャプチャは成果物としてアップロードする。
- VRT ベースライン更新: 視覚的変更を意図した場合は、再現環境 (Docker/Ansible, `compose.yml`) を起動して `RTMPS_CAPTURE_URL=rtmps://... bash tests/vrt-rtmps.sh` を実行し、生成された `tests/vrt-rtmps/capture-rtmps.png` (生成物) を確認する。SSIM が閾値 (0.95) を下回る正当な変更なら、そのキャプチャを `tests/vrt-rtmps/baseline/capture-rtmps.png` に上書きコピーしてコミットする (合成画像や手編集は不可)。CI の `rtmps` job が失敗した場合はアップロードされた `vrt-rtmps-captured` 成果物の画像をベースライン更新に使う。`tests/vrt/` (シェル VRT) のベースラインは各ケース実行で生成された `tests/vrt/<name>.png` を `tests/vrt/baseline/<name>.png` にコピーして更新する。

## コーディングスタイル

- TypeScript strict モード、`noUncheckedIndexedAccess` 有効（配列・レコードの添字アクセスは `undefined` になり得る）。
- 変数宣言は常に `const`。
- 識別子は具体的に付ける。関数・メソッドは動詞始まり、変数は名詞句始まり。
- 型の絞り込みは `as const` / `satisfies T` のみ。`as any as ...` のような二重キャストは禁止。
- コミットメッセージは Conventional Commits。機能ブランチは `main` から、PR でレビュー。
- Biome は `*.test.ts` / `*.test.tsx` も対象。整形は `bun run format` に任せる。

## 環境・運用手順の注意

- Windows では POSIX 表記のスクリプト（`NODE_ENV=...`、bash 呼び出し）がそのまま動かない。WSL / Git Bash を使うか互換性を確認する。
- E2E は HTTPS（ポート 443）を要求し、`pretest:e2e` で Chromium を導入する（CI では `scripts/setup-e2e-tls.sh` も実行）。Playwright 設定は `workers: 1`。
- 生成物（`var/` のログ・TLS、`test-results/`、スクリーンショット）はコミットしない。
- 配信状態を取得できない環境でコンソールのスクリーンショットを撮るには `/console/?agentStateMock=1`（モック表示）を使う。コンソール単体は `CONSOLE_LOOPBACK_ONLY=1 bun index.ts --port=7777` で起動できる。
- スクリーンショットを PR に載せる場合は GitHub の添付機能でアップロードし、GFM 画像記法（`![代替テキスト](URL)`）で Description に埋め込む。貼る前に URL を開いて HTTP エラー（404/403/500）が出ないことと内容表示を確認する。
