"""AgentCore 要件定義資料用の draw.io 構成図ジェネレータ。
aws-architecture-diagram スキルの xml-templates / style-guide に沿って XML を組み立てる。
usage: gen.py <output_dir>
"""
import sys
from html import escape
from pathlib import Path

PTS = "points=[[0,0,0],[0.25,0,0],[0.5,0,0],[0.75,0,0],[1,0,0],[0,1,0],[0.25,1,0],[0.5,1,0],[0.75,1,0],[1,1,0],[0,0.25,0],[0,0.5,0],[0,0.75,0],[1,0.25,0],[1,0.5,0],[1,0.75,0]]"
GPTS = "points=[[0,0],[0.25,0],[0.5,0],[0.75,0],[1,0],[1,0.25],[1,0.5],[1,0.75],[1,1],[0.75,1],[0.5,1],[0.25,1],[0,1],[0,0.75],[0,0.5],[0,0.25]]"
F = "fontFamily=Helvetica;"

# category: (tint, stroke, icon fill)
CAT = {
    "compute": ("#FFF2E8", "#ED7100", "#ED7100"),
    "db": ("#F5E6F7", "#C925D1", "#C925D1"),
    "net": ("#EDE7F6", "#8C4FFF", "#8C4FFF"),
    "storage": ("#E8F5E9", "#3F8624", "#7AA116"),
    "integ": ("#FCE4EC", "#E7157B", "#E7157B"),
    "ai": ("#E0F2F1", "#01A88D", "#01A88D"),
    "sec": ("#FFEBEE", "#DD344C", "#DD344C"),
    "mgmt": ("#FCE4EC", "#E7157B", "#E7157B"),
    "general": ("#F5F5F5", "#666666", "#232F3D"),
}


def a(s):
    return escape(s, quote=True)


