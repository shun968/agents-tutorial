# 月の費用がしきい値を超えたら、メールで知らせる。
# 対象はアカウント全体の費用。このサービスだけに絞るには、コスト配分タグの有効化が要る。

resource "aws_budgets_budget" "monthly" {
  name         = "${var.name}-monthly"
  budget_type  = "COST"
  time_unit    = "MONTHLY"
  limit_amount = tostring(max(var.budget_thresholds_usd...))
  limit_unit   = "USD"

  dynamic "notification" {
    for_each = toset(var.budget_thresholds_usd)

    content {
      comparison_operator        = "GREATER_THAN"
      threshold                  = notification.value
      threshold_type             = "ABSOLUTE_VALUE"
      notification_type          = "ACTUAL"
      subscriber_email_addresses = [var.budget_email]
    }
  }
}

# ---- 強制停止(保険) ----
# 実際の請求額が上限を超えたら、エージェントの実行に関わるロールに、拒否のポリシーを自動で付ける。
# 請求額の反映は 8〜12 時間おきなので、超えてから止まるまでに半日ほど遅れる。
# すぐに止めるのは、アプリの側の判定(API の LIMIT_MONTHLY_COST_USD)である。
#
# 対象はアカウント全体の費用なので、このサービス以外の費用でも止まる。
# 止まったあとに再開するには、Budgets のコンソールでアクションを取り消すか、
# 対象のロールから、このポリシーを外す。

data "aws_iam_policy_document" "cost_stop" {
  statement {
    sid    = "DenyAgentExecution"
    effect = "Deny"
    actions = [
      "bedrock:InvokeModel",
      "bedrock:InvokeModelWithResponseStream",
      "bedrock-agentcore:InvokeAgentRuntime",
      "bedrock-agentcore:InvokeGateway",
      "bedrock-agentcore:StartCodeInterpreterSession",
      "bedrock-agentcore:InvokeCodeInterpreter",
    ]
    resources = ["*"]
  }
}

resource "aws_iam_policy" "cost_stop" {
  name        = "${var.name}-cost-stop"
  description = "費用が上限を超えたときに、AWS Budgets が付ける。エージェントの実行を止める"
  policy      = data.aws_iam_policy_document.cost_stop.json
}

locals {
  # 止める対象。Runtime(モデル、ツール、コードの実行)と、ワーカー(Runtime の呼び出し)
  cost_stop_roles = [
    aws_iam_role.runtime.name,
    aws_iam_role.lambda["worker"].name,
  ]
}

data "aws_iam_policy_document" "budgets_assume" {
  statement {
    actions = ["sts:AssumeRole"]

    principals {
      type        = "Service"
      identifiers = ["budgets.amazonaws.com"]
    }

    condition {
      test     = "StringEquals"
      variable = "aws:SourceAccount"
      values   = [local.account_id]
    }

    condition {
      test     = "ArnLike"
      variable = "aws:SourceArn"
      values   = ["arn:aws:budgets::${local.account_id}:budget/*"]
    }
  }
}

resource "aws_iam_role" "budgets_action" {
  name               = "${var.name}-budgets-action"
  assume_role_policy = data.aws_iam_policy_document.budgets_assume.json
}

# Budgets に渡すのは、決めたロールに、決めたポリシーを付け外しする権限だけ
data "aws_iam_policy_document" "budgets_action" {
  statement {
    actions = ["iam:AttachRolePolicy", "iam:DetachRolePolicy"]
    resources = [
      aws_iam_role.runtime.arn,
      aws_iam_role.lambda["worker"].arn,
    ]

    condition {
      test     = "ArnEquals"
      variable = "iam:PolicyARN"
      values   = [aws_iam_policy.cost_stop.arn]
    }
  }
}

resource "aws_iam_role_policy" "budgets_action" {
  name   = "apply-cost-stop"
  role   = aws_iam_role.budgets_action.id
  policy = data.aws_iam_policy_document.budgets_action.json
}

resource "aws_budgets_budget_action" "cost_stop" {
  budget_name        = aws_budgets_budget.monthly.name
  action_type        = "APPLY_IAM_POLICY"
  approval_model     = "AUTOMATIC"
  notification_type  = "ACTUAL"
  execution_role_arn = aws_iam_role.budgets_action.arn

  action_threshold {
    action_threshold_type  = "ABSOLUTE_VALUE"
    action_threshold_value = var.monthly_cost_stop_usd
  }

  definition {
    iam_action_definition {
      policy_arn = aws_iam_policy.cost_stop.arn
      roles      = local.cost_stop_roles
    }
  }

  subscriber {
    address           = var.budget_email
    subscription_type = "EMAIL"
  }

  depends_on = [aws_iam_role_policy.budgets_action]
}
