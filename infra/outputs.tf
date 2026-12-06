output "web_url" {
  description = "画面の URL"
  value       = local.web_origin
}

output "api_url" {
  description = "API の URL"
  value       = aws_apigatewayv2_api.main.api_endpoint
}

output "google_redirect_uri" {
  description = "Google の OAuth クライアントの「承認済みのリダイレクト URI」に登録する値"
  value       = "https://${aws_cognito_user_pool_domain.main.domain}.auth.${var.region}.amazoncognito.com/oauth2/idpresponse"
}

output "google_javascript_origin" {
  description = "Google の OAuth クライアントの「承認済みの JavaScript 生成元」に登録する値"
  value       = "https://${aws_cognito_user_pool_domain.main.domain}.auth.${var.region}.amazoncognito.com"
}

output "user_pool_id" {
  description = "招待のときに、コンソールで開くユーザープール"
  value       = aws_cognito_user_pool.main.id
}

output "user_pool_client_id" {
  value = aws_cognito_user_pool_client.web.id
}

output "web_bucket" {
  description = "画面の成果物を置くバケット"
  value       = aws_s3_bucket.web.bucket
}

output "web_distribution_id" {
  description = "画面を配り直したあとに、キャッシュを消す対象"
  value       = aws_cloudfront_distribution.web.id
}

output "files_bucket" {
  value = aws_s3_bucket.files.bucket
}

output "dsql_endpoint" {
  value = local.dsql_endpoint
}

output "lambda_role_arns" {
  description = "DSQL のロールとの対応付け(AWS IAM GRANT)に使う"
  value       = { for k, r in aws_iam_role.lambda : k => r.arn }
}

output "agent_runtime_arn" {
  value = aws_bedrockagentcore_agent_runtime.main.agent_runtime_arn
}

output "gateway_url" {
  value = aws_bedrockagentcore_gateway.main.gateway_url
}

output "memory_id" {
  value = aws_bedrockagentcore_memory.main.id
}

output "runs_dlq_url" {
  description = "失敗した実行が移るキュー"
  value       = aws_sqs_queue.runs_dlq.url
}
