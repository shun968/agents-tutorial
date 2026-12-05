# 取得元

- リポジトリ: https://github.com/awslabs/agent-plugins (Apache-2.0。`LICENSE` と `NOTICE` を同梱)
- パス: `plugins/deploy-on-aws/skills/aws-architecture-diagram/` と `plugins/deploy-on-aws/scripts/`
- コミット: 4bbf7c24588b18c02b26beb076d9ea0b670b7b7e (2026-12-05 取得)

## 上流からの変更

- `SKILL.md` 内の `${PLUGIN_ROOT}/scripts/` を `.claude/skills/aws-architecture-diagram/scripts/` に置換した。プラグインとしてではなく、スキル単体でこのリポジトリに置いているため
- プラグインの `scripts/` を、このディレクトリの `scripts/` に置いた

## 導入していないもの

- PostToolUse フック(`.drawio` を書くたびに検証する)。`.claude/settings.json` には登録していない。検証は `scripts/lib/post_process_drawio.py` と `scripts/lib/validate_drawio.py` を手で実行する
- プラグインに含まれる MCP サーバー(awsiac、awsknowledge、awspricing)と、他のスキル(deploy、elastic-beanstalk)

## 依存

- Python 3 と `defusedxml`。devcontainer のイメージに apt で入れてある(`python3`、`python3-defusedxml`)
- PNG などへの書き出しには draw.io デスクトップ版の CLI(`drawio`)
