"""1回の実行の上限。締め切りと、ツールを呼べる回数。超えたら、ツールは新しい呼び出しを断る。"""

import threading
import time

from strands.hooks import BeforeModelCallEvent, HookProvider, HookRegistry

DEADLINE_MESSAGE = "実行の制限時間を過ぎた。これ以上ツールは使えない。ここまでに分かったことだけで、すぐに報告を書くこと"


class RunTimeout(RuntimeError):
    """制限時間を過ぎた。"""


class Deadline:
    def __init__(self, seconds: float, clock=time.monotonic):
        self._clock = clock
        self._end = clock() + seconds

    def expired(self) -> bool:
        return self._clock() >= self._end

    def remaining(self) -> float:
        """残りの秒数。過ぎていれば 0。"""
        return max(0.0, self._end - self._clock())


class ToolBudget:
    """1回の実行で、ツールを呼べる回数。どのツールも、同じ数え方で 1 回と数える。"""

    def __init__(self, limit: int):
        self.limit = limit
        self._used = 0
        self._lock = threading.Lock()

    @property
    def used(self) -> int:
        return self._used

    def take(self) -> bool:
        """1 回分を使う。残っていなければ False。"""
        with self._lock:
            if self._used >= self.limit:
                return False
            self._used += 1
            return True

    def message(self) -> str:
        return f"ツールの呼び出しは 1 回の実行につき {self.limit} 回まで。これ以上は使えない。ここまでに分かったことで報告を書くこと"


class DeadlineHook(HookProvider):
    """締め切りを過ぎていたら、次のモデルの呼び出しの前に実行を止める。モデルを呼んだ回数も数える。"""

    def __init__(self, deadline: Deadline):
        self._deadline = deadline
        # やり直しをまたいで、実行全体で数える
        self.turns = 0

    def register_hooks(self, registry: HookRegistry, **kwargs) -> None:
        registry.add_callback(BeforeModelCallEvent, self._check)

    def _check(self, event: BeforeModelCallEvent) -> None:
        if self._deadline.expired():
            raise RunTimeout("deadline exceeded")
        self.turns += 1