class D:
    def __init__(self, title, subtitle, width):
        self.c = []
        self.width = width
        self.c.append(f'<mxCell id="title-group" connectable="0" style="group;{F}" value="" vertex="1" parent="1"><mxGeometry height="83" width="{width}" x="50" y="30" as="geometry" /></mxCell>')
        self.c.append(f'<mxCell id="title-text" style="text;html=1;resizable=1;points=[];autosize=1;align=left;verticalAlign=top;spacingTop=-4;fontSize=30;fontStyle=1;{F}" value="{a(title)}" vertex="1" parent="title-group"><mxGeometry height="42" width="{width - 20}" as="geometry" /></mxCell>')
        self.c.append(f'<mxCell id="subtitle-text" style="text;html=1;resizable=0;points=[];autosize=1;align=left;verticalAlign=top;spacingTop=-4;fontSize=16;{F}" value="{a(subtitle)}" vertex="1" parent="title-group"><mxGeometry height="25" width="{width - 20}" x="5" y="40" as="geometry" /></mxCell>')
        self.c.append(f'<mxCell id="title-separator" style="line;strokeWidth=2;html=1;fontSize=14;strokeColor=#FF9900;{F}" value="" vertex="1" parent="title-group"><mxGeometry height="10" width="{width - 10}" x="5" y="70" as="geometry" /></mxCell>')

    def cloud(self, x, y, w, h, label="AWS Cloud"):
        self.c.append(f'<mxCell id="aws-cloud" style="{GPTS};outlineConnect=0;gradientColor=none;html=1;whiteSpace=wrap;fontSize=14;fontStyle=1;shape=mxgraph.aws4.group;grIcon=mxgraph.aws4.group_aws_cloud;strokeColor=#232F3E;fillColor=light-dark(#232F3E0D,#232F3E0D);fillStyle=auto;verticalAlign=top;align=left;spacingLeft=30;fontColor=#232F3E;dashed=0;container=1;pointerEvents=0;collapsible=0;recursiveResize=0;{F}" value="{a(label)}" vertex="1" parent="1"><mxGeometry x="{x}" y="{y}" width="{w}" height="{h}" as="geometry" /></mxCell>')

    def region(self, id, label, x, y, w, h, parent="aws-cloud"):
        self.c.append(f'<mxCell id="{id}" style="{GPTS};outlineConnect=0;gradientColor=none;html=1;whiteSpace=wrap;fontSize=14;fontStyle=1;shape=mxgraph.aws4.group;grIcon=mxgraph.aws4.group_region;strokeColor=#00A4A6;fillColor=light-dark(#0C7B7D0D,#0C7B7D0D);fillStyle=auto;verticalAlign=top;align=left;spacingLeft=30;fontColor=#00A4A6;dashed=1;container=0;pointerEvents=0;collapsible=0;recursiveResize=0;{F}" value="{a(label)}" vertex="1" parent="{parent}"><mxGeometry x="{x}" y="{y}" width="{w}" height="{h}" as="geometry" /></mxCell>')

    def frame(self, id, label, x, y, w, h, color="#DD344C", parent="aws-cloud"):
        """装飾用の破線枠(container ではない)。"""
        self.c.append(f'<mxCell id="{id}" style="rounded=0;whiteSpace=wrap;html=1;fillColor=none;dashed=1;strokeColor={color};strokeWidth=2;verticalAlign=bottom;align=left;spacingLeft=8;fontSize=12;fontStyle=1;fontColor={color};container=0;pointerEvents=0;{F}" value="{a(label)}" vertex="1" parent="{parent}"><mxGeometry x="{x}" y="{y}" width="{w}" height="{h}" as="geometry" /></mxCell>')

    def svc(self, id, cat, catlabel, name, sub, shape, x, y, parent="aws-cloud"):
        tint, stroke, fill = CAT[cat]
        val = a(name) + (a(f"<div><i>{sub}</i></div>") if sub else "")
        self.c.append(f'<mxCell id="grp-{id}" style="fillColor={tint};strokeColor={stroke};rounded=1;whiteSpace=wrap;html=1;verticalAlign=top;fontStyle=1;fontSize=12;fontColor={stroke};{F}container=1;collapsible=0;shadow=1;strokeWidth=1.5;" value="{a(catlabel)}" vertex="1" parent="{parent}"><mxGeometry x="{x}" y="{y}" width="120" height="120" as="geometry" /></mxCell>')
        self.c.append(f'<mxCell id="{id}" style="sketch=0;{PTS};outlineConnect=0;fontColor=#232F3E;fillColor={fill};strokeColor=#ffffff;dashed=0;verticalLabelPosition=bottom;verticalAlign=top;align=center;html=1;fontSize=10;fontStyle=0;aspect=fixed;shape=mxgraph.aws4.resourceIcon;resIcon=mxgraph.aws4.{shape};{F}shadow=1;" value="{val}" vertex="1" parent="grp-{id}"><mxGeometry x="36" y="30" width="48" height="48" as="geometry" /></mxCell>')

    def actor(self, id, label, shape, x, y):
        self.c.append(f'<mxCell id="{id}" style="fillColor=#f5f5f5;strokeColor=light-dark(#666666,#D4D4D4);rounded=1;whiteSpace=wrap;html=1;verticalAlign=top;fontStyle=1;fontSize=12;fontColor=#333333;{F}container=1;collapsible=0;shadow=1;strokeWidth=1;perimeterSpacing=0;" value="{a(label)}" vertex="1" parent="1"><mxGeometry x="{x}" y="{y}" height="98" width="107" as="geometry" /></mxCell>')
        self.c.append(f'<mxCell id="{id}-icon" style="sketch=0;{PTS};outlineConnect=0;fontColor=#232F3E;fillColor=#232F3D;strokeColor=#ffffff;dashed=0;verticalLabelPosition=bottom;verticalAlign=top;align=center;html=1;fontSize=12;fontStyle=0;aspect=fixed;shape=mxgraph.aws4.resourceIcon;resIcon=mxgraph.aws4.{shape};{F}" value="" vertex="1" parent="{id}"><mxGeometry x="30" y="30" width="48" height="48" as="geometry" /></mxCell>')

    def edge(self, id, src, tgt, label="", ex=None, en=None, pts=None, dashed=False, parent="1", lx=0, ly=-12, both=False, fs=11):
        st = "edgeStyle=orthogonalEdgeStyle;html=1;endArrow=block;elbow=vertical;endFill=1;strokeColor=#545B64;rounded=0;orthogonalLoop=1;jettySize=auto;" + F
        st += "startArrow=block;startFill=1;" if both else "startArrow=none;"
        if dashed:
            st += "dashed=1;"
        if ex:
            st += f"exitX={ex[0]};exitY={ex[1]};exitDx=0;exitDy=0;"
        if en:
            st += f"entryX={en[0]};entryY={en[1]};entryDx=0;entryDy=0;"
        geo = '<mxGeometry relative="1" as="geometry" />'
        if pts:
            p = "".join(f'<mxPoint x="{px}" y="{py}" />' for px, py in pts)
            geo = f'<mxGeometry relative="1" as="geometry"><Array as="points">{p}</Array></mxGeometry>'
        self.c.append(f'<mxCell id="{id}" style="{st}" edge="1" parent="{parent}" source="{src}" target="{tgt}">{geo}</mxCell>')
        if label:
            self.c.append(f'<mxCell id="{id}-label" value="{a(label)}" style="edgeLabel;html=1;align=center;verticalAlign=middle;resizable=0;points=[];fontSize={fs};{F}labelBackgroundColor=none;" connectable="0" vertex="1" parent="{id}"><mxGeometry relative="1" x="{lx}" y="{ly}" as="geometry"><mxPoint as="offset" /></mxGeometry></mxCell>')

    def badge(self, n, x, y, parent="1"):
        self.c.append(f'<mxCell id="step-{n}" style="rounded=1;whiteSpace=wrap;html=1;fillColor=#007CBD;strokeColor=default;fontColor=#FFFFFF;fontStyle=1;fontSize=16;{F}shadow=1;glass=0;strokeWidth=2;align=center;verticalAlign=middle;labelBackgroundColor=none;" value="{n}" vertex="1" parent="{parent}"><mxGeometry x="{x}" y="{y}" width="28" height="28" as="geometry" /></mxCell>')

    def aux(self, x, y, w, h, label="Auxiliary Services", parent="aws-cloud"):
        self.c.append(f'<mxCell id="aux-box" style="rounded=0;whiteSpace=wrap;html=1;fillColor=none;dashed=1;strokeColor=#666666;verticalAlign=top;fontSize=12;fontStyle=1;fontColor=#666666;container=0;pointerEvents=0;{F}" value="{a(label)}" vertex="1" parent="{parent}"><mxGeometry x="{x}" y="{y}" width="{w}" height="{h}" as="geometry" /></mxCell>')

    def note(self, id, html, x, y, w, h, parent="aws-cloud", color="#232F3E", size=11):
        self.c.append(f'<mxCell id="{id}" style="text;html=1;whiteSpace=wrap;strokeColor=none;fillColor=none;align=left;verticalAlign=top;fontSize={size};fontColor={color};{F}" value="{a(html)}" vertex="1" parent="{parent}"><mxGeometry x="{x}" y="{y}" width="{w}" height="{h}" as="geometry" /></mxCell>')

    def legend(self, x, y, h, steps, footnote=None, step_h=96):
        self.c.append(f'<mxCell id="legend-bg" style="verticalLabelPosition=bottom;verticalAlign=top;html=1;shape=mxgraph.basic.rect;fillColor2=none;strokeWidth=1;size=20;indent=5;fillColor=light-dark(#EDF3FF,#305363);strokeColor=#6c8ebf;{F}" value="" vertex="1" parent="1"><mxGeometry height="{h}" width="650" x="{x}" y="{y}" as="geometry" /></mxCell>')
        self.c.append(f'<mxCell id="legend-container" connectable="0" style="group;{F}" value="" vertex="1" parent="1"><mxGeometry height="{h - 40}" width="602" x="{x + 20}" y="{y + 30}" as="geometry" /></mxCell>')
        span = '<span style="color: light-dark(rgb(0,0,0), rgb(255,255,255));">'
        yy = 0
        for n, (ttl, lines) in enumerate(steps, 1):
            body = f'<div>{span}<b>{ttl}</b></span></div>' + "".join(f'<div>{span}<b><font style="font-size: 15px;">-</font> </b>{ln}</span></div>' for ln in lines)
            hh = 30 + 19 * len(lines)
            hh = max(hh, 48)
            self.c.append(f'<mxCell id="step-{n}-legend" connectable="0" style="group;{F}" value="" vertex="1" parent="legend-container"><mxGeometry height="{hh}" width="600" x="0" y="{yy}" as="geometry" /></mxCell>')
            self.c.append(f'<mxCell id="step-{n}-badge-legend" style="rounded=1;whiteSpace=wrap;html=1;fillColor=#007CBD;strokeColor=default;fontColor=#FFFFFF;fontStyle=1;fontSize=22;labelBackgroundColor=none;{F}shadow=1;glass=0;strokeWidth=2;" value="{n}" vertex="1" parent="step-{n}-legend"><mxGeometry height="38" width="40" y="2" as="geometry" /></mxCell>')
            self.c.append(f'<mxCell id="step-{n}-desc-legend" style="text;html=1;align=left;verticalAlign=top;spacingTop=-4;fontSize=14;labelBackgroundColor=none;whiteSpace=wrap;{F}" value="{a(body)}" vertex="1" parent="step-{n}-legend"><mxGeometry height="{hh}" width="548" x="52" as="geometry" /></mxCell>')
            yy += hh + 12
        if footnote:
            self.c.append(f'<mxCell id="legend-footnote" style="text;html=1;align=left;verticalAlign=top;fontSize=13;fontStyle=2;labelBackgroundColor=none;whiteSpace=wrap;{F}" value="{a(span + footnote + "</span>")}" vertex="1" parent="legend-container"><mxGeometry height="60" width="600" x="0" y="{yy + 6}" as="geometry" /></mxCell>')
            yy += 70
        return yy

    def xml(self, dx=2200, dy=1200):
        body = "\n        ".join(self.c)
        return f'''<mxfile host="Electron" version="29.6.1">
  <diagram name="Page-1" id="diagram-1">
    <mxGraphModel dx="{dx}" dy="{dy}" grid="0" gridSize="10" guides="1" tooltips="1" connect="1" arrows="1" fold="1" page="0" pageScale="1" pageWidth="1600" pageHeight="1200" math="0" shadow="0">
      <root>
        <mxCell id="0" />
        <mxCell id="1" parent="0" />
        {body}
      </root>
    </mxGraphModel>
  </diagram>
</mxfile>
'''


