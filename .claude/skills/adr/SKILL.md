---
name: adr-management
description: プロジェクトにおけるADR（Architecture Decision Record）の新規作成、更新、ステータス遷移を厳格な品質ルールに従って実行するエージェントスキル。「ADRを書く」「この決定を記録する」「ADRのステータスを変える」「技術選定の根拠を残す」といった作業が該当する。
---

# ADR Management Skill

## 1. ハマりどころと禁止事項 (Gotchas & Rules)
* **旧ADRの直接書き換え・削除の禁止**: 過去の決定を変更する場合、新しいADR（`adr-XXX.md`）を新規発行し、旧ADRのステータスを `superseded` へ変更する。
* **連番の一貫性**: `doc/arch/adr-NNN.md` の最大番号 + 1 を使用する。
* **負の影響の不可欠性**: デメリットやトレードオフを必ず明記する。

## 2. ステップ別手順
### 【ワークフロー 2: 決定の変更・更新 (Update / Supersede ADR)】
1. 変更対象となる旧ADR（`adr-002.md`）のパスと内容を確認。
2. 最新の連番（`adr-005.md`）で新ADRを作成。Context に旧決定適用後の状況変化を明記。
3. 旧ADRの Status を以下のように更新：
   `Status: Superseded by [ADR-005](adr-005.md)`

## 3. 検証ループ (Validation Loop)
- [ ] ファイル名が `doc/arch/adr-NNN.md` 形式で連番になっているか。
- [ ] Consequences にデメリット/トレードオフが含まれているか。
- [ ] Superseded 時に相互のMarkdownリンクが正しく貼られているか。
