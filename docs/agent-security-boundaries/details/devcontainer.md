# devcontainer

## 役割

コンテナは、サンドボックスが覆わない hooks、MCP サーバー、ファイルツールまで含めて、開発環境全体を囲う([図1](../README.md)の E)。

その代わり、確認を省いて動かす(`--dangerously-skip-permissions`)前提で使われることが多く、**境界の内側にあるものは守られない**([図2](../README.md)の最下段)。bind mount した作業ツリー、コンテナ内の認証情報、許可した通信先がこれに当たる。

## このリポジトリの `.devcontainer/`

> **この構成は削除した(2026-12-05)。** VS Code の Dev Containers は不採用とし、通信の制御を、内部ネットワークとプロキシ用コンテナによる構成(`container/`)へ変更した。経緯と選定の根拠は[コンテナの通信制御の選定](egress-proxy.md)にある。この節は、削除した構成を実機で確かめた記録として残している。新しい構成を実機で確かめた結果は、[コンテナの通信制御の選定](egress-proxy.md)にある。

Claude Code と Codex CLI を入れたコンテナ。許可ドメインは `allowed-domains.txt` に書き、変更はイメージの再ビルドで反映する。イメージをビルドして `docker run` で起動し、各制御が実際に効くかを試した。下の「設けている制御と、実機で確かめた結果」で、制御ごとに「実機で確かめた結果」として書いたものが、その結果である。「確かめていない」「見ていない」とある箇所は、設定を入れただけで、効くことを試していない。

その後、VS Code の Dev Containers から開き、Claude Code と Codex にログインした状態でも確かめた。この状態では root になれず iptables の中身を見られないため、確かめたのはコンテナ内から観察できる範囲である。結果が `docker run` のときと違った点は、各制御の結果の中に「Dev Containers では」と書いた。

### 設けている制御と、実機で確かめた結果

制御ごとに見出しを立て、その下のトグル1つに、実装、設定している箇所(`.devcontainer/` 配下のファイルからの抜粋)、実機で確かめた結果をまとめた。トグルを開いた範囲が、その制御の記述の全体である。

