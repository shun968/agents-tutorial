# Aurora DSQL。使っていない間の料金がかからない。VPC は使わず、公開のエンドポイントに IAM で接続する。
#
# テーブルとデータベースのロールは、Terraform では作らない(SQL で作る)。
# Lambda のロールには dsql:DbConnect だけを渡す。admin として接続する dsql:DbConnectAdmin は渡さない。
# データベースの側で、次の対応付けが要る(ロール名は、Lambda の環境変数 DSQL_DB_ROLE と揃える):
#
#   CREATE ROLE api WITH LOGIN;
#   AWS IAM GRANT api TO '<api の Lambda のロールの ARN>';
#   CREATE ROLE worker WITH LOGIN;
#   AWS IAM GRANT worker TO '<worker の Lambda のロールの ARN>';
#
# DSQL に行レベルセキュリティはない。利用者ごとの分離は、Lambda のコードで判定する。

resource "aws_dsql_cluster" "main" {
  deletion_protection_enabled = var.deletion_protection

  tags = {
    Name = var.name
  }
}
