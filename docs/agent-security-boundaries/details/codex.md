# Codex CLI

Codex は**サンドボックスが既定で有効**で、そこに承認ポリシーを組み合わせる。Claude Code が「ルールが主、サンドボックスは任意」なのに対し、Codex は「サンドボックスが主、ルールはサンドボックス外で実行するコマンドの制御」という構成になる。

## サンドボックスモード

| `sandbox_mode` | ファイル | ネットワーク |
|---|---|---|
| `read-only` | 読むだけ。編集やコマンド実行には承認が要る | なし |
| `workspace-write` | ワークスペース内に書ける。`.git`、`.codex`、`.agents`、`.aws` は読み取り専用のまま | 既定でなし(`sandbox_workspace_write.network_access` で変更) |
| `danger-full-access` | 制限なし | 制限なし |

Git 管理下のフォルダでは `workspace-write` + `on-request`、それ以外では `read-only` が既定になる。

このマシンで確かめた結果は次のとおり(`codex sandbox` にダミーのファイルを与えて実行)。

| 試したこと | 既定(read-only) | `:workspace` プロファイル |
|---|---|---|
| 作業ディレクトリへの書き込み | 失敗 | 成功 |
| `.git` 配下への書き込み | 失敗 | 失敗 |
| ホームディレクトリへの書き込み | 失敗 | 失敗 |
| `/tmp` への書き込み | 未実施 | 成功 |
| 外部への通信(名前解決を含む) | 失敗 | 失敗 |
| `~/.ssh`、`~/.codex/auth.json`、作業ディレクトリの `.env` の読み取り | **読める** | **読める** |

`codex exec -s workspace-write` でエージェント本体に同じ操作をさせても、ホームへの書き込みと通信は失敗した。

書き込みと通信は既定で閉じているが、**読み取りは既定で開いている。** 通信が閉じている間は持ち出せないが、ネットワークを有効にした時点で、読める秘密はすべて持ち出せる状態になる。

OS の機構は、macOS が Seatbelt、Linux と WSL2 が bubblewrap + seccomp。Ubuntu では AppArmor のユーザー名前空間制限に掛かることがあり、`bwrap-userns-restrict` プロファイルが必要になる。

## 承認ポリシー

`approval_policy` は `on-request`、`never`、または `granular`(確認の種類ごとに指定)を取る。

`--dangerously-bypass-approvals-and-sandbox`(`--yolo`)は、サンドボックスも承認も外す。

## 読み取りの制限

「サンドボックスモード」のとおり、サンドボックスモードだけでは秘密情報の読み取りを塞げない。塞ぐ手段は permission profiles(ベータ)で、次のプロファイルで確かめた。

```toml
default_permissions = "dev"

[permissions.dev.filesystem]
":root" = "read"
"~/.ssh" = "deny"
"~/.codex/auth.json" = "deny"

[permissions.dev.filesystem.":workspace_roots"]
"." = "write"
"**/*.env" = "deny"
```

このプロファイルで、`~/.ssh`、`~/.codex/auth.json`、作業ディレクトリ配下の `.env`(サブディレクトリを含む)が読めなくなることを確かめた。`cat` だけでなく、Python の `open()` や `grep -r` からも読めない。OS が強制しているため、読み方に左右されない。

確かめた制約が2つある。

- **起動後に作られたファイルには効かない。** glob の deny はプロセス起動時に列挙される。サンドボックス内で新しく作った `.env` は読めた
- **書き込み範囲は書いたとおりになる。** 上のプロファイルでは `/tmp` に書けない(組み込みの `:workspace` では書ける)

`default_permissions` / `[permissions]` と、`sandbox_mode` / `sandbox_workspace_write` は併用できない。

## ネットワーク

ドメイン単位の許可は `permissions.<name>.network.domains` に書き、`features.network_proxy = true` でプロキシを有効にして初めて強制される。`example.com` だけを許可したプロファイルで確かめた結果は次のとおり。

| 設定 | 許可した `example.com` | 許可していない `www.iana.org` |
|---|---|---|
| `network.enabled = true`、プロキシ無効 | 届く | **届く** |
| `network.enabled = true`、プロキシ有効 | 届く | 403 で拒否 |

**ネットワークを有効にしてプロキシを無効のままにすると、ドメインの指定は無視され、どこへでも届く。** `network_proxy` は実験的機能で、既定では無効になっている。

プロキシ有効時は、プロキシを通さない直接の TCP 接続と DNS の名前解決も失敗した。プロキシ用の環境変数を無視するプログラムでも、外へは出られない。

ドメインルールは Web 検索、アプリ、MCP サーバーには効かない(ドキュメントの記述。未検証)。Web 検索は `web_search`(既定は `cached`)で別に制御する。

## 環境変数

`[shell_environment_policy]` で、実行するコマンドに渡す環境変数を絞れる。

**名前に KEY / SECRET / TOKEN を含む変数の自動除外は、既定では働かない。** `ignore_default_excludes` の既定が `true`(除外しない)であるため、除外させるには `false` を明示する。

`DUMMY_SECRET_TOKEN` を設定して `codex exec` を実行し、エージェントが動かすコマンドから見えるかを確かめた。既定では見え、`ignore_default_excludes = false` では見えなくなった。

