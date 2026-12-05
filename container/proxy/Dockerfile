# エージェント用コンテナの唯一の出口になるプロキシ。
# 設定と許可ドメインはイメージに入れる。変更は再ビルドで反映される
# (エージェント用コンテナからは、このコンテナの中身を書き換えられない)

FROM ubuntu:24.04

RUN apt-get update && apt-get install -y --no-install-recommends squid \
    && rm -rf /var/lib/apt/lists/*

COPY squid.conf /etc/squid/squid.conf
COPY allowed-domains.txt /etc/squid/allowed-domains.txt

EXPOSE 3128

# -N: デーモン化しない。-d 1: 起動時のエラーを標準エラーへ出す
CMD ["squid", "-N", "-d", "1"]
