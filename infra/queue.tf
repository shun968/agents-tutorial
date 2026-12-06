# 指示を順序つきのキューに入れ、ワーカーがエージェントを呼ぶ。
# メッセージのグループの ID をスレッドの ID にすると、同じスレッドの指示は、前の実行が終わるまで次が渡されない。
# 別のスレッドの実行は、並行して進む。

locals {
  worker_timeout = var.run_timeout_seconds + 30
}

resource "aws_sqs_queue" "runs_dlq" {
  name                      = "${var.name}-runs-dlq.fifo"
  fifo_queue                = true
  message_retention_seconds = 1209600
}

resource "aws_sqs_queue" "runs" {
  name       = "${var.name}-runs.fifo"
  fifo_queue = true

  # 重複の排除の ID は、API が実行の ID を渡す
  content_based_deduplication = false

  # Lambda の実行時間の 6 倍以上にする(AWS の推奨)
  visibility_timeout_seconds = local.worker_timeout * 6
  message_retention_seconds  = 86400

  # 失敗した実行は、1回だけやり直す。それでも失敗したら、退避用のキューに移す
  redrive_policy = jsonencode({
    deadLetterTargetArn = aws_sqs_queue.runs_dlq.arn
    maxReceiveCount     = 2
  })
}

resource "aws_lambda_event_source_mapping" "runs" {
  event_source_arn = aws_sqs_queue.runs.arn
  function_name    = aws_lambda_function.worker.arn
  batch_size       = 1

  # 同時に動く実行の数を抑える(指定できる最小の値)
  scaling_config {
    maximum_concurrency = 2
  }
}

# ---- Lambda(ワーカー) ----

resource "aws_lambda_function" "worker" {
  function_name = "${var.name}-worker"
  role          = aws_iam_role.lambda["worker"].arn
  runtime       = "nodejs24.x"
  architectures = ["arm64"]
  handler       = "index.handler"
  memory_size   = 512
  timeout       = local.worker_timeout

  filename         = coalesce(var.worker_zip, data.archive_file.placeholder_node.output_path)
  source_code_hash = var.worker_zip != null ? filebase64sha256(var.worker_zip) : data.archive_file.placeholder_node.output_base64sha256

  environment {
    variables = merge(local.limits_env, {
      AGENT_RUNTIME_ARN   = aws_bedrockagentcore_agent_runtime.main.agent_runtime_arn
      RUN_TIMEOUT_SECONDS = tostring(var.run_timeout_seconds)
      DSQL_ENDPOINT       = local.dsql_endpoint
      DSQL_DB_ROLE        = "worker"
      FILES_BUCKET        = aws_s3_bucket.files.bucket
      MEMORY_ID           = aws_bedrockagentcore_memory.main.id
    })
  }

  depends_on = [aws_cloudwatch_log_group.lambda, aws_iam_role_policy.lambda_logs]
}

data "aws_iam_policy_document" "worker" {
  statement {
    sid = "Dequeue"
    actions = [
      "sqs:ReceiveMessage",
      "sqs:DeleteMessage",
      "sqs:GetQueueAttributes",
    ]
    resources = [aws_sqs_queue.runs.arn]
  }

  # 実行ごとにセッションを作り、終わったら(時間切れのときも)止める
  statement {
    sid = "InvokeAgent"
    actions = [
      "bedrock-agentcore:InvokeAgentRuntime",
      "bedrock-agentcore:StopRuntimeSession",
    ]
    resources = [
      aws_bedrockagentcore_agent_runtime.main.agent_runtime_arn,
      "${aws_bedrockagentcore_agent_runtime.main.agent_runtime_arn}/runtime-endpoint/*",
    ]
  }

  statement {
    sid       = "Dsql"
    actions   = ["dsql:DbConnect"]
    resources = [aws_dsql_cluster.main.arn]
  }

  # 実行の前に、添付ファイルが受け付けたときのままかを確かめる(GetObject)。
  # 保持期間を過ぎたスレッドと、持ち主のいないファイルを掃除する(DeleteObject)
  statement {
    sid       = "Files"
    actions   = ["s3:GetObject", "s3:DeleteObject"]
    resources = ["${aws_s3_bucket.files.arn}/*"]
  }

  statement {
    sid       = "FilesList"
    actions   = ["s3:ListBucket"]
    resources = [aws_s3_bucket.files.arn]
  }

  statement {
    sid = "MemoryDelete"
    actions = [
      "bedrock-agentcore:ListEvents",
      "bedrock-agentcore:DeleteEvent",
    ]
    resources = [aws_bedrockagentcore_memory.main.arn]
  }
}

resource "aws_iam_role_policy" "worker" {
  name   = "app"
  role   = aws_iam_role.lambda["worker"].id
  policy = data.aws_iam_policy_document.worker.json
}

# ---- 日次の掃除 ----
# 最後の指示から保持期間を過ぎたスレッドを消すために、ワーカーを1日1回呼ぶ。
# ワーカーは、SQS のイベントと、この呼び出し({"task":"cleanup"})を見分ける。

resource "aws_cloudwatch_event_rule" "cleanup" {
  name                = "${var.name}-cleanup"
  description         = "保持期間を過ぎたスレッドを消す"
  schedule_expression = "cron(0 18 * * ? *)" # 日本時間の 3:00
}

resource "aws_cloudwatch_event_target" "cleanup" {
  rule  = aws_cloudwatch_event_rule.cleanup.name
  arn   = aws_lambda_function.worker.arn
  input = jsonencode({ task = "cleanup" })
}

resource "aws_lambda_permission" "cleanup" {
  statement_id  = "AllowCleanupSchedule"
  action        = "lambda:InvokeFunction"
  function_name = aws_lambda_function.worker.function_name
  principal     = "events.amazonaws.com"
  source_arn    = aws_cloudwatch_event_rule.cleanup.arn
}
