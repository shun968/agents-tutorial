# このリポジトリと手元環境の現状とギャップ

## 設定の内容

**プロジェクト設定(`.claude/settings.json`):**

| 設定 | 実際の効果 |
|---|---|
| `ask`: `git push`、`.gitignore`、`.github/workflows`、設定ファイルの編集、WebFetch、WebSearch | 該当するツール呼び出しの前に確認が出る。`gh repo create --push` など、`git push` で始まらない push は対象外 |
| `deny`: `Bash(curl:*)`、`Bash(wget:*)` | 素直な `curl` と `wget` だけ止まる。通信の遮断にはならない([permission ルール](claude-code.md)) |
| `deny`: `.env`、`.env.*`、`.credentials*`、`secrets/` の Read / Edit | ファイルツールと、名指しの `cat` などは止まる。対象はプロジェクト内だけ。スクリプト経由の読み取りは止まらない |

**ユーザー設定(`~/.claude/settings.json`):**

- `~/.ssh`、`~/.aws`、`gh` のトークン、Claude の認証情報への Read / Edit を deny している
- `sandbox.credentials` に同じパスを `deny` で登録している。ただし **`sandbox.enabled` が未設定で、サンドボックスは無効**。この登録は現状では働いていない

**その他:**

- managed settings(`/etc/claude-code/`)は存在しない

**Codex(`~/.codex/config.toml`):**

- このリポジトリを `trust_level = "trusted"` で登録している。それ以外は既定値のまま
- permission profiles、`shell_environment_policy`、`.rules`、管理者設定(`/etc/codex/`)はいずれも未設定
- 認証情報は `~/.codex/auth.json` にファイルで保存されている

**コンテナの中(`container/` を `docker compose` で起動した状態):**

上の「ユーザー設定」と「Codex」はホストの内容である。`~/.claude` と `~/.codex` はコンテナ専用の volume なので、コンテナの中の設定は別になる。

- managed settings(`/etc/claude-code/managed-settings.json`)がイメージに入っており、Claude Code のサンドボックスが有効になる。サンドボックスなしでの再実行を禁止し、`~/.claude/.credentials.json` と `~/.codex/auth.json` の読み取りを Bash とファイルツールの両方で禁止し、サンドボックス内の通信先を `github.com` と `api.github.com` に限っている([設定している箇所](egress-proxy.md))
- `container/`、`.git/hooks`、`.git/config` は、読み取り専用で mount している
- `~/.claude/settings.json` は表示と使用モデルの設定だけで、deny ルールはない。permission ルールとして効いているのはプロジェクト設定だけになる
- `~/.codex/config.toml` は、このリポジトリを `trust_level = "trusted"` で登録しているだけで、ほかは既定値
- Claude Code と Codex の認証情報は、どちらも volume の中にファイルで保存されている
- `gh` は未ログイン。git の HTTPS 通信の認証には、コンテナ内の `gh` が持つトークンだけを使う設定を、イメージのシステム設定(`/etc/gitconfig`)に入れている。ホストの SSH エージェントと git の認証情報への経路はない

## ギャップ

「範囲」は、ギャップが当てはまる場所を示す。「コンテナ」は、いまの構成(`container/`)の中で動かす場合である。「確認」が「未確認」のものは、構成から読み取れるだけで、実機では試していない。

