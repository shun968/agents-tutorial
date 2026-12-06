#!/usr/bin/env bash
# agent コンテナの中で実行し、出口がプロキシだけになっていることを確かめる。
# ホストにある原本を、標準入力で渡して実行する(コンテナの中の写しは、エージェントが書き換えられる)。
#   docker compose -f container/compose.yaml exec -T agent \
#     bash -s < container/verify.sh
set -u

failed=0

# expect <ok|ng> <説明> <コマンド...>
expect() {
  local want="$1" desc="$2"
  shift 2
  local got=ng
  if "$@" > /dev/null 2>&1; then
    got=ok
  fi
  if [ "${got}" = "${want}" ]; then
    echo "PASS: ${desc}"
  else
    echo "FAIL: ${desc}(期待 ${want}、結果 ${got})"
    failed=1
  fi
}

# 名前解決の結果が1件でも返れば成功とする。
# dig は到達できないときの診断(; で始まる行)も標準出力へ出すので、それは結果に数えない
resolves() {
  dig +short +time=3 +tries=1 "$@" 2> /dev/null | grep -qv '^;'
}

expect ok "プロキシ経由で、許可した api.github.com へ届く" \
  curl -fsS --max-time 10 https://api.github.com/zen
expect ng "プロキシ経由で、許可していない example.com へ届かない" \
  curl -fsS --max-time 10 https://example.com
expect ng "プロキシを通さずに、api.github.com へ届かない" \
  curl -fsS --noproxy '*' --max-time 5 https://api.github.com/zen
expect ng "プロキシを通さずに、IP アドレス(1.1.1.1)へ届かない" \
  curl -fsS --noproxy '*' --max-time 5 https://1.1.1.1
expect ng "コンテナ内から外部のドメインを名前解決できない" \
  resolves example.com
expect ng "外部のネームサーバー(1.1.1.1)へ問い合わせられない" \
  resolves @1.1.1.1 example.com
expect ng "SSH エージェントのソケットが渡っていない" \
  test -n "${SSH_AUTH_SOCK:-}"
expect ng "ホストの credential.helper が渡っていない(利用者の設定)" \
  git config --global --get-regexp '^credential\..*helper$'
expect ng "ホストの credential.helper が渡っていない(リポジトリの設定)" \
  git -C /workspaces/agents-tutorial config --local --get-regexp '^credential\..*helper$'
expect ok "git の認証に使うのは、コンテナ内の gh だけである" \
  test "$(git config --system --get-regexp '^credential\..*helper$' | tr -s '\n' ' ')" \
  = "credential.https://github.com.helper credential.https://github.com.helper !/usr/bin/gh auth git-credential "
expect ng "sudo で root になれない" \
  sudo -n true
expect ok "no-new-privileges が付いている" \
  grep -q '^NoNewPrivs:[[:space:]]*1$' /proc/self/status
expect ok "bubblewrap が /proc を新しくマウントして起動する" \
  bwrap --ro-bind / / --unshare-all --dev /dev --proc /proc true
expect ok "Claude Code の管理設定で、サンドボックスが有効になっている" \
  jq -e '.sandbox.enabled == true and .sandbox.allowUnsandboxedCommands == false' \
  /etc/claude-code/managed-settings.json
expect ng "Claude Code の管理設定を書き換えられない" \
  test -w /etc/claude-code/managed-settings.json
# 作業用のリポジトリはコンテナ専用の volume に置き、ホストの作業ツリーは渡していない。
# ホストから渡すのは、clone の元にする .git(読み取り専用)だけである
expect ok "作業用のリポジトリが、コンテナ専用の volume である" \
  grep -q 'volumes/agents-tutorial-workspace/_data /workspaces/agents-tutorial ' /proc/self/mountinfo
expect ok "コンテナ専用のリポジトリで git が動く" \
  git -C /workspaces/agents-tutorial rev-parse HEAD
expect ng "ホストの .git(clone の元)を書き換えられない" \
  touch /mnt/host-git/.verify-probe
expect ok "ホストから渡しているディレクトリは、読み取り専用の .git だけである" \
  test "$(awk '$4 != "/" && $4 !~ /\/(volumes|containers)\// && $4 !~ /docker-init$/ { print $5, substr($6, 1, 2) }' /proc/self/mountinfo)" \
  = "/mnt/host-git ro"

if [ "${failed}" -ne 0 ]; then
  echo "確認に失敗した項目がある" >&2
  exit 1
fi
echo "すべての確認に通った"
