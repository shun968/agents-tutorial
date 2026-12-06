"""環境変数から読む設定。値は Terraform が Runtime に渡す。"""

import os
from dataclasses import dataclass


@dataclass(frozen=True)
class Settings:
    region: str
    model_id: str
    memory_id: str
    gateway_url: str
    gateway_target: str
    mcp_protocol_version: str
    code_interpreter_id: str
    files_bucket: str
    code_runs_limit: int


def load_settings() -> Settings:
    def need(name: str) -> str:
        value = os.environ.get(name, "")
        if not value:
            raise RuntimeError(f"環境変数 {name} がありません")
        return value

    return Settings(
        region=os.environ.get("AWS_REGION") or os.environ.get("AWS_DEFAULT_REGION") or "ap-northeast-1",
        model_id=os.environ.get("MODEL_ID") or "jp.anthropic.claude-haiku-5-5",
        memory_id=need("MEMORY_ID"),
        gateway_url=need("GATEWAY_URL"),
        # Gateway のターゲット名。ツール名は「ターゲット名___ツール名」になる
        gateway_target=os.environ.get("GATEWAY_TARGET_NAME") or "file-tools",
        mcp_protocol_version=os.environ.get("MCP_PROTOCOL_VERSION") or "2025-11-25",
        code_interpreter_id=need("CODE_INTERPRETER_ID"),
        files_bucket=need("FILES_BUCKET"),
        code_runs_limit=int(os.environ.get("LIMIT_CODE_RUNS") or "5"),
    )
