# サービスの要件

AWS 上に構築する、LLM を使った小さなサービスの要件をまとめる。対話で決めた内容と、その前提になる AWS の仕様・料金の確認結果を書く。

- 状態: スレッドと共有を要件に足した。利用者のグループの持ち方が[未決事項](#未決事項)に残っている。構成は案のままで、実機では確かめていない
- 決めた日: 2026-12-06
- 根拠: 利用者(このリポジトリの所有者)への聞き取りと、AWS の公式ページ([出典](#出典))。実機では何も確かめていない。料金は調査日時点のもので、確認できなかったものは[確認できていないこと](#確認できていないこと)に挙げた
- 「決定」と書いたものは聞き取りで決まったこと、「案」と書いたものはこちらで置いた提案で、合意していない

## 目的

1. 招待した少人数が使える、ファイルを検証するエージェントを動かす
2. Amazon Bedrock AgentCore(Runtime、Memory、Gateway、Identity)の学習を兼ねる
3. 使っていない間の費用を、ほぼ 0 円にする

出力の精度は問わない。

## 決定した要件

### 機能

| 項目 | 決定 |
|---|---|
| 利用者がすること | スレッドを作り、PDF か PNG のファイルを添付して、検証の内容を指示する。結果を後から画面で見る。同じスレッドで、続けて指示を送れる |
| スレッド | 利用者が自由に作成、削除できる。1つのスレッドで送れる指示は 10 回まで。続きは新しいスレッドで行う。1人が持てるスレッドは 20 個まで |
| スレッドの削除 | 所有者だけが削除できる。削除すると、添付ファイル、結果、記憶をすぐに消す。戻せない |
| 同時の指示 | 同じスレッドに続けて指示が送られたら、受け付けて、スレッドごとに順番に実行する。別のスレッドの実行は、並行して進む |
| 実行 | スレッドの中の指示1回を、1回の実行として扱う(これまで「ジョブ」と呼んでいたもの) |
| 添付ファイル | 1つのスレッドに複数置ける。指示を送るときに追加でき、以降の指示でも使える。1スレッド 5 ファイルまで |
| 共有 | スレッドの所有者が、ほかの利用者と共有できる。共有された相手(メンバー)も、同じスレッドに指示を送れる |
| 共有の相手 | 利用者の一覧から選ぶ。一覧に見えて選べるのは、自分と同じグループの利用者だけ |
| メンバーができること | やりとりとファイルを見る、指示を送る、ファイルを追加する、自分から共有を抜ける。スレッドの削除と、共有の相手の追加・解除は、所有者だけができる |
| 分離 | 共有されていないスレッドは、やりとりも添付ファイルも、ほかの利用者から見えない |
| 検証の方法 | 自作ツールによる決まった検査と、LLM が書いたコードの実行(AgentCore Code Interpreter)の両方 |
| 最初に作る自作ツール | ファイルの基本情報(PDF のページ数やメタデータ、PNG の大きさなど)、PDF からのテキスト抽出 |
| 応答の形 | 指示を実行として受け付け、結果を保存して後から見る。逐次表示はしない |
| 記憶 | 1つのスレッドの中のやりとり(AgentCore Memory の短期記憶)。スレッドをまたぐ記憶と、利用者ごとの長期記憶は持たない |
| モデル | Claude Haiku 5.5。日本の地域プロファイル(`jp.anthropic.claude-haiku-5-5`)で呼び、東京か大阪で処理させる |

### 利用者と認証

| 項目 | 決定 |
|---|---|
| 利用者 | 招待した少人数。自己登録は受け付けない |
| ログイン | Google アカウント |
| 招待 | 本人が一度 Google でログインしたあと、管理者が Cognito のコンソールで、その人を許可用のグループに入れる。API は、グループに入っていない利用者を拒否する。管理画面は作らず、許可するメールアドレスを Terraform の変数にも持たない |

### 利用量の上限

| 項目 | 決定 |
|---|---|
| ファイル | PDF と PNG のみ。1ファイル 10 MB まで。PDF は 20 ページまで。1スレッド 5 ファイルまで |
| 利用者ごと | 1人1日 10 回の実行まで。スレッドの数ではなく、指示の回数で数える。共有されたスレッドでも、指示を送った本人の回数として数える。スレッドは1人 20 個まで |
| スレッドごと | 指示は 10 回まで |
| 全体 | 月 300 回の実行で、新しい指示の受け付けを止める。上限まで使われた月は 1,000 円を超えうることを許容する([費用の試算](#費用の試算)) |
| 1回の実行 | 実行時間 5 分まで。コードの実行は 5 回まで |
| 通知 | 月の費用が 3 ドル(約 450 円)と 7 ドル(約 1,000 円)を超えたら、それぞれメールで知らせる(AWS Budgets)。1つ目は「数百円まで」の目安を超えた時点、2つ目は月 300 ジョブの上限に近い時点にあたる |
| 保持期間 | スレッドは、最後の指示から 30 日で自動的に削除する。添付ファイル、結果、記憶も一緒に消す |

### 構築の方針

| 項目 | 決定 |
|---|---|
| リージョン | 東京(ap-northeast-1) |
| インフラ | Terraform。state はローカルで管理し、git では管理しない |
| リポジトリ | インフラのコードとアプリのコードを、このリポジトリに置く。構成は[ディレクトリ構成](#ディレクトリ構成) |
| フロントエンド | Hono と React。S3 と CloudFront で配信する |
| データベース | Aurora DSQL。PostgreSQL への移行は予定しない。PostgreSQL でも動く設計にはこだわらず、DSQL に合わせて設計する |
| バックエンド | 必要なときだけ Lambda を呼ぶ。常時起動のものは置かない |
| エージェント本体 | Python。AgentCore Runtime に置く |
| 費用 | 月に数百円までを目安にする。固定費のかかるものは原則使わない |
| Runtime の受信認証 | IAM(SigV4)。ワーカーの Lambda が呼ぶ。Identity は、Gateway 側の認証で使う予定だったが、実装では Gateway も IAM(SigV4)の認証にして、Identity は使っていない。JWT にするには、トークンの発行元とシークレットの保管が要り、固定費が出るため(`infra/agent.tf`) |
| Terraform の実行 | `plan` と `apply` は、ホストで人が行う。開発用コンテナの中では、`fmt` と `validate` までを行う。state と AWS の認証情報は、コンテナに渡さない |

### ディレクトリ構成

| ディレクトリ | 内容 |
|---|---|
| `infra/` | Terraform |
| `apps/web/` | React の画面(S3 と CloudFront で配信) |
| `apps/api/` | Hono(Lambda)。ジョブの受け付け、上限の判定、結果の取得 |
| `apps/worker/` | SQS から起動するワーカー(Lambda) |
| `apps/agent/` | エージェント本体(Python、AgentCore Runtime) |
| `apps/tools/` | 自作ツール(Lambda) |

サービスの名前は決めていない。仮の名前として `file-checker` を使う。

## 前提として確認したこと

| 項目 | 確認結果 |
|---|---|
| AgentCore の東京での提供 | Runtime、Memory、Gateway、Identity、Observability、Policy は提供されている。Code Interpreter は名前では載っておらず、「Built-in Tools」が提供ありになっている |
| DSQL の東京での提供 | 提供されている。アイドル時は DPU の課金がなく、時間あたりの料金も最低料金もない。毎月 100,000 DPU と 1 GB の保管が無料 |
| Cognito | Google などのソーシャルログインは、直接のログインと同じ枠で数え、月 10,000 人まで無料。最低料金はない |
| Runtime の受信認証 | Cognito のユーザープールを使った JWT の認証を設定できる。**IAM(SigV4)と JWT は、1つの Runtime でどちらか一方だけ** |
| Runtime の長い処理 | アイドルのセッションは 15 分で終了する。処理中であることを返している間は、それを超えて動き続ける。クライアントが完了を確かめる API は、該当ページには書かれていない |
| Terraform | AWS プロバイダーに、Runtime、Runtime のエンドポイント、Gateway、Gateway のターゲット、Memory、Code Interpreter、Workload Identity、DSQL のクラスターのリソースがある。Runtime は、ECR のコンテナイメージか、S3 に置いた ZIP(Python 3.10〜3.14)から作れる。Gateway のターゲットに Lambda を指定できる |
| Cognito での Google アカウントの扱い | 紐付いたプロファイルがない Google アカウントが初めてログインすると、ユーザープールが新しいプロファイルを作る。あらかじめ作ったユーザーに Google アカウントを紐付けるには、`AdminLinkProviderForUser` の API か CLI を使う。**コンソールからは紐付けられない。** Google の場合は、メールアドレスでは紐付けられず、Google 側の利用者 ID(`sub`)が要る。サインアップ前のトリガーは、外部のプロバイダーでの初回ログインでも呼ばれ、登録を拒否できる |
| DSQL の行単位のアクセス制御 | **行レベルセキュリティ(RLS)は使えない。** ビューの作成のページに「現時点では対応していない」と書かれている。`ALTER TABLE` の対応する構文にも、RLS を有効にする指定がない。使えるのは、データベースのロール、IAM のロールとの対応付け、スキーマやテーブル単位の `GRANT`、ビュー(`security_barrier`、`security_invoker` の指定つき)である |
| DSQL の上限 | 1つのトランザクションは 5 分まで、変更できるのは 3,000 行かつ 10 MiB まで。接続は 60 分で切れる。分離レベルは Repeatable Read に固定で、競合はコミット時にエラーになるため、やり直しの処理が要る。一時テーブルとトリガーは使えない。スキーマは 10 個まで |
| モデル | Claude Haiku 5.5 に、日本の地域プロファイル(`jp.anthropic.claude-haiku-5-5`)がある。東京から呼ぶと、東京か大阪で処理される。グローバルのプロファイルもある |

## 構成(案)

合意していない。決定した要件をもとに置いた案である。draw.io の図は [file-checker-architecture.drawio](file-checker-architecture.drawio) にある。AgentCore Runtime の中の階層と、実行環境の分かれ方(エージェントは実行ごとのマイクロ VM、ワーカーとツールは関数ごとの Lambda の実行環境で動き、持つ権限が違うこと)は [agentcore-runtime-layers.drawio](agentcore-runtime-layers.drawio) にある。

```mermaid
flowchart TB
  user(("利用者<br/>(招待した少人数)"))
  google(("Google"))

  subgraph aws["AWS(東京)"]
    cf["CloudFront + WAF + S3<br/>React の画面と、API の入口。流量を制限"]
    cognito["Cognito<br/>Google ログイン。利用者のグループで招待を管理"]
    hono["Lambda(Hono、関数 URL)<br/>JWT の検証、グループの確認、指示の受け付け、上限の判定、結果の取得"]
    s3[("S3<br/>添付ファイルと成果物")]
    dsql[("Aurora DSQL<br/>スレッド、実行、結果、利用量")]
    queue["SQS(FIFO)<br/>スレッドごとに順番に実行"]
    worker["Lambda(ワーカー)<br/>エージェントを呼び、結果を保存。毎日の掃除"]
    agent[["エージェントの実行(AgentCore)<br/>Runtime、Bedrock、Memory、Gateway と自作ツール、Code Interpreter<br/>中の構成は別図 agentcore-runtime-layers.drawio"]]
    budgets["AWS Budgets<br/>しきい値でメール通知。7 ドルで実行を止める"]
    events["EventBridge<br/>毎日 3 時"]
  end

  user --> cf
  user -->|"ログイン"| cognito
  cognito --- google
  cf -->|"API 呼び出し(/api、トークン付き)"| hono
  hono --> dsql
  hono -->|"署名付き URL の発行、取り込み"| s3
  user -->|"アップロード、表示(署名付き URL)"| s3
  hono -->|"共有の相手の一覧"| cognito
  hono --> queue
  queue --> worker
  worker -->|"IAM(SigV4)"| agent
  worker --> dsql
  agent -->|"添付ファイルを読む"| s3
  events --> worker
  budgets -.->|"拒否の権限を付ける"| agent
  budgets -.-> worker
```

置いた考え方:

- **外からの入口を、CloudFront の1つにする。** 画面も API も CloudFront で受け、WAF で、同じ IP アドレスからの大量の要求を断る。API は Lambda の関数 URL に置き、CloudFront が署名した要求だけを受け付ける。トークンのない要求は、CloudFront の関数が Lambda の手前で断り、トークンの検証は Lambda が行う
- **大量の要求で請求を増やされないようにする。** CloudFront は、定額プランの無料のプランに入れる。枠を超えても超過の料金がかからず、WAF の費用もプランに含まれる。API Gateway は、認証に失敗した要求にも課金される見込みで、上限がないため、やめた(2026-12-06)。定額プランに入れない場合は、WAF の固定費(月 7 ドルほど)がかかる。理由と経緯は[大量の要求への対策](../request-flood-protection/README.md)にある
- **招待していない Google アカウントは、API で止める。** Google と連携すると、誰の Google アカウントでもログインでき、Cognito にプロファイルが作られる。招待した人だけを、コンソールで許可用のグループに入れる。Lambda(Hono)が、トークンに入るグループの情報を見て、入っていない利用者を、DSQL やエージェントを呼ぶ前に拒否する。招待していない人の呼び出しも Lambda までは届くため、WAF の流量の制限で量を抑える。グループに入れた直後は、本人がログインし直すまでトークンに反映されない
- **上限の判定は、エージェントを呼ぶ前に行う。** 利用者ごとの日次の件数と、全体の月次の件数を DSQL で数え、超えていたらジョブを受け付けない。ファイルの大きさは署名付き URL の条件で、ページ数は受け付け後の最初の検査で確かめる
- **VPC を使わない。** DSQL も AgentCore も公開のエンドポイントで使えるため、NAT ゲートウェイや VPC エンドポイントの固定費が発生しない
- **固定費のかかる部品を避ける。** 独自ドメイン、KMS の独自の鍵、Secrets Manager、ECR(Runtime は S3 の ZIP から作る)は使わない

## 費用の試算

前提と単価に未確認のものがあり、目安である。1 ドル 150 円で換算した。

**1ジョブあたりの前提(案)**

- モデル: 入力は累計 150,000 トークン(20 ページの PDF を、数回のやりとりで読む)、出力は 5,000 トークン
- Runtime: 1 vCPU、1 GB。標準で 60 秒(うち CPU を使うのは 20 秒)、最大で 5 分
- Code Interpreter: 1 vCPU、2 GB で 60 秒
- Memory: 1ジョブあたり 10 件の書き込み

**単価**

| 対象 | 単価 | 出どころ |
|---|---|---|
| Claude Haiku 5.5 | 入力 100 万トークンあたり 0.10 ドル、出力 0.50 ドル。地域プロファイルは 10% 増し | Anthropic の料金ページ。**Bedrock での単価は確認できていない** |
| Runtime(ARM) | 1 vCPU 時間あたり 0.1276 ドル、1 GB 時間あたり 0.0169 ドル | AgentCore の料金ページ |
| Code Interpreter | 1 vCPU 時間あたり 0.0895 ドル、1 GB 時間あたり 0.00945 ドル | 同上 |
| Gateway | 1,000 回の呼び出しあたり 0.005 ドル | 同上 |
| Memory(短期) | 取り込み 1 GB あたり 1.00 ドル。1件は最低 12 KB として数える | 同上 |

**月額**

| 対象 | 月 50 ジョブ(標準的な処理) | 月 300 ジョブ(標準的な処理) | 月 300 ジョブ(すべて上限いっぱい) |
|---|---|---|---|
| モデル | 約 1.0 ドル | 約 5.8 ドル | 約 5.8 ドル(やりとりの回数に上限を置いた場合) |
| Runtime | 約 0.05 ドル | 約 0.3 ドル | 約 3.6 ドル |
| Code Interpreter | 約 0.1 ドル | 約 0.5 ドル | 約 0.5 ドル |
| Gateway、Memory | 0.01 ドル未満 | 約 0.05 ドル | 約 0.05 ドル |
| DSQL、Lambda、S3、CloudFront(定額プランの無料のプラン)、WAF、Cognito、SQS | 無料枠の範囲 | 無料枠の範囲 | 無料枠の範囲 |
| 合計 | **約 1.1 ドル(約 170 円)** | **約 6.7 ドル(約 1,000 円)** | **約 10 ドル(約 1,500 円)** |
| 使わない月 | ほぼ 0 円 | | |

分かること:

- 使わない月は、ほぼ 0 円になる見込みである
- **月 300 ジョブの上限まで使うと、「数百円まで」を超える。** 費用の大半はモデルの入力トークンである
- 聞き取りの結果、月 300 ジョブの上限はそのままにし、超過は許容することにした。予算の通知で気づけるようにする
- Claude Haiku 4.5 は、Anthropic の料金ページで入力 1 ドル、出力 5 ドルと、Haiku 5.5 の 10 倍である。モデルの選択が費用を決める

## 未決事項

サービスの名前は仮のまま(`file-checker`)である。

| # | 項目 | 案 | 影響 |
|---|---|---|---|
| 1 | 利用者のグループの持ち方 | Cognito のグループを使う。管理者が、招待のときにコンソールでグループに入れる。どれかのグループに入っていることを、招待済みの条件にする(これまでの「許可用のグループ」を、複数のグループに置き換える) | 招待の手順が変わる。グループの一覧と所属を Lambda から読む方法は、公式ページで確認していない |
| 2 | 1人が複数のグループに入れるか | 入れる。一覧には、自分が入っているすべてのグループの利用者が出る | 一覧の出し方 |
| 3 | 一覧に出す項目 | 名前とメールアドレス | 同じグループの利用者どうしで、名前とメールアドレスが見える |
| 4 | グループから外れた利用者との共有 | 外れた時点で、その利用者との共有を解除する | 共有の判定で、毎回グループの所属を確かめるか |

## スレッドと共有を入れたことで見直すもの

- **順番に実行するしくみ。** SQS を、順序つき(FIFO)のキューにし、スレッドの ID をグループの ID にする案である。同じスレッドの指示は、前の実行が終わるまで次が渡されない。FIFO のキューの料金と、Lambda との組み合わせでの挙動は、公式ページで確認していない
- **削除と実行の重なり。** 実行中や実行待ちの指示があるスレッドを削除したときの扱いを、実装の設計で決める。案は、待ちの指示を取り消し、実行中のものは終わってから消す、である
- **費用の試算。** 下の試算は、1回の実行が独立している前提である。スレッドでは、過去のやりとりと複数のファイルを毎回モデルに渡すため、後半の実行ほど入力トークンが増える。試算は見直していない
- **構成図。** 図と凡例を、スレッドと実行の言葉に直した(2026-12-07)
- **エージェントとツールの権限。** エージェントとツールは、S3 のバケット全体を読める権限を持つ。どのファイルを読むかを LLM に決めさせると、添付ファイルに仕込まれた指示で、ほかのスレッドのファイルを読まされる余地がある。ツールにはスレッドの ID だけを渡し、読むファイルはツールの側で決める。スレッドの ID は、LLM ではなくワーカーが渡す
- **行単位の分離は、アプリのコードで行う。** DSQL に RLS がないため、「この人がこのスレッドを見てよいか」は、データベースではなく Lambda が判定する。データベースの側では、Lambda の役割ごと(API、ワーカー、ツール)にロールを分け、触れるテーブルを `GRANT` で絞るところまでができる
- **実装で守ること。** DSQL のすべての行に、スレッドと所有者の ID を持たせる。S3 のキーを `スレッド/ファイル` の形にする。「この人がこのスレッドを見てよいか」の判定を、Lambda の中の1か所にまとめる

## 決定から生じる作業

開発用コンテナは、作業用のリポジトリをコンテナ専用の volume に clone する構成である。ホストの git 管理外のファイルは、コンテナから見えない。`plan` と `apply` をホストで行うことにしたため、state と AWS の認証情報はホストにだけ置く。コンテナの構成には、次の変更が要る。いずれも未着手である。

- **許可ドメインの追加。** Terraform のレジストリとプロバイダーの配布元(`validate` に必要)、npm、PyPI。方針は「必要なものだけを足す」である([現状とギャップ](../agent-security-boundaries/details/current-state.md)の 15)。サンドボックス内の Bash から使うものは、管理設定の `allowedDomains` にも足す。AWS の API は、コンテナから呼ばないので足さない
- **道具の追加。** Terraform、Node.js、Python のパッケージ管理の道具を、エージェント用のイメージに入れる
- **`.gitignore` への追加。** state(`*.tfstate`、`*.tfstate.*`)、`.terraform/`、変数のファイル(`*.tfvars`)。**state には、Google のクライアントシークレットなど、リソースの秘密の値が平文で入る**
- **ホスト側の道具。** Terraform と AWS CLI を、ホストに入れる。`apply` のためのビルド(Lambda の ZIP、画面の成果物)をどこで行うかは、実装の設計で決める

## 確認できていないこと

| 項目 | 状況 |
|---|---|
| Bedrock での Claude Haiku の単価 | AWS の料金ページの表を取得できなかった。試算は Anthropic の料金ページの単価を使っている。Bedrock は独自の地域別の料金を持つと書かれている |
| Code Interpreter の東京での提供 | 提供リージョンの表に、名前では載っていない。「Built-in Tools」に含まれるという判断である |
| DSQL の東京での単価 | 料金ページに、東京の単価が載っていなかった。100 万 DPU あたり 8 ドル(オハイオ)、1 GB あたり 0.33 ドルという例だけを確認した。無料枠に収まる前提で試算している |
| Runtime の 1 セッションの最長時間と、課金されるメモリの量 | 該当ページに値がなかった。試算は 1 GB と置いている |
| Runtime を S3 の ZIP から作った場合の制限 | Terraform のリソースの引数で、できることだけを確認した。依存パッケージの入れ方や大きさの上限は読んでいない |
| Haiku に PDF と PNG を直接渡せるか | 確認していない。渡せない場合は、テキスト抽出のツールと Code Interpreter で扱う |
| Code Interpreter へのファイルの渡し方 | 確認していない |
| Lambda、SQS、S3 の料金と無料枠 | 公式ページで確認していない。無料枠に収まるという前提は、一般的な知識によるものである |
| CloudFront の定額プラン | 無料のプランがあり、超過の料金がかからず、WAF が必須で、その費用が含まれることは、公式ページで確認した(2026-12-06)。独自ドメインなしの配信で入れるか、関数 URL をオリジンにできるか、オリジンの Lambda の費用が含まれるか、無料枠を使っているアカウントで入れるかは、書かれていなかったか、読み切れていない。入れるかどうかは、コンソールで確かめる |
| Cognito で、招待していない Google アカウントを止める方法 | サインアップ前のトリガーで拒否できることは確認した。トリガーの中で紐付けた場合に、初回のログインがそのまま成功するかは、読んだページに書かれていなかった。自己登録を止める設定(管理者だけがユーザーを作れる設定)は、Google でのログインには効かない。この設定のまま、初回のログインでプロファイルが作られることを、実機で確かめた(2026-12-06) |
| グループの所属の確かめ方 | トークンにグループの情報が入ること、HTTP API の JWT の検証でグループを条件にできるかどうかは、公式ページで確認していない。できない前提で、Lambda で確かめる案にしている |
| DSQL で使えない PostgreSQL の機能 | RLS、一時テーブル、トリガーが使えないことと、トランザクションの上限は確認した。Lambda から接続するライブラリが DSQL で動くか、外部キーと連番の制限の詳細は、確認していない |
| 実機での動作 | [`infra/`](../../infra/README.md) の Terraform で構築できること、トークンのない API の呼び出しが 401 になること、Google でログインするとユーザープールにプロファイルができることは確かめた(2026-12-06)。エージェントの実行に関わる項目は、未確認 |

## 出典

2026-12-06 に取得した。

- [AgentCore: Supported Regions](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/agentcore-regions.html)
- [AgentCore: Pricing](https://aws.amazon.com/bedrock/agentcore/pricing/)
- [AgentCore: Runtime inbound auth(OAuth)](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/runtime-oauth.html)
- [AgentCore: Long-running agents](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/runtime-long-run.html)
- [Aurora DSQL: Pricing](https://aws.amazon.com/rds/aurora/dsql/pricing/)
- [Aurora DSQL: What is Aurora DSQL](https://docs.aws.amazon.com/aurora-dsql/latest/userguide/what-is-aurora-dsql.html)
- [Aurora DSQL: CREATE VIEW](https://docs.aws.amazon.com/aurora-dsql/latest/userguide/create-view.html)
- [Aurora DSQL: ALTER TABLE](https://docs.aws.amazon.com/aurora-dsql/latest/userguide/alter-table-syntax-support.html)
- [Aurora DSQL: Cluster quotas and database limits](https://docs.aws.amazon.com/aurora-dsql/latest/userguide/CHAP_quotas.html)
- [Aurora DSQL: Unsupported PostgreSQL features](https://docs.aws.amazon.com/aurora-dsql/latest/userguide/working-with-postgresql-compatibility-unsupported-features.html)
- [Aurora DSQL: Database roles and IAM](https://docs.aws.amazon.com/aurora-dsql/latest/userguide/using-database-and-iam-roles.html)
- [Amazon Cognito: Pricing](https://aws.amazon.com/cognito/pricing/)
- [Amazon Cognito: Linking federated users to an existing user profile](https://docs.aws.amazon.com/cognito/latest/developerguide/cognito-user-pools-identity-federation-consolidate-users.html)
- [Amazon Cognito: Pre sign-up Lambda trigger](https://docs.aws.amazon.com/cognito/latest/developerguide/user-pool-lambda-pre-sign-up.html)
- [Amazon Cognito: AdminLinkProviderForUser](https://docs.aws.amazon.com/cognito-user-identity-pools/latest/APIReference/API_AdminLinkProviderForUser.html)
- [Bedrock: Claude Haiku 5.5 のモデルカード](https://docs.aws.amazon.com/bedrock/latest/userguide/model-card-anthropic-claude-haiku-5-5.md)
- [Anthropic: Pricing](https://platform.claude.com/docs/en/about-claude/pricing)
- Terraform AWS プロバイダーのドキュメント([hashicorp/terraform-provider-aws](https://github.com/hashicorp/terraform-provider-aws/tree/main/website/docs/r)): `bedrockagentcore_agent_runtime`、`bedrockagentcore_agent_runtime_endpoint`、`bedrockagentcore_gateway`、`bedrockagentcore_gateway_target`、`bedrockagentcore_memory`、`bedrockagentcore_code_interpreter`、`bedrockagentcore_workload_identity`、`dsql_cluster`
