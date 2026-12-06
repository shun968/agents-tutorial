# 添付ファイルと、エージェントの成果物を置くバケット。

resource "aws_s3_bucket" "files" {
  bucket = local.files_bucket_name
}

resource "aws_s3_bucket_public_access_block" "files" {
  bucket = aws_s3_bucket.files.id

  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

# 画面から、署名付き URL でアップロードと表示を行う
resource "aws_s3_bucket_cors_configuration" "files" {
  bucket = aws_s3_bucket.files.id

  cors_rule {
    allowed_origins = local.allowed_origins
    allowed_methods = ["GET", "PUT", "POST"]
    allowed_headers = ["*"]
    max_age_seconds = 3600
  }
}

# スレッドの保持期間(最後の指示から 30 日)は、作成日からの日数では表せないため、
# ライフサイクルではなく、日次の掃除(queue.tf)で消す
resource "aws_s3_bucket_lifecycle_configuration" "files" {
  bucket = aws_s3_bucket.files.id

  rule {
    id     = "abort-incomplete-uploads"
    status = "Enabled"

    filter {}

    abort_incomplete_multipart_upload {
      days_after_initiation = 1
    }
  }

  # 画面からのアップロードは、いったん uploads/ に入る。API が中身を確かめて threads/ に写し、
  # エージェントとツールは threads/ だけを読む。受け付けが済まなかったものと、
  # スレッドを消したあとに届いたものは、ここで消える
  rule {
    id     = "expire-staged-uploads"
    status = "Enabled"

    filter {
      prefix = "uploads/"
    }

    expiration {
      days = 1
    }
  }
}

# ---- エージェントの成果物 ----

resource "aws_s3_bucket" "artifacts" {
  bucket        = "${var.name}-artifacts-${local.suffix}"
  force_destroy = true
}

resource "aws_s3_bucket_public_access_block" "artifacts" {
  bucket = aws_s3_bucket.artifacts.id

  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

# 版の ID を Runtime に渡し、ZIP が変わったら Runtime を更新させる
resource "aws_s3_bucket_versioning" "artifacts" {
  bucket = aws_s3_bucket.artifacts.id

  versioning_configuration {
    status = "Enabled"
  }
}

resource "aws_s3_bucket_lifecycle_configuration" "artifacts" {
  bucket = aws_s3_bucket.artifacts.id

  rule {
    id     = "expire-old-versions"
    status = "Enabled"

    filter {}

    noncurrent_version_expiration {
      noncurrent_days = 7
    }
  }
}

resource "aws_s3_object" "agent" {
  bucket = aws_s3_bucket.artifacts.id
  key    = "agent/agent.zip"

  source      = coalesce(var.agent_zip, data.archive_file.placeholder_agent.output_path)
  source_hash = var.agent_zip != null ? filemd5(var.agent_zip) : data.archive_file.placeholder_agent.output_md5

  depends_on = [aws_s3_bucket_versioning.artifacts]
}
