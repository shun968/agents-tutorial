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


class RunUsage:
    """1回の実行で使ったトークン。やり直しを含めて足し合わせる。費用の見積もりのために、応答に付ける。"""

    def __init__(self):
        self.input_tokens = 0
        self.output_tokens = 0
        # モデルを呼ぶところまで進んだか
        self.known = False

    @property
    def total_tokens(self) -> int:
        return self.input_tokens + self.output_tokens

    def add_from(self, agent) -> None:
        """Agent の集計から読む。失敗した呼び出しのあとでも読める。ここでの失敗は、実行の結果を変えない。"""
        try:
            self.known = True
            usage = getattr(getattr(agent, "event_loop_metrics", None), "accumulated_usage", None) or {}
            output = int(usage.get("outputTokens") or 0)
            # キャッシュの読み書きが inputTokens に入らない場合があるので、合計から出力を引いた値と比べて大きい方を使う
            total_input = max(int(usage.get("inputTokens") or 0), int(usage.get("totalTokens") or 0) - output)
            self.input_tokens += max(total_input, 0)
            self.output_tokens += max(output, 0)
        except Exception:  # noqa: BLE001
            logger.exception("failed to read token usage")

    def as_dict(self) -> dict | None:
        # 数が 1 つも取れていないとき(最初の呼び出しが断られた、途中で失敗した)は、付けない。
        # 0 と報告すると、費用の見積もりで「ほぼ無料の実行」として扱われてしまう
        if not self.known or (self.input_tokens <= 0 and self.output_tokens <= 0):
            return None
        return {"input_tokens": self.input_tokens, "output_tokens": self.output_tokens}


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
    request: RunRequest,
    settings: Settings,
    session=None,
    agent_factory=Agent,
    deadline: Deadline | None = None,
    usage: RunUsage | None = None,
) -> str:
    # 呼び出し側が渡した入れ物に、使ったトークンを足していく(例外で終わっても読めるようにする)
    usage = usage if usage is not None else RunUsage()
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

    def ask(content: list[dict]):
        # 上限は、やり直しを含めた実行全体にかける。前の試みで使った分を引く
        limits = {
            "turns": settings.model_turns_limit - hook.turns,
            "total_tokens": settings.total_tokens_limit - usage.total_tokens,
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
            usage.add_from(agent)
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


def _with_usage(response: dict, usage: RunUsage) -> dict:
    """分かっていれば、使ったトークンを応答に付ける。付けられなくても、応答はそのまま返す。"""
    try:
        counted = usage.as_dict()
        if counted is not None:
            response["usage"] = counted
    except Exception:  # noqa: BLE001
        logger.exception("failed to attach usage")
    return response


def handle(payload: object) -> dict:
    """取り決めどおり、{"result": ...} か {"error": ...} を返す。例外は外に出さない。

    トークンの数が 1 つでも取れていれば、成功でも失敗でも usage を付ける。
    """
    try:
        request = parse_payload(payload)
    except PayloadError as e:
        return {"error": f"入力が不正です: {e}"}
    usage = RunUsage()
    try:
        return _with_usage({"result": run_agent(request, load_settings(), usage=usage)}, usage)
    except RunLimitReached as e:
        logger.warning("run stopped by a limit: %s", e)
        if "total_tokens" in str(e):
            return _with_usage({"error": "トークンの使用量が 1 回の実行の上限に達したため、途中で止めました"}, usage)
        return _with_usage({"error": "処理の回数が上限に達したため、途中で止めました"}, usage)
    except RunTimeout:
        logger.warning("run timed out")
        return _with_usage({"error": "制限時間内に終わりませんでした(タイムアウト)"}, usage)
    except Exception as e:  # noqa: BLE001
        logger.exception("run failed")
        # 詳細はログに残し、利用者に見える文面には種類だけを出す
        return _with_usage({"error": f"エージェントの実行に失敗しました ({type(e).__name__})"}, usage)
