# コンテナの通信制御の選定

2026-12-05 に決定し、構成ファイルの追加と、これまでの構成の削除を済ませた。2026-12-06 に新しい構成を起動して確かめ、その結果を受けて設定を3点変更した(「実機で確かめた結果」を参照)。

## 背景と課題

このリポジトリは、Claude Code と Codex CLI をコンテナの中で動かし、コンテナ内の `init-firewall.sh` が iptables で通信を default-deny にする構成を使ってきた。実機で確かめた結果は [devcontainer](devcontainer.md) にある。この構成には、次の2種類の課題が残っている。

**課題1: VS Code の Dev Containers で開くと、ホストの認証情報への経路が追加される**

`devcontainer.json` に書いていなくても、VS Code が SSH エージェントのソケット、git の認証情報の中継、`.gitconfig` のコピーなどをコンテナへ追加する。「コンテナ専用の認証だけを使う」という設計の前提が、開いた時点で崩れる。

- VS Code 側に、これを一括で止める設定は提供されていない([microsoft/vscode-remote-release #9466](https://github.com/microsoft/vscode-remote-release/issues/9466)。2024年2月から open)
- 環境変数を消す、設定を切る、ソケットを削除する、といったコンテナ側の対策を重ねた公開事例は、いずれも「作成から削除までの間に使われうる」競合状態が残ると認めている([Daniel Demmel の記事](https://www.danieldemmel.me/blog/coding-agents-in-secured-vscode-dev-containers)、[StefanMaron/claudeCodeAlDevContainer](https://github.com/StefanMaron/claudeCodeAlDevContainer))
- [trailofbits/claude-code-devcontainer](https://github.com/trailofbits/claude-code-devcontainer) は、VS Code から開く経路を信頼できないコードには非推奨とし、CLI からの起動を勧めている

**課題2: コンテナ内の iptables による制御に、開いている経路が残る**

| 残っている穴 | 原因 |
|---|---|
| DNS(53番)が宛先無制限で開いている | 名前解決をコンテナ自身が行うため、閉じられない。クエリ名にデータを載せて持ち出せる |
| 許可が IP 単位 | iptables はドメイン名を判定できない。共有 CDN 上の別サービスへも届く |
| 許可 IP が起動時に固定される | ドメインの IP が変わると届かなくなる。GitHub はこのために IP レンジごと許可している |
| GitHub が全面的に許可されている | 上の結果として、任意のリポジトリや gist へ push できる |
| コンテナに `NET_ADMIN` と `NET_RAW` を与えている | iptables をコンテナ内で操作するために必要 |

**図1: これまでの構成と、残っている経路**

```mermaid
flowchart LR
  subgraph host["ホスト"]
    vscode["VS Code<br/>(Dev Containers)"]
    creds[("ホストの認証情報<br/>SSH エージェント・git の認証情報")]
    subgraph c["エージェント用コンテナ(NET_ADMIN あり)"]
      agent["エージェントと<br/>hooks・MCP サーバー"]
      fw{"iptables<br/>(コンテナ内)"}
    end
  end
  dns(("外部の DNS"))
  allowed(("許可した IP<br/>GitHub は IP レンジ全体"))
  other(("それ以外"))

  vscode -.->|"課題1: ソケットと中継を追加"| agent
  agent -.->|"課題1: 署名と認証を依頼できる"| creds
  agent --> fw
  fw -->|"課題2: 53番は宛先無制限"| dns
  fw -->|"課題2: IP 単位で許可"| allowed
  fw -.-x|"遮断"| other
```

**検討した選択肢**

求めることは2つある。サンドボックスの外で動く hooks と MCP サーバーまで含めて通信を強制的に絞れること、ホストの認証情報から分離できることである。

| | 選択肢 | hooks・MCP まで強制できるか | ホストの認証情報との分離 | 課題2の穴 | 手間 |
|---|---|---|---|---|---|
| A | いまのコンテナを、VS Code を使わずに起動する | できる | 成り立つ(`docker run` で確認済み) | すべて残る | 小 |
| **B** | **コンテナを外部へ出られないネットワークに置き、プロキシ用コンテナだけを出口にする** | **できる** | **成り立つ** | **DNS、IP 単位、IP 固定、`NET_ADMIN` が解消する** | **中** |
| C | ホストで専用の OS ユーザーとして動かし、そのユーザーの通信をプロキシだけに絞る | できる | ファイル権限で分離。カーネル、プロセス一覧、`/tmp` は共有 | プロキシで解消 | 中 |
| D | VM の中で動かす | できる | 最も強い | 出口の制御は別に必要 | 大 |
| E | ホストで動かし、`HTTPS_PROXY` を設定するだけ | **できない**(従うかはプロセス次第) | なし | — | 小 |

**図2: 選択肢を絞った順序**

```mermaid
flowchart TB
  start["求めること<br/>1. hooks・MCP まで通信を強制的に絞る<br/>2. ホストの認証情報から分離する"]
  qe{"プロキシ以外の経路を<br/>OS かネットワークが塞ぐか"}
  qc{"ホストとカーネル・/tmp・<br/>プロセス一覧を共有しないか"}
  qd{"いまの Dockerfile と<br/>手順を流用できるか"}
  qa{"DNS と IP 単位の穴を<br/>塞げるか"}
  e["E を除外<br/>強制力がない"]
  cc["C を除外<br/>ホストと共有するものが多い"]
  d["D を除外<br/>構築と運用の手間が大きい"]
  a["A を除外<br/>課題2がすべて残る"]
  b["B を採用"]

  start --> qe
  qe -->|"いいえ"| e
  qe -->|"はい"| qc
  qc -->|"いいえ"| cc
  qc -->|"はい"| qd
  qd -->|"いいえ"| d
  qd -->|"はい"| qa
  qa -->|"いいえ"| a
  qa -->|"はい"| b
```

A は B の前提(VS Code から開かない)を満たすだけの構成で、B は A に出口の作り直しを加えたものに当たる。D は分離が最も強いが、現時点では構築の手間に見合う必要が生じていない。

## 決定した構成

エージェント用コンテナの通信制御を、コンテナ内の iptables から、**外部へ出られない内部ネットワークと、唯一の出口になるプロキシ用コンテナ**の組み合わせへ変更する。

- エージェント用コンテナを、Docker の `internal` ネットワークだけにつなぐ。コンテナには外への経路を持たせない
- プロキシ用コンテナ(Squid)を、内部ネットワークと外へ出られるネットワークの両方につなぐ。許可ドメイン宛ての通信だけを中継する
- 許可はドメイン名で判定する。TLS は復号しない
- エージェント用コンテナには `NET_ADMIN` と `NET_RAW` を与えない
- VS Code の Dev Containers は採用しない。エージェントを動かすときは、`docker compose` で起動して `exec` で入る
- 構成は `container/` に置く。エージェント用のイメージは、これまでの Dockerfile からファイアウォール関連の記述を除いたものを使う(`container/agent/Dockerfile`)
- これまでの構成(`.devcontainer/` の `devcontainer.json`、`init-firewall.sh`、`allowed-domains.txt`)は削除する

**図3: 決定した構成**

```mermaid
flowchart LR
  subgraph host["ホスト"]
    creds[("ホストの認証情報")]
    subgraph internal["内部ネットワーク(internal。外への経路なし)"]
      subgraph c["エージェント用コンテナ(NET_ADMIN なし)"]
        agent["エージェントと<br/>hooks・MCP サーバー"]
      end
    end
    subgraph p["プロキシ用コンテナ(Squid)"]
      acl{"ドメイン名で判定"}
    end
  end
  allowed(("許可したドメイン"))
  other(("それ以外"))
  dns(("外部の DNS"))

  agent -->|"HTTPS_PROXY"| acl
  acl -->|"中継"| allowed
  acl -.-x|"拒否"| other
  agent -.-x|"プロキシを通さない通信は経路がない"| other
  agent -.-x|"外部の名前は解決できない"| dns
  creds ~~~ internal
```

ホストの認証情報とコンテナの間には、VS Code を介さないため経路を作らない。

**設定している箇所**

`container/compose.yaml`(ネットワークの分離):

```yaml
services:
  agent:
    networks:
      - agent-net
    environment:
      HTTP_PROXY: http://proxy:3128
      HTTPS_PROXY: http://proxy:3128
  proxy:
    networks:
      - agent-net
      - egress

networks:
  agent-net:
    # 外部への経路を持たないネットワーク
    internal: true
  egress: {}
```

`container/proxy/squid.conf`(許可ドメイン以外を拒否):

```text
acl allowed_domains dstdomain "/etc/squid/allowed-domains.txt"
...
http_access deny !Safe_ports
http_access deny CONNECT !SSL_ports
http_access deny !allowed_domains
http_access allow all
```

`container/proxy/allowed-domains.txt`(コメント行を除く):

```text
api.anthropic.com
claude.ai
platform.claude.com
chatgpt.com
auth.openai.com
api.openai.com
github.com
api.github.com
code.claude.com
developers.openai.com
learn.chatgpt.com
docs.aws.amazon.com
aws.amazon.com
www.danieldemmel.me
frameworks.securityalliance.org
```

後ろの7つは、調査で参照するドキュメントのドメインで、`.claude/settings.local.json` が WebFetch を許可しているものと揃えている。方針は「無制限には許可せず、必要なものを足す」である。

`container/compose.yaml`(サンドボックスを起動するための指定):

```yaml
services:
  agent:
    security_opt:
      - seccomp=unconfined
      - apparmor=unconfined
      - systempaths=unconfined
      - no-new-privileges:true
```

`container/agent/managed-settings.json`(Claude Code のサンドボックス。イメージの `/etc/claude-code/` に root 所有で置く):

```json
{
  "permissions": {
    "deny": [
      "Read(~/.claude/.credentials.json)", "Edit(~/.claude/.credentials.json)",
      "Read(~/.codex/auth.json)", "Edit(~/.codex/auth.json)"
    ]
  },
  "sandbox": {
    "enabled": true,
    "failIfUnavailable": true,
    "allowUnsandboxedCommands": false,
    "filesystem": {
      "denyRead": ["~/.claude/.credentials.json", "~/.codex/auth.json"]
    },
    "network": {
      "allowAllUnixSockets": true,
      "allowedDomains": ["github.com", "api.github.com"]
    }
  }
}
```

`allowUnsandboxedCommands: false` は、エージェントがサンドボックスなしで再実行するのを止めるために入れている([Claude Code のサンドボックス](claude-code.md))。`permissions.deny` は、サンドボックスの外で動く Read ツールから認証情報を読めなくするために入れている。

`container/compose.yaml`(作業用のリポジトリをコンテナ専用にし、ホストの作業ツリーを渡さない mount):

```yaml
services:
  agent:
    volumes:
      - workspace:/workspaces/agents-tutorial
      - ../.git:/mnt/host-git:ro
```

作業用のリポジトリ(作業ツリーと `.git`)は、コンテナ専用の named volume に置いている。volume が空のときだけ、起動時に `seed-repo` がホストの `.git`(`/mnt/host-git`)から clone する。ホストの作業ツリーは渡していないので、境界を決める `container/` の原本、ホストの `.git` のフックと設定、git 管理外のファイルに、コンテナから書き込めない。コンテナでの変更は、push したものをホストで取り込んだときにだけホストへ届く。

当初は、ホストの作業ツリーを書き込み可で mount し、その上に `container/`、`.git/hooks`、`.git/config` を読み取り専用で重ねていた。この方法は、ホスト側の操作で外れた。`git config` はファイルを上書きせず、新しいファイルに置き換える。mount は元のファイルの実体に結び付いているため、置き換わると外れ、書き込み可の作業ツリー越しに新しいファイルが見える。`container/` がないブランチへ切り替えたときも、同じ理由で外れた。`docker inspect` の表示は読み取り専用のままだった。いまの構成には、書き込み可の mount の上に重ねた mount がない。

## 影響

**プラスの影響**

課題に対して、次のように効く。「ホストの認証情報への経路」から「`NET_ADMIN` と `NET_RAW`」までの4行は、実機で確かめた(「実機で確かめた結果」を参照)。

| 課題 | 変更後 |
|---|---|
| ホストの認証情報への経路 | VS Code から開かないため、追加されない。`docker run` で起動した場合に分離が成り立つことは、これまでの構成で確かめてある |
| DNS が開いている | エージェント用コンテナから外部の名前を解決できなくなる。名前解決はプロキシが行う。Docker Engine 26.0.0 以降は、`internal` ネットワークだけにつながるコンテナの DNS 問い合わせを外部へ転送しない([moby/moby #47589](https://github.com/moby/moby/pull/47589)、CVE-2024-29018 の修正) |
| 許可が IP 単位、起動時に固定 | ドメイン名で判定するため解消する。GitHub の IP レンジを取り込む処理も不要になる |
| `NET_ADMIN` と `NET_RAW` | 与えない。コンテナ内から通信の規則を変える手段がなくなる |
| 無条件 sudo の削除と、スクリプトの書き換え防止 | 通信の規則がエージェント用コンテナの外(プロキシ用コンテナとネットワークの定義)に移るため、コンテナ内の権限に依存しなくなる |

**マイナスの影響**

- **GitHub への push 先は、プロキシでは絞れない。** TLS を復号しないため、判定できるのはホスト名までである。push 先は、コンテナに登録するトークンの権限をこのリポジトリだけに絞ることで制限する。エージェントが別のトークンを持ち込んだ場合は止まらず、止めるには TLS を復号して URL のパスまで判定する必要がある([現状とギャップ](current-state.md)の7)
- **共有 CDN 上の別サービスを区別できない場合がある。** 判定に使うのは CONNECT で指定されたホスト名で、その後の TLS の中身は見ない
- **エディタとの統合が弱くなる。** VS Code の Dev Containers から開かないため、コンテナ内の拡張機能、ターミナル統合、ポート転送は使えない。編集は、ホスト側のエディタで bind mount した作業ツリーを開いて行う
- **プロキシに対応しないプログラムは通信できない。** 環境変数 `HTTPS_PROXY` を読まないプログラム、HTTP(S) 以外のプロトコル(SSH での git など)は、外へ届かない
- **コンテナが2つになる。** プロキシ用コンテナの起動、ログの確認、Squid の更新が運用に加わる
- **戻れる構成がない。** これまでの構成は削除した。git で追跡していなかったため、履歴からは復元できない。設定の抜粋は [devcontainer](devcontainer.md) に残っている
- **seccomp と AppArmor を外している点は変わらない。** コンテナ内でサンドボックスを起動するための指定で、この決定の対象外である。コンテナとホストの間の防御が1段少ない状態は続く。Claude Code のサンドボックスを起動するために `/proc` の一部を隠す指定(`systempaths`)も外しており、代わりに `no-new-privileges` で setuid のバイナリから root を取る道を塞いでいる
- **Claude Code のサンドボックスは、Unix ソケットの作成を止めていない。** ホストの AppArmor が、サンドボックス内での seccomp の適用(入れ子のユーザー名前空間)を拒否するため、`allowAllUnixSockets` を有効にしている。設定は root 所有の `/etc/claude-code/managed-settings.json` としてイメージに入れる

**中立的な影響**

- ベースイメージ(`mcr.microsoft.com/devcontainers/base`)は Dev Containers 向けのものをそのまま使っている。`vscode` ユーザーがあることに依存しており、置き換えは検討していない
- [devcontainer](devcontainer.md) の「設けている制御と、実機で確かめた結果」と「残っている穴」は、削除した構成についての記録である
- 許可ドメインの変更は、プロキシ用イメージの再ビルドで反映する。エージェント用コンテナは作業ツリー上の原本を書き換えられるが、再ビルドするまで反映されない点は、これまでと同じである
- これまでの構成で作った named volume は、そのまま使える。`docker compose` は「Compose が作った volume ではない」という警告を出すが、ログイン状態は引き継がれた

## 実機で確かめた結果

2026-12-06 に、`docker compose -f container/compose.yaml up -d --build` で起動して確かめた。確認の項目は `container/verify.sh` にまとめてあり、19項目すべてに通る。Claude Code と Codex CLI は、これまでの volume に残っていた認証情報でログイン済みの状態である。

**確認を受けて変更した設定**

| 変更 | 理由 |
|---|---|
| 許可ドメインに `platform.claude.com` を追加 | Claude Code のバイナリに、OAuth の認可とトークン更新の接続先として入っている。許可していないと、プロキシが 403 で拒否する |
| `CLAUDE_CONFIG_DIR` を volume の中(`/home/vscode/.claude`)に設定 | `~/.claude.json`(初回設定やプロジェクトごとの状態)が volume の外にあり、コンテナを作り直すたびに初期化されていた |
| 作業用のリポジトリをコンテナ専用の volume に clone し、ホストの作業ツリーを渡さない | 許可ドメインや管理設定の原本が作業ツリーにあり、コンテナの中から書き換えられた。git のフックと、設定の `core.hooksPath` などは、ホストで `git` を実行したときにホスト側で動く。読み取り専用の mount を重ねて守る方法は、ホスト側の操作で外れた |
| 許可ドメインに、調査で参照するドキュメントの7ドメインを追加 | プロジェクト設定が WebFetch を許可しているドメインを、プロキシ用コンテナが拒否していた |
| 管理設定の `permissions.deny` に、認証情報の2ファイルの Read と Edit を追加 | deny していないホームのファイルは、サンドボックスの外で動く Read ツールで読めた |
| `security_opt` に `systempaths=unconfined` と `no-new-privileges:true` を追加し、Claude Code のサンドボックスの設定を `/etc/claude-code/managed-settings.json` としてイメージに追加 | Claude Code のサンドボックスを起動するため(下の「サンドボックスの起動」) |

**通信の制御**

| 試したこと | 結果 |
|---|---|
| プロキシ経由で、許可したドメインへ | 届く |
| プロキシ経由で、許可していないドメインへ(`example.com`、`raw.githubusercontent.com`、`gist.github.com` など) | 403 で拒否される。許可はサブドメインに及ばない |
| プロキシ経由で、IP アドレスを直接指定する。80 / 443 以外のポートへ。`github.com` の22番へ CONNECT する | いずれも 403 で拒否される |
| プロキシを通さずに、外部のドメインと IP アドレスへ | 届かない。エージェント用コンテナに外への経路がない |
| 外部のドメインの名前解決。外部のネームサーバーへの問い合わせ | どちらもできない |
| 内部ネットワークのゲートウェイ(ホスト側のアドレス)の主なポート、`host.docker.internal`、`169.254.169.254` へ | 届かない |
| プロキシ用コンテナの 3128 番以外のポート、Squid の管理用 URL へ | 届かない、または 403 |
| CONNECT の宛先を `github.com` にしたまま、TLS の SNI を別の名前にする | 通る。届く先は `github.com` のアドレスである。TLS を復号しないため、ホスト名の食い違いは判定できない |

**権限と、認証情報の分離**

- プロセスは `vscode` ユーザーで動き、有効なケーパビリティはない。`NET_ADMIN` と `NET_RAW` は与えていない
- `sudo` は使えない。`no-new-privileges` を付ける前はパスワードを要求され、付けた後は「no new privileges」で止まる
- Docker のソケットはコンテナの中にない
- SSH エージェントのソケットと、ホストの git の credential helper は渡っていない。git の認証に使うのは、コンテナ内の `gh` だけである。mount は、作業ツリーと3つの named volume だけである

**サンドボックスの起動**

`security_opt` の指定を変えて、`bwrap`、Codex のサンドボックス(`codex sandbox`)、Claude Code のサンドボックス(`claude -p` で Bash を1回実行させる)の起動を試した。

| コンテナの指定 | `bwrap --proc /proc` | Codex | Claude Code |
|---|---|---|---|
| 指定なし(Docker の既定) | 起動しない(名前空間を作れない) | 起動しない | 試していない |
| `seccomp=unconfined` と `apparmor=unconfined` | 起動しない(`Can't mount proc`) | 起動する | 起動しない。`enableWeakerNestedSandbox` と `allowAllUnixSockets` を両方足すと起動する |
| 上に `systempaths=unconfined` を追加 | 起動する | 起動する | 起動しない(`apply-seccomp: ... nested userns is capability-restricted`) |
| 上に `no-new-privileges:true` を追加(採用した構成) | 起動する | 起動する | `allowAllUnixSockets` を足すと起動する |

Claude Code のサンドボックスが起動しない原因は2段あった([コンテナ内でのサンドボックス](devcontainer.md))。対応は次のとおり。

| 原因 | 採用した対応 | 緩むもの |
|---|---|---|
| Docker が `/proc` の一部を隠しており、新しい `/proc` を mount できない | `systempaths=unconfined` で隠す指定を外す | `/proc` の覆いと読み取り専用の指定がなくなる。`vscode` ユーザーからは、`/proc/sys` に書けず、`/proc/kcore` を読めないことを確かめた。root を取られた場合の被害は大きくなるため、`no-new-privileges` で setuid のバイナリから root を取る道を塞いだ |
| ホストの AppArmor(`unpriv_bwrap`)が、サンドボックス内での seccomp の適用(入れ子のユーザー名前空間)を拒否する | `sandbox.network.allowAllUnixSockets: true` で、seccomp の適用をやめる | サンドボックス内からの Unix ソケットの作成を止められなくなる。コンテナの中に Docker のソケットと SSH エージェントのソケットはない |

`enableWeakerNestedSandbox` は、1段目を避けるもう一つの方法である。新しい `/proc` を作らないため、サンドボックスの中から外側のプロセスの一覧とコマンドラインが見える。外側のプロセスの環境変数、ファイル、シグナルには届かなかった(`bwrap` を同じ引数で直接動かして確かめた)。`/proc` を分けられる `systempaths=unconfined` のほうを採用した。

`docker compose exec agent bwrap ...` のように `bwrap` を直接起動すると、ホストの AppArmor(`unprivileged_userns`)に拒否されて失敗する。シェルから起動すると動く。

**Claude Code のサンドボックスの動作**

採用した構成で、`--settings` を付けずに `claude -p` を起動し、Bash を実行させた。管理設定(`container/agent/managed-settings.json`)だけでサンドボックスが有効になった。

| 試したこと | 結果 |
|---|---|
| `/proc` の中身 | サンドボックスの中のプロセスだけが見える |
| `/etc`、ホーム、`.git/hooks` への書き込み | 失敗(読み取り専用) |
| 作業ツリーへの書き込み | 成功 |
| `denyRead` に書いた `~/.claude/.credentials.json` と `~/.codex/auth.json` の読み取り | 失敗(permission denied) |
| `allowedDomains` に書いた `github.com` への通信(`git ls-remote`) | 届く。サンドボックスのプロキシから、プロキシ用コンテナを経由している |
| プロキシ用コンテナは許可しているが、`allowedDomains` にない `chatgpt.com` への通信 | 拒否される(サンドボックス) |

| プロジェクト設定で Read を deny した `.env` を、`wc` と `python3` で読む(使い捨てのディレクトリとダミーのファイル) | 失敗(permission denied)。Read の deny は、サンドボックスの読み取り禁止に合流する |

サンドボックスの中の通信は、サンドボックスとプロキシ用コンテナの両方が許可したドメインにだけ届く。

**サンドボックスの外で動くツール**

| 試したこと | 結果 |
|---|---|
| Read ツールで、deny していないホームのファイル(ダミー)を読む | 読める |
| Read ツールで、管理設定で deny した `~/.codex/auth.json` を読む | 拒否される |
| Write ツールで、`.git/hooks` と `~/.claude` の下にファイルを作る(承認なし) | 「機微なファイル」として承認を求められ、書かれない |
| WebFetch で、プロキシ用コンテナが許可していないドメインを取得する(`docs.aws.amazon.com` を許可する前に試した) | 失敗(proxy refused the connection) |
| WebFetch で、`github.com` を取得する | 成功。サンドボックスの `allowedDomains` ではなく、プロキシ用コンテナの許可だけが効く |
| シェルから、`container/` の下と作業ツリーの直下へ書き込む(作業用のリポジトリを clone する構成) | コンテナ側の volume に書かれ、ホストの作業ツリーには現れない |
| コンテナを作り直す(同じ構成) | volume は残り、clone し直されない |
| コンテナの中で `git fetch host` を実行する(同じ構成) | 成功。ホストのコミットを、読み取り専用の `.git` から取り込める |

**実行時の通信**

プロキシのログで、確認の間に通った宛先と拒否された宛先を見た。

- Claude Code: `api.anthropic.com` へ通る。`mcp-proxy.anthropic.com` への接続を繰り返し、すべて拒否される(100回以上)
- Codex CLI: `codex exec` は `chatgpt.com` 経由で応答する。`ab.chatgpt.com` と `*.oaiusercontent.com` への接続は拒否されるが、応答は得られた
- パッケージの取得先(`pypi.org`、`files.pythonhosted.org`、`registry.npmjs.org`、`archive.ubuntu.com`)は拒否される

**確かめていないこと**

- `platform.claude.com` を許可した状態で、トークンの更新が実際に成功するか。期限が来るまで試せない
- トークンを登録しての `git push`。`gh` は未ログインである。未登録の状態で、git が `gh` に認証を問い合わせることは確かめた
- いまの構成での、hooks と MCP サーバーの動作。プロキシを通さないプロセスが外へ届かないことは `curl` で確かめたが、hooks と MCP サーバーそのものでは試していない。
- サンドボックスの中から、`.git/config` と `.claude/settings.json` へ実際に書き込めないこと。書き込み権限の有無を見ただけである
- `mcp-proxy.anthropic.com` への接続を止める設定
- Unix ソケットの作成を止めていないことで、実際に届くようになるもの

---

[結論と全体像へ戻る](../README.md)
