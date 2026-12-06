# エージェント(Claude Code と Codex CLI)を動かすコンテナのイメージ。
# 通信の制御はこのコンテナでは行わない。出口は proxy コンテナだけになる(compose.yaml)。
# ネットワークを使うインストールはビルド時に済ませ、実行時の許可ドメインを増やさない。

FROM mcr.microsoft.com/devcontainers/base:ubuntu-24.04

# curl/dnsutils は verify.sh での確認に使う(curl はビルド時のインストールにも使う)。
# bubblewrap/socat は Claude Code と Codex のサンドボックスに必要。
# python3/python3-defusedxml は aws-architecture-diagram スキルのスクリプトと、
# docs 配下の図の生成スクリプトに必要。defusedxml を apt で入れるのは、
# 実行時に PyPI へ取りに行かず、許可ドメインを増やさないため
RUN apt-get update && apt-get install -y --no-install-recommends \
        bubblewrap \
        ca-certificates \
        curl \
        dnsutils \
        gh \
        jq \
        python3 \
        python3-defusedxml \
        socat \
    && rm -rf /var/lib/apt/lists/*

# base イメージの無条件 sudo を外し、コンテナ内で root を取れないようにする
RUN rm -f /etc/sudoers.d/vscode /etc/sudoers.d/nopasswd

# 認証情報用 named volume のマウント先
RUN mkdir -p /home/vscode/.claude /home/vscode/.codex /home/vscode/.config/gh \
    && chown -R vscode:vscode /home/vscode/.claude /home/vscode/.codex /home/vscode/.config

# コンテナ専用の作業用リポジトリ(named volume)のマウント先。ホストの作業ツリーは
# コンテナに渡さず、起動時に seed-repo.sh が初回だけホストのリポジトリを clone する
RUN mkdir -p /workspaces/agents-tutorial \
    && chown vscode:vscode /workspaces/agents-tutorial
COPY seed-repo.sh /usr/local/bin/seed-repo
RUN chmod 755 /usr/local/bin/seed-repo

# Codex CLI。バージョンを固定し、公式リリースのチェックサムで検証して入れる。
# ~/.codex は volume で隠れるため /opt に置く(root 所有なので自己更新はされない)
ARG CODEX_VERSION=0.174.0
RUN arch="$(uname -m)" \
    && case "${arch}" in \
         x86_64 | aarch64) ;; \
         *) echo "未対応のアーキテクチャのためCodexを入れられない: ${arch}" >&2; exit 1 ;; \
       esac \
    && pkg="codex-package-${arch}-unknown-linux-musl.tar.gz" \
    && base="https://github.com/openai/codex/releases/download/rust-v${CODEX_VERSION}" \
    && cd /tmp \
    && curl -fsSL -O "${base}/${pkg}" \
    && curl -fsSL -O "${base}/codex-package_SHA256SUMS" \
    && grep " ${pkg}\$" codex-package_SHA256SUMS | sha256sum -c - \
    && mkdir -p /opt/codex \
    && tar -xzf "${pkg}" -C /opt/codex --no-same-owner \
    && ln -s /opt/codex/bin/codex /usr/local/bin/codex \
    && rm -f "${pkg}" codex-package_SHA256SUMS \
    && codex --version

# git の HTTPS 通信の認証には、コンテナ内の gh が持つトークンだけを使う。
# ホームの設定(~/.gitconfig)は volume の外でコンテナの作り直しで消えるため、
# システムの設定に書く。1行目の空の helper は、ほかの helper を引き継がないための指定
RUN git config --system credential.https://github.com.helper "" \
    && git config --system --add credential.https://github.com.helper "!/usr/bin/gh auth git-credential"

# Claude Code のサンドボックスの設定。root 所有の管理設定として置き、エージェントから
# 書き換えられないようにする。allowAllUnixSockets は、ホストの AppArmor が
# サンドボックス内の seccomp の適用(入れ子のユーザー名前空間)を拒否するために必要
COPY managed-settings.json /etc/claude-code/managed-settings.json
RUN chmod 644 /etc/claude-code/managed-settings.json

# Claude Code
USER vscode
RUN curl -fsSL https://claude.ai/install.sh | bash
ENV PATH="/home/vscode/.local/bin:${PATH}"
USER root