| 制御 | 設定している箇所 |
|---|---|
| [通信の default-deny](#通信の-default-deny) | `init-firewall.sh`、`allowed-domains.txt`、`devcontainer.json` の `runArgs` と `postStartCommand` |
| [失敗時に閉じる](#失敗時に閉じる) | `init-firewall.sh` |
| [IPv6 の遮断](#ipv6-の遮断) | `init-firewall.sh` |
| [自己検証](#自己検証) | `init-firewall.sh` |
| [root 権限の剥奪](#root-権限の剥奪) | `Dockerfile` |
| [スクリプトと許可ドメインの書き換え防止](#スクリプトと許可ドメインの書き換え防止) | `Dockerfile`、`init-firewall.sh`、`devcontainer.json` の `postStartCommand` |
| [認証情報の分離](#認証情報の分離) | `devcontainer.json` の `mounts`、`Dockerfile` |
| [実行時の通信を減らす](#実行時の通信を減らす) | `devcontainer.json` の `containerEnv`、`Dockerfile` |

#### 通信の default-deny

<details>
<summary>実装、設定箇所、実機で確かめた結果</summary>

`init-firewall.sh` が iptables の OUTPUT を DROP にし、許可ドメインの解決済み IP と、GitHub が公開している IP レンジだけを ipset で通す。

`.devcontainer/init-firewall.sh`:

```bash
ipset create allowed-hosts hash:net

# GitHub は応答する IP が頻繁に変わるため、公開されている IP レンジごと許可する
curl -fsSL https://api.github.com/meta \
  | jq -r '(.web + .api + .git)[] | select(contains(":") | not) | "add allowed-hosts \(.) -exist"' \
  | ipset restore

for domain in "${ALLOWED_DOMAINS[@]}"; do
  ips="$(dig +short A "${domain}" | grep -E '^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$' || true)"
  ...
  sed 's/.*/add allowed-hosts & -exist/' <<< "${ips}" | ipset restore
done
...
iptables -A OUTPUT -m set --match-set allowed-hosts dst -j ACCEPT
set_policy iptables DROP
```

`set_policy` は INPUT、FORWARD、OUTPUT の3チェーンのポリシーをまとめて切り替える関数である。

`.devcontainer/allowed-domains.txt`:

```text
api.anthropic.com   # Claude Code のモデルAPI
claude.ai           # サブスクリプション認証(OAuth)
chatgpt.com         # Codex のモデルAPI(ChatGPT ログイン時)
auth.openai.com     # Codex のログインとトークン更新
api.openai.com      # Codex のモデルAPI(APIキー利用時)
```

`.devcontainer/devcontainer.json`(iptables を操作する権限と、起動のたびの適用):

```jsonc
"runArgs": [
  // init-firewall.sh の iptables/ipset 操作に必要
  "--cap-add=NET_ADMIN",
  "--cap-add=NET_RAW",
  ...
],
// 起動のたびにファイアウォールを適用し直す
"postStartCommand": "sudo /usr/local/bin/init-firewall.sh",
```

**実機で確かめた結果:** 適用前は届いた `example.com` が、適用後は届かない。`pypi.org` なども届かない。許可した Anthropic、OpenAI、GitHub には届く。Dev Containers では、`postStartCommand` が走って同じ状態になっていた(`example.com`、`pypi.org`、`registry.npmjs.org` へは届かず、許可した宛先へは届く)。

</details>

#### 失敗時に閉じる

<details>
<summary>実装、設定箇所、実機で確かめた結果</summary>

EXIT トラップで default-deny を立て直す。ドメインを解決できなければ起動を中断する。

`.devcontainer/init-firewall.sh`:

```bash
set -euo pipefail
...
# 途中で失敗しても ACCEPT のまま終わらないよう、終了時に必ず default-deny へ戻す
trap 'set_policy iptables DROP 2> /dev/null || true' EXIT
...
if [ "${#ALLOWED_DOMAINS[@]}" -eq 0 ]; then
  echo "${ALLOWED_DOMAINS_FILE} に許可ドメインが無いため中断する" >&2
  exit 1
fi
...
for domain in "${ALLOWED_DOMAINS[@]}"; do
  ips="$(dig +short A "${domain}" | grep -E '^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$' || true)"
  if [ -z "${ips}" ]; then
    echo "${domain} を解決できなかったため中断する" >&2
    exit 1
  fi
  ...
done
```

**実機で確かめた結果:** 解決できないドメインを一覧に足した場合と、一覧を空にした場合を試した。初回の起動でも、適用済みの状態からの再実行でも、スクリプトは失敗で終わり、全チェーンが DROP、許可ルールは 0 件になった。許可済みの `api.github.com` へも届かない。この状態ではループバックと DNS も通らないため、一覧を直して再ビルドするまでコンテナ内から通信できない。

</details>

#### IPv6 の遮断

<details>
<summary>実装、設定箇所、実機で確かめた結果</summary>

許可リストを組んでいないため全遮断する。

`.devcontainer/init-firewall.sh`:

```bash
# IPv6 は許可リストを組んでいないため全て遮断する。失敗したら起動を止める
if command -v ip6tables > /dev/null 2>&1; then
  set_policy ip6tables DROP
  ip6tables -F
  ip6tables -A INPUT -i lo -j ACCEPT
  ip6tables -A OUTPUT -o lo -j ACCEPT
fi
```

**実機で確かめた結果:** IPv6 を有効にした Docker ネットワークで試した。適用前はゲートウェイへ IPv6 で届き、適用後は届かない。Docker の既定のネットワークは IPv6 が無効で、その場合はコンテナに IPv6 の経路自体がない。

</details>

#### 自己検証

<details>
<summary>実装、設定箇所、実機で確かめた結果</summary>

起動時に、未許可の宛先へ届かず、許可済みの宛先へ届くことを試す。

`.devcontainer/init-firewall.sh`:

```bash
# 自己検証: 未許可の宛先に届かず、許可済みの宛先に届くことを確かめる
if curl -s --connect-timeout 5 https://example.com > /dev/null 2>&1; then
  echo "検証失敗: 許可していない example.com へ届いてしまう" >&2
  exit 1
fi
if ! curl -s --max-time 10 https://api.github.com/zen > /dev/null; then
  echo "検証失敗: 許可済みの api.github.com へ届かない" >&2
  exit 1
fi
```

**実機で確かめた結果:** スクリプトが正常終了した。

</details>

#### root 権限の剥奪

<details>
<summary>実装、設定箇所、実機で確かめた結果</summary>

ベースイメージの無条件 sudo を削除し、ファイアウォールの再適用だけを許可する。

`.devcontainer/Dockerfile`:

```dockerfile
# base イメージの無条件 sudo を外す。root が取れると iptables を消せるため
RUN rm -f /etc/sudoers.d/vscode /etc/sudoers.d/nopasswd \
    && echo "vscode ALL=(root) NOPASSWD: /usr/local/bin/init-firewall.sh" \
       > /etc/sudoers.d/init-firewall \
    && chmod 440 /etc/sudoers.d/init-firewall
```

**実機で確かめた結果:** 他のコマンドの sudo はパスワードを要求され、`iptables` は実行できない。Dev Containers でも、sudo で許可されているのは `init-firewall.sh` だけだった。

</details>

#### スクリプトと許可ドメインの書き換え防止

<details>
<summary>実装、設定箇所、実機で確かめた結果</summary>

`init-firewall.sh` と `allowed-domains.txt` を、イメージに root 所有としてコピーすることで、エージェントからの書き換えを制限する。ファイアウォールはこのコピーだけを使い、作業ツリー側の原本は使わない。

`.devcontainer/Dockerfile`(root 所有のコピーを作る):

```dockerfile
# ファイアウォールと許可ドメイン一覧。root 所有のこのコピーだけを使う
# (作業ツリー側を直接使うと、書き換えて境界を外せる)
COPY init-firewall.sh /usr/local/bin/init-firewall.sh
COPY allowed-domains.txt /etc/init-firewall/allowed-domains.txt
RUN chmod 755 /usr/local/bin/init-firewall.sh \
    && chmod 644 /etc/init-firewall/allowed-domains.txt \
    && chown -R root:root /usr/local/bin/init-firewall.sh /etc/init-firewall
```

`.devcontainer/init-firewall.sh`(コピー側の一覧を読む):

```bash
ALLOWED_DOMAINS_FILE=/etc/init-firewall/allowed-domains.txt
```

`.devcontainer/devcontainer.json`(コピー側のスクリプトを実行する):

```jsonc
"postStartCommand": "sudo /usr/local/bin/init-firewall.sh",
```

**実機で確かめた結果:** エージェントが動く利用者(`vscode`)では、コピーをどちらも書き換えられない。

</details>

#### 認証情報の分離

<details>
<summary>実装、設定箇所、実機で確かめた結果</summary>

ホストの `~/.claude`、`~/.codex`、`~/.config/gh` を持ち込まず、コンテナ専用の認証を named volume に置く。

`.devcontainer/devcontainer.json`:

```jsonc
// 認証情報はコンテナ専用のものを volume に保持する。ホストの ~/.claude などは持ち込まない
"mounts": [
  "source=agents-tutorial-claude,target=/home/vscode/.claude,type=volume",
  "source=agents-tutorial-codex,target=/home/vscode/.codex,type=volume",
  "source=agents-tutorial-gh,target=/home/vscode/.config/gh,type=volume"
],
```

`.devcontainer/Dockerfile`(mount 先を `vscode` 所有で用意する):

```dockerfile
# 認証情報用 named volume のマウント先
RUN mkdir -p /home/vscode/.claude /home/vscode/.codex /home/vscode/.config/gh \
    && chown -R vscode:vscode /home/vscode/.claude /home/vscode/.codex /home/vscode/.config
```

**実機で確かめた結果:** `devcontainer.json` と同じ mount を `docker run` で指定して試した。コンテナにつながるホストのファイルは作業ツリーだけで、`~/.ssh` と `~/.aws` は存在せず、Codex と `gh` の認証情報の置き場所は空だった。volume には `vscode` で書き込め、コンテナを作り直しても内容が残る。

**Dev Containers では、この分離は成り立っていなかった。** mount は設定どおりで、`~/.aws` は無く `gh` も未ログインだったが、VS Code がホストの認証情報への経路を追加していた(下の「Dev Containers が追加する経路」)。

</details>

#### 実行時の通信を減らす

<details>
<summary>実装、設定箇所、実機で確かめた結果</summary>

インストールはビルド時に済ませ、自動更新とテレメトリを止める。

`.devcontainer/devcontainer.json`(自動更新とテレメトリの停止):

```jsonc
"containerEnv": {
  // 更新とテレメトリの通信を止め、許可ドメインを増やさない
  "DISABLE_AUTOUPDATER": "1",
  "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC": "1"
}
```

`.devcontainer/Dockerfile`(ビルド時のインストール):

```dockerfile
RUN apt-get update && apt-get install -y --no-install-recommends \
        bubblewrap \
        ...
        python3-defusedxml \
        socat \
    && rm -rf /var/lib/apt/lists/*
...
# Codex CLI。バージョンを固定し、公式リリースのチェックサムで検証して入れる。
# ~/.codex は volume で隠れるため /opt に置く(root 所有なので自己更新はされない)
ARG CODEX_VERSION=0.174.0
RUN ...
...
# Claude Code
USER vscode
RUN curl -fsSL https://claude.ai/install.sh | bash
```

**実機で確かめた結果:** テレメトリについては効いていた。ログインした状態で `claude -p` を実行し、その間の Claude Code の接続先を 0.05 秒間隔で記録した。`CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC` がある実行では、接続先は `api.anthropic.com` のアドレス1つだけだった。外した実行では、別のアドレス(34.149.66.165)への接続を試み、ファイアウォールに遮断されていた。`containerEnv` の2つの変数は、Dev Containers でコンテナ内のシェルに渡っていた。`DISABLE_AUTOUPDATER` を外した場合と、Codex の通信は見ていない。

</details>

### Dev Containers が追加する経路

`devcontainer.json` には書いていないが、VS Code の Dev Containers で開くと、次のものがコンテナに入っていた。`docker run` での確認では現れない。

| 追加されたもの | 確かめた内容 |
|---|---|
| ホストの SSH エージェント | `SSH_AUTH_SOCK` が転送用のソケットを指しており、`ssh-add -l` でホストの鍵が1本見えた。秘密鍵そのものは読めないが、鍵を使った署名は依頼できる |
| git の認証情報の中継 | `/etc/gitconfig` と `~/.gitconfig` に、VS Code 経由でホストへ問い合わせる `credential.helper` が設定されていた |
| ホストの `.gitconfig` のコピー | 利用者名とメールアドレスを含む |
| GPG エージェントのソケット | `~/.gnupg/S.gpg-agent` が転送されていた。秘密鍵は登録されていなかった |
| X11 のソケット | `/tmp/.X11-unix/X0` と `DISPLAY` が渡っていた |

SSH エージェントと認証情報の中継を使って、実際に GitHub へ認証できるかは確かめていない。Claude Code の auto モードの分類器が、ホストの認証情報を使う操作として拒否した。GitHub への通信はファイアウォールが全面的に許可しているため、使える場合は、コンテナ内のプロセスがホストの利用者として push できることになる。VS Code 側でこの転送を止める設定は調べていない。

### 残っている穴

| 穴 | 内容 |
|---|---|
| Dev Containers がホストの認証情報への経路を追加する | 上の表のとおり。コンテナ専用の認証だけを使う、という設計の前提が崩れる |
| DNS が開いている | 53番は宛先を絞っていない。`<データ>.攻撃者のドメイン` を引くだけで、クエリ名が相手の権威サーバーへ届く。ファイアウォール適用後も、任意のネームサーバー(`1.1.1.1`)で名前解決できた。Dev Containers でも同じだった |
| 許可は IP 単位 | 共有 CDN 上のドメインは、同じ IP の別サービスへも届く |
| 許可 IP は起動時に固定 | ドメインの IP が変わると届かなくなる。GitHub をドメインの解決だけで許可したときは、`github.com` への接続が断続的に遮断された。そのため GitHub だけ IP レンジで許可している |
| GitHub が全面的に許可されている | コンテナ内の `gh` トークンで、任意のリポジトリや gist へ push できる。持ち出し先として使える |
| ホスト側ブリッジを許可 | ホスト側ネットワークとの通信を通している |
| seccomp と AppArmor を外している | サンドボックスを起動するため(「コンテナ内でのサンドボックス」)。コンテナ内のプロセスが使えるシステムコールが増え、カーネルの脆弱性を突いたコンテナ脱出に対する防御が1段減る |

GitHub への経路はファイアウォールでは狭められず、効くのはトークン側の権限だけになる。

## コンテナ内でのサンドボックス

コンテナとサンドボックスを重ねるには、コンテナ内で bubblewrap が起動する必要がある。`docker run` の指定を変えて、`bwrap` と `codex sandbox` の起動を試した。

| コンテナの指定 | 結果 |
|---|---|
| 既定 | 起動しない(ユーザー名前空間を作れない) |
| `seccomp=unconfined` だけ | 起動しない(mount の操作が拒否される) |
| `apparmor=unconfined` だけ | 起動しない(ユーザー名前空間を作れない) |
| `seccomp=unconfined` と `apparmor=unconfined` | **起動する** |

**起動できない理由**

bubblewrap は、起動時に「ユーザー名前空間を作る」「その中でファイルシステムを mount し直す」の2つを行う。Docker は既定で、この2つを別々の仕組みで禁止している。コンテナ内のプロセスがこの操作を使ってコンテナの外へ出るのを防ぐためである。

| 段階 | 止めている仕組み | 確かめた内容 |
|---|---|---|
| ユーザー名前空間の作成 | seccomp(Docker 既定のプロファイルが、名前空間を作るシステムコールを拒否する) | AppArmor だけ外しても `unshare -U` は失敗し、seccomp を外すと成功した |
| mount の操作 | AppArmor(`docker-default` プロファイルが mount を拒否する) | seccomp だけ外すと、名前空間は作れたが `bwrap` が mount で失敗した |

両方を外した後も、ユーザー名前空間を自由に使えるわけではない。このマシン(Ubuntu)はホスト側で `kernel.apparmor_restrict_unprivileged_userns = 1` になっており、プロファイルを持たないプログラムは名前空間の中で権限を得られない。`/usr/bin/bwrap` だけは、ホストの AppArmor プロファイル(`bwrap-userns-restrict`)が当たって動く。確かめた結果は次のとおり。

- コンテナ内の `/usr/bin/bwrap` は、ホストのプロファイル(`bwrap//&unpriv_bwrap`)の下で動いた
- 同じバイナリを `/tmp` にコピーして実行すると、失敗した
- `unshare -Ur` は失敗した

つまり、この構成が動くかどうかは**ホストの OS と設定に依存する**。別のディストリビューションや macOS の Docker Desktop では、結果が変わりうる(未検証)。

**トレードオフ**

| | サンドボックスを使う(seccomp と AppArmor を外す) | サンドボックスを使わない(既定のまま) |
|---|---|---|
| コンテナの中の秘密(`.env`、持ち込んだトークン、エージェントの認証情報) | シェルコマンドからの読み取りを、ファイル単位で禁止できる | コンテナ内のどのプロセスからも読める |
| コンテナの中の書き込み | シェルコマンドは作業ディレクトリの外へ書けない | 利用者の権限で書ける範囲すべて |
| 通信 | シェルコマンドは、サンドボックスとファイアウォールの両方を通る | ファイアウォールだけ |
| コンテナからホストへの脱出 | **防御が1段減る。** 使えるシステムコールが増え、mount などの操作を AppArmor が止めなくなる。カーネルの脆弱性を突かれたときに、止める層が少ない | Docker 既定の防御がすべて残る |

得るものは「コンテナの中」の制御で、失うものは「コンテナとホストの間」の防御の一部である。

- 得るものは、プロンプトインジェクションでコンテナ内の秘密を読まれる、という起こりやすい事態への対策になる。ただし対象はシェルコマンドだけで、MCP サーバーと hooks には効かない
- 失うものは、カーネルの脆弱性を使ったコンテナ脱出、という起こりにくいが被害の大きい事態への備えである。外すのはプロファイルだけで、コンテナに与える権限(capability)は増やしていない。root は取れず、`iptables` も操作できないことは下の表のとおり確かめた

外す範囲を狭める方法もあるが、どれも試していない。

- seccomp を全部外さず、必要なシステムコールだけ許可するプロファイルを自作する
- AppArmor を全部外さず、mount だけ許可するプロファイルを自作する
- Claude Code の `sandbox.enableWeakerNestedSandbox` を使う(隔離を弱めた形で起動する設定)

この結果を受けて、`devcontainer.json` の `runArgs` に2つの指定を、Dockerfile に `bubblewrap` と `socat` を加えた。その状態で確かめた結果は次のとおり。

| 試したこと | 結果 |
|---|---|
| ファイアウォールの適用と再適用 | 成功 |
| サンドボックス外から、未許可の `example.com` へ | 届かない(ファイアウォール) |
| Codex のサンドボックス内から、ホームへ書き込む | 失敗 |
| Codex のサンドボックス内から、ファイアウォールが許可している `api.github.com` へ | 届かない(サンドボックスが通信を閉じている) |
| permission profile で deny した `*.env` を、サンドボックス内の `head` と `grep -r` で読む | 読めない |
| bubblewrap の中で root になり、`iptables` を操作する | 失敗。ファイアウォールは外せない |
| `sudo iptables` | パスワードを要求され、実行できない |

二重にした場合、通信はサンドボックスとファイアウォールの両方を通ったものだけが届く。サンドボックスの外で動く MCP サーバーと hooks には、ファイアウォールだけが効く。これは Dev Containers の中で、Claude Code の hooks と MCP サーバー、Codex の MCP サーバーのそれぞれについて確かめた。どのプロセスも、ホームへ書き込め、ファイアウォールが許可している `api.github.com` と `api.openai.com` へ届き、許可していない `example.com` へは届かなかった。

Dev Containers から開いてログインした状態でも、Codex については同じ結果になった。`codex exec -s workspace-write` でエージェントに実行させたコマンドは、ホームと `.git` 配下へ書けず、直接の通信も名前解決もできなかった。

**Claude Code のサンドボックスは、削除した構成のコンテナでは起動しなかった**

上の表で確かめたのは、土台の `bwrap` と Codex のサンドボックスである。Claude Code のサンドボックスを実際に有効にすると、seccomp と AppArmor を外したこのコンテナでも、コマンドを1つも実行できなかった。設定ごとの結果は [Claude Code のサンドボックス](claude-code.md)に書いた。原因は2段ある。

| 段階 | 失敗の内容 | 切り分けた結果 |
|---|---|---|
| 新しい `/proc` の mount | `bwrap: Can't mount proc on /newroot/proc: Operation not permitted` | `bwrap --unshare-user --unshare-pid --proc /proc` は失敗し、`--proc` を外すと成功した。Docker は `/proc` の一部(`/proc/kcore`、`/proc/sys` など)を隠したり読み取り専用にしたりしており、その状態では PID 名前空間を分けた新しい `/proc` を mount できない。Codex のサンドボックスが起動するのは、この mount をしないためと考えられる(推測) |
| 入れ子のユーザー名前空間 | `apply-seccomp: write /proc/self/setgroups (nested userns is capability-restricted; caller must provide CAP_SYS_ADMIN): Permission denied` | `enableWeakerNestedSandbox` で1段目を避けると、ここで失敗する。`bwrap` の中のプロセスは、ホストの AppArmor プロファイル(`unpriv_bwrap`)の下で動き、名前空間の中で権限を得られない。上の「`/tmp` にコピーした `bwrap` が失敗する」のと同じ、ホスト側の制限である |

2段目はホスト側の設定によるため、コンテナの設定だけでは解消できない。新しい構成で確かめた結果は次のとおり([実機で確かめた結果](egress-proxy.md))。

- `--security-opt systempaths=unconfined` を足して `/proc` の覆いを外すと、1段目は通る
- 2段目は、1段目を通った場合にも起きる。サンドボックスの設定に `network.allowAllUnixSockets: true` を足すと、seccomp の適用をしなくなり、起動する

次の点は確かめていない。

- ホストで直接動かした場合に、Claude Code のサンドボックスが起動するか。2段目の原因はホストの AppArmor の制限なので、ホストでも同じ失敗になる可能性がある

削除した構成では、Claude Code を動かすときの境界はコンテナとファイアウォールだけで、上の「トレードオフ」の表の「サンドボックスを使う」の列が成り立つのは Codex だけだった。新しい構成では、上の2点を設定に入れ、Claude Code でもこの列が成り立つ。

---

[結論と全体像へ戻る](../README.md)
