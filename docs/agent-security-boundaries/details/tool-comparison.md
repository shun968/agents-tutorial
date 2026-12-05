# 2つのツールの対応

| 目的 | Claude Code | Codex CLI |
|---|---|---|
| サンドボックスの既定 | 無効 | 有効 |
| コマンド実行の閉じ込め | `sandbox.enabled` | `sandbox_mode` |
| 特定ファイルの読み取り禁止 | `Read(...)` の deny + `sandbox.filesystem.denyRead` | `permissions.<name>.filesystem` の `deny`(ベータ) |
| 通信先の制限 | `sandbox.network.allowedDomains` | `permissions.<name>.network.domains` + `features.network_proxy` |
| コマンド単位の許可・確認 | `permissions.allow` / `ask` / `deny` | `.rules` の `prefix_rule` + `approval_policy`。`allow` はサンドボックス外での実行になる |
| 環境変数の遮断 | `sandbox.credentials.envVars` | `shell_environment_policy` |
| 任意条件での拒否 | PreToolUse フック | hooks(`features.hooks`) |
| 全確認の省略 | `--dangerously-skip-permissions` | `--yolo` |
| 管理者による固定 | `/etc/claude-code/managed-settings.json` | `/etc/codex/requirements.toml` |
| プロジェクト設定の信頼 | 信頼前は `allow` が無効。`deny` と `ask` は有効 | 信頼前はプロジェクト設定をすべて無視 |
| 指示ファイル(強制力なし) | `CLAUDE.md` | `AGENTS.md` |

---

[結論と全体像へ戻る](../README.md)
