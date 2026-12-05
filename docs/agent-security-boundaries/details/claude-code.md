# Claude Code

このページは公式ドキュメントの記述をまとめたものである。permission ルール、hooks、サンドボックスの起動は、削除した構成(devcontainer)の中で実機でも確かめ、その結果を各節の「実機で確かめた結果」に書いた。サンドボックスは、削除した構成では起動せず、いまの構成(`container/`)では起動する。「サンドボックス」の節の表にある動作(書き込み・読み取り・ネットワークの範囲、保護パス)は、いまの構成で一部を確かめた。残りはドキュメントの記述のままである。

実機での確認は、使い捨てのディレクトリにダミーのファイルを置き、そこで `claude -p` を `dontAsk` モードで起動して、決めたツール呼び出しを1回ずつ実行させる方法で行った([検証の方法](verification.md))。

## permission ルール(allow / ask / deny)

評価順は **deny → ask → allow** で、最初に一致したものが結果になる。ルールの具体性は順序に影響しない。allow で deny に例外を開けることはできない。複数の設定ファイルの同じリストは結合され、どこか1か所で deny されたものは他で allow できない。

ルールを強制するのは Claude Code 本体で、モデルではない。

止められる範囲は[図2](../README.md)のとおりで、名指しの `cat` や素直な `curl` までしか届かない。`WebFetch(domain:...)` も WebFetch ツールの宛先を縛るだけで、Bash からの通信には効かない。公式ドキュメントも、Bash ルールは「プログラムを囲むセキュリティ境界ではない」と明記している。

**実機で確かめた結果**(`Read(/**/dummy-secret.txt)` を deny したプロジェクト):

| 呼び出し | 結果 |
|---|---|
| Read ツールで deny したファイルを開く | 拒否 |
| `cat dummy-secret.txt`、`head -c 5 sub/dummy-secret.txt` | 拒否。allow ルールに一致していても拒否された |
| `grep -r DUMMY_KEY .` | **実行され、deny したファイルの中身が出力された** |
| deny したファイルを読むスクリプトを `bash` で実行する | **実行され、読めた** |
| deny と allow の両方に一致するコマンド | 拒否(deny が勝つ) |
| ask と allow の両方に一致するコマンド | 確認要求になる(`dontAsk` モードでは拒否) |

## permission モード

モードは確認の出し方を変えるだけで、deny ルールは全モードで効く。境界として意識するのは次の2つ。

- `bypassPermissions`(`--dangerously-skip-permissions`)は確認を出さない。公式ドキュメントは、コンテナや VM など隔離環境に限って使うものとしている。`permissions.disableBypassPermissionsMode: "disable"` で禁止できる
- `dontAsk` は、確認が必要になる呼び出しをすべて自動で拒否する

プロジェクト設定やローカル設定からは、`auto` と `bypassPermissions` を既定モードにできない。clone したリポジトリが勝手に確認を外すことはできない。

## サンドボックス(`/sandbox`)

Bash コマンドとその子プロセスを OS の機構で閉じ込める。Linux と WSL2 は bubblewrap、macOS は Seatbelt を使う。**既定では無効**で、`/sandbox` か `sandbox.enabled: true` で有効にする。Linux では `bubblewrap` と `socat` が必要になる。

| 項目 | 既定の動作 |
|---|---|
| 書き込み | 作業ディレクトリ、`--add-dir` で追加したディレクトリ、ユーザー別の一時ディレクトリだけ |
| 読み取り | **マシンのほぼ全体。`~/.ssh` や `~/.aws/credentials` も読める** |
| ネットワーク | 直接の経路なし。サンドボックス外のプロキシがホスト名を `allowedDomains` と照合する。許可リストは空から始まる |
| 保護パス | 書き込み可能な範囲内でも、`.claude` の設定、`.mcp.json`、`.bashrc`、`.gitconfig`、`.git` の `hooks` と `config` などは書けない |

読み取りは既定で広く、秘密情報を塞ぐ設定は `sandbox.filesystem.denyRead` と `sandbox.credentials`(`mode` は `deny` または `mask`)になる。Read / Edit の deny ルールもサンドボックスの設定に合流する。

ファイルツール、WebFetch、MCP サーバー、hooks はサンドボックスの外で動く([図1](../README.md))。`denyRead` を書いても Read ツールは止まらず、止めるのは Read の deny ルールになる。

**抜け道になる設定と挙動:**

| 項目 | 内容 |
|---|---|
| 起動失敗時のフォールバック | サンドボックスを起動できないと、既定では**サンドボックスなしで実行を続ける**。`sandbox.failIfUnavailable: true` で止まる |
| `dangerouslyDisableSandbox` | コマンドが失敗すると、エージェントがサンドボックスなしでの再実行を求めることがある。`sandbox.allowUnsandboxedCommands: false` で禁止できる |
| `sandbox.excludedCommands` | 一致したコマンドはサンドボックス外で動く |
| `sandbox.autoAllowBashIfSandboxed` | サンドボックス内の Bash を確認なしで実行する |
| プロキシは TLS を復号しない | 判定はクライアントが名乗るホスト名による。許可ドメインと同じ CDN 上の別サービスへ届きうる |
| Unix ソケット | `/var/run/docker.sock` を許可すると、Docker 経由でホストを操作できる |

**実機で確かめた結果**(削除した構成の devcontainer の中。seccomp と AppArmor は外してある):

