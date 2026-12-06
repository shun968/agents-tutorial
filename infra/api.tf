# API は、Lambda(Hono)の関数 URL で受ける。関数 URL は、CloudFront が署名した要求だけを受け付ける(web.tf)。
# 直接の呼び出しは、Lambda を動かす前に断られる。トークンの検証は、Lambda の中で行う。

resource "aws_lambda_function_url" "api" {
  function_name      = aws_lambda_function.api.function_name
  authorization_type = "AWS_IAM"
}

# CloudFront の、この配信だけに、関数 URL の呼び出しを許す。2つの許可が、どちらも要る
resource "aws_lambda_permission" "api_cloudfront_url" {
  statement_id           = "AllowCloudFrontInvokeFunctionUrl"
  action                 = "lambda:InvokeFunctionUrl"
  function_name          = aws_lambda_function.api.function_name
  principal              = "cloudfront.amazonaws.com"
  source_arn             = aws_cloudfront_distribution.web.arn
  function_url_auth_type = "AWS_IAM"
}

resource "aws_lambda_permission" "api_cloudfront_invoke" {
  statement_id             = "AllowCloudFrontInvokeFunction"
  action                   = "lambda:InvokeFunction"
  function_name            = aws_lambda_function.api.function_name
  principal                = "cloudfront.amazonaws.com"
  source_arn               = aws_cloudfront_distribution.web.arn
  invoked_via_function_url = true
}

# アプリクライアントの ID。Lambda の環境変数に直接書くと、
# Lambda → クライアント → CloudFront のドメイン → 関数 URL → Lambda と参照が循環するので、パラメータに置く
resource "aws_ssm_parameter" "user_pool_client_id" {
  name  = "/${var.name}/user-pool-client-id"
  type  = "String"
  value = aws_cognito_user_pool_client.web.id
}

# ---- Lambda(Hono) ----

resource "aws_lambda_function" "api" {
  function_name = "${var.name}-api"
  role          = aws_iam_role.lambda["api"].arn
  runtime       = "nodejs24.x"
  architectures = ["arm64"]
  handler       = "index.handler"
  memory_size   = 512
  timeout       = 15

  # 大量の要求が届いても、ワーカーとツールの分の同時実行数を残す
  reserved_concurrent_executions = var.api_reserved_concurrency

  filename         = coalesce(var.api_zip, data.archive_file.placeholder_node.output_path)
  source_code_hash = var.api_zip != null ? filebase64sha256(var.api_zip) : data.archive_file.placeholder_node.output_base64sha256

  environment {
    variables = merge(local.limits_env, {
      ALLOWED_GROUPS = join(",", var.user_groups)
      USER_POOL_ID   = aws_cognito_user_pool.main.id
      # トークンの宛先(aud)の検証に使う、アプリクライアントの ID の置き場所
      USER_POOL_CLIENT_ID_PARAM = "/${var.name}/user-pool-client-id"
      DSQL_ENDPOINT             = local.dsql_endpoint
      DSQL_DB_ROLE              = "api"
      FILES_BUCKET              = aws_s3_bucket.files.bucket
      QUEUE_URL                 = aws_sqs_queue.runs.url
      MEMORY_ID                 = aws_bedrockagentcore_memory.main.id

      # 月の推定費用がこの額に達したら、新しい指示を断る
      LIMIT_MONTHLY_COST_USD    = tostring(var.monthly_cost_stop_usd)
      LIMIT_USER_COST_SHARE     = tostring(var.user_cost_share)
      PRICE_INPUT_PER_MTOK_USD  = tostring(var.cost_estimate.input_per_mtok)
      PRICE_OUTPUT_PER_MTOK_USD = tostring(var.cost_estimate.output_per_mtok)
      COST_PER_RUN_OVERHEAD_USD = tostring(var.cost_estimate.per_run_overhead)
      COST_RESERVE_PER_RUN_USD  = tostring(var.cost_estimate.reserve_per_run)
    })
  }

  depends_on = [aws_cloudwatch_log_group.lambda, aws_iam_role_policy.lambda_logs]
}

data "aws_iam_policy_document" "api" {
  statement {
    sid       = "Dsql"
    actions   = ["dsql:DbConnect"]
    resources = [aws_dsql_cluster.main.arn]
  }

  # 署名付き URL の発行(アップロードと表示)と、スレッドの削除
  statement {
    sid       = "Files"
    actions   = ["s3:GetObject", "s3:PutObject", "s3:DeleteObject"]
    resources = ["${aws_s3_bucket.files.arn}/*"]
  }

  statement {
    sid       = "FilesList"
    actions   = ["s3:ListBucket"]
    resources = [aws_s3_bucket.files.arn]
  }

  statement {
    sid       = "Enqueue"
    actions   = ["sqs:SendMessage"]
    resources = [aws_sqs_queue.runs.arn]
  }

  # 共有の相手の一覧(同じグループの利用者)と、所属の確認
  statement {
    sid = "Users"
    actions = [
      "cognito-idp:ListUsersInGroup",
    ]
    resources = [aws_cognito_user_pool.main.arn]
  }

  # トークンの検証に使う、アプリクライアントの ID
  statement {
    sid       = "ClientId"
    actions   = ["ssm:GetParameter"]
    resources = ["arn:aws:ssm:${var.region}:${local.account_id}:parameter/${var.name}/user-pool-client-id"]
  }

  # スレッドの削除で、記憶を消す
  statement {
    sid = "MemoryDelete"
    actions = [
      "bedrock-agentcore:ListEvents",
      "bedrock-agentcore:DeleteEvent",
    ]
    resources = [aws_bedrockagentcore_memory.main.arn]
  }
}

resource "aws_iam_role_policy" "api" {
  name   = "app"
  role   = aws_iam_role.lambda["api"].id
  policy = data.aws_iam_policy_document.api.json
}
