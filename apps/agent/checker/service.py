"""1回の実行の流れ。入力の検証、記憶の読み込み、エージェントの実行、記憶の保存。"""

import logging

# boto3 のクライアントを作る前に読み込む(SDK の説明に従う)
import bedrock_agentcore  # noqa: F401
import boto3
from strands import Agent
from strands.models import BedrockModel

from . import memory
from .config import Settings, load_settings
from .gateway import GatewayClient
from .interpreter import CodeRunner
from .payload import PayloadError, RunRequest, parse_payload
from .prompt import SYSTEM_PROMPT, build_user_content
from .tools import FileToolbox, build_tools

logger = logging.getLogger(__name__)

MAX_OUTPUT_TOKENS = 8000
EMPTY_RESULT = "(結果のテキストがありませんでした)"


def _result_text(result) -> str:
    """最後の応答から、テキストの部分だけを取り出す(思考やツール呼び出しは含めない)。"""
    blocks = (result.message or {}).get("content", [])
    text = "\n".join(b["text"] for b in blocks if isinstance(b, dict) and b.get("text")).strip()
    return text or EMPTY_RESULT


def run_agent(request: RunRequest, settings: Settings, session=None, agent_factory=Agent) -> str:
    session = session or boto3.Session(region_name=settings.region)
    agentcore = session.client("bedrock-agentcore")
    s3 = session.client("s3")

    def load_bytes(f, limit: int) -> bytes | None:
        body = s3.get_object(Bucket=settings.files_bucket, Key=f.s3_key)["Body"].read(limit + 1)
        return body if len(body) <= limit else None

    history = memory.load_history(agentcore, settings.memory_id, request.thread_id)

    gateway = GatewayClient(
        url=settings.gateway_url,
        region=settings.region,
        credentials_provider=lambda: session.get_credentials().get_frozen_credentials(),
        protocol_version=settings.mcp_protocol_version,
    )
    runner = CodeRunner(
        client=agentcore,
        s3=s3,
        interpreter_id=settings.code_interpreter_id,
        bucket=settings.files_bucket,
        request=request,
        limit=settings.code_runs_limit,
    )
    try:
        agent = agent_factory(
            model=BedrockModel(boto_session=session, model_id=settings.model_id, max_tokens=MAX_OUTPUT_TOKENS),
            system_prompt=SYSTEM_PROMPT,
            messages=history,
            tools=build_tools(FileToolbox(request, gateway, settings.gateway_target), runner),
            callback_handler=None,
        )
        text = _result_text(agent(build_user_content(request, load_bytes)))
    finally:
        runner.close()

    try:
        memory.save_turn(agentcore, settings.memory_id, request.thread_id, request.run_id, request.instruction, text)
    except Exception:  # noqa: BLE001 (結果は出ているので、記憶に残せなくても実行は成功にする)
        logger.exception("failed to save memory event")
    return text


def handle(payload: object) -> dict:
    """取り決めどおり、{"result": ...} か {"error": ...} を返す。例外は外に出さない。"""
    try:
        request = parse_payload(payload)
    except PayloadError as e:
        return {"error": f"入力が不正です: {e}"}
    try:
        return {"result": run_agent(request, load_settings())}
    except Exception as e:  # noqa: BLE001
        logger.exception("run failed")
        # 詳細はログに残し、利用者に見える文面には種類だけを出す
        return {"error": f"エージェントの実行に失敗しました ({type(e).__name__})"}
