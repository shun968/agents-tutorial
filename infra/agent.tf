# AgentCore。Runtime(エージェント本体)、Memory(スレッドの中の短期記憶)、
# Gateway(自作ツールを MCP として公開)、Code Interpreter(LLM が書いたコードの実行)。
#
# IAM のアクション名は、公式ページと突き合わせていない。apply と動作確認で確かめる。

data "aws_iam_policy_document" "agentcore_assume" {
  statement {
    actions = ["sts:AssumeRole"]

    principals {
      type        = "Service"
      identifiers = ["bedrock-agentcore.amazonaws.com"]
    }

    condition {
      test     = "StringEquals"
      variable = "aws:SourceAccount"
      values   = [local.account_id]
    }

    condition {
      test     = "ArnLike"
      variable = "aws:SourceArn"
      values   = ["arn:aws:bedrock-agentcore:${var.region}:${local.account_id}:*"]
    }
  }
}

# ---- Memory ----
# 長期記憶の方式(strategy)は足さない。短期記憶(イベント)だけを使う

resource "aws_bedrockagentcore_memory" "main" {
  name                  = local.name_us
  description           = "スレッドの中のやりとり"
  event_expiry_duration = var.limits.thread_retention_days
}

# ---- Code Interpreter ----
# SANDBOX は、外部への通信ができない

resource "aws_bedrockagentcore_code_interpreter" "main" {
  name        = local.name_us
  description = "LLM が書いたコードの実行"

  network_configuration {
    network_mode = "SANDBOX"
  }
}

# ---- Gateway と自作ツール ----

resource "aws_iam_role" "gateway" {
  name               = "${var.name}-gateway"
  assume_role_policy = data.aws_iam_policy_document.agentcore_assume.json
}

data "aws_iam_policy_document" "gateway" {
  statement {
    actions   = ["lambda:InvokeFunction"]
    resources = [aws_lambda_function.tools.arn]
  }
}

resource "aws_iam_role_policy" "gateway" {
  name   = "invoke-tools"
  role   = aws_iam_role.gateway.id
  policy = data.aws_iam_policy_document.gateway.json
}

# 受信の認証は IAM(SigV4)にしている。呼ぶのは Runtime のロールだけ。
# 要件の「Identity を Gateway 側の認証で使う」(JWT)にするには、トークンの発行元と
# シークレットの保管が要り、固定費が出るため、ここでは採っていない
resource "aws_bedrockagentcore_gateway" "main" {
  name            = var.name
  description     = "自作ツールを MCP として公開する"
  role_arn        = aws_iam_role.gateway.arn
  authorizer_type = "AWS_IAM"
  protocol_type   = "MCP"

  depends_on = [aws_iam_role_policy.gateway]
}

# スレッドの ID は、LLM に決めさせない。モデルに見せるのは、エージェントの中の包みのツール
# (file_id だけを受け取る)で、包みが、ワーカーから受け取ったスレッドの ID を付けて Gateway を呼ぶ
resource "aws_bedrockagentcore_gateway_target" "tools" {
  name               = "file-tools"
  gateway_identifier = aws_bedrockagentcore_gateway.main.gateway_id
  description        = "ファイルの基本情報と、PDF からのテキスト抽出"

  credential_provider_configuration {
    gateway_iam_role {}
  }

  target_configuration {
    mcp {
      lambda {
        lambda_arn = aws_lambda_function.tools.arn

        tool_schema {
          inline_payload {
            name        = "get_file_info"
            description = "添付ファイルの基本情報を返す。PDF はページ数とメタデータ、PNG は大きさ"

            input_schema {
              type = "object"

              property {
                name        = "thread_id"
                type        = "string"
                description = "スレッドの ID。エージェントのコードが付ける"
                required    = true
              }

              property {
                name        = "file_id"
                type        = "string"
                description = "添付ファイルの ID"
                required    = true
              }
            }
          }

          inline_payload {
            name        = "extract_pdf_text"
            description = "PDF からテキストを取り出す"

            input_schema {
              type = "object"

              property {
                name        = "thread_id"
                type        = "string"
                description = "スレッドの ID。エージェントのコードが付ける"
                required    = true
              }

              property {
                name        = "file_id"
                type        = "string"
                description = "添付ファイルの ID"
                required    = true
              }

              property {
                name        = "first_page"
                type        = "integer"
                description = "最初のページ(1 から数える)。省略すると先頭から"
              }

              property {
                name        = "last_page"
                type        = "integer"
                description = "最後のページ。省略すると末尾まで"
              }
            }
          }
        }
      }
    }
  }
}

