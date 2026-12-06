// @vitest-environment jsdom
// 偽物の API で、主な画面が実行時のエラーなく表示されることを確かめる。

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

beforeEach(() => {
  vi.resetModules();
  sessionStorage.clear();
  window.history.replaceState(null, '', '/');
  // jsdom の版によっては、dialog の showModal がない
  HTMLDialogElement.prototype.showModal ??= function (this: HTMLDialogElement) {
    this.setAttribute('open', '');
  };
  HTMLDialogElement.prototype.close ??= function (this: HTMLDialogElement) {
    this.removeAttribute('open');
    this.dispatchEvent(new Event('close'));
  };
});

afterEach(() => {
  cleanup();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

async function renderApp(mock: string) {
  vi.stubEnv('VITE_MOCK', mock);
  const { App } = await import('./App');
  return render(<App />);
}

it('ログインから、一覧、スレッド、指示の送信、共有まで表示できる', async () => {
  const errors = vi.spyOn(console, 'error');
  await renderApp('1');

  fireEvent.click(await screen.findByRole('button', { name: 'Google でログイン' }));

  // 一覧: 自分のスレッドと、共有されたスレッド
  expect(await screen.findByText('契約書の確認')).toBeTruthy();
  expect(screen.getByText('共有 · 鈴木 次郎')).toBeTruthy();
  expect(screen.getByText('1 / 10 回')).toBeTruthy();

  // スレッドの中: 結果は文字のまま表示する
  fireEvent.click(screen.getByText('契約書の確認'));
  const result = await screen.findByText(/ページ数: 12/);
  expect(result.textContent).toContain('<b>これは HTML として解釈されず');
  expect(result.querySelector('b')).toBeNull();
  expect(window.location.pathname).toBe('/threads/aaaaaaaa-0000-4000-8000-000000000001');
  expect(screen.getByText('contract.pdf')).toBeTruthy();

  // 指示を送ると、順番待ちになる
  fireEvent.change(screen.getByLabelText('検証の指示'), { target: { value: '1ページ目を確認' } });
  fireEvent.click(screen.getByRole('button', { name: '送信' }));
  expect(await screen.findByText('順番待ち')).toBeTruthy();
  expect(screen.getByText(/2 \/ 10 回/)).toBeTruthy();

  // 3 秒ごとの読み直しで、状態が進む
  expect(await screen.findByText('実行中', undefined, { timeout: 6000 })).toBeTruthy();

  // ファイルの種類は、送る前に確かめる
  const input = screen.getByLabelText(/ファイルを追加/);
  fireEvent.change(input, { target: { files: [new File(['x'], 'a.txt', { type: 'text/plain' })] } });
  expect(await screen.findByText('PDF か PNG のファイルを選んでください。')).toBeTruthy();
  fireEvent.change(input, { target: { files: [new File(['%PDF-1.4'], 'new.pdf', { type: 'application/pdf' })] } });
  expect(await screen.findByRole('button', { name: 'new.pdf' }, { timeout: 3000 })).toBeTruthy();

  // 共有: 追加できる相手を追加する
  fireEvent.click(screen.getByRole('button', { name: /^共有/ }));
  fireEvent.click(await screen.findByRole('button', { name: '鈴木 次郎 を追加', hidden: true }));
  expect(await screen.findByRole('button', { name: '鈴木 次郎 との共有を解除', hidden: true })).toBeTruthy();

  // ログアウトで、ログインの画面に戻る
  fireEvent.click(screen.getByRole('button', { name: 'ログアウト' }));
  expect(await screen.findByRole('button', { name: 'Google でログイン' })).toBeTruthy();
  expect(sessionStorage.length).toBe(0);
  expect(errors).not.toHaveBeenCalled();
}, 20_000);

it('共有されたスレッドでは、抜けることができ、削除と共有は出ない', async () => {
  vi.spyOn(window, 'confirm').mockReturnValue(true);
  window.history.replaceState(null, '', '/threads/aaaaaaaa-0000-4000-8000-000000000002');
  await renderApp('1');
  fireEvent.click(await screen.findByRole('button', { name: 'Google でログイン' }));

  expect(await screen.findByText('実行が時間内に終わりませんでした。')).toBeTruthy();
  expect(screen.queryByRole('button', { name: '削除' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '共有を抜ける' }));
  await waitFor(() => expect(window.location.pathname).toBe('/'));
  expect(await screen.findByText('契約書の確認')).toBeTruthy();
  expect(screen.queryByText('図面の PNG')).toBeNull();
});

it('ないスレッドは、見つからない表示にする', async () => {
  window.history.replaceState(null, '', '/threads/nope');
  await renderApp('1');
  fireEvent.click(await screen.findByRole('button', { name: 'Google でログイン' }));
  expect(await screen.findByText('見つかりません。削除されたか、見る権限がありません。')).toBeTruthy();
});

it('招待されていない利用者には、案内の画面を出す', async () => {
  await renderApp('not_invited');
  fireEvent.click(await screen.findByRole('button', { name: 'Google でログイン' }));
  expect(await screen.findByRole('heading', { name: 'まだ招待されていません' })).toBeTruthy();
  expect(screen.getByRole('button', { name: 'ログインし直す' })).toBeTruthy();
});

it('壊れた URL(/threads/%)でも画面が消えず、見つからない表示にする', async () => {
  window.history.replaceState(null, '', '/threads/%');
  await renderApp('1');
  fireEvent.click(await screen.findByRole('button', { name: 'Google でログイン' }));
  expect(await screen.findByRole('heading', { name: 'ページが見つかりません' })).toBeTruthy();
  expect(screen.getByRole('button', { name: 'ログアウト' })).toBeTruthy();
});

it('/callback の処理に失敗しても、ログイン済みなら、そのまま続ける', async () => {
  sessionStorage.setItem('file-checker.tokens', JSON.stringify({ idToken: 'mock-token', refreshToken: null, expiresAt: Date.now() + 3_600_000 }));
  window.history.replaceState(null, '', '/callback?code=used&state=stale');
  await renderApp('1');
  expect(await screen.findByText('契約書の確認')).toBeTruthy();
  expect(window.location.pathname).toBe('/');
  expect(screen.queryByRole('button', { name: 'Google でログイン' })).toBeNull();
});

it('/callback の処理に失敗し、ログインもしていなければ、理由を出す', async () => {
  window.history.replaceState(null, '', '/callback?error=access_denied');
  await renderApp('1');
  expect((await screen.findByRole('alert')).textContent).toContain('ログインできませんでした');
});

it('費用の上限で止まっている間は、案内を出し、送信だけを止める', async () => {
  await renderApp('cost_stopped');
  fireEvent.click(await screen.findByRole('button', { name: 'Google でログイン' }));

  // 一覧: 案内が出る。スレッドの作成と削除は使える
  expect(await screen.findByText('契約書の確認')).toBeTruthy();
  expect(screen.getByRole('status', { name: '費用の上限' }).textContent).toContain('今月の費用の上限に達したため');
  expect((screen.getByLabelText('新しいスレッドの名前') as HTMLInputElement).disabled).toBe(false);
  expect((screen.getByRole('button', { name: '「契約書の確認」を削除' }) as HTMLButtonElement).disabled).toBe(false);

  // スレッドの中: 結果は見られる。送信は、文字を入れても押せない
  fireEvent.click(screen.getByText('契約書の確認'));
  expect(await screen.findByText(/ページ数: 12/)).toBeTruthy();
  expect(screen.getByRole('status', { name: '費用の上限' })).toBeTruthy();
  fireEvent.change(screen.getByLabelText('検証の指示'), { target: { value: '確認して' } });
  expect((screen.getByRole('button', { name: '送信' }) as HTMLButtonElement).disabled).toBe(true);
  expect(screen.getByText(/今月の費用の上限に達したため、送信できません/)).toBeTruthy();

  // ファイル、共有、削除は使える
  expect((screen.getByRole('button', { name: 'contract.pdf' }) as HTMLButtonElement).disabled).toBe(false);
  expect((screen.getByLabelText(/ファイルを追加/) as HTMLInputElement).disabled).toBe(false);
  expect((screen.getByRole('button', { name: /^共有/ }) as HTMLButtonElement).disabled).toBe(false);
  expect((screen.getByRole('button', { name: '削除' }) as HTMLButtonElement).disabled).toBe(false);
});

it('止まっていないときは、案内を出さない', async () => {
  await renderApp('1');
  fireEvent.click(await screen.findByRole('button', { name: 'Google でログイン' }));
  expect(await screen.findByText('契約書の確認')).toBeTruthy();
  expect(screen.queryByRole('status', { name: '費用の上限' })).toBeNull();
});

it('自分の費用の上限で止まっている間も、案内を出し、送信だけを止める', async () => {
  await renderApp('user_cost_stopped');
  fireEvent.click(await screen.findByRole('button', { name: 'Google でログイン' }));

  expect(await screen.findByText('契約書の確認')).toBeTruthy();
  expect(screen.getByRole('status', { name: '費用の上限' }).textContent).toBe('今月、あなたが使える費用の上限に達しました。来月になると再開します。');
  expect((screen.getByLabelText('新しいスレッドの名前') as HTMLInputElement).disabled).toBe(false);

  fireEvent.click(screen.getByText('契約書の確認'));
  expect(await screen.findByText(/ページ数: 12/)).toBeTruthy();
  expect(screen.getByRole('status', { name: '費用の上限' }).textContent).toContain('あなたが使える費用');
  fireEvent.change(screen.getByLabelText('検証の指示'), { target: { value: '確認して' } });
  expect((screen.getByRole('button', { name: '送信' }) as HTMLButtonElement).disabled).toBe(true);
  expect(screen.getByText(/あなたが使える費用の上限に達したため、送信できません/)).toBeTruthy();
  expect((screen.getByLabelText(/ファイルを追加/) as HTMLInputElement).disabled).toBe(false);
  expect((screen.getByRole('button', { name: /^共有/ }) as HTMLButtonElement).disabled).toBe(false);
  expect((screen.getByRole('button', { name: '削除' }) as HTMLButtonElement).disabled).toBe(false);
});
