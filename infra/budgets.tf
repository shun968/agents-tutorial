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
