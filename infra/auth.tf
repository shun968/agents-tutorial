# Google でログインする。誰の Google アカウントでもログインはでき、プロファイルが作られる。
# 招待した人だけを、管理者がコンソールでグループに入れる。API が、グループにいない利用者を拒否する。

resource "aws_cognito_user_pool" "main" {
  name = var.name

  # パスワードでの自己登録を受け付けない。Google でのログインには効かない
  # (この設定のまま、初回のログインでプロファイルが作られることを、実機で確かめた。2026-12-06)
  admin_create_user_config {
    allow_admin_create_user_only = true
  }
}

resource "aws_cognito_identity_provider" "google" {
  user_pool_id  = aws_cognito_user_pool.main.id
  provider_name = "Google"
  provider_type = "Google"

  provider_details = {
    client_id        = var.google_client_id
    client_secret    = var.google_client_secret
    authorize_scopes = "openid email profile"
  }

  attribute_mapping = {
    username = "sub"
    email    = "email"
    name     = "name"
  }

  lifecycle {
    # Cognito が自動で足す項目(トークンの URL など)で、差分が出続けるのを避ける
    ignore_changes = [provider_details]
  }
}

# 接頭辞つきのドメインは無料。独自ドメインは使わない
resource "aws_cognito_user_pool_domain" "main" {
  domain       = "${var.name}-${local.suffix}"
  user_pool_id = aws_cognito_user_pool.main.id
}

resource "aws_cognito_user_pool_client" "web" {
  name         = "${var.name}-web"
  user_pool_id = aws_cognito_user_pool.main.id

  # ブラウザーで動くので、シークレットを持たせない。認可コードと PKCE を使う
  generate_secret                      = false
  allowed_oauth_flows_user_pool_client = true
  allowed_oauth_flows                  = ["code"]
  allowed_oauth_scopes                 = ["openid", "email", "profile"]
  supported_identity_providers         = [aws_cognito_identity_provider.google.provider_name]
  explicit_auth_flows                  = ["ALLOW_REFRESH_TOKEN_AUTH"]

  callback_urls = [for o in local.allowed_origins : "${o}/callback"]
  logout_urls   = local.allowed_origins

  # グループに入れた直後は、トークンを取り直すまで反映されない。アクセストークンは短くする
  access_token_validity  = 60
  id_token_validity      = 60
  refresh_token_validity = 30

  token_validity_units {
    access_token  = "minutes"
    id_token      = "minutes"
    refresh_token = "days"
  }
}

resource "aws_cognito_user_group" "main" {
  for_each = var.user_groups

  name         = each.value
  user_pool_id = aws_cognito_user_pool.main.id
}
