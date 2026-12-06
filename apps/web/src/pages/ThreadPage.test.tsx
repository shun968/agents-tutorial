// @vitest-environment jsdom
// 読み直しの失敗や、応答の順番の入れ替わりでも、表示が正しいことを確かめる。

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { setApi } from '../api';
import { ApiError, NetworkError } from '../api/errors';
import type { Api, FileItem, Me, Run, ThreadDetail } from '../api/types';
import { ThreadPage } from './ThreadPage';

const me: Me = { sub: 'me', email: 'me@example.com', name: '自分', groups: ['g'], usage: { runsToday: 0, dailyLimit: 10, threads: 1, threadLimit: 20 } };

const run = (id: string, status: Run['status'], instruction: string): Run => ({
  id, senderSub: 'me', senderName: '自分', instruction, status, result: status === 'succeeded' ? `${instruction} の結果` : null,
  error: null, createdAt: '2026-12-06T00:00:00Z', startedAt: null, finishedAt: null,
});

const detail = (runs: Run[], files: FileItem[] = []): ThreadDetail => ({
  thread: { id: 't1', title: 'スレッド', ownerSub: 'me', ownerName: '自分', role: 'owner', createdAt: '2026-12-06T00:00:00Z', lastRunAt: null },
  members: [], files, runs,
});

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function mount(overrides: Partial<Api>) {
  setApi(overrides as Api);
  const onUsageChanged = vi.fn();
  render(<ThreadPage threadId="t1" me={me} onUsageChanged={onUsageChanged} />);
  return { onUsageChanged };
}

const sendInstruction = (text: string) => {
  fireEvent.change(screen.getByLabelText('検証の指示'), { target: { value: text } });
  fireEvent.click(screen.getByRole('button', { name: '送信' }));
};

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

it('送信のあとの読み直しに失敗しても、実行を表示し、失敗を見える場所に出す', async () => {
  const getThread = vi.fn<Api['getThread']>().mockResolvedValueOnce(detail([])).mockRejectedValue(new NetworkError());
  mount({ getThread, createRun: vi.fn(async () => run('r1', 'queued', '確認して')) });
  await screen.findByText(/まだ指示はありません/);

  sendInstruction('確認して');
  expect(await screen.findByText('順番待ち')).toBeTruthy();
  expect(screen.getByText('確認して')).toBeTruthy();
  expect((await screen.findByRole('alert')).textContent).toContain('最新の状態を読み込めませんでした');
  expect(screen.getByText(/1 \/ 10 回/)).toBeTruthy();

  // 実行待ちのものがあるので、定期的な読み直しが始まり、つながれば直る
  getThread.mockResolvedValue(detail([run('r1', 'succeeded', '確認して')]));
  expect(await screen.findByText('確認して の結果', undefined, { timeout: 5000 })).toBeTruthy();
}, 10_000);

it('送信に失敗したら、理由を出したまま、実行と回数を読み直す', async () => {
  const getThread = vi
    .fn<Api['getThread']>()
    .mockResolvedValueOnce(detail([]))
    .mockResolvedValue(detail([run('r9', 'failed', 'サーバーには届いていた')]));
  const { onUsageChanged } = mount({
    getThread,
    createRun: vi.fn(async () => {
      throw new NetworkError();
    }),
  });
  await screen.findByText(/まだ指示はありません/);

  sendInstruction('サーバーには届いていた');
  expect(await screen.findByText('失敗')).toBeTruthy();
  expect(screen.getByRole('alert').textContent).toContain('通信に失敗しました');
  expect(screen.getByText(/1 \/ 10 回/)).toBeTruthy();
  expect(getThread).toHaveBeenCalledTimes(2);
  expect(onUsageChanged).not.toHaveBeenCalled();
});

it('古い読み直しの応答で、新しい状態を上書きしない。そのあとも読み直しは続く', async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  const stalePoll = deferred<ThreadDetail>();
  const r1 = run('r1', 'running', '一つ目');
  const getThread = vi
    .fn<Api['getThread']>()
    .mockResolvedValueOnce(detail([r1])) // 最初の読み込み
    .mockReturnValueOnce(stalePoll.promise) // 定期的な読み直し(応答が遅い)
    .mockResolvedValueOnce(detail([r1, run('r2', 'queued', '二つ目')])) // 送信のあとの読み直し
    .mockResolvedValue(detail([run('r1', 'succeeded', '一つ目'), run('r2', 'succeeded', '二つ目')]));
  mount({ getThread, createRun: vi.fn(async () => run('r2', 'queued', '二つ目')) });
  await screen.findByText('実行中');

  await vi.advanceTimersByTimeAsync(3000);
  expect(getThread).toHaveBeenCalledTimes(2);

  sendInstruction('二つ目');
  expect(await screen.findByText('順番待ち')).toBeTruthy();
  expect(getThread).toHaveBeenCalledTimes(3);

  // 遅れて届いた古い応答(実行が 1 つだけ)は捨てる
  stalePoll.resolve(detail([r1]));
  await vi.advanceTimersByTimeAsync(10);
  expect(screen.getByText('二つ目')).toBeTruthy();
  expect(screen.getByText(/2 \/ 10 回/)).toBeTruthy();

  // 古い応答が「読み込み中」の印を壊しておらず、次の読み直しが動く
  await vi.advanceTimersByTimeAsync(3000);
  expect(await screen.findByText('二つ目 の結果')).toBeTruthy();
});

