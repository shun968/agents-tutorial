#!/usr/bin/env bash
# コンテナ専用の作業用リポジトリ(volume)を、初回だけホストのリポジトリの clone で作る。
# すでにあるときは何もしない(コンテナ側の、まだ push していない作業を消さないため)。
set -euo pipefail

src=/mnt/host-git
dst=/workspaces/agents-tutorial

if [ -e "${dst}/.git/HEAD" ]; then
  exit 0
fi
if [ ! -e "${src}/HEAD" ]; then
  echo "seed-repo: ${src} にホストの .git が見つからない" >&2
  exit 1
fi

# ホストの .git(読み取り専用)は host という名前の remote にする。
# ホストがいまいるブランチが checkout される。未コミットの変更は持ち込まれない
git clone --origin host "${src}" "${dst}"
cd "${dst}"

# push 先はホストと同じ remote にする
url=$(git --git-dir="${src}" config --local --get remote.origin.url || true)
if [ -n "${url}" ]; then
  git remote add origin "${url}"
  git config remote.pushDefault origin
fi

# clone では引き継がれない、ホストのリポジトリの設定を写す
for key in user.name user.email push.default; do
  value=$(git --git-dir="${src}" config --local --get "${key}" || true)
  if [ -n "${value}" ]; then
    git config "${key}" "${value}"
  fi
done

# 以降の git pull の相手を origin にする(届かないときは host のままにする)
branch=$(git branch --show-current)
if [ -n "${url}" ] && [ -n "${branch}" ] && git fetch origin 2> /dev/null \
    && git show-ref --verify --quiet "refs/remotes/origin/${branch}"; then
  git branch --quiet --set-upstream-to="origin/${branch}"
fi

echo "seed-repo: ホストのリポジトリを clone した(ブランチ: ${branch:-なし})"
