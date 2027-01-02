# systemd units for makamujo

このディレクトリは makamujo の systemd サービス定義です（`main` から `legacy` 向けに移植）。

## 構成

親 unit `makamujo.service` が次の子サービスを `Wants=` で束ねます。

1. `makamujo-screen.service` — 配信サーバ（`bun start`）
2. `makamujo-browser.service` — ゲームブラウザ自動化
3. `makamujo-obs.service` — OBS（flatpak）

補助:

- `makamujo-xvfb.service` / `makamujo-x11vnc.service` — 本番の永続 DISPLAY `:10`
  と VNC。このファイルから ansible が配備し、`makamujo.service` は
  `makamujo-xvfb.service` を `Wants=` する。回復ラング
  （`composition/broadcastFreezeWatchdog.ts`）も `makamujo-xvfb.service` を
  再起動し、最深ラングではアプリ三連（screen / browser / obs）もまとめて
  再起動する。
- `xorg10.service` / `x11vnc-10.service` — ローカル開発向けの永続 DISPLAY `:10` と VNC。
- `makamujo-screen.service` は `makamujo-xvfb.service` を `Wants=` で束ねる
  （`Requires=` にしない）。systemd は明示的な restart を `Requires=` の下流へ
  伝播するので、`Requires=` のままだと xvfb の再起動が screen（watchdog の
  実体）の再起動に変わり、回復ラングの残りの unit 再起動が実行されない
  （`architecture/README.md` の「配信画面の停止回復」参照）。
- `makamujo-login-xvfb.service` — サインイン用表示 `:11`（on-demand）。常駐
  コメントブラウザが headed で動く表示を所有する。noVNC の停止に巻き込まれ
  ないよう `PartOf=makamujo-novnc.service` を付けない。CD デプロイ
  （`ansible/playbooks/2_makamujo.yml`）でも配備される。
- サーバー再起動後の自動起動順序: `makamujo-xvfb.service`（ansible 導入）→
  `makamujo-screen.service` → `makamujo-browser.service` → `makamujo-obs.service`。
  screen は xvfb を、browser は screen を、obs は xvfb と browser を
  `Wants=` + `After=` で引く（いずれも `Requires=` にしない）。`Requires=` は
  明示的な restart を伝播し、回復ラングの途中で watchdog 自身が落ちるため。
  各 unit は `multi-user.target` で個別に有効化されているので、親 unit
  `makamujo.service` が無くてもブート時に起動する。順序と有効化は
  `tests/systemd-boot-order.test.ts` と ansible の配備順で固定する。
- `makamujo-obs.service` は `OBS_RECLAIM_STALE_INSTANCE=1` を持つ。Flatpak の
  OBS が control group を抜けて単一インスタンス socket を握ったまま残っても、
  `bin/x/obs` の門番（`composition/obsSingleInstanceGuard.ts`）が TERM/KILL で
  排除して起動を奪う。これが無いと再起動のたびに "OBS is already running"
  ダイアログが出て、配信に映り込んだまま回復しない
  （`architecture/README.md` の「OBS の二重起動とダイアログ映り込み」参照）。

ローカル開発では従来どおり `bin/start` / `bin/stop` も利用できます。

## インストール

```sh
sudo make install
```

`/opt/makamujo` にアプリを配置し、unit を有効化します。`composition/` と `architecture/` もコピー対象です。

## 操作

```sh
sudo systemctl start makamujo.service
sudo systemctl stop makamujo.service
sudo systemctl status makamujo.service makamujo-screen.service makamujo-browser.service makamujo-obs.service
sudo journalctl -u makamujo-screen.service -u makamujo-browser.service -u makamujo-obs.service -f
# または
sudo /opt/makamujo/bin/journal-makamujo
# 人間向けの長時間異常通知（webhook 未設定でも journal に残る）
sudo journalctl -u makamujo-screen.service | grep HEALTH-ALERT
```

管理コンソール Basic auth パスワード（自動生成時）:

```sh
make console-password
```

## 注意

- 既定は `User=root` と `DISPLAY=:10`。別ユーザにする場合は unit を編集する。
- `WorkingDirectory` / `ExecStart` の `/opt/makamujo` は `PREFIX` 変更時に合わせて直す。
