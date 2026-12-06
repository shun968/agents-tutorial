#!/usr/bin/env bash
# AgentCore Runtime に置く ZIP を作る。依存は Linux arm64 / CPython 3.13 のホイールを入れる。
# 出力: dist/agent.zip(main.py と依存を ZIP のルートに置く)
set -euo pipefail
cd "$(dirname "$0")"

rm -rf build dist
mkdir -p build dist

# uv.lock のとおりの版を入れる
uv export --frozen --no-dev --no-emit-project --no-hashes --format requirements-txt -o build/requirements.txt >/dev/null
uv pip install \
  --python-platform aarch64-manylinux2014 \
  --python-version 3.13 \
  --target build/package \
  --only-binary=:all: \
  --no-compile \
  -r build/requirements.txt

cp main.py build/package/
cp -r checker build/package/

# バイトコードは入れない。権限は、ファイル 644、ディレクトリと実行ファイル 755 にそろえる
find build/package -name '__pycache__' -type d -prune -exec rm -rf {} +
find build/package -type d -exec chmod 755 {} +
find build/package -type f ! -perm -u+x -exec chmod 644 {} +
find build/package -type f -perm -u+x -exec chmod 755 {} +

(cd build/package && zip -qr -X ../../dist/agent.zip .)

echo "dist/agent.zip: $(du -h dist/agent.zip | cut -f1) (展開後 $(du -sh build/package | cut -f1))"
