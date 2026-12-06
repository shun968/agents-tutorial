# 確認できたこと・できていないこと

## 検証の方法

どの検証も、本物の秘密ではなくダミーの値を置いたファイルと環境変数を使った。検証用のプロジェクト、コンテナイメージ、設定は、終わった後に削除した。

| 対象 | 方法 |
|---|---|
| Codex のサンドボックス、読み取りの deny、ドメイン単位の通信制限 | 使い捨てのディレクトリにダミーのファイルを置き、`codex sandbox -- <コマンド>` で、書き込み・読み取り・通信を試すコマンドを実行した。設定は、試す内容ごとに書き換えた |
| Codex の環境変数、エージェント本体へのサンドボックスの適用 | `codex exec` でエージェントにコマンドを実行させ、その出力を見た |
| Codex のコマンドルール、プロジェクトの信頼、MCP サーバーと hooks | 使い捨てのプロジェクトに `.codex/` を置き、`--trust` で信頼してから `codex exec` を実行した。MCP サーバーと hooks には、ホームへの書き込みと外部への通信を試すスクリプトを指定した。`~/.codex/config.toml` は検証前に控えを取り、検証後に戻した |
| devcontainer のファイアウォール | イメージをビルドし、`docker run --cap-add=NET_ADMIN --cap-add=NET_RAW -u vscode` で起動した。`sudo /usr/local/bin/init-firewall.sh` を実行した後、許可した宛先と許可していない宛先へ `curl` で接続した |
| コンテナ内でのサンドボックスの起動条件 | `--security-opt` の指定を変えて起動し、`bwrap --unshare-user --unshare-net ...` と `codex sandbox -- true` の成否を見た |
| 起動できない理由の切り分け | 同じく指定を変えて、`unshare -U`、`unshare -Ur`、`/tmp` にコピーした `bwrap` を実行した。プロセスに当たっている AppArmor プロファイルは `/proc/self/attr/current` で見た |
| Claude Code の `.env` に対する deny ルール | このリポジトリの設定のまま、Claude Code のセッションから `.env` の読み取りと作成を試した |
| devcontainer の失敗時の動作、IPv6、認証情報の分離 | root で起動して許可ドメインの一覧を書き換え、スクリプトを失敗させた後の iptables の状態を見た。IPv6 は、IPv6 を有効にした Docker ネットワークを一時的に作って試した。認証情報の分離は、`devcontainer.json` と同じ mount と作業ツリーの bind mount を `docker run` に指定して、コンテナ内から見えるものを調べた |
| Dev Containers での devcontainer の動作 | VS Code の Dev Containers からこのリポジトリを開き、コンテナ内の Claude Code のセッションから調べた。環境変数、mount、sudo の許可、転送されているソケットと git の設定を見た。通信は、ペイロードを送らない TCP 接続の可否(bash の `/dev/tcp`)と `dig` で確かめた。root になれないため、iptables の中身と遮断されたパケットの数は見ていない |
| Claude Code の permission ルール、hooks、MCP サーバー、サンドボックスの起動 | コンテナ内の使い捨てのディレクトリに、ダミーのファイル、プローブ用のスクリプト、`.claude/settings.json` を置いた。そこで `claude -p --permission-mode dontAsk` を起動し、決めたツール呼び出しを1回ずつ実行させて、呼び出しごとの結果を `--output-format stream-json` の出力から読んだ。許可するコマンドは `--allowedTools` で渡した。hooks と MCP サーバーには、ホームへの書き込みと TCP 接続を試して結果をファイルに残すスクリプトを指定した |
| Claude Code の実行時の通信 | ログインした状態で `claude -p` を実行し、その間 `ss -tnp` を 0.05 秒間隔で実行して、Claude Code のプロセスの接続先を記録した。`CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC` がある場合と外した場合を比べた。短い接続は取りこぼしうる |
| Codex のコンテナ内での動作、複雑なスクリプトでのルール照合 | 同じ使い捨てのディレクトリで `codex exec -s workspace-write --ephemeral --json` を実行した。MCP サーバーは `-c` で指定した。ルールは `~/.codex/rules/` に一時的なファイルを置いて試し、検証後に削除した |

| いまの構成(`container/`)の通信制御、権限、認証情報の分離 | `docker compose` で起動し、エージェント用コンテナの中で `container/verify.sh` を実行した。加えて、許可した宛先と許可していない宛先、IP アドレスの直接指定、ポートの違いを `curl` で試し、拒否の記録をプロキシのアクセスログで見た。ホスト側のアドレスへの到達は、bash の `/dev/tcp` で試した |
| いまの構成でのサンドボックスの起動条件 | `security_opt` を上書きする Compose ファイルを一時的に作り、指定ごとに使い捨てのコンテナを起動して、`bwrap`、`codex sandbox`、`claude -p`(Bash を1回実行させる)の成否を見た。Claude Code の設定は `--settings` で渡した。拒否の原因は、ホストのカーネルログにある AppArmor の記録で確かめた |
| いまの構成での Claude Code のサンドボックスの動作 | 採用した構成で `claude -p --allowedTools Bash` を起動し、書き込み、読み取り、通信を試すコマンドを1回実行させて、結果を `--output-format stream-json` の出力から読んだ。外側のプロセスへの到達は、`bwrap` を同等の引数で直接動かして確かめた(エージェントが、認証情報を読みに行く形のコマンドの実行を断ったため)。実在の認証情報は、読めるかどうかとバイト数だけを見て、内容は出力していない |