it('遅れて失敗した古い読み直しが、新しい読み込みの印を消さない', async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  const stalePoll = deferred<ThreadDetail>();
  const slowReload = deferred<ThreadDetail>();
  const r1 = run('r1', 'running', '一つ目');
  const getThread = vi
    .fn<Api['getThread']>()
    .mockResolvedValueOnce(detail([r1]))
    .mockReturnValueOnce(stalePoll.promise)
    .mockReturnValueOnce(slowReload.promise)
    .mockResolvedValue(detail([r1]));
  mount({ getThread, createRun: vi.fn(async () => run('r2', 'queued', '二つ目')) });
  await screen.findByText('実行中');
  await vi.advanceTimersByTimeAsync(3000);
  sendInstruction('二つ目');
  await screen.findByText('順番待ち');
  expect(getThread).toHaveBeenCalledTimes(3);

  // 古い読み直しが終わっても、送信のあとの読み込みはまだ途中。次の定期的な読み直しは重ねない
  stalePoll.reject(new NetworkError());
  await vi.advanceTimersByTimeAsync(3000);
  expect(getThread).toHaveBeenCalledTimes(3);
  expect(screen.queryByRole('alert')).toBeNull();
  slowReload.resolve(detail([r1, run('r2', 'queued', '二つ目')]));
});

it('S3 に置けたあと、完了の通知が通信で失敗したら、一度だけやり直す', async () => {
  const file: FileItem = { id: 'f1', name: 'a.pdf', contentType: 'application/pdf', sizeBytes: 3, status: 'pending', uploadedBy: 'me', createdAt: '2026-12-06T00:00:00Z' };
  const completeFile = vi.fn<Api['completeFile']>().mockRejectedValueOnce(new NetworkError()).mockResolvedValue({ ...file, status: 'ready' });
  const uploadToStorage = vi.fn(async () => {});
  const getThread = vi.fn<Api['getThread']>().mockResolvedValueOnce(detail([])).mockResolvedValue(detail([], [{ ...file, status: 'ready' }]));
  mount({ getThread, createFile: vi.fn(async () => ({ file, upload: { url: 'u', fields: {} } })), uploadToStorage, completeFile });
  await screen.findByText(/まだ指示はありません/);

  fireEvent.change(screen.getByLabelText(/ファイルを追加/), { target: { files: [new File(['abc'], 'a.pdf', { type: 'application/pdf' })] } });
  expect(await screen.findByRole('button', { name: 'a.pdf' })).toBeTruthy();
  expect(completeFile).toHaveBeenCalledTimes(2);
  expect(uploadToStorage).toHaveBeenCalledOnce();
  expect(screen.queryByRole('alert')).toBeNull();
});

it('完了の通知が、通信以外の理由で失敗したら、やり直さずに理由を出す', async () => {
  const file: FileItem = { id: 'f1', name: 'a.pdf', contentType: 'application/pdf', sizeBytes: 3, status: 'pending', uploadedBy: 'me', createdAt: '2026-12-06T00:00:00Z' };
  const completeFile = vi.fn<Api['completeFile']>().mockRejectedValue(new ApiError(400, 'size_mismatch', '大きさが合いません。'));
  const getThread = vi.fn<Api['getThread']>().mockResolvedValueOnce(detail([])).mockResolvedValue(detail([], [file]));
  mount({ getThread, createFile: vi.fn(async () => ({ file, upload: { url: 'u', fields: {} } })), uploadToStorage: vi.fn(async () => {}), completeFile });
  await screen.findByText(/まだ指示はありません/);

  fireEvent.change(screen.getByLabelText(/ファイルを追加/), { target: { files: [new File(['abc'], 'a.pdf', { type: 'application/pdf' })] } });
  expect((await screen.findByRole('alert')).textContent).toBe('大きさが合いません。');
  await waitFor(() => expect(screen.getByText(/アップロード未完了/)).toBeTruthy());
  expect(completeFile).toHaveBeenCalledOnce();
});

it('送信が費用の上限で断られたら、理由を出し、利用状況を読み直させる', async () => {
  const getThread = vi.fn<Api['getThread']>().mockResolvedValue(detail([]));
  const { onUsageChanged } = mount({
    getThread,
    createRun: vi.fn(async () => {
      throw new ApiError(429, 'limit_monthly_cost', '今月の費用の上限に達したため、新しい指示を受け付けていません。来月になると再開します。');
    }),
  });
  await screen.findByText(/まだ指示はありません/);
  sendInstruction('確認して');
  expect((await screen.findByRole('alert')).textContent).toContain('今月の費用の上限');
  expect(onUsageChanged).toHaveBeenCalledOnce();
});