# ---------------------------------------------------------------- 図1: 全体構成
def overview():
    CX, CY, CW, CH = 250, 160, 1180, 700
    d = D("AgentCore を組み込んだサービスの全体構成", "リクエストの流れと、要件定義で決めておくべき観点 (番号は右の凡例に対応)", CX + CW + 40 + 650 - 50)
    d.cloud(CX, CY, CW, CH, "AWS Cloud (顧客案件用アカウント / ap-northeast-1 Tokyo)")
    d.actor("users", "利用者", "users", 60, 245)
    d.actor("saas", "外部 SaaS / API", "internet", 60, 680)

    d.svc("apigw", "net", "API", "Amazon API Gateway", "アプリの入口", "api_gateway", 60, 80)
    d.svc("backend", "compute", "App Backend", "AWS Lambda", "業務ロジック / 認可", "lambda", 280, 80)
    d.svc("runtime", "ai", "Agent Runtime", "AgentCore Runtime", "セッション毎に microVM", "bedrock_agentcore", 500, 80)
    d.svc("bedrock", "ai", "Model Inference", "Amazon Bedrock", "推論プロファイル (Tokyo)", "bedrock", 720, 80)
    d.svc("bedrock-x", "ai", "Cross-Region", "Amazon Bedrock", "Osaka / 他リージョン", "bedrock", 940, 80)
    d.svc("cognito", "sec", "Auth", "Amazon Cognito", "利用者認証 (OIDC)", "cognito", 60, 300)
    d.svc("identity", "ai", "Agent Identity", "AgentCore Identity", "Token Vault / 外部認証", "bedrock_agentcore", 280, 300)
    d.svc("gateway", "ai", "Tool Gateway", "AgentCore Gateway", "MCP ツール / Policy", "bedrock_agentcore", 500, 300)
    d.svc("memory", "ai", "Agent Memory", "AgentCore Memory", "短期 / 長期記憶", "bedrock_agentcore", 720, 300)
    d.svc("cw", "mgmt", "Observability", "Amazon CloudWatch", "ログ / トレース / メトリクス", "cloudwatch_2", 940, 300)
    d.svc("tools", "compute", "Tools", "AWS Lambda", "社内 API / データ参照", "lambda", 500, 520)

    d.aux(830, 500, 310, 170)
    d.svc("cloudtrail", "mgmt", "Audit", "AWS CloudTrail", "", "cloudtrail", 850, 530)
    d.svc("iam", "sec", "Access Control", "AWS IAM", "SCP / 実行ロール", "identity_and_access_management", 1000, 530)

    d.edge("e-users-apigw", "users", "apigw", "HTTPS", lx=-0.75)
    d.edge("e-apigw-cognito", "apigw", "cognito", "JWT 検証", ex=(0.5, 1), en=(0.5, 0), ly=40)
    d.edge("e-apigw-backend", "apigw", "backend")
    d.edge("e-backend-runtime", "backend", "runtime", "InvokeAgentRuntime", fs=10)
    d.edge("e-runtime-bedrock", "runtime", "bedrock", "InvokeModel", ex=(1, 0.5), en=(0, 0.5))
    d.edge("e-bedrock-x", "bedrock", "bedrock-x", "転送", dashed=True, ex=(1, 0.5), en=(0, 0.5))
    d.edge("e-runtime-gateway", "runtime", "gateway", "MCP", ex=(0.25, 1), en=(0.25, 0), pts=[(CX + 548, CY + 250)], ly=-18, lx=0.5)
    d.edge("e-runtime-memory", "runtime", "memory", "記憶の読み書き", ex=(0.75, 1), en=(0.5, 0), pts=[(CX + 572, CY + 260), (CX + 780, CY + 260)], ly=-12, lx=0.25)
    d.edge("e-gateway-identity", "gateway", "identity", "外部認証情報", ex=(0, 0.5), en=(1, 0.5), both=True)
    d.edge("e-gateway-tools", "gateway", "tools", "", ex=(0.5, 1), en=(0.5, 0))
    d.edge("e-gateway-saas", "gateway", "saas-icon", "OAuth / API キー", ex=(0.25, 1), en=(1, 0.5), pts=[(CX + 548, CY + 470), (CX + 200, CY + 470), (CX + 200, 734)], lx=-0.1)
    d.edge("e-runtime-cw", "runtime", "cw", "ログ / スパン (OTEL)", ex=(0.5, 0), en=(1, 0.5), pts=[(CX + 560, CY + 50), (CX + 1110, CY + 50), (CX + 1110, CY + 354)], lx=-0.45)
    d.edge("e-bedrock-cw", "bedrock", "cw", "モデル呼び出しログ", ex=(0.75, 1), en=(0.5, 0), pts=[(CX + 792, CY + 230), (CX + 1000, CY + 230)], lx=0.2)

    d.badge(1, 200, 268)
    d.badge(2, CX + 425, CY + 100)
    d.badge(3, CX + 650, CY + 100)
    d.badge(4, CX + 870, CY + 100)
    d.badge(5, CX + 510, CY + 258)
    d.badge(6, CX + 430, CY + 384)
    d.badge(7, CX + 600, CY + 218)
    d.badge(8, CX + 1070, CY + 22)

    steps = [
        ("認証と利用者の特定", ["Runtime の受信認証は IAM SigV4 か JWT のどちらか一方", "利用者 ID をエージェントまで渡す方法を決める"]),
        ("セッションと分離", ["1 セッション = 1 microVM。最長 8 時間 / 無通信 15 分で終了", "同期呼び出しは 15 分まで。超える処理は非同期に設計する", "テナント分離の単位 (Runtime 共有か、案件ごとか) を決める"]),
        ("モデルの選定", ["使えるモデルと推論方式はリージョンごとに異なる", "モデル更新 (EOL) 時の再評価を運用に含める"]),
        ("推論データの処理場所", ["In-Region / 地域 (JP) / Global のどれを許容するか", "許容範囲を IAM と SCP で強制する (図3)"]),
        ("ツール実行の権限", ["エージェントが呼べるツールと操作範囲を列挙する", "Policy (Cedar) と人による承認の要否を決める"]),
        ("外部サービスの認証情報", ["利用者本人の権限 (3LO) か、システムの権限か", "トークンは Token Vault に保存。KMS 鍵の要否を決める"]),
        ("記憶に残すデータ", ["保持期間 (イベント 3-365 日) と削除要求への対応", "長期記憶の抽出は Tokyo と Osaka で推論される"]),
        ("ログと監査", ["プロンプトと応答を記録するか。保持期間とマスキング", "アカウント x リージョンで共有される出力先がある (図2)"]),
    ]
    d.legend(CX + CW + 40, 30, CY + CH + 20 - 30, steps, footnote="CloudTrail と IAM は補助サービス (番号と矢印なし)。全コンポーネントの監査ログと実行ロールに関わる。")
    return d.xml()