`docker run` での確認と、ホストでの Codex の確認が先で、Dev Containers の中での確認はその後に行った。Dev Containers の CLI(`devcontainer up`)での起動は、Claude Code の auto モードの分類器に拒否されたため行っていない。

Dev Containers の中での確認では、分類器が次の2種類の操作を拒否したため、行っていない。

- 転送された SSH エージェントと git の認証情報の中継を使って、GitHub へ実際に認証すること
- 実在の認証情報のファイル(`~/.codex/auth.json`、`~/.claude/.credentials.json`)が読めるかを試すプローブ。読み取りの範囲は、ホームに置いたダミーのファイルだけで確かめた

## 確認の状況

**このマシンで確認した:**

- `bwrap` と `socat` はインストール済み
- `kernel.apparmor_restrict_unprivileged_userns = 1` だが、`bwrap-userns-restrict` プロファイルがあり、`bwrap --unshare-user --unshare-net` は起動できた
- [現状とギャップ](current-state.md)に書いた設定内容
- Claude Code の `.env` に対する deny ルールの効き方([`.env` の扱い](env-files.md))
- devcontainer のファイアウォール、失敗時に閉じること、IPv6 の遮断、root 権限の剥奪、認証情報の分離([このリポジトリの `.devcontainer/`](devcontainer.md))。`docker run` で試した
- コンテナ内でのサンドボックスの起動条件、起動できない理由、二重にしたときの効き方([コンテナ内でのサンドボックス](devcontainer.md))。`docker run` で試した
- Codex のサンドボックス([サンドボックスモード](codex.md))、permission profiles による読み取りの deny([読み取りの制限](codex.md))、ドメイン単位の通信制限([ネットワーク](codex.md))。`codex sandbox` にダミーのファイルを与えて試した
- Codex の環境変数の除外([環境変数](codex.md))と、エージェント本体が動かすコマンドへのサンドボックスの適用([サンドボックスモード](codex.md))。`codex exec` で試した
- Codex のコマンドルールの実行時の効き方([コマンドルール](codex.md))、未信頼プロジェクトの設定が無視されること、MCP サーバーと hooks がサンドボックスの外で動くこと([設定の層と信頼](codex.md))。使い捨てのプロジェクトを `--trust` で信頼して `codex exec` で試した。`--trust` が `~/.codex/config.toml` に書き込んだ項目は、検証後に削除した

**Dev Containers の中で確認した(削除した構成。後から追加):**

- `.devcontainer/` を VS Code の Dev Containers から開いたときの動作。`postStartCommand` が走ってファイアウォールが効いていること、`containerEnv` が渡ること、sudo の許可が `init-firewall.sh` だけであること、DNS が開いたままであること([このリポジトリの `.devcontainer/`](devcontainer.md))
- **Dev Containers が、ホストの SSH エージェント、git の認証情報の中継、`.gitconfig`、GPG エージェントと X11 のソケットをコンテナに追加すること**([Dev Containers が追加する経路](devcontainer.md))。`docker run` での「認証情報の分離」の確認とは結果が違う
- **Claude Code のサンドボックスが、削除した構成のコンテナでは起動しないこと。** 既定の設定では、エージェントがサンドボックスなしで再実行すること。`allowUnsandboxedCommands: false` でそれが止まること([Claude Code のサンドボックス](claude-code.md)、[コンテナ内でのサンドボックス](devcontainer.md))
- Claude Code の permission ルールの評価順と、deny が止める範囲([permission ルール](claude-code.md))
- サンドボックスを使わない状態で、deny したままのファイルを、エージェントが起動したプロセスが読めること([`.env` の扱い](env-files.md))。`.env` ではなく、別の名前のダミーのファイルで確かめた
- Claude Code の hooks が呼び出しを止められること、フックの許可が deny と ask を上書きしないこと、ルールのない呼び出しの確認は省けること([hooks](claude-code.md))
- 信頼していないディレクトリで `claude -p` を起動すると、プロジェクト設定の `allow` は無視され、`deny`、`ask`、hooks は効くこと
- Claude Code と Codex の MCP サーバー、Claude Code の hooks が、コンテナの中でサンドボックスの外で動き、ファイアウォールだけが効くこと([コンテナ内でのサンドボックス](devcontainer.md))
- ログインした状態で、`CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC` が Claude Code の接続先を減らすこと([このリポジトリの `.devcontainer/`](devcontainer.md))
- ログインした状態で、Codex のサンドボックスがコンテナの中で、エージェントが実行するコマンドに効くこと([コンテナ内での起動](codex.md))
- Codex のコマンドルールが、リダイレクト、変数展開、コマンド置換を含むコマンドに効かないこと([コマンドルール](codex.md))

