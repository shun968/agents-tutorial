#!/usr/bin/env bash
# Lambda(python3.13、arm64)に置く ZIP を作る。
# 出力: dist/lambda.zip(handler.py と依存を ZIP のルートに置く)
set -euo pipefail
cd "$(dirname "$0")"

rm -rf build dist
mkdir -p build dist

# uv.lock のとおりの版を入れる。boto3 は Lambda のランタイムのものを使う
uv export --frozen --no-dev --no-emit-project --no-hashes --format requirements-txt -o build/requirements.txt >/dev/null
uv pip install \
  --python-platform aarch64-manylinux2014 \
  --python-version 3.13 \
  --target build/package \
  --only-binary=:all: \
  --no-compile \
  -r build/requirements.txt

cp handler.py build/package/

find build/package -name '__pycache__' -type d -prune -exec rm -rf {} +
find build/package -type d -exec chmod 755 {} +
find build/package -type f -exec chmod 644 {} +

(cd build/package && zip -qr -X ../../dist/lambda.zip .)

echo "dist/lambda.zip: $(du -h dist/lambda.zip | cut -f1) (展開後 $(du -sh build/package | cut -f1))"
