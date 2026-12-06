variable "name" {
  description = "リソース名の接頭辞。小文字の英数字とハイフン"
  type        = string
  default     = "file-checker"

  validation {
    condition     = can(regex("^[a-z][a-z0-9-]{1,30}$", var.name))
    error_message = "小文字の英字で始め、小文字の英数字とハイフンだけを使う。"
  }
}

variable "region" {
  description = "構築先のリージョン"
  type        = string
  default     = "ap-northeast-1"
}

# ---- 認証 ----

variable "google_client_id" {
  description = "Google の OAuth クライアント ID"
  type        = string
}

variable "google_client_secret" {
  description = "Google の OAuth クライアントシークレット"
  type        = string
  sensitive   = true
}

variable "user_groups" {
  description = "Cognito のグループ名。どれかに入っている利用者だけを、API が受け付ける"
  type        = set(string)
  default     = ["members"]
}

variable "local_dev_origin" {
  description = "手元での画面の開発に使うオリジン。使わない場合は null"
  type        = string
  default     = "http://localhost:5173"
}

# ---- 費用 ----

variable "budget_email" {
  description = "費用の通知を受け取るメールアドレス"
  type        = string
}

variable "budget_thresholds_usd" {
  description = "通知する月額(ドル)。最大の値が予算の額になる"
  type        = list(number)
  default     = [3, 7]
}

variable "monthly_cost_stop_usd" {
  description = "月の費用がこの額(ドル)に達したら、新しい実行を止める。アプリの推定と、AWS Budgets の実績の両方で使う"
  type        = number
  default     = 7
}

variable "user_cost_share" {
  description = "月の費用の上限のうち、1人が使える割合。1人だけで全員の利用を止められないようにする"
  type        = number
  default     = 0.5

  validation {
    condition     = var.user_cost_share > 0 && var.user_cost_share <= 1
    error_message = "0 より大きく、1 以下にする。"
  }
}

variable "cost_estimate" {
  description = "アプリが月の費用を推定するための単価(ドル)。Bedrock の実際の単価に合わせて直す"
  type = object({
    input_per_mtok   = number
    output_per_mtok  = number
    per_run_overhead = number
    reserve_per_run  = number
  })
  default = {
    input_per_mtok   = 0.11  # 入力 100 万トークンあたり(地域プロファイルの 10% 増しを含む)
    output_per_mtok  = 0.55  # 出力 100 万トークンあたり
    per_run_overhead = 0.005 # 1回の実行の、モデル以外の費用(Runtime、Code Interpreter など)
    reserve_per_run  = 0.15  # トークン量が分からない実行に見込む額。1回の実行の上限いっぱいの費用に合わせる
  }
}

# ---- モデルと利用量の上限 ----

variable "model_id" {
  description = "Bedrock の推論プロファイルの ID"
  type        = string
  default     = "jp.anthropic.claude-haiku-5-5"
}

variable "limits" {
  description = "利用量の上限。Lambda の環境変数として渡す"
  type = object({
    daily_runs_per_user   = number
    monthly_runs_total    = number
    runs_per_thread       = number
    threads_per_user      = number
    files_per_thread      = number
    file_max_bytes        = number
    pdf_max_pages         = number
    code_runs_per_run     = number
    tool_calls_per_run    = number
    model_turns_per_run   = number
    total_tokens_per_run  = number
    thread_retention_days = number
  })
  default = {
    daily_runs_per_user   = 10
    monthly_runs_total    = 300
    runs_per_thread       = 10
    threads_per_user      = 20
    files_per_thread      = 5
    file_max_bytes        = 10485760
    pdf_max_pages         = 20
    code_runs_per_run     = 5
    tool_calls_per_run    = 15
    model_turns_per_run   = 20
    total_tokens_per_run  = 600000
    thread_retention_days = 30
  }
}

variable "run_timeout_seconds" {
  description = "1回の実行の上限時間"
  type        = number
  default     = 300
}

variable "waf_rate_limit" {
  description = "同じ IP アドレスから、5分間に受け付ける要求の数。超えた分は、WAF が断る"
  type = object({
    api          = number # /api/ 以下。画面は、実行中のスレッドを開いている間、5分間に 100 回ほど呼ぶ
    all          = number # 画面のファイルを含む全体
    api_total    = number # /api/ 以下の、すべての IP アドレスの合計(トークンのヘッダーが付いた要求)
    assets_total = number # /assets/ 以下の、すべての IP アドレスの合計
  })
  default = {
    api          = 900
    all          = 2000
    api_total    = 3000
    assets_total = 3000
  }

  validation {
    condition     = var.waf_rate_limit.api >= 10 && var.waf_rate_limit.all >= 10 && var.waf_rate_limit.api_total >= 10 && var.waf_rate_limit.assets_total >= 10
    error_message = "WAF の下限は 10。"
  }
}

variable "api_reserved_concurrency" {
  description = "API の Lambda が同時に動く数の上限。null なら置かない。アカウントの同時実行数の枠が小さいと設定できないので、既定は null"
  type        = number
  default     = null
}

# ---- 成果物 ----
# null のままだと、infra/placeholder/ の仮のコードを使う。
# アプリをビルドしたら、ZIP のパスを渡す。

variable "api_zip" {
  description = "apps/api の Lambda の ZIP。ハンドラーは index.handler"
  type        = string
  default     = null
}

variable "worker_zip" {
  description = "apps/worker の Lambda の ZIP。ハンドラーは index.handler"
  type        = string
  default     = null
}

variable "tools_zip" {
  description = "apps/tools の Lambda の ZIP。ハンドラーは handler.handler"
  type        = string
  default     = null
}

variable "agent_zip" {
  description = "apps/agent の ZIP(依存パッケージを含む)。入口は main.py"
  type        = string
  default     = null
}

# ---- 保護 ----

variable "deletion_protection" {
  description = "DSQL のクラスターの削除保護"
  type        = bool
  default     = true
}