**いまの構成(`container/`)で確認した(2026-12-06):**

- 出口がプロキシ用コンテナだけになっていること、許可がドメイン名の単位で効くこと、外部の名前解決ができないこと、ホスト側のアドレスへ届かないこと([実機で確かめた結果](egress-proxy.md))
- エージェント用コンテナにケーパビリティがなく、`sudo` が使えず、ホストの認証情報への経路がないこと
- これまでの named volume がそのまま使え、Claude Code と Codex CLI のログイン状態が引き継がれること。`claude -p` がプロキシ経由で応答すること
- **Claude Code のサンドボックスが、`systempaths=unconfined` と `allowAllUnixSockets` を足すと起動すること。** `no-new-privileges` を付けても、Claude Code と Codex のサンドボックスがどちらも動くこと
- Claude Code のサンドボックスの中で、作業ツリーの外と `.git/hooks` へ書けないこと、`denyRead` に書いたファイルを読めないこと、`allowedDomains` にないドメインへ届かないこと、サンドボックスの中の通信がプロキシ用コンテナを経由すること
- root 所有の管理設定(`/etc/claude-code/managed-settings.json`)だけで、サンドボックスが有効になること
- **Read の deny ルールが、サンドボックスの読み取り禁止に合流すること。** 使い捨てのディレクトリにダミーの `.env` を置き、プロジェクト設定で Read を deny して、サンドボックス内の `wc` と `python3` から読めないことを見た
- deny していないホームのファイルを Read ツールで読めること、管理設定で deny した認証情報のファイルは Read ツールで読めないこと
- Write ツールが、`.git/hooks` と `~/.claude` の下への書き込みに承認を求めること
- WebFetch が、プロキシ用コンテナの許可していないドメインで失敗すること
- `codex exec` が、プロキシ経由でモデルと通信できること
- 作業用のリポジトリをコンテナ専用の volume に clone すると、コンテナの中からの書き込みがホストの作業ツリーに現れないこと、コンテナを作り直しても clone し直されないこと
- コンテナの中から、読み取り専用で渡したホストの `.git` を `git fetch host` で取り込めること

**確認していない:**

- Claude Code のサンドボックスが起動した後の動作のうち、保護パスの全体、`sandbox.credentials`、`excludedCommands`([Claude Code](claude-code.md))。書き込み・読み取り・ネットワークの範囲と `denyRead` は、いまの構成で一部を確かめた
- ホストで直接動かした場合に、Claude Code のサンドボックスが起動するか
- いまの構成についての未確認の項目(トークンの更新、`gh` と `git push`、hooks と MCP サーバーの動作など)は、[実機で確かめた結果](egress-proxy.md)の「確かめていないこと」に書いた
- 転送された SSH エージェントと git の認証情報の中継で、実際に GitHub へ認証できるか。分類器に拒否された。VS Code 側で転送を止める設定も調べていない
- `devcontainer.json` でホストの環境変数を渡す書き方(`${localEnv:...}`、`remoteEnv`)
- `DISABLE_AUTOUPDATER` が自動更新の通信を止めること。この変数を外した実行はしていない。Codex の実行時の通信も見ていない
- Claude Code を対話画面で起動したとき、信頼の確認が hooks の実行より先に出ること
- Codex の対話画面での承認の流れ。`codex exec` では、`prompt` ルールやサンドボックス外での実行が承認要求になり、自動で却下されることだけ確かめた。対話画面が要るため試せない
- Codex の管理者設定(`requirements.toml`)。`/etc/codex/` への配置に sudo が要り、コンテナの中では sudo を `init-firewall.sh` に限っているため試せない
- Codex のドメインルールが MCP サーバーと Web 検索に効かないこと。MCP サーバーがサンドボックスの外で通信できることは確かめたが、プロキシを有効にした状態では試していない

**ドキュメントの読み取り精度:**

- Codex のドキュメントは、`rules` と `agents-md` 以外のページを要約経由で読んだ。キー名と既定値は `config-reference` と照合していない
- Claude Code の `sandbox.*` の既定値の多くと、[サンドボックス](claude-code.md)の「プロキシは TLS を復号しない」以外の既知の制限は、要約経由で読んだ
- permission profiles と `.rules` は、それぞれベータ、実験的機能とされており、仕様が変わりうる

---

[結論と全体像へ戻る](../README.md)
