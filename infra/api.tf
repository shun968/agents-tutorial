# API Gateway(HTTP API)でトークンを検証し、流量を絞ってから、Lambda(Hono)に渡す。

resource "aws_apigatewayv2_api" "main" {
  name          = var.name
  protocol_type = "HTTP"

  cors_configuration {
    allow_origins = local.allowed_origins
    allow_methods = ["GET", "POST", "PUT", "PATCH", "DELETE"]
    allow_headers = ["authorization", "content-type"]
    max_age       = 3600
  }
}

resource "aws_apigatewayv2_authorizer" "cognito" {
  api_id           = aws_apigatewayv2_api.main.id
  name             = "cognito"
  authorizer_type  = "JWT"
  identity_sources = ["$request.header.Authorization"]

  jwt_configuration {
    issuer   = "https://cognito-idp.${var.region}.amazonaws.com/${aws_cognito_user_pool.main.id}"
    audience = [aws_cognito_user_pool_client.web.id]
  }
}

resource "aws_apigatewayv2_integration" "api" {
  api_id                 = aws_apigatewayv2_api.main.id
  integration_type       = "AWS_PROXY"
  integration_uri        = aws_lambda_function.api.invoke_arn
  payload_format_version = "2.0"
}

# すべての経路を Hono に渡す。認証していない呼び出しは、Lambda に届かない
resource "aws_apigatewayv2_route" "default" {
  api_id             = aws_apigatewayv2_api.main.id
  route_key          = "$default"
  target             = "integrations/${aws_apigatewayv2_integration.api.id}"
  authorization_type = "JWT"
  authorizer_id      = aws_apigatewayv2_authorizer.cognito.id
}

resource "aws_apigatewayv2_stage" "default" {
  api_id      = aws_apigatewayv2_api.main.id
  name        = "$default"
  auto_deploy = true

  default_route_settings {
    throttling_rate_limit  = var.api_throttle.rate
    throttling_burst_limit = var.api_throttle.burst
  }
}

resource "aws_lambda_permission" "api_gateway" {
  statement_id  = "AllowHttpApi"
  action        = "lambda:InvokeFunction"
  function_name = aws_lambda_function.api.function_name
  principal     = "apigateway.amazonaws.com"
  source_arn    = "${aws_apigatewayv2_api.main.execution_arn}/*"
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

  filename         = coalesce(var.api_zip, data.archive_file.placeholder_node.output_path)
  source_code_hash = var.api_zip != null ? filebase64sha256(var.api_zip) : data.archive_file.placeholder_node.output_base64sha256

  environment {
    variables = merge(local.limits_env, {
      ALLOWED_GROUPS = join(",", var.user_groups)
      USER_POOL_ID   = aws_cognito_user_pool.main.id
      DSQL_ENDPOINT  = local.dsql_endpoint
      DSQL_DB_ROLE   = "api"
      FILES_BUCKET   = aws_s3_bucket.files.bucket
      QUEUE_URL      = aws_sqs_queue.runs.url
      MEMORY_ID      = aws_bedrockagentcore_memory.main.id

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
