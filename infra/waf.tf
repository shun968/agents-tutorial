# CloudFront に付ける WAF。認証の有無にかかわらず、同じ IP アドレスからの大量の要求を断る。
#
# 費用: WAF は、従量課金のままだと固定費(Web ACL が月 5 ドル、ルールが1つ月 1 ドル)がかかる。
# CloudFront の定額プラン(無料のプランあり)に入ると、WAF の費用はプランに含まれる。
# 定額プランは Terraform で設定できないので、apply のあとに、コンソールで配信に設定する(README を参照)。
# 無料のプランで使えるルールは 5 つまで。
#
# 要求のサンプルは記録しない。ヘッダーに利用者のトークンが入るためである。

resource "aws_wafv2_web_acl" "web" {
  provider = aws.us_east_1

  name  = "${var.name}-web"
  scope = "CLOUDFRONT"

  default_action {
    allow {}
  }

  # API への要求。Lambda を動かす回数を抑える
  rule {
    name     = "rate-api"
    priority = 1

    action {
      block {}
    }

    statement {
      rate_based_statement {
        limit                 = var.waf_rate_limit.api
        evaluation_window_sec = 300
        aggregate_key_type    = "IP"

        scope_down_statement {
          byte_match_statement {
            search_string         = "/api/"
            positional_constraint = "STARTS_WITH"

            field_to_match {
              uri_path {}
            }

            text_transformation {
              priority = 0
              type     = "URL_DECODE"
            }
          }
        }
      }
    }

    visibility_config {
      cloudwatch_metrics_enabled = true
      metric_name                = "${var.name}-rate-api"
      sampled_requests_enabled   = false
    }
  }

  # API への要求の、送信元をまたいだ合計。多数の IP アドレスからの要求で、Lambda を動かし続けられないようにする。
  # 数えるのは、トークンのヘッダーが付いた要求だけ。付いていない要求は、CloudFront の関数が断り、Lambda に届かない。
  # 上限に達している間は、ふつうの利用者の API の呼び出しも断られる
  rule {
    name     = "rate-api-total"
    priority = 3

    action {
      block {}
    }

    statement {
      rate_based_statement {
        limit                 = var.waf_rate_limit.api_total
        evaluation_window_sec = 300
        aggregate_key_type    = "CONSTANT"

        scope_down_statement {
          and_statement {
            statement {
              byte_match_statement {
                search_string         = "/api/"
                positional_constraint = "STARTS_WITH"

                field_to_match {
                  uri_path {}
                }

                text_transformation {
                  priority = 0
                  type     = "URL_DECODE"
                }
              }
            }

            statement {
              size_constraint_statement {
                comparison_operator = "GT"
                size                = 0

                field_to_match {
                  single_header {
                    name = "x-id-token"
                  }
                }

                text_transformation {
                  priority = 0
                  type     = "NONE"
                }
              }
            }
          }
        }
      }
    }

    visibility_config {
      cloudwatch_metrics_enabled = true
      metric_name                = "${var.name}-rate-api-total"
      sampled_requests_enabled   = false
    }
  }

  # 画面のファイル(/assets/ 以下)への要求の、送信元をまたいだ合計。
  # でたらめなファイル名は、キャッシュに当たらず、毎回 S3 に届く。その数を抑える。
  # ふつうの利用では、ブラウザーと CloudFront がキャッシュするので、数は少ない
  rule {
    name     = "rate-assets-total"
    priority = 4

    action {
      block {}
    }

    statement {
      rate_based_statement {
        limit                 = var.waf_rate_limit.assets_total
        evaluation_window_sec = 300
        aggregate_key_type    = "CONSTANT"

        scope_down_statement {
          byte_match_statement {
            search_string         = "/assets/"
            positional_constraint = "STARTS_WITH"

            field_to_match {
              uri_path {}
            }

            text_transformation {
              priority = 0
              type     = "URL_DECODE"
            }
          }
        }
      }
    }

    visibility_config {
      cloudwatch_metrics_enabled = true
      metric_name                = "${var.name}-rate-assets-total"
      sampled_requests_enabled   = false
    }
  }

  # 画面のファイルを含む、すべての要求
  rule {
    name     = "rate-all"
    priority = 2

    action {
      block {}
    }

    statement {
      rate_based_statement {
        limit                 = var.waf_rate_limit.all
        evaluation_window_sec = 300
        aggregate_key_type    = "IP"
      }
    }

    visibility_config {
      cloudwatch_metrics_enabled = true
      metric_name                = "${var.name}-rate-all"
      sampled_requests_enabled   = false
    }
  }

  visibility_config {
    cloudwatch_metrics_enabled = true
    metric_name                = "${var.name}-web"
    sampled_requests_enabled   = false
  }
}