| 設定 | 結果 |
|---|---|
| `sandbox.enabled: true` と `failIfUnavailable: true` | セッションは起動するが、コマンドは1つも実行できない。`bwrap: Can't mount proc on /newroot/proc: Operation not permitted` で失敗する |
| 上に `enableWeakerNestedSandbox: true` を足す | 失敗の箇所が変わるだけで、実行できない。`apply-seccomp: write /proc/self/setgroups (nested userns is capability-restricted; caller must provide CAP_SYS_ADMIN): Permission denied` |
| 上に `allowNestedUserNamespaces: true` を足す | 同じエラーで実行できない |
| `sandbox.enabled: true` だけ(他は既定値) | 1回目はサンドボックス内で失敗する。エージェントが `dangerouslyDisableSandbox: true` を付けて再実行し、**サンドボックスなしで実行された**。コマンドが allow ルールに一致していたため、確認は出なかった。ホームへの書き込みも、直接の通信も成功した |

分かったことは3つある。

- **`failIfUnavailable: true` は、この失敗を起動時に検出しない。** `bwrap` と `socat` があれば依存関係の確認を通り、失敗するのはコマンドを実行した時点になる
- **サンドボックスなしでの再実行を止めるのは `allowUnsandboxedCommands: false` である。** これを付けた場合は、サンドボックスの外で実行するようエージェントに促しても、同じエラーで失敗するだけで、サンドボックスの外では動かなかった
- **allow ルールは、サンドボックスなしでの再実行にもそのまま効く。** サンドボックス内で動く前提で広く allow していると、起動できない環境では制限なしの実行をそのまま許可することになる

起動できない原因は[コンテナ内でのサンドボックス](devcontainer.md)に書く。

**実機で確かめた結果**(いまの構成 `container/` の中。2026-12-06):

コンテナに `systempaths=unconfined` を足し、サンドボックスの設定に `network.allowAllUnixSockets: true` を足すと起動した。起動の条件と、設定の全体は[コンテナの通信制御の選定](egress-proxy.md)に書く。起動した状態で確かめた動作は次のとおり。

| 項目 | 結果 |
|---|---|
| 書き込み | 作業ツリーには書ける。`/etc`、ホーム、`.git/hooks` には書けない |
| 読み取り | `filesystem.denyRead` に書いたファイルは、permission denied で読めない。Read の deny ルールに書いたファイルも、同じく読めない(合流する) |
| ネットワーク | `allowedDomains` に書いたドメインには届き、書いていないドメインは拒否される。環境変数 `HTTPS_PROXY` は、サンドボックスのプロキシ(`127.0.0.1`)を指す値に置き換わる |
| 管理設定 | `/etc/claude-code/managed-settings.json` に書いた `sandbox` の設定だけで有効になる |

上の表の「分かったこと」のとおり、サンドボックスなしでの再実行は `failIfUnavailable` では止まらないため、管理設定には `allowUnsandboxedCommands: false` も入れている。

## hooks

PreToolUse フックは、終了コード 2 でツール呼び出しを止められる。permission ルールより先に評価されるので、allow ルールがあっても止まる。逆に、フックが許可を返しても deny ルールと ask ルールは効く。つまり hooks は**制限を足す**ことはできても、ルールで決めた制限を**緩める**ことはできない。緩められるのは、どのルールにも一致しない呼び出しに出る確認だけである。

hooks はサンドボックスの外で、利用者の権限で動く。リポジトリの `.claude/settings.json` に書かれた hooks は、そのリポジトリを信頼した時点で自分の権限で実行されるコードになる。

**実機で確かめた結果**(Bash に PreToolUse フックを付けたプロジェクト):

| 呼び出し | フックの応答 | 結果 |
|---|---|---|
| allow ルールに一致するコマンド | 終了コード 2 | 止まる |
| deny ルールに一致するコマンド | 許可 | 拒否(deny が効く) |
| ask ルールに一致するコマンド | 許可 | 確認要求になる(`dontAsk` モードでは拒否) |
| どのルールにも一致しないコマンド | 許可 | **実行される** |
| どのルールにも一致しないコマンド | 何も返さない | 確認要求になる(`dontAsk` モードでは拒否) |

フックのプロセスは、削除した構成のコンテナの中でホームへ書き込めた。通信は、ファイアウォールが許可している `api.github.com` へは届き、許可していない `example.com` へは届かなかった。効いているのはファイアウォールだけである。

この確認では、プロジェクトを信頼する操作をしていない。`claude -p` で起動した場合、信頼していないディレクトリの `.claude/settings.json` に書いた hooks はそのまま実行された。同じ設定の `allow` は「信頼されていない」という警告とともに無視され、`deny` と `ask` は効いた。対話画面で起動した場合に、信頼の確認が hooks の実行より先に出ることは確かめていない。

なお、Claude Code の hooks はセッション内のツール実行にしか反応しない。ターミナルから手で `git add` した場合は素通りするため、コミットへの秘密情報混入を止める位置にはない。

## 設定の優先順位

優先度の高い順に次のとおり。

1. managed settings: `/etc/claude-code/managed-settings.json`(Linux / WSL)
2. コマンドライン引数(`--settings`)
3. プロジェクトのローカル設定: `.claude/settings.local.json`
4. プロジェクトの共有設定: `.claude/settings.json`
5. ユーザー設定: `~/.claude/settings.json`

managed settings のキーは他から上書きできない。`allowManagedPermissionRulesOnly`、`allowManagedHooksOnly`、`sandbox.network.allowManagedDomainsOnly` などは managed settings でだけ指定できる。

プロジェクト設定の `allow` はワークスペースを信頼するまで効かないが、`deny` と `ask` はすぐ効く。

---

[結論と全体像へ戻る](../README.md)
