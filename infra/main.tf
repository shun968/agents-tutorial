data "aws_caller_identity" "current" {}

locals {
  account_id = data.aws_caller_identity.current.account_id

  # AgentCore の Runtime、Memory、Code Interpreter の名前には、ハイフンが使えない
  name_us = replace(var.name, "-", "_")

  # バケット名と Cognito のドメインを一意にするための接尾辞。アカウント ID そのものは出さない
  suffix = substr(sha256(local.account_id), 0, 8)

  files_bucket_name     = "${var.name}-files-${local.suffix}"
  cognito_domain_prefix = "${var.name}-${local.suffix}"

  web_origin = "https://${aws_cloudfront_distribution.web.domain_name}"

  # 画面からの呼び出しを許すオリジン
  allowed_origins = compact([local.web_origin, var.local_dev_origin])

  dsql_endpoint = "${aws_dsql_cluster.main.identifier}.dsql.${var.region}.on.aws"

  limits_env = { for k, v in var.limits : "LIMIT_${upper(k)}" => tostring(v) }
}

# ---- 仮の成果物 ----
# アプリのコードができるまで、構築だけを先に通すためのもの。

data "archive_file" "placeholder_node" {
  type        = "zip"
  source_dir  = "${path.module}/placeholder/node"
  output_path = "${path.module}/.build/placeholder-node.zip"
}

data "archive_file" "placeholder_tools" {
  type        = "zip"
  source_dir  = "${path.module}/placeholder/tools"
  output_path = "${path.module}/.build/placeholder-tools.zip"
}

data "archive_file" "placeholder_agent" {
  type        = "zip"
  source_dir  = "${path.module}/placeholder/agent"
  output_path = "${path.module}/.build/placeholder-agent.zip"
}

# ---- Lambda に共通のもの(ロール、ログ) ----

locals {
  functions = toset(["api", "worker", "tools"])
}

data "aws_iam_policy_document" "lambda_assume" {
  statement {
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = ["lambda.amazonaws.com"]
    }
  }
}

resource "aws_iam_role" "lambda" {
  for_each = local.functions

  name               = "${var.name}-${each.key}"
  assume_role_policy = data.aws_iam_policy_document.lambda_assume.json

  # AWS Budgets が付けた拒否のポリシー(budgets.tf)が残っていても、消せるようにする
  force_detach_policies = true
}

resource "aws_cloudwatch_log_group" "lambda" {
  for_each = local.functions

  name              = "/aws/lambda/${var.name}-${each.key}"
  retention_in_days = 14
}

data "aws_iam_policy_document" "lambda_logs" {
  for_each = local.functions

  statement {
    actions   = ["logs:CreateLogStream", "logs:PutLogEvents"]
    resources = ["${aws_cloudwatch_log_group.lambda[each.key].arn}:*"]
  }
}

resource "aws_iam_role_policy" "lambda_logs" {
  for_each = local.functions

  name   = "logs"
  role   = aws_iam_role.lambda[each.key].id
  policy = data.aws_iam_policy_document.lambda_logs[each.key].json
}
