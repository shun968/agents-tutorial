# infra

`file-checker`(仮の名前)の AWS のリソースを、Terraform で作る。要件と構成の案は[サービスの要件](../docs/service-requirements/README.md)にある。

- 状態: `terraform fmt` と `terraform validate` は通っている(Terraform 1.17.3、2026-12-06)。**`plan` と `apply` は、一度も実行していない。** 引数の名前と型は合っているが、値の範囲、IAM の権限、実際の挙動は確かめていない
- `plan` と `apply` は、ホストで人が行う。開発用のコンテナには、state も AWS の認証情報も渡さない
- state はこのディレクトリに置き、git では管理しない。**state には、Google のクライアントシークレットが平文で入る**

## 作るもの

| ファイル | 内容 |
|---|---|
| `web.tf` | 画面のバケットと CloudFront、画面が読む `config.json` |
| `auth.tf` | Cognito のユーザープール、Google との連携、グループ |
| `api.tf` | Lambda(Hono)と、その関数 URL。CloudFront からの要求だけを受け付ける |
| `waf.tf` | CloudFront に付ける WAF(IP アドレスごとの流量の制限) |
| `queue.tf` | SQS(順序つき)、ワーカーの Lambda、日次の掃除 |
| `storage.tf` | 添付ファイルのバケット、エージェントの成果物のバケット |
| `database.tf` | Aurora DSQL のクラスター |
| `agent.tf` | AgentCore の Runtime、Memory、Gateway、Code Interpreter と、自作ツールの Lambda |
| `budgets.tf` | 月の費用の通知 |

VPC、WAF、独自ドメイン、KMS の独自の鍵、Secrets Manager、ECR は使わない。

## 前提

- ホストに Terraform(1.12 以降)と AWS CLI がある
- AWS の認証情報が、ホストのシェルで使える
- Google Cloud で、OAuth のクライアント(ウェブ アプリケーション)を作ってある
- Bedrock で、使うモデルを呼べる状態になっている

## 手順

ホストで実行する。

```bash
cd infra
cp terraform.tfvars.example terraform.tfvars   # 値を入れる
terraform init
terraform validate
terraform plan
terraform apply
```

`apply` のあとに行うこと:

1. `terraform output` の `google_redirect_uri` と `google_javascript_origin` を、Google の OAuth クライアントに登録する
2. 予算の通知の確認メールが届いたら、承認する
3. DSQL に admin で接続し、テーブルとロールを作る。Lambda のロールとの対応付けは [`database.tf`](database.tf) の先頭にある
4. **CloudFront の配信を、定額プランの無料のプランに入れる。** CloudFront のコンソールで配信を開き、料金プランを選ぶ。Terraform では設定できない。入れないままだと、WAF の固定費(Web ACL が月 5 ドル、ルールが1つ月 1 ドル)と、要求の数に応じた CloudFront の料金がかかる。入れなかった場合は、理由を確かめ、WAF を外すかどうかを決める
5. 招待する人に一度ログインしてもらい、Cognito のコンソールで、その人をグループ(既定は `members`)に入れる

## アプリの成果物

アプリのコードがない間は、`placeholder/` の仮のコードで構築される。API は 501 を返し、エージェントはモデルを呼ばない。

ビルドした ZIP は、変数で渡す(`terraform.tfvars.example` を参照)。画面は Terraform では配らない。

```bash
aws s3 sync ../apps/web/dist "s3://$(terraform output -raw web_bucket)" --delete --exclude config.json
aws cloudfront create-invalidation --distribution-id "$(terraform output -raw web_distribution_id)" --paths '/*'
```

`config.json` は Terraform が置く。画面は起動時にこれを読み、API の URL や Cognito の設定を得る。

## 確かめていないこと

- `aws_bedrockagentcore_gateway_target` の `inline_payload` を2つ並べる書き方(ツールを2つ定義している)。`validate` は通るが、作成できるかは `apply` で確かめる
- `lifecycle_configuration` の値の範囲
- AgentCore の IAM のアクション名と、Runtime のロールに要る権限の過不足
- S3 の ZIP から作る Runtime が、標準ライブラリだけの仮のコードで起動するか
- モデルの ID(`jp.anthropic.claude-haiku-5-5`)の正確な表記。版の接尾辞が付く場合は、変数 `model_id` で渡す
- 順序つきのキューと Lambda の組み合わせでの挙動
- CloudFront から Lambda の関数 URL への、署名つきの呼び出し(`aws_lambda_permission` の2つの許可で足りるか)
- `Authorization` 以外のヘッダー(`X-Id-Token`、`x-amz-content-sha256`)が、関数 URL まで届くか
- 独自ドメインのない配信が、定額プランに入れるか。入れたあとで、関数 URL のオリジンと CloudFront の関数が使えるか
- WAF の流量の制限(既定は、同じ IP アドレスから 5 分間に API が 900 回、全体が 2,000 回。API と、画面のファイル(`/assets/`)は、それぞれ、すべての送信元の合計で 3,000 回)が、ふつうの利用を妨げないか

## 要件と違えているところ

- **Gateway の受信の認証を、IAM(SigV4)にしている。** 要件は「Identity を Gateway 側の認証で使う」である。JWT にするには、トークンの発行元とシークレットの保管が要り、固定費を避ける方針とぶつかるため、いったん IAM にした
- **日次の掃除を足している。** 「最後の指示から 30 日で削除」は、S3 のライフサイクル(作成日からの日数)では表せないため、EventBridge からワーカーを1日1回呼ぶ
- **グループは変数 `user_groups` で持つ。** 既定は `members` の1つ。複数のグループにする案(未決事項)にも、変数を変えるだけで対応できる
