import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { api } from '../api';
import { describeError } from '../api/errors';
import type { Me, Thread } from '../api/types';
import { formatDateTime } from '../format';
import { isCostStopped, MAX_TITLE_LENGTH } from '../limits';
import { CostStoppedBanner } from './CostStoppedBanner';
import { Link, navigate } from '../router';

export function ThreadListPage(props: { me: Me; onUsageChanged: () => void }) {
  const { me, onUsageChanged } = props;
  const [threads, setThreads] = useState<Thread[] | null>(null);
  const [error, setError] = useState('');
  const [title, setTitle] = useState('');
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      setThreads(await api().listThreads());
    } catch (e) {
      setError(describeError(e));
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const create = async (e: FormEvent) => {
    e.preventDefault();
    const t = title.trim();
    if (!t || busy) return;
    setBusy(true);
    setError('');
    try {
      const thread = await api().createThread(t);
      onUsageChanged();
      navigate(`/threads/${thread.id}`);
    } catch (err) {
      setError(describeError(err));
      setBusy(false);
    }
  };

  const remove = async (thread: Thread) => {
    if (!window.confirm(`「${thread.title}」を削除しますか?\n添付ファイル、結果、記憶もすぐに消え、戻せません。`)) return;
    setError('');
    try {
      await api().deleteThread(thread.id);
      onUsageChanged();
    } catch (e) {
      setError(describeError(e));
    }
    await load();
  };

  const u = me.usage;
  const threadsFull = u.threads >= u.threadLimit;

  return (
    <>
      <div className="page-head">
        <h1>スレッド</h1>
        <dl className="usage" aria-label="利用状況">
          <div>
            <dt>今日の指示</dt>
            <dd>
              {u.runsToday} / {u.dailyLimit} 回
            </dd>
          </div>
          <div>
            <dt>自分のスレッド</dt>
            <dd>
              {u.threads} / {u.threadLimit} 個
            </dd>
          </div>
        </dl>
      </div>

      {isCostStopped(me) && <CostStoppedBanner />}

      <form className="card row-form" onSubmit={create}>
        <label htmlFor="new-title">新しいスレッドの名前</label>
        <div className="row">
          <input
            id="new-title"
            type="text"
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            maxLength={MAX_TITLE_LENGTH}
            required
            disabled={threadsFull}
            placeholder="例: 契約書の確認"
            autoComplete="off"
          />
          <button type="submit" className="primary" disabled={busy || threadsFull || !title.trim()}>
            作成
          </button>
        </div>
        {threadsFull && <p className="hint">スレッドの数が上限です。使わないスレッドを削除してください。</p>}
      </form>

      {error && (
        <p role="alert" className="error">
          {error}
        </p>
      )}

      {threads === null ? (
        !error && <p role="status">読み込み中…</p>
      ) : threads.length === 0 ? (
        <p className="empty">スレッドはまだありません。上の欄から作成してください。</p>
      ) : (
        <ul className="thread-list">
          {threads.map((t) => (
            <li key={t.id} className="card thread-item">
              <div className="thread-main">
                <Link to={`/threads/${t.id}`} className="thread-title">
                  {t.title}
                </Link>
                <p className="meta">
                  {t.role === 'member' && <span className="badge">共有 · {t.ownerName}</span>}
                  <span>{t.lastRunAt ? `最後の指示 ${formatDateTime(t.lastRunAt)}` : `作成 ${formatDateTime(t.createdAt)}`}</span>
                </p>
              </div>
              {t.role === 'owner' && (
                <button type="button" className="danger ghost" onClick={() => void remove(t)} aria-label={`「${t.title}」を削除`}>
                  削除
                </button>
              )}
            </li>
          ))}
        </ul>
      )}
    </>
  );
}
