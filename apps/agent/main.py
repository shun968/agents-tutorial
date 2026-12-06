"""file-checker のエージェント。AgentCore Runtime の入口。

Runtime は main.py を起動し、8080 番の POST /invocations と GET /ping を呼ぶ。
"""

import logging

from bedrock_agentcore import BedrockAgentCoreApp

from checker.service import handle

logging.basicConfig(level=logging.INFO)

app = BedrockAgentCoreApp()


@app.entrypoint
def invoke(payload):
    # 同期の関数は、SDK が別スレッドで動かす。実行中も /ping に応えられる
    return handle(payload)


if __name__ == "__main__":
    # SDK は、コンテナの中と判定できないと 127.0.0.1 で待ち受けるため、明示する
    app.run(port=8080, host="0.0.0.0")
