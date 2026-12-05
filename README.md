# agents-tutorial

## 概要

TBD

## Quick Start

開発は、Claude Code と Codex CLI を入れたコンテナの中で行う。コンテナからの通信は、許可したドメインにだけ届く。しくみと根拠は[コーディングエージェントの制御境界](docs/agent-security-boundaries/README.md)にある。

### 前提

- Linux のホスト(Ubuntu 26.04 で確認)
- Docker Engine 26.0 以降と Docker Compose(29.1.3 と 5.5.0 で確認)
- VS Code の Dev Containers からは開かない

### 初回のセットアップ

ホストで実行する。

```bash
git clone https://github.com/shun968/agents-tutorial.git
cd agents-tutorial

# コンテナの中からは git の設定を変えられないため、先に設定しておく
git config --local user.name "<名前>"
git config --local user.email "<メールアドレス>"
git config --local push.default current

# ビルドして起動し、境界が効いていることを確かめる(すべて PASS になる)
docker compose -f container/compose.yaml up -d --build
docker compose -f container/compose.yaml exec agent bash container/verify.sh
```

コンテナに入り、使うツールにログインする。認証情報はコンテナ専用の volume に残る。

```bash
docker compose -f container/compose.yaml exec agent bash

claude                     # 初回の起動時にログインする。表示された URL をホストのブラウザで開く
codex login --device-auth  # 表示された URL とコードを、ホストのブラウザで入力する
```

コンテナから push する場合は、**このリポジトリだけに権限を絞ったトークン**を作って登録する。

1. GitHub の Settings → Developer settings → Fine-grained personal access tokens でトークンを作る
   - Repository access: Only select repositories で、このリポジトリだけを選ぶ
   - Permissions: Contents を Read and write にする。コンテナから PR を作る場合は、Pull requests も Read and write にする
   - 有効期限は短くする
2. コンテナの中で登録する(トークンを貼り付けて Enter、Ctrl-D)

   ```bash
   gh auth login --with-token
   ```

### 日々の開発

```bash
# ホスト: 起動する
docker compose -f container/compose.yaml up -d

# ホスト: コンテナに入る
docker compose -f container/compose.yaml exec agent bash

# コンテナ: エージェントを起動する
claude   # または codex

# コンテナ: push する(新しいブランチでもそのまま push できる)
git push

# ホスト: 止める(ログイン状態は残る)
docker compose -f container/compose.yaml down
```

編集は、ホストのエディタでも行える。作業ツリーはホストとコンテナで共有している。

### コンテナの中でできないこと

意図して止めている。必要な場合は、ホスト側で行う。

| できないこと | 代わりの方法 |
|---|---|
| 許可していないドメインへの通信(パッケージの取得を含む) | 下の「通信先を追加する」 |
| `container/` の下のファイルの書き換え | ホストで編集し、再ビルドする |
| git のフックの追加、`git config` での設定の変更 | ホストで設定し、`up -d` でコンテナを作り直す |
| `sudo` | 必要なパッケージを `container/agent/Dockerfile` に足し、再ビルドする |
| このリポジトリ以外への push | 止めたままにする |

### 通信先を追加する

無制限には許可せず、必要になったドメインだけを足す。

1. ホストで [`container/proxy/allowed-domains.txt`](container/proxy/allowed-domains.txt) にドメインを足す(サブドメインは含まれない)
2. Claude Code の Bash から使う宛先は、[`container/agent/managed-settings.json`](container/agent/managed-settings.json) の `sandbox.network.allowedDomains` にも足す
3. 再ビルドする

   ```bash
   docker compose -f container/compose.yaml up -d --build
   ```

### うまくいかないとき

通信の失敗や、突然のログイン切れは、プロキシが拒否した宛先を見る。

```bash
docker compose -f container/compose.yaml exec proxy \
  sh -c 'grep DENIED /var/log/squid/access.log | tail -20'
```

それ以外は `container/verify.sh` を実行し、`FAIL` になった項目を見る。残っている制約は[現状とギャップ](docs/agent-security-boundaries/details/current-state.md)にまとめてある。
