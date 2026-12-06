import { useEffect, useRef, useState } from 'react';
import { api } from '../api';
import { describeError } from '../api/errors';
import type { Member } from '../api/types';

// 所有者が、共有の相手を追加・解除する。相手は、同じグループの利用者(GET /users)から選ぶ
export function ShareDialog(props: {
  threadId: string;
  members: Member[];
  onChanged: (members: Member[]) => void;
  onClose: () => void;
}) {
  const { threadId, members, onChanged, onClose } = props;
  const ref = useRef<HTMLDialogElement>(null);
  const [users, setUsers] = useState<Member[] | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    const d = ref.current;
    if (d && !d.open) d.showModal();
    let alive = true;
    api()
      .listUsers()
      .then(
        (u) => alive && setUsers(u),
        (e: unknown) => alive && setError(describeError(e)),
      );
    return () => {
      alive = false;
    };
  }, []);

  const run = async (fn: () => Promise<Member[]>) => {
    setBusy(true);
    setError('');
    try {
      onChanged(await fn());
    } catch (e) {
      setError(describeError(e));
    } finally {
      setBusy(false);
    }
  };

  const add = (m: Member) => run(() => api().addMember(threadId, m.sub));
  const remove = (m: Member) =>
    run(async () => {
      await api().removeMember(threadId, m.sub);
      return members.filter((x) => x.sub !== m.sub);
    });

  const candidates = (users ?? []).filter((u) => !members.some((m) => m.sub === u.sub));

  return (
    <dialog ref={ref} className="dialog" aria-labelledby="share-title" onClose={onClose}>
      <h2 id="share-title">スレッドの共有</h2>
      <p className="hint">共有した相手は、やりとりとファイルを見て、指示を送れます。</p>
      {error && (
        <p role="alert" className="error">
          {error}
        </p>
      )}

      <h3>共有している相手</h3>
      {members.length === 0 ? (
        <p className="empty">まだ誰とも共有していません。</p>
      ) : (
        <ul className="people">
          {members.map((m) => (
            <li key={m.sub}>
              <span>
                {m.name} <small>{m.email}</small>
              </span>
              <button type="button" className="danger ghost" disabled={busy} onClick={() => void remove(m)} aria-label={`${m.name} との共有を解除`}>
                解除
              </button>
            </li>
          ))}
        </ul>
      )}

      <h3>追加できる相手(同じグループの利用者)</h3>
      {users === null ? (
        !error && <p role="status">読み込み中…</p>
      ) : candidates.length === 0 ? (
        <p className="empty">追加できる相手はいません。</p>
      ) : (
        <ul className="people">
          {candidates.map((u) => (
            <li key={u.sub}>
              <span>
                {u.name} <small>{u.email}</small>
              </span>
              <button type="button" disabled={busy} onClick={() => void add(u)} aria-label={`${u.name} を追加`}>
                追加
              </button>
            </li>
          ))}
        </ul>
      )}

      <div className="actions end">
        <button type="button" onClick={() => ref.current?.close()}>
          閉じる
        </button>
      </div>
    </dialog>
  );
}
