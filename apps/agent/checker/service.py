"""1回の実行の流れ。入力の検証、記憶の読み込み、エージェントの実行、記憶の保存。"""

import logging

# boto3 のクライアントを作る前に読み込む(SDK の説明に従う)
import bedrock_agentcore  # noqa: F401
import boto3
from botocore.exceptions import ClientError
from strands import Agent
from strands.models import BedrockModel

from . import memory
from .config import Settings, load_settings
from .limits import Deadline, DeadlineHook, RunTimeout, ToolBudget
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


class RunLimitReached(RuntimeError):
    """モデルの呼び出しの回数が上限に達した。"""


def _tokens_used(agent) -> int:
    """この Agent が使ったトークン(入力と出力の合計)。失敗した呼び出しのあとでも読める。"""
    usage = getattr(getattr(agent, "event_loop_metrics", None), "accumulated_usage", None) or {}
    return int(usage.get("totalTokens") or 0)


def _is_validation_error(error: BaseException | None) -> bool:
    """Bedrock が入力を受け付けなかったか(ValidationException)。原因の連なりもたどる。"""
    for _ in range(5):
        if error is None:
            return False
        if isinstance(error, ClientError) and error.response.get("Error", {}).get("Code") == "ValidationException":
            return True
        error = error.__cause__ or error.__context__
    return False


def run_agent(
    request: RunRequest, settings: Settings, session=None, agent_factory=Agent, deadline: Deadline | None = None
) -> str:
    # 締め切りは、実行の最初から測る
    deadline = deadline or Deadline(settings.run_deadline_seconds)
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
    budget = ToolBudget(settings.tool_calls_limit)
    runner = CodeRunner(
        client=agentcore,
        s3=s3,
        interpreter_id=settings.code_interpreter_id,
        bucket=settings.files_bucket,
        request=request,
        limit=settings.code_runs_limit,
        deadline=deadline,
        budget=budget,
    )
    tools = build_tools(FileToolbox(request, gateway, settings.gateway_target, deadline, budget), runner)

    hook = DeadlineHook(deadline)
    spent = {"tokens": 0}

    def ask(content: list[dict]):
        # 上限は、やり直しを含めた実行全体にかける。前の試みで使った分を引く
        limits = {
            "turns": settings.model_turns_limit - hook.turns,
            "total_tokens": settings.total_tokens_limit - spent["tokens"],
        }
        for name, value in limits.items():
            if value <= 0:
                raise RunLimitReached(f"limit_{name}")
        agent = agent_factory(
            model=BedrockModel(boto_session=session, model_id=settings.model_id, max_tokens=MAX_OUTPUT_TOKENS),
            system_prompt=SYSTEM_PROMPT,
            # Agent は渡したリストを書き換えるので、毎回写しを渡す
            messages=list(history),
            tools=tools,
            callback_handler=None,
            hooks=[hook],
        )
        try:
            # 達すると、例外ではなく stop_reason で分かる
            result = agent(content, limits=limits)
        finally:
            spent["tokens"] += _tokens_used(agent)
        if str(getattr(result, "stop_reason", "")).startswith("limit_"):
            raise RunLimitReached(result.stop_reason)
        return result

    try:
        content = build_user_content(request, load_bytes)
        try:
            result = ask(content)
        except Exception as e:  # noqa: BLE001
            # 締め切りのフックの例外は、Strands が別の例外に包んで出す。締め切り後の失敗は、時間切れとして扱う
            if isinstance(e, RunLimitReached):
                raise
            if deadline.expired():
                raise RunTimeout("deadline exceeded") from e
            has_images = any("image" in block for block in content)
            if not (has_images and _is_validation_error(e)):
                raise
            # 画像が原因で断られた可能性がある。画像を付けずに、1 回だけやり直す
            logger.warning("model rejected the request with images; retrying without images")
            result = ask(build_user_content(request, load_bytes, attach_images=False))
        text = _result_text(result)
    finally:
        runner.close()

    if deadline.expired():
        # 途中で切り上げた結果は、記憶にも残さない
        raise RunTimeout("deadline exceeded")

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
    except RunLimitReached as e:
        logger.warning("run stopped by a limit: %s", e)
        if "total_tokens" in str(e):
            return {"error": "トークンの使用量が 1 回の実行の上限に達したため、途中で止めました"}
        return {"error": "処理の回数が上限に達したため、途中で止めました"}
    except RunTimeout:
        logger.warning("run timed out")
        return {"error": "制限時間内に終わりませんでした(タイムアウト)"}
    except Exception as e:  # noqa: BLE001
        logger.exception("run failed")
        # 詳細はログに残し、利用者に見える文面には種類だけを出す
        return {"error": f"エージェントの実行に失敗しました ({type(e).__name__})"}