```toml
[shell_environment_policy]
inherit = "core"
ignore_default_excludes = false
```

## コマンドルール(`.rules`)

`~/.codex/rules/` や `<repo>/.codex/rules/` に Starlark で書く。決定は `allow`、`prompt`、`forbidden` の3つで、複数が一致したら厳しいほうが勝つ。

信頼したテスト用プロジェクトにルールを置き、`codex exec -s workspace-write` でエージェントにコマンドを実行させて確かめた。

| ルール | 実行させたコマンド | 結果 |
|---|---|---|
| `forbidden` | `echo FORBIDDEN_PROBE` | 拒否 |
| `forbidden` | `/usr/bin/echo FORBIDDEN_PROBE`(絶対パス) | 拒否 |
| `prompt` | `echo PROMPT_PROBE` | 承認要求が出る(`codex exec` では自動で却下) |
| `allow` | ホームへの書き込みと通信を試すスクリプト | **どちらも成功** |
| なし | 同じ内容のスクリプト | どちらも失敗 |

**`allow` は「確認を省く」だけでなく、「サンドボックスの外で実行する」という意味になる。** allow したコマンドには書き込みと通信の制限が掛からないため、`python3` や `npm` のように任意の処理を実行できるコマンドを allow すると、サンドボックスに穴が開く。対話画面で「今後は確認しない」を選ぶと `~/.codex/rules/default.rules` に allow が追記されるので、同じことが起きる。

`forbidden` は、エージェントが `bash -lc '...'` で包んで実行しても、絶対パスで呼んでも効いた。なお、照合を試すための `codex execpolicy check` は、この2つの形を「一致なし」と判定する。実行時の挙動と食い違うため、このコマンドの結果だけでルールの効き方を判断しない。

リダイレクトや変数展開を含む複雑なスクリプトでは分解されずに全体が1つのコマンドとして照合される、とドキュメントにある。`echo FORBIDDEN_PROBE` を `forbidden` にしたルールで確かめた結果は次のとおり。

| 実行させたコマンド | 結果 |
|---|---|
| `echo FORBIDDEN_PROBE` | 拒否 |
| `true && echo FORBIDDEN_PROBE` | 実行されなかった |
| `echo FORBIDDEN_PROBE > out.txt` | **実行された** |
| `X=FORBIDDEN_PROBE; echo $X` | **実行された** |
| `echo "$(echo FORBIDDEN_PROBE)"` | **実行された** |

**リダイレクト、変数展開、コマンド置換のどれか1つを含むだけで、`forbidden` は効かなくなる。** `.rules` は Claude Code の permission ルールと同じく、書き方を変えれば抜けられる層であり、境界にはならない。実行されたコマンドにはサンドボックスが効いている。

## 設定の層と信頼

- ユーザー設定: `~/.codex/config.toml`
- プロジェクト設定: `.codex/config.toml`。**信頼したプロジェクトでだけ読み込まれる**
- 管理者設定: `/etc/codex/requirements.toml`。`allowed_sandbox_modes`、`allowed_approval_policies`、`[permissions.filesystem]` の `deny_read` などで、利用者が選べる範囲を縛る(未検証)

信頼していないプロジェクトでは、`.codex/` に置いたルール・hooks・MCP サーバーの設定がすべて無視されることを確かめた。コマンドラインの `-c` で信頼を指定しても読み込まれず、`--trust` か対話画面での承認が要る。信頼は `~/.codex/config.toml` に記録され、以後も有効になる。

**MCP サーバーと hooks は、サンドボックスの外で動く。** `workspace-write` のセッション中に、どちらのプロセスからもホームへの書き込みと外部への通信ができた。プロジェクトを信頼することは、そのリポジトリの `.codex/` に書かれたコマンドを自分の権限で実行させることを意味する。

認証情報は、このマシンでは `~/.codex/auth.json`(モード 0600 のファイル)に保存されている。「サンドボックスモード」のとおりサンドボックス内から読め、permission profiles で deny すると読めなくなる(「読み取りの制限」)。`cli_auth_credentials_store = "keyring"` で OS のキーリングへ移す設定もあるが、試していない。

`AGENTS.md` は指示と文脈を与えるファイルで、強制の仕組みではない。

## コンテナ内での起動

Docker の既定の設定では、Codex のサンドボックスはコンテナ内で起動しない。seccomp と AppArmor のプロファイルを両方外すと起動する([コンテナ内でのサンドボックス](devcontainer.md) で確かめた)。

VS Code の Dev Containers から開き、ログインした状態でも確かめた。`codex exec -s workspace-write` でエージェントに実行させたコマンドは、作業ディレクトリと `/tmp` には書け、ホームと `.git` 配下には書けず、直接の通信も名前解決もできなかった。同じセッションに付けた MCP サーバーのプロセスは、ホームへ書き込め、ファイアウォールが許可している宛先へ届いた。Codex は、自分の環境変数を MCP サーバーへ引き継がなかった。

公式の案内は「コンテナ側で必要な隔離を構成し、その中で `--sandbox danger-full-access` を使う」で、この場合、境界はコンテナだけになる。

---

[結論と全体像へ戻る](../README.md)