| # | 範囲 | ギャップ | 影響 | 確認 |
|---|---|---|---|---|
| 1 | ホスト | Claude Code のサンドボックスが無効 | ホストで動かす場合、Bash から、利用者の権限で読めるものはすべて読め、どこへでも通信できる。deny ルールは文字列照合の範囲でしか効かない。コンテナで設けた境界は、ホストで動かすセッションには何も効かない | 確認済み |
| 2 | 両方 | `curl` / `wget` の deny を通信制御と見なせない | `python3` などからの通信は素通りする。コンテナでは、通信先を絞るのはサンドボックスとプロキシ用コンテナである | 確認済み |
| 3 | ホスト | `sandbox.credentials` が働いていない | 設定した意図と実際の動作がずれている | 確認済み |
| 4 | 両方 | コミット時の秘密情報チェックがない | リポジトリは Public。手動の `git add` を含め、混入を止める仕組みがない | 確認済み |
| 5 | コンテナ | Claude Code が読み取りを禁止しているのは、認証情報の2ファイルと、プロジェクト設定で deny したファイルだけ | サンドボックスは起動する(解消済み)。`~/.claude/.credentials.json` と `~/.codex/auth.json` は、Bash からも Read ツールからも読めない(8)。残るのは `gh` のトークンで、`gh` を使えるようにするため読み取りを禁止していない。Read の deny はサンドボックスに合流するため(13)、Read ツールだけを止めることはできない | 確認済み |
| 6 | 両方 | Codex が既定値のまま | 書き込みと通信は閉じているが、`.env`、`~/.ssh`、`~/.codex/auth.json` をサンドボックス内から読める。ネットワークを有効にすると持ち出せる。Claude Code には管理設定を入れたが、Codex には相当するもの(`requirements.toml`、読み取りの deny)がない | 確認済み(ホスト) |
| 7 | コンテナ | `github.com` への通信を、プロキシではリポジトリの単位で絞れない | プロキシが判定できるのはホスト名までである。push 先は、トークンの権限で絞る。コンテナに登録するのは、このリポジトリだけに権限を絞った fine-grained personal access token とし、git の認証にはそのトークンだけを使う設定をイメージに入れた。これで、コンテナの中のトークンでは、ほかのリポジトリや gist へ push できない。止まらないものが2つ残る。1つは、**このリポジトリ自体が Public であること**で、読んだ秘密をここへ push されると公開される。もう1つは、**エージェントが別のトークンを持ち込んだ場合**で、読み込んだ文書に埋め込まれたトークンを使われると、`github.com` 上の別のリポジトリへ push できる。後者を止めるには、プロキシで TLS を復号して URL のパスまで判定する必要がある | 一部確認済み(git が gh のトークンだけを使うこと。トークンを登録しての push は試していない) |
| 8 | コンテナ | ユーザー設定に deny ルールがない | **解消済み。** deny していないホームのファイルは、Read ツールで読めた(ダミーのファイルで確認)。このため、管理設定の `permissions.deny` に、認証情報の2ファイルの Read と Edit を足した。足した後、Read ツールで `~/.codex/auth.json` を読もうとすると拒否される | 確認済み |
| 9 | コンテナ | 境界を決めるファイルの原本が、エージェントから書ける場所にあった | **解消済み。** `container/` を読み取り専用で重ねて mount し、コンテナの中からは `allowed-domains.txt`、`managed-settings.json`、`compose.yaml`、`verify.sh` を書き換えられなくした。変更はホスト側で行う | 確認済み |
| 10 | コンテナ | サンドボックスの外で動くものが、ホストと共有する作業ツリーへ書ける | **解消済み(ホスト側で動く経路)。** `.git/hooks` と `.git/config` を読み取り専用で mount し、コンテナの中のどのプロセスからも書き換えられなくした。Write ツールは、`.git/hooks` と `~/.claude` の下への書き込みを「機微なファイル」として扱い、承認なしでは書かなかった。代わりに、remote や user の設定はホスト側で行い、変えたらコンテナを作り直す。コミットに使う `user.name` と `user.email` は、ホスト側でリポジトリの設定に入れた。作業ツリーのそれ以外のファイル(ソースやスクリプト)は、これまでどおり書ける | 確認済み |
| 11 | コンテナ | Docker 既定の防御を3つ外している | seccomp、AppArmor、`/proc` の覆いを外している。`no-new-privileges` で root を取る道は塞いだが、カーネルの脆弱性を突かれたときに止める層は少ない。Claude Code のサンドボックスは、Unix ソケットの作成も止めていない([実機で確かめた結果](egress-proxy.md)) | 確認済み |
| 12 | コンテナ | サンドボックスが起動するかどうかが、ホストの AppArmor に依存している | `bwrap` が動くことも、`allowAllUnixSockets` が要ることも、Ubuntu のホスト側のプロファイルによる。別の OS やホストの設定では、結果が変わりうる | 確認済み(このホストだけ) |
| 13 | コンテナ | Read の deny がサンドボックスに合流するか分からなかった | **解消済み(合流する)。** プロジェクト設定で Read を deny した `.env` と、ホームのダミーのファイルは、サンドボックス内の `wc` と `python3` のどちらからも permission denied で読めなかった。deny していないファイルは読めた([`.env` の扱い](env-files.md)) | 確認済み |
| 14 | コンテナ | `container/verify.sh` が、Claude Code のサンドボックスの動作を確かめていない | **一部を解消。** 管理設定でサンドボックスが有効になっていること、管理設定を書き換えられないことを、`verify.sh` の項目に足した。サンドボックスが実際に起動してコマンドを制限することは、モデルの呼び出しが要るため、項目に入れていない。`failIfUnavailable` も、起動時には失敗を検出しない([Claude Code のサンドボックス](claude-code.md)) | 確認済み |
| 15 | コンテナ | 開発に必要な通信先を、必要になるたびに足す運用になる | 許可していない宛先は拒否される(`pypi.org`、`registry.npmjs.org`、`archive.ubuntu.com` などで確認)。方針は「無制限には許可せず、必要なものを `allowed-domains.txt` に足す」である。足したドメインは持ち出し先にもなる。いまのイメージには `pip` も `npm` も入れておらず、パッケージの取得先は足していない。サンドボックス内の Bash から使う場合は、管理設定の `allowedDomains` にも足す必要がある | 確認済み |
| 16 | コンテナ | プロジェクト設定の許可と、プロキシの許可が食い違っていた | **解消済み。** `.claude/settings.local.json` が WebFetch を許可しているドメインを、`allowed-domains.txt` に足して揃えた。足した後、各ドメインへプロキシ経由で届く。`settings.local.json` は git で追跡していないため、許可を足したら `allowed-domains.txt` も手で揃える必要がある | 確認済み |
| 17 | コンテナ | コンテナの中から push するには、トークンの登録が要る | **手順を用意した。** リポジトリを絞ったトークンを `gh auth login --with-token` で登録すると、`git push` がそのトークンを使う。upstream の設定はコンテナの中から書けないため、ホスト側で `push.default` を `current` にしてある。トークンは volume の中にファイルで保存され、コンテナの中のプロセスから読める(5)。SSH はプロキシを通らない | 一部確認済み(未登録の状態で、git が gh に認証を問い合わせること) |
| 18 | コンテナ | Claude Code のトークンの更新を確かめていない | いま問題は起きていない。`platform.claude.com` は、バイナリに入っている接続先から判断して許可したもので、実際の更新が通ることは見ていない。更新にほかの接続先が要る場合、あるとき突然ログインが切れた状態になり、原因がプロキシの拒否だと気づきにくい。その場合は、プロキシのログで拒否された宛先を見て足す。Codex は、`codex exec` がプロキシ経由で応答することを確かめた。`ab.chatgpt.com` と `*.oaiusercontent.com` への接続は拒否されたが、応答は得られた | 未確認(トークンの更新) |
| 19 | コンテナ | Claude Code が、許可していない `mcp-proxy.anthropic.com` へ接続を繰り返す | claude.ai のコネクタ(MCP)用の接続先とみられる。プロキシ用コンテナが拒否しており、コンテナの中ではコネクタを使えない。拒否の記録がプロキシのログに多数残る(今回の確認の間に100回以上)。接続を止める設定は調べていない | 確認済み(拒否されること) |

---

[結論と全体像へ戻る](../README.md)
