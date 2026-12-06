import { useCallback, useEffect, useState } from 'react';
import { ApiError, AuthRequiredError, describeError } from './api/errors';
import { api, setApi } from './api';
import { createHttpApi } from './api/http';
import type { Me } from './api/types';
import { clearSession, completeLogin, getIdToken, hasSession, logout, startLogin } from './auth/auth';
import { loadConfig, type AppConfig } from './config';
import { MOCK } from './env';
import { LoginPage } from './pages/LoginPage';
import { NotInvitedPage } from './pages/NotInvitedPage';
import { ThreadListPage } from './pages/ThreadListPage';
import { ThreadPage } from './pages/ThreadPage';
import { Link, navigate, usePath } from './router';

type Phase =
  | { kind: 'loading' }
  | { kind: 'fatal'; message: string }
  | { kind: 'signedOut'; message?: string }
  | { kind: 'notInvited' }
  | { kind: 'ready'; me: Me };

// API の層から、画面の状態を切り替えるための通知
const events = new EventTarget();

async function setup(): Promise<{ config: AppConfig; phase: Phase }> {
  const config = await loadConfig();
  if (import.meta.env.DEV && MOCK) {
    // 偽物の API は、開発のときだけ読み込む(本番の成果物には入れない)
    const { createMockApi } = await import('./api/mock');
    setApi(createMockApi({ notInvited: MOCK === 'not_invited', costStopped: MOCK === 'cost_stopped', userCostStopped: MOCK === 'user_cost_stopped', onNotInvited: () => events.dispatchEvent(new Event('notInvited')) }));
  } else {
    setApi(
      createHttpApi(config, {
        getToken: (force) => getIdToken(config, force),
        onNotInvited: () => events.dispatchEvent(new Event('notInvited')),
        onSignedOut: () => events.dispatchEvent(new Event('signedOut')),
      }),
    );
  }

  if (window.location.pathname === '/callback') {
    try {
      navigate(await completeLogin(config, window.location.search), true);
    } catch (e) {
      navigate('/', true);
      // すでにログイン済み(古い /callback を開き直したなど)なら、そのまま続ける
      if (!hasSession()) return { config, phase: { kind: 'signedOut', message: describeError(e) } };
    }
  }
  return { config, phase: hasSession() ? await loadMe() : { kind: 'signedOut' } };
}

async function loadMe(): Promise<Phase> {
  try {
    return { kind: 'ready', me: await api().getMe() };
  } catch (e) {
    if (e instanceof ApiError && e.code === 'not_invited') return { kind: 'notInvited' };
    if (e instanceof AuthRequiredError) return { kind: 'signedOut', message: e.message };
    return { kind: 'fatal', message: describeError(e) };
  }
}

// /threads/:id の id を取り出す。壊れた %xx(/threads/% など)は、ないページとして扱う
export function threadIdFromPath(path: string): string | null {
  const raw = /^\/threads\/([^/]+)\/?$/.exec(path)?.[1];
  if (!raw) return null;
  try {
    return decodeURIComponent(raw);
  } catch {
    return null;
  }
}

// 認可コードは一度しか使えないので、起動の処理は(StrictMode の二重実行でも)一度だけ行う
let setupOnce: ReturnType<typeof setup> | null = null;

export function App() {
  const [config, setConfig] = useState<AppConfig | null>(null);
  const [phase, setPhase] = useState<Phase>({ kind: 'loading' });
  const path = usePath();

  useEffect(() => {
    let alive = true;
    setupOnce ??= setup();
    setupOnce.then(
      (r) => {
        if (!alive) return;
        setConfig(r.config);
        setPhase(r.phase);
      },
      (e: unknown) => alive && setPhase({ kind: 'fatal', message: describeError(e) }),
    );
    const onNotInvited = () => setPhase({ kind: 'notInvited' });
    const onSignedOut = () => setPhase({ kind: 'signedOut', message: new AuthRequiredError().message });
    events.addEventListener('notInvited', onNotInvited);
    events.addEventListener('signedOut', onSignedOut);
    return () => {
      alive = false;
      events.removeEventListener('notInvited', onNotInvited);
      events.removeEventListener('signedOut', onSignedOut);
    };
  }, []);

  const refreshMe = useCallback(async () => {
    try {
      const me = await api().getMe();
      setPhase((p) => (p.kind === 'ready' ? { kind: 'ready', me } : p));
    } catch {
      // 利用状況の表示が古くなるだけなので、ここでは何もしない
    }
  }, []);

  const login = useCallback(async () => {
    if (!config) return;
    try {
      const signedIn = await startLogin(config, window.location.pathname + window.location.search);
      if (signedIn) {
        setPhase({ kind: 'loading' });
        setPhase(await loadMe());
      }
    } catch (e) {
      setPhase({ kind: 'signedOut', message: describeError(e) });
    }
  }, [config]);

  const relogin = useCallback(async () => {
    // グループへの追加は、トークンを取り直すまで反映されない
    clearSession();
    await login();
  }, [login]);

  const signOut = useCallback(() => {
    if (!config) return;
    // Cognito のログアウトへ移動を始めたあとは、履歴や画面を触らない
    if (logout(config)) return;
    navigate('/', true);
    setPhase({ kind: 'signedOut' });
  }, [config]);

  if (phase.kind === 'loading') {
    return (
      <main className="center">
        <p role="status">読み込み中…</p>
      </main>
    );
  }
  if (phase.kind === 'fatal') {
    return (
      <main className="center">
        <div className="card narrow">
          <h1>file-checker</h1>
          <p role="alert" className="error">
            {phase.message}
          </p>
          <button type="button" onClick={() => window.location.reload()}>
            読み込み直す
          </button>
        </div>
      </main>
    );
  }
  if (phase.kind === 'signedOut') return <LoginPage message={phase.message} onLogin={login} />;
  if (phase.kind === 'notInvited') return <NotInvitedPage onRelogin={relogin} onLogout={signOut} />;

  const me = phase.me;
  const threadId = threadIdFromPath(path);

  return (
    <>
      <header className="app-header">
        <Link to="/" className="brand">
          file-checker
        </Link>
        <div className="user">
          <span className="user-name" title={me.email}>
            {me.name || me.email}
          </span>
          <button type="button" className="ghost" onClick={signOut}>
            ログアウト
          </button>
        </div>
      </header>
      <main className="container">
        {threadId ? (
          <ThreadPage key={threadId} threadId={threadId} me={me} onUsageChanged={refreshMe} />
        ) : path === '/' ? (
          <ThreadListPage me={me} onUsageChanged={refreshMe} />
        ) : (
          <div className="card">
            <h1>ページが見つかりません</h1>
            <p>
              <Link to="/">スレッドの一覧へ戻る</Link>
            </p>
          </div>
        )}
      </main>
    </>
  );
}