# ---------------------------------------------------------------- 図2: ログの共有範囲
def logs():
    CX, CY, CW, CH = 90, 160, 900, 720
    d = D("1 アカウントに複数案件を置いたときの可観測性データの行き先", "エージェント単位で分かれるものと、アカウント x リージョンで共有されるもの", CX + CW + 40 + 650 - 50)
    d.cloud(CX, CY, CW, CH, "AWS Cloud (1 つの AWS アカウント / ap-northeast-1 に案件 A と案件 B が同居)")

    d.frame("shared-frame", "アカウント x リージョンで共有 (案件が混在)", 250, 290, 400, 180)

    d.svc("rt-a", "ai", "案件 A", "AgentCore Runtime", "agent-a", "bedrock_agentcore", 60, 80)
    d.svc("bedrock", "ai", "Model Inference", "Amazon Bedrock", "両案件が同じ API を利用", "bedrock", 390, 80)
    d.svc("rt-b", "ai", "案件 B", "AgentCore Runtime", "agent-b", "bedrock_agentcore", 720, 80)
    d.svc("log-a", "mgmt", "Logs (A 専用)", "CloudWatch Logs", ".../runtimes/agent-a-...", "cloudwatch_2", 60, 320)
    d.svc("spans", "mgmt", "Traces (共有)", "CloudWatch Logs", "aws/spans", "cloudwatch_2", 280, 320)
    d.svc("invlog", "mgmt", "呼び出しログ (共有)", "CloudWatch Logs / S3", "モデル呼び出しログ", "cloudwatch_2", 500, 320)
    d.svc("log-b", "mgmt", "Logs (B 専用)", "CloudWatch Logs", ".../runtimes/agent-b-...", "cloudwatch_2", 720, 320)

    d.aux(250, 520, 400, 170, "Auxiliary Services (アカウント x リージョンで共有)")
    d.svc("cw", "mgmt", "Metrics", "Amazon CloudWatch", "メトリクス / 画面", "cloudwatch_2", 290, 550)
    d.svc("cloudtrail", "mgmt", "Audit", "AWS CloudTrail", "API 操作ログ", "cloudtrail", 490, 550)

    d.edge("e-a-log", "rt-a", "log-a", "stdout / OTEL ログ", ex=(0.25, 1), en=(0.25, 0), lx=0.55, ly=-52)
    d.edge("e-b-log", "rt-b", "log-b", "stdout / OTEL ログ", ex=(0.75, 1), en=(0.75, 0), lx=0.55, ly=52)
    d.edge("e-a-bedrock", "rt-a", "bedrock", "InvokeModel", ex=(1, 0.5), en=(0, 0.5))
    d.edge("e-b-bedrock", "rt-b", "bedrock", "InvokeModel", ex=(0, 0.5), en=(1, 0.5))
    d.edge("e-bedrock-inv", "bedrock", "invlog", "プロンプト / 応答", ex=(0.75, 1), en=(0.5, 0), pts=[(CX + 462, CY + 262), (CX + 560, CY + 262)], lx=0.3, ly=-10)
    d.edge("e-a-spans", "rt-a", "spans", "スパン", ex=(0.75, 1), en=(0.25, 0), pts=[(CX + 132, CY + 262), (CX + 328, CY + 262)], lx=0, ly=-10)
    d.edge("e-b-spans", "rt-b", "spans", "スパン", ex=(0.25, 1), en=(0.75, 0), pts=[(CX + 768, CY + 232), (CX + 352, CY + 232)], lx=-0.6, ly=-10)

    d.badge(1, CX + 30, CY + 228)
    d.badge(2, CX + 190, CY + 100)
    d.badge(3, CX + 540, CY + 152)
    d.badge(4, CX + 150, CY + 196)
    d.badge(5, CX + 800, CY + 196)

    steps = [
        ("Runtime のログはエージェント単位", ["ロググループは Runtime とエンドポイントごとに自動で分かれる", "/aws/bedrock-agentcore/runtimes/&lt;agent_id&gt;-&lt;endpoint_name&gt;", "IAM と保持期間、KMS 鍵をロググループ単位で設定できる"]),
        ("モデル呼び出しは同じ Bedrock API を通る", ["呼び出し元は IAM ロールの ARN で区別される", "案件ごとに実行ロールを分けておくことが前提になる"]),
        ("モデル呼び出しログの設定はアカウント x リージョンで 1 つ", ["全案件のプロンプトと応答が同じ出力先に入る", "案件別に出力先を振り分ける設定はない", "区別は identity.arn と requestMetadata で行う"]),
        ("スパンの共有ロググループ aws/spans", ["Gateway / Identity / 組み込みツールのスパンはここに入る", "Runtime は 2026-07-20 以降の作成分から専用グループが既定", "既存エージェントは環境変数と ADOT の更新が必要"]),
        ("閲覧権限で分けられない範囲が残る", ["共有ロググループは、読める人が全案件分を読める", "メトリクス、ダッシュボード、クォータ、CloudTrail も共有", "顧客ごとに契約や監査が別なら、アカウントを分ける"]),
    ]
    d.legend(CX + CW + 40, 30, CY + CH + 20 - 30, steps, footnote="Memory と Gateway のアプリケーションログは、リソースごとに出力先 (CloudWatch Logs / S3 / Firehose) を指定できる。既定では出力されない。")
    return d.xml()