resource "aws_lambda_function" "tools" {
  function_name = "${var.name}-tools"
  role          = aws_iam_role.lambda["tools"].arn
  runtime       = "python3.13"
  architectures = ["arm64"]
  handler       = "handler.handler"
  memory_size   = 1024
  timeout       = 60

  filename         = coalesce(var.tools_zip, data.archive_file.placeholder_tools.output_path)
  source_code_hash = var.tools_zip != null ? filebase64sha256(var.tools_zip) : data.archive_file.placeholder_tools.output_base64sha256

  environment {
    variables = {
      FILES_BUCKET         = aws_s3_bucket.files.bucket
      LIMIT_PDF_MAX_PAGES  = tostring(var.limits.pdf_max_pages)
      LIMIT_FILE_MAX_BYTES = tostring(var.limits.file_max_bytes)
    }
  }

  depends_on = [aws_cloudwatch_log_group.lambda, aws_iam_role_policy.lambda_logs]
}

data "aws_iam_policy_document" "tools" {
  statement {
    sid       = "FilesRead"
    actions   = ["s3:GetObject"]
    resources = ["${aws_s3_bucket.files.arn}/threads/*"]
  }

  statement {
    sid       = "FilesList"
    actions   = ["s3:ListBucket"]
    resources = [aws_s3_bucket.files.arn]
  }
}

resource "aws_iam_role_policy" "tools" {
  name   = "app"
  role   = aws_iam_role.lambda["tools"].id
  policy = data.aws_iam_policy_document.tools.json
}

# ---- Runtime ----

resource "aws_iam_role" "runtime" {
  name               = "${var.name}-runtime"
  assume_role_policy = data.aws_iam_policy_document.agentcore_assume.json

  # AWS Budgets が付けた拒否のポリシー(budgets.tf)が残っていても、消せるようにする
  force_detach_policies = true
}

