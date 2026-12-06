import { useCallback, useEffect, useRef, useState, type ChangeEvent, type FormEvent } from 'react';
import { api } from '../api';
import { ApiError, describeError, isEdgeBlocked, NetworkError } from '../api/errors';
import type { FileItem, Me, Run, RunStatus, ThreadDetail } from '../api/types';
import { formatBytes, formatDateTime } from '../format';
import {
  costStop,
  detectContentType,
  isCostStopCode,
  MAX_FILES_PER_THREAD,
  MAX_INSTRUCTION_LENGTH,
  MAX_RUNS_PER_THREAD,
  nextPollDelay,
  POLL_INTERVAL_MS,
  type PollOutcome,
  validateFile,
} from '../limits';
import { Link, navigate } from '../router';
import { CostStoppedBanner } from './CostStoppedBanner';
import { ShareDialog } from './ShareDialog';

const STATUS_LABEL: Record<RunStatus, string> = {
  queued: '順番待ち',
  running: '実行中',
  succeeded: '完了',
  failed: '失敗',
};

const isActive = (r: Run) => r.status === 'queued' || r.status === 'running';

export function ThreadPage(props: { threadId: string; me: Me; onUsageChanged: () => void }) {
  const { threadId, me, onUsageChanged } = props;
  const [detail, setDetail] = useState<ThreadDetail | null>(null);
  const [loadError, setLoadError] = useState('');
  const [error, setError] = useState('');
  const [instruction, setInstruction] = useState('');
  const [sending, setSending] = useState(false);
  const [uploading, setUploading] = useState('');
  const [sharing, setSharing] = useState(false);
  const alive = useRef(true);
  // 読み込みの通し番号。最後に始めたものの応答だけを画面に反映する
  const seq = useRef(0);
  // 応答を待っている読み込みの番号(なければ 0)
  const inFlight = useRef(0);
  const hasDetail = useRef(false);
  hasDetail.current = detail !== null;

  // quiet = true は、定期的な再読み込みなど。一時的な失敗では、表示を変えない
  const load = useCallback(
    async (quiet = false, skipIfBusy = false): Promise<PollOutcome> => {
      if (skipIfBusy && inFlight.current !== 0) return 'other';
      const mine = ++seq.current;
      inFlight.current = mine;
      try {
        const d = await api().getThread(threadId);
        // 後から始めた読み込みがあれば、古い応答で上書きしない
        if (!alive.current || mine !== seq.current) return 'other';
        setDetail(d);
        setLoadError('');
        return 'ok';
      } catch (e) {
        const outcome: PollOutcome = isEdgeBlocked(e) ? 'blocked' : 'other';
        if (!alive.current || mine !== seq.current) return outcome;
        const gone = e instanceof ApiError && e.status === 404;
        if (gone) setDetail(null);
        if (gone || !hasDetail.current) {
          if (gone || !quiet) setLoadError(describeError(e));
        } else if (!quiet) {
          // 表示中の内容は残し、古いかもしれないことを見える場所に出す
          setError(`最新の状態を読み込めませんでした。${describeError(e)}`);
        }
        return outcome;
      } finally {
        // 古い読み込みが、新しい読み込みの印を消さないようにする
        if (inFlight.current === mine) inFlight.current = 0;
      }
    },
    [threadId],
  );

  useEffect(() => {
    alive.current = true;
    void load();
    return () => {
      alive.current = false;
    };
  }, [load]);

  // 実行待ちか実行中のものがある間だけ、3 秒ごとに読み直す。
  // 手前(CloudFront と WAF)で制限されている間は、間隔を延ばして、制限を長引かせない
  const polling = detail?.runs.some(isActive) ?? false;
  useEffect(() => {
    if (!polling) return;
    let stopped = false;
    let delay = POLL_INTERVAL_MS;
    let timer = 0;
    const tick = async () => {
      const outcome = await load(true, true);
      if (stopped) return;
      delay = nextPollDelay(delay, outcome);
      timer = window.setTimeout(() => void tick(), delay);
    };
    timer = window.setTimeout(() => void tick(), delay);
    return () => {
      stopped = true;
      window.clearTimeout(timer);
    };
  }, [polling, load]);

  if (!detail) {
    return (
      <>
        <p>
          <Link to="/">← スレッドの一覧</Link>
        </p>
        {loadError ? (
          <p role="alert" className="error">
            {loadError}
          </p>
        ) : (
          <p role="status">読み込み中…</p>
        )}
      </>
    );
  }

  const { thread, members, files, runs } = detail;
  const isOwner = thread.role === 'owner';
  const runsFull = runs.length >= MAX_RUNS_PER_THREAD;
  const filesFull = files.length >= MAX_FILES_PER_THREAD;
  // 費用の上限で止まっている間は、送信だけを止める(見る、ファイル、共有、削除はそのまま)
  const stop = costStop(me);
  const costStopped = stop !== null;

  const send = async (e: FormEvent) => {
    e.preventDefault();
    const text = instruction.trim();
    if (!text || sending || costStopped) return;
    setSending(true);
    setError('');
    try {
      const run = await api().createRun(threadId, text);
      // 返ってきた実行をすぐに表示する。読み直しに失敗しても、定期的な読み直しが始まる
      setDetail((d) => (d && !d.runs.some((r) => r.id === run.id) ? { ...d, runs: [...d.runs, run] } : d));
      setInstruction('');
      onUsageChanged();
      await load();
    } catch (err) {
      if (!alive.current) return;
      setError(describeError(err));
      // 費用の上限で断られたときは、/me を読み直して、案内と送信の停止に切り替える
      if (err instanceof ApiError && isCostStopCode(err.code)) onUsageChanged();
      // サーバー側で受け付けられていた場合に備えて、実行と回数を読み直す(エラーの表示は残す)
      await load(true);
    } finally {
      if (alive.current) setSending(false);
    }
  };

  const upload = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    // 同じファイルをもう一度選べるように、選択を空に戻す
    e.target.value = '';
    if (!file) return;
    setError('');
    const problem = validateFile(file, files.length);
    const contentType = detectContentType(file);
    if (problem || !contentType) {
      setError(problem ?? 'PDF か PNG のファイルを選んでください。');
      return;
    }
    setUploading(file.name);
    let failed = false;
    try {
      const created = await api().createFile(threadId, { name: file.name, contentType, sizeBytes: file.size });
      // ブラウザーが種類を付けなかった場合も、署名の条件と同じ Content-Type で送る
      const body = file.type === contentType ? file : new File([file], file.name, { type: contentType });
      await api().uploadToStorage(created.upload, body);
      try {
        await api().completeFile(threadId, created.file.id);
      } catch (err) {
        // S3 には置けているので、通信の失敗なら、完了の通知だけをもう一度試す
        if (!(err instanceof NetworkError)) throw err;
        await api().completeFile(threadId, created.file.id);
      }
    } catch (err) {
      failed = true;
      if (alive.current) setError(describeError(err));
    } finally {
      if (alive.current) setUploading('');
      // 失敗したときは、その理由の表示を残したまま読み直す
      await load(failed);
    }
  };

  const download = async (file: FileItem) => {
    // 待ったあとに開くとブロックされるので、先に空のタブを開いておく
    const tab = window.open('', '_blank');
    if (tab) tab.opener = null;
    setError('');
    try {
      const url = await api().getFileUrl(threadId, file.id);
      if (tab) tab.location.replace(url);
      else window.location.assign(url);
    } catch (err) {
      tab?.close();
      setError(describeError(err));
    }
  };

  const removeThread = async () => {
    if (!window.confirm(`「${thread.title}」を削除しますか?\n添付ファイル、結果、記憶もすぐに消え、戻せません。`)) return;
    try {
      await api().deleteThread(threadId);
      onUsageChanged();
      navigate('/');
    } catch (err) {
      setError(describeError(err));
    }
  };

  const leave = async () => {
    if (!window.confirm('このスレッドの共有を抜けますか?\n抜けると、このスレッドを見られなくなります。')) return;
    try {
      await api().removeMember(threadId, me.sub);
      navigate('/');
    } catch (err) {
      setError(describeError(err));
    }
  };

  return (
    <>
      <p>
        <Link to="/">← スレッドの一覧</Link>
      </p>
      <div className="page-head">
        <div>
          <h1>{thread.title}</h1>
          <p className="meta">
            {isOwner ? <span>所有者: 自分</span> : <span className="badge">共有 · {thread.ownerName}</span>}
            <span>作成 {formatDateTime(thread.createdAt)}</span>
          </p>
        </div>
        <div className="actions">
          {isOwner ? (
            <>
              <button type="button" onClick={() => setSharing(true)}>
                共有{members.length > 0 ? `(${members.length})` : ''}
              </button>
              <button type="button" className="danger" onClick={() => void removeThread()}>
                削除
              </button>
            </>
          ) : (
            <button type="button" className="danger" onClick={() => void leave()}>
              共有を抜ける
            </button>
          )}
        </div>
      </div>

      <CostStoppedBanner kind={stop} />

      {error && (
        <p role="alert" className="error">
          {error}
        </p>
      )}

      <div className="thread-layout">
        <section aria-labelledby="runs-title" className="conversation">
          <h2 id="runs-title">
            やりとり <small>{runs.length} / {MAX_RUNS_PER_THREAD} 回</small>
          </h2>
          {runs.length === 0 ? (
            <p className="empty">まだ指示はありません。ファイルを添付して、検証の内容を送ってください。</p>
          ) : (
            <ol className="runs">
              {runs.map((r) => (
                <li key={r.id}>
                  <RunView run={r} mine={r.senderSub === me.sub} />
                </li>
              ))}
            </ol>
          )}

          <form className="card" onSubmit={send}>
            <label htmlFor="instruction">検証の指示</label>
            <textarea
              id="instruction"
              rows={4}
              value={instruction}
              onChange={(e) => setInstruction(e.target.value)}
              maxLength={MAX_INSTRUCTION_LENGTH}
              required
              disabled={runsFull}
              aria-describedby="instruction-help"
              placeholder="例: 添付した PDF のページ数と、1ページ目の内容を確認してください。"
            />
            <div className="form-foot">
              <span id="instruction-help" className="hint">
                {stop === 'global'
                  ? '今月の費用の上限に達したため、送信できません。来月になると再開します。'
                  : stop === 'user'
                  ? '今月、あなたが使える費用の上限に達したため、送信できません。来月になると再開します。'
                  : runsFull
                  ? 'このスレッドの指示は上限に達しました。続きは新しいスレッドで行ってください。'
                  : `${instruction.length} / ${MAX_INSTRUCTION_LENGTH} 文字。結果は、実行が終わるとここに表示されます。`}
              </span>
              <button type="submit" className="primary" disabled={sending || runsFull || costStopped || !instruction.trim()}>
                {sending ? '送信中…' : '送信'}
              </button>
            </div>
          </form>
        </section>

        <aside className="side">
          <section aria-labelledby="files-title" className="card">
            <h2 id="files-title">
              ファイル <small>{files.length} / {MAX_FILES_PER_THREAD} 個</small>
            </h2>
            {files.length === 0 ? (
              <p className="empty">ファイルはまだありません。</p>
            ) : (
              <ul className="files">
                {files.map((f) => (
                  <li key={f.id}>
                    {f.status === 'ready' ? (
                      <button type="button" className="link" onClick={() => void download(f)} title="新しいタブで開く">
                        {f.name}
                      </button>
                    ) : (
                      <span>{f.name}</span>
                    )}
                    <small>
                      {formatBytes(f.sizeBytes)}
                      {f.status === 'pending' && ' · アップロード未完了'}
                    </small>
                  </li>
                ))}
              </ul>
            )}
            <label htmlFor="file-input">ファイルを追加(PDF / PNG、10 MB まで)</label>
            <input
              id="file-input"
              type="file"
              accept="application/pdf,image/png,.pdf,.png"
              onChange={(e) => void upload(e)}
              disabled={filesFull || uploading !== ''}
            />
            {uploading && <p role="status">「{uploading}」を送信中…</p>}
            {filesFull && <p className="hint">ファイルの数が上限です。</p>}
          </section>

          <section aria-labelledby="members-title" className="card">
            <h2 id="members-title">メンバー</h2>
            <ul className="people">
              <li>
                <span>
                  {thread.ownerName} <small>所有者</small>
                </span>
              </li>
              {members.map((m) => (
                <li key={m.sub}>
                  <span>
                    {m.name} <small>{m.email}</small>
                  </span>
                </li>
              ))}
            </ul>
          </section>
        </aside>
      </div>

      {sharing && (
        <ShareDialog
          threadId={threadId}
          members={members}
          onChanged={(next) => setDetail((d) => (d ? { ...d, members: next } : d))}
          onClose={() => setSharing(false)}
        />
      )}
    </>
  );
}

function RunView(props: { run: Run; mine: boolean }) {
  const r = props.run;
  return (
    <article className="run">
      <div className={`msg msg-user${props.mine ? ' mine' : ''}`}>
        <p className="meta">
          <span>{r.senderName}</span>
          <time dateTime={r.createdAt}>{formatDateTime(r.createdAt)}</time>
        </p>
        {/* 利用者の入力もエージェントの結果も、文字としてだけ表示する(HTML にしない) */}
        <p className="text">{r.instruction}</p>
      </div>
      <div className="msg msg-agent" aria-live="polite">
        <p className="meta">
          <span>エージェント</span>
          <span className={`status status-${r.status}`}>{STATUS_LABEL[r.status]}</span>
          {r.finishedAt && <time dateTime={r.finishedAt}>{formatDateTime(r.finishedAt)}</time>}
        </p>
        {r.status === 'queued' && <p className="hint">前の実行が終わるのを待っています…</p>}
        {r.status === 'running' && <p className="hint">検証しています。数分かかることがあります…</p>}
        {r.status === 'succeeded' && <p className="text">{r.result ?? ''}</p>}
        {r.status === 'failed' && <p className="text error-text">{r.error || '実行に失敗しました。'}</p>}
      </div>
    </article>
  );
}
