# Ansible

稼働環境のサーバー管理ディレクトリです。

## Requirements

- [uv](https://github.com/astral-sh/uv)
- One of the following for `bin/vault-session` (short-lived Vault password):
  - [`secret-tool`](https://wiki.gnome.org/Projects/Libsecret) (libsecret)
  - [`keyctl`](https://git.kernel.org/pub/scm/linux/kernel/git/dhowells/keyutils.git) (keyutils)

## Setup

```sh
cd ansible # from the project root
uv venv
source .venv/bin/activate   # Windows: .venv\Scripts\activate
uv pip install -r requirements.txt
```

Inventory: `inventory/hosts.yml`（ホスト `vps` → `makamujo`）。

## Ansible Vault（Niconama stream key）

git には平文キーを置かず、Vault で暗号化して管理します。

OBS が読む場所は **`service.json` の `settings.key` だけ**です。  
Playbook はその JSON にだけ書き込みます（別ファイルや起動時注入はしません）。

```
Vault (niconama_stream_key)
    →  ansible playbooks/0_secrets.yml
    →  /opt/src/makamujo/obs-studio/basic/profiles/Makamujo/service.json
```

リポジトリ上の `service.json` は `key: ""` のまま commit。  
サーバ上だけキー入り（`2_makamujo` の git force 後は vault があれば自動で書き戻し）。

### 初回

```sh
cd ansible
source .venv/bin/activate

cp inventory/group_vars/all/vault.yml.example inventory/group_vars/all/vault.yml
# niconama_stream_key を実キーに編集

ansible-vault encrypt inventory/group_vars/all/vault.yml

# 任意: パスワードファイル（git に入れない）
echo 'your-vault-passphrase' > .vault_pass
chmod 600 .vault_pass
```

`inventory/group_vars/all/vault.yml` は **暗号化済みなら commit してよい**。

### キー更新 / 適用

```sh
ansible-vault edit inventory/group_vars/all/vault.yml --ask-vault-pass
ansible-playbook playbooks/0_secrets.yml --ask-vault-pass
```

Vault パスワードを短時間だけ預ける場合（リポジトリルート）:

    bin/vault-session login
    bin/vault-session run ansible-playbook ansible/playbooks/0_secrets.yml
    bin/vault-session logout

`login` 後 900 秒で無効。終わったら `logout` を推奨。

### 確認（サーバ）

```sh
python3 -c "import json; k=json.load(open('/opt/src/makamujo/obs-studio/basic/profiles/Makamujo/service.json'))['settings'].get('key',''); print('key_len', len(k))"
```

### 関連 playbook

| Playbook                   | 内容                                           |
| -------------------------- | ---------------------------------------------- |
| `playbooks/0_secrets.yml`  | Vault → `service.json` のみ                    |
| `playbooks/2_makamujo.yml` | デプロイ後、vault があれば同じ書き込みを再実行 |
| `playbooks/0_obs.yml`      | OBS Flatpak のみ（キーは触らない）             |

## Playbooks（概要）

| 順  | ファイル             | 役割                                               |
| --- | -------------------- | -------------------------------------------------- |
| 0   | `0_bootstrap.yml`    | ベース                                             |
| 0   | `0_tailscale.yml`    | Tailscale のインストール（SSH は sshd の鍵認証）   |
| 0   | `0_ssh_honeypot.yml` | 旧 SSH honeypot/ban の後始末（削除後に 1 回流す）  |
| 0   | `0_desktop.yml`      | 配信用 Xvfb `:10` / ログイン用 `:11` / VNC / noVNC |
| 0   | `0_obs.yml`          | OBS Flatpak                                        |
| 0   | `0_secrets.yml`      | stream key → service.json                          |
| 1   | `1_bun.yml`          | Bun（`tasks/ensure_bun.yml` で 1.5.0 以上を保証）  |
| 2   | `2_makamujo.yml`     | アプリ clone / 依存 / TLS / key 再適用             |

### Tailscale SSH による CI 拒否の復旧

Tailscale SSH が有効なノードは port 22 を乗っ取り `-i` のデプロイ鍵を
無視するため、CI（`tag:ci`）が
`tailscale: tailnet policy does not permit you to SSH to this node`
で拒否され、CD からこの playbook を流せなくなる（#1851 / #1853）。
最初の一手はホストコンソール（VPS のコンソール / noVNC）で
`tailscale set --ssh=false` を実行するか、Tailscale 管理画面の ACL で
`tag:ci` に SSH を許可すること。その後 SSH が通れば CD
（`2_makamujo.yml`）が毎回 `tasks/ensure_tailscale_ssh_off.yml` を適用し、
sshd の鍵認証を維持する（`ansible.builtin.command` では `command -v`
が使えず全 task が飛んでいたため、導入確認は `tailscale version`）。
CD は SSH が塞がっている間は流せないため
（#1851 / #1853 / #1861）、同じ task が
`etc/systemd/makamujo-tailscale-ssh-off.service` / `.timer` を配備して
ホスト自身が起動時と 5 分ごとに `tailscale set --ssh=false` を適用する。

## Bun

`playbooks/tasks/ensure_bun.yml` は Bun 1.5.0 以上を要求し、初期構築
（`1_bun.yml`）と CD（`2_makamujo.yml`）の両方で古いランタイムを公式
インストーラで更新します。1.4.5 未満の Bun は Playwright が同梱する
`ws` の `node:http` upgrade を処理できず、`bin/x/reserve.ts` の
`connectOverCDP` が 101 の直後に切断されます
（[oven-sh/bun#32526](https://github.com/oven-sh/bun/issues/32526)）。
また 1.5.0 未満では jsdom 31.1 以降が要求する
`undici.interceptors.decompress` が無く、単体テストが失敗します。

## デプロイ後の再起動（ad-hoc）

`2_makamujo.yml` はコードと依存の反映までで、プロセス再起動は行いません。

inventory に Vault 変数があるため、復号付きで実行します（リポジトリルートから）:

    bin/vault-session run ansible vps -i ansible/inventory/hosts.yml -b -m shell -a 'cd /opt/src/makamujo && ./bin/stop && ./bin/start'

`ansible/` ディレクトリにいる場合:

    source .venv/bin/activate
    ../bin/vault-session run ansible vps -i inventory/hosts.yml -b -m shell -a 'cd /opt/src/makamujo && ./bin/stop && ./bin/start'

VPS に SSH して直接実行してもよいです:

    cd /opt/src/makamujo && ./bin/stop && ./bin/start

コードがまだ古い場合は、先に `2_makamujo.yml` を流すか、VPS 上で `git fetch` と `git reset --hard origin/main` してから上記を実行します。