data "aws_iam_policy_document" "runtime" {
  statement {
    sid       = "Artifact"
    actions   = ["s3:GetObject", "s3:GetObjectVersion"]
    resources = ["${aws_s3_bucket.artifacts.arn}/agent/*"]
  }

  # 日本の地域プロファイルは、東京か大阪で処理する
  statement {
    sid = "Model"
    actions = [
      "bedrock:InvokeModel",
      "bedrock:InvokeModelWithResponseStream",
    ]
    resources = [
      "arn:aws:bedrock:${var.region}:${local.account_id}:inference-profile/${var.model_id}*",
      "arn:aws:bedrock:ap-northeast-1::foundation-model/anthropic.claude-haiku-*",
      "arn:aws:bedrock:ap-northeast-3::foundation-model/anthropic.claude-haiku-*",
    ]
  }

  statement {
    sid = "Memory"
    actions = [
      "bedrock-agentcore:CreateEvent",
      "bedrock-agentcore:GetEvent",
      "bedrock-agentcore:ListEvents",
    ]
    resources = [aws_bedrockagentcore_memory.main.arn]
  }

  statement {
    sid       = "Gateway"
    actions   = ["bedrock-agentcore:InvokeGateway"]
    resources = [aws_bedrockagentcore_gateway.main.gateway_arn]
  }

  statement {
    sid = "CodeInterpreter"
    actions = [
      "bedrock-agentcore:StartCodeInterpreterSession",
      "bedrock-agentcore:InvokeCodeInterpreter",
      "bedrock-agentcore:StopCodeInterpreterSession",
      "bedrock-agentcore:GetCodeInterpreterSession",
    ]
    resources = [aws_bedrockagentcore_code_interpreter.main.code_interpreter_arn]
  }

  # 添付ファイルを、モデルや Code Interpreter に渡すために読む
  statement {
    sid       = "FilesRead"
    actions   = ["s3:GetObject"]
    resources = ["${aws_s3_bucket.files.arn}/threads/*"]
  }

  # 可観測性(公式ページの実行ロールの例に合わせる)
  statement {
    sid = "Traces"
    actions = [
      "xray:PutTraceSegments",
      "xray:PutTelemetryRecords",
      "xray:GetSamplingRules",
      "xray:GetSamplingTargets",
    ]
    resources = ["*"]
  }

  statement {
    sid       = "Metrics"
    actions   = ["cloudwatch:PutMetricData"]
    resources = ["*"]

    condition {
      test     = "StringEquals"
      variable = "cloudwatch:namespace"
      values   = ["bedrock-agentcore"]
    }
  }

  statement {
    sid = "Logs"
    actions = [
      "logs:CreateLogGroup",
      "logs:CreateLogStream",
      "logs:PutLogEvents",
      "logs:DescribeLogGroups",
      "logs:DescribeLogStreams",
    ]
    resources = ["arn:aws:logs:${var.region}:${local.account_id}:log-group:/aws/bedrock-agentcore/runtimes/*"]
  }
}

resource "aws_iam_role_policy" "runtime" {
  name   = "app"
  role   = aws_iam_role.runtime.id
  policy = data.aws_iam_policy_document.runtime.json
}

# 受信の認証を指定しないと、IAM(SigV4)になる。呼ぶのはワーカーの Lambda だけ。
# ECR を使わず、S3 の ZIP から作る
resource "aws_bedrockagentcore_agent_runtime" "main" {
  agent_runtime_name = local.name_us
  description        = "ファイルを検証するエージェント"
  role_arn           = aws_iam_role.runtime.arn

  agent_runtime_artifact {
    code_configuration {
      entry_point = ["main.py"]
      runtime     = "PYTHON_3_13"

      code {
        s3 {
          bucket     = aws_s3_object.agent.bucket
          prefix     = aws_s3_object.agent.key
          version_id = aws_s3_object.agent.version_id
        }
      }
    }
  }

  network_configuration {
    network_mode = "PUBLIC"
  }

  protocol_configuration {
    server_protocol = "HTTP"
  }

  # 使っていないセッションを早めに終わらせ、課金される時間を抑える
  lifecycle_configuration {
    idle_runtime_session_timeout = 300
    max_lifetime                 = 900
  }

  environment_variables = {
    MODEL_ID            = var.model_id
    MEMORY_ID           = aws_bedrockagentcore_memory.main.id
    GATEWAY_URL         = aws_bedrockagentcore_gateway.main.gateway_url
    CODE_INTERPRETER_ID = aws_bedrockagentcore_code_interpreter.main.code_interpreter_id
    FILES_BUCKET        = aws_s3_bucket.files.bucket
    LIMIT_CODE_RUNS     = tostring(var.limits.code_runs_per_run)
    LIMIT_TOOL_CALLS    = tostring(var.limits.tool_calls_per_run)
    LIMIT_MODEL_TURNS   = tostring(var.limits.model_turns_per_run)
    LIMIT_TOTAL_TOKENS  = tostring(var.limits.total_tokens_per_run)

    # ワーカーが打ち切るより少し前に、エージェントが自分で終わる
    RUN_DEADLINE_SECONDS = tostring(var.run_timeout_seconds - 30)
  }

  depends_on = [aws_iam_role_policy.runtime]
}