# ---------------------------------------------------------------- 図3: 推論の処理場所
def inference():
    CX, CY, CW, CH = 90, 160, 1300, 680
    d = D("モデル推論データの処理場所 (東京リージョンから呼ぶ場合)", "推論プロファイルの選び方で、プロンプトと応答が処理されるリージョンの範囲が変わる", CX + CW + 40 + 650 - 50)
    d.cloud(CX, CY, CW, CH, "AWS Cloud")
    d.region("region-tokyo", "ap-northeast-1 (Tokyo) / 呼び出し元", 40, 60, 560, 580)
    d.region("region-osaka", "ap-northeast-3 (Osaka)", 680, 60, 240, 580)
    d.region("region-global", "世界中の商用リージョン", 1000, 60, 240, 580)

    d.svc("runtime", "ai", "Agent Runtime", "AgentCore Runtime", "エージェント本体", "bedrock_agentcore", 80, 140)
    d.svc("bedrock", "ai", "Model Inference", "Amazon Bedrock", "API エンドポイント", "bedrock", 390, 140)
    d.svc("bedrock-osaka", "ai", "Model Inference", "Amazon Bedrock", "JP プロファイルの転送先", "bedrock", 740, 140)
    d.svc("bedrock-global", "ai", "Model Inference", "Amazon Bedrock", "Global の転送先", "bedrock", 1060, 140)
    d.svc("memory", "ai", "Agent Memory", "AgentCore Memory", "長期記憶の抽出", "bedrock_agentcore", 390, 400)

    d.aux(50, 380, 300, 240, "Auxiliary Services")
    d.svc("cw", "mgmt", "Logs", "Amazon CloudWatch", "ログは呼び出し元に記録", "cloudwatch_2", 60, 410)
    d.svc("iam", "sec", "Guardrail", "AWS IAM", "SCP / 条件キー", "identity_and_access_management", 210, 410)
    d.note("aux-note", "CloudTrail の inferenceRegion に<br>実際の処理リージョンが残る", 70, 560, 240, 40, color="#666666")

    d.edge("e-runtime-bedrock", "runtime", "bedrock", "InvokeModel", ex=(1, 0.5), en=(0, 0.5))
    d.edge("e-jp", "bedrock", "bedrock-osaka", "jp.* プロファイル", ex=(1, 0.5), en=(0, 0.5), lx=0.3)
    d.edge("e-global", "bedrock", "bedrock-global", "global.* プロファイル", ex=(0.5, 0), en=(0.5, 0), pts=[(CX + 450, CY + 105), (CX + 1120, CY + 105)], lx=0.2)
    d.edge("e-memory", "memory", "bedrock-osaka", "AgentCore 内部の推論", ex=(1, 0.5), en=(0.5, 1), pts=[(CX + 800, CY + 454)], lx=-0.3)

    d.badge(1, CX + 225, CY + 150)
    d.badge(2, CX + 436, CY + 266)
    d.badge(3, CX + 500, CY + 196)
    d.badge(4, CX + 480, CY + 72)
    d.badge(5, CX + 530, CY + 412)
    d.note("inregion-note", "<b>In-Region</b>: 東京だけで処理", 430, 300, 180, 20, color="#007CBD", size=12)

    steps = [
        ("呼び出し元は常に東京", ["API 呼び出し、CloudWatch と CloudTrail の記録は東京に残る", "保存データ (at rest) は元のリージョンから動かない"]),
        ("In-Region: 東京だけで処理", ["データ所在の要件が最も厳しい場合の選択肢", "対応モデルが限られる。新しいモデルほど使えないことが多い", "スループットはリージョン単体のクォータに依存する"]),
        ("地域 (JP) プロファイル: 国内 2 リージョンで処理", ["プロンプトと応答が東京と大阪の間を移動する", "転送先はプロファイルごとに固定。GetInferenceProfile で確認する", "SCP で大阪を拒否していると、リクエストは失敗する"]),
        ("Global プロファイル: 世界中の商用リージョンで処理", ["地域プロファイルより約 10% 安く、スループットも確保しやすい", "国外で処理される。不正利用検知用に転送先へ保存される場合がある", "SCP は aws:RequestedRegion の unspecified を許可する必要がある"]),
        ("AgentCore 自身が行う推論", ["Memory の長期記憶抽出と Evaluations は東京と大阪で推論される", "Policy の作成支援はアジアパシフィック内のリージョンに及ぶ", "Memory は override 戦略でモデルを指定して回避できる"]),
    ]
    d.legend(CX + CW + 40, 30, CY + CH + 20 - 30, steps, footnote="どの方式でも、転送は AWS ネットワーク内で暗号化される。使えるモデルと方式の組み合わせは変わるため、設計時に東京リージョンから確認する。")
    return d.xml()


if __name__ == "__main__":
    out = Path(sys.argv[1])
    out.mkdir(parents=True, exist_ok=True)
    for name, fn in [("agentcore-overview", overview), ("agentcore-log-sharing", logs), ("agentcore-inference-routing", inference)]:
        (out / f"{name}.drawio").write_text(fn(), encoding="utf-8")
        print("wrote", out / f"{name}.drawio")