it('/me が止まっていると言っている間は、送信できない', async () => {
  setApi({ getThread: vi.fn(async () => detail([run('r1', 'succeeded', '前の指示')])) } as Partial<Api> as Api);
  const stopped: Me = { ...me, usage: { ...me.usage, monthlyCostStopped: true } };
  render(<ThreadPage threadId="t1" me={stopped} onUsageChanged={vi.fn()} />);
  expect(await screen.findByText('前の指示 の結果')).toBeTruthy();
  fireEvent.change(screen.getByLabelText('検証の指示'), { target: { value: '確認して' } });
  expect((screen.getByRole('button', { name: '送信' }) as HTMLButtonElement).disabled).toBe(true);
  expect(screen.getByRole('status', { name: '費用の上限' })).toBeTruthy();
});

it('送信が自分の費用の上限で断られたら、理由を出し、利用状況を読み直させる', async () => {
  const { onUsageChanged } = mount({
    getThread: vi.fn<Api['getThread']>().mockResolvedValue(detail([])),
    createRun: vi.fn(async () => {
      throw new ApiError(429, 'limit_user_monthly_cost', '今月、あなたが使える費用の上限に達しました。来月になると再開します。');
    }),
  });
  await screen.findByText(/まだ指示はありません/);
  sendInstruction('確認して');
  expect((await screen.findByRole('alert')).textContent).toContain('あなたが使える費用の上限');
  expect(onUsageChanged).toHaveBeenCalledOnce();
});

it('全体と自分の両方で止まっているときは、全体の案内だけを出す', async () => {
  setApi({ getThread: vi.fn(async () => detail([])) } as Partial<Api> as Api);
  const both: Me = { ...me, usage: { ...me.usage, monthlyCostStopped: true, userCostStopped: true } };
  render(<ThreadPage threadId="t1" me={both} onUsageChanged={vi.fn()} />);
  await screen.findByText(/まだ指示はありません/);
  const banners = screen.getAllByRole('status', { name: '費用の上限' });
  expect(banners).toHaveLength(1);
  expect(banners[0]!.textContent).toBe('今月の費用の上限に達したため、新しい指示を受け付けていません。来月になると再開します。');
  fireEvent.change(screen.getByLabelText('検証の指示'), { target: { value: '確認して' } });
  expect((screen.getByRole('button', { name: '送信' }) as HTMLButtonElement).disabled).toBe(true);
});

it('読み直しが手前で制限されている間は、間隔を延ばし、成功したら元に戻す', async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  const blocked = () => new ApiError(403, 'edge_blocked', 'アクセスが集中しているか、一時的に制限されています。しばらく待ってから、もう一度お試しください。');
  const r1 = run('r1', 'running', '一つ目');
  const getThread = vi.fn<Api['getThread']>().mockResolvedValueOnce(detail([r1])).mockRejectedValue(blocked());
  mount({ getThread });
  await screen.findByText('実行中');
  expect(getThread).toHaveBeenCalledTimes(1);

  // 3 秒後に 1 回目。制限されたので、次は 6 秒後、その次は 12 秒後
  await vi.advanceTimersByTimeAsync(3000);
  expect(getThread).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(3000);
  expect(getThread).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(3000);
  expect(getThread).toHaveBeenCalledTimes(3);
  await vi.advanceTimersByTimeAsync(11_000);
  expect(getThread).toHaveBeenCalledTimes(3);
  await vi.advanceTimersByTimeAsync(1000);
  expect(getThread).toHaveBeenCalledTimes(4);

  // 定期的な読み直しの失敗では、表示を変えない
  expect(screen.queryByRole('alert')).toBeNull();
  expect(screen.getByText('実行中')).toBeTruthy();

  // 24 秒後、その次は上限の 30 秒後
  await vi.advanceTimersByTimeAsync(24_000);
  expect(getThread).toHaveBeenCalledTimes(5);
  await vi.advanceTimersByTimeAsync(29_000);
  expect(getThread).toHaveBeenCalledTimes(5);
  await vi.advanceTimersByTimeAsync(1000);
  expect(getThread).toHaveBeenCalledTimes(6);

  // 成功したら、3 秒ごとに戻る
  getThread.mockResolvedValue(detail([r1]));
  await vi.advanceTimersByTimeAsync(30_000);
  expect(getThread).toHaveBeenCalledTimes(7);
  await vi.advanceTimersByTimeAsync(3000);
  expect(getThread).toHaveBeenCalledTimes(8);
  await vi.advanceTimersByTimeAsync(3000);
  expect(getThread).toHaveBeenCalledTimes(9);
});

it('手前で制限されたときに操作した場合は、権限ではなく、制限の文を出す', async () => {
  const getThread = vi.fn<Api['getThread']>().mockResolvedValue(detail([]));
  mount({
    getThread,
    createRun: vi.fn(async () => {
      throw new ApiError(403, 'edge_blocked', 'アクセスが集中しているか、一時的に制限されています。しばらく待ってから、もう一度お試しください。');
    }),
  });
  await screen.findByText(/まだ指示はありません/);
  sendInstruction('確認して');
  const alert = await screen.findByRole('alert');
  expect(alert.textContent).toContain('一時的に制限されています');
  expect(alert.textContent).not.toContain('権限');
});
