"""AgentCore Memory の短期記憶(イベント)。1回の実行を、1つのイベントにする。"""

from datetime import datetime, timezone

ACTOR_ID = "thread"
# CreateEvent の conversational.content.text の上限(API の定義)
MAX_EVENT_TEXT_CHARS = 100_000
# 過去の結果をモデルに渡すときの上限。入力トークンが増えすぎないようにする
MAX_HISTORY_TEXT_CHARS = 8_000


def _clip(text: str, limit: int) -> str:
    return text if len(text) <= limit else text[: limit - 20] + "\n…(以下省略)"


def load_history(client, memory_id: str, thread_id: str) -> list[dict]:
    """スレッドの過去のやりとりを、Converse の messages の形で返す。"""
    events: list[dict] = []
    token = None
    while True:
        kwargs = {
            "memoryId": memory_id,
            "actorId": ACTOR_ID,
            "sessionId": thread_id,
            "includePayloads": True,
            "maxResults": 100,
        }
        if token:
            kwargs["nextToken"] = token
        page = client.list_events(**kwargs)
        events.extend(page.get("events", []))
        token = page.get("nextToken")
        if not token:
            break

    # 返る順番は API の説明に書かれていないので、時刻で並べ直す
    events.sort(key=lambda e: e["eventTimestamp"])

    messages: list[dict] = []
    for event in events:
        texts: dict[str, str] = {}
        for item in event.get("payload", []):
            conv = item.get("conversational")
            if conv and conv.get("role") in ("USER", "ASSISTANT"):
                texts[conv["role"]] = (conv.get("content") or {}).get("text") or ""
        # 指示と結果がそろったイベントだけを使う(user と assistant が交互に並ぶようにする)
        if texts.get("USER") and texts.get("ASSISTANT"):
            messages.append({"role": "user", "content": [{"text": _clip(texts["USER"], MAX_HISTORY_TEXT_CHARS)}]})
            messages.append(
                {"role": "assistant", "content": [{"text": _clip(texts["ASSISTANT"], MAX_HISTORY_TEXT_CHARS)}]}
            )
    return messages


def save_turn(client, memory_id: str, thread_id: str, run_id: str, instruction: str, result: str) -> None:
    """指示と結果を、1つのイベントとして残す。"""
    client.create_event(
        memoryId=memory_id,
        actorId=ACTOR_ID,
        sessionId=thread_id,
        eventTimestamp=datetime.now(timezone.utc),
        # 同じ実行で二重に書かないようにする
        clientToken=run_id,
        payload=[
            {"conversational": {"role": "USER", "content": {"text": _clip(instruction, MAX_EVENT_TEXT_CHARS)}}},
            {"conversational": {"role": "ASSISTANT", "content": {"text": _clip(result, MAX_EVENT_TEXT_CHARS)}}},
        ],
    )
