// API のエラーを、画面に出す日本語の文に直す。

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
  }
}

// ログインし直しが必要なとき(トークンがない、更新できない)
export class AuthRequiredError extends Error {
  constructor() {
    super('ログインの有効期限が切れました。もう一度ログインしてください。');
    this.name = 'AuthRequiredError';
  }
}

const CODE_MESSAGES: Record<string, string> = {
  not_invited: 'まだ招待されていません。管理者がグループに追加したあと、ログインし直してください。',
  limit_daily_runs: '1日に送れる指示の上限に達しました。明日もう一度お試しください。',
  limit_monthly_runs: '今月の全体の実行回数が上限に達しました。来月までお待ちください。',
  limit_thread_runs: 'このスレッドで送れる指示の上限に達しました。新しいスレッドを作ってください。',
  limit_threads: 'スレッドの数が上限に達しました。使わないスレッドを削除してください。',
  limit_files: 'このスレッドに置けるファイルの数が上限に達しました。',
};

export function messageFor(status: number, code: string, serverMessage?: string): string {
  const known = CODE_MESSAGES[code];
  if (known) return known;
  if (status === 404) return '見つかりません。削除されたか、見る権限がありません。';
  if (serverMessage) return serverMessage;
  if (status === 429) return '利用が集中しています。少し待ってからお試しください。';
  if (status === 403) return 'この操作を行う権限がありません。';
  if (status === 400) return '入力の内容を確認してください。';
  if (status === 409) return '状態が変わったため、処理できませんでした。画面を読み込み直してください。';
  if (status >= 500) return 'サーバーでエラーが起きました。少し待ってからお試しください。';
  return `エラーが起きました(${status})。`;
}

// 応答の本文は { error, message } の形。そうでない応答(API Gateway 自身のエラーなど)も受ける
export function errorFromBody(status: number, body: unknown): ApiError {
  let code = '';
  let serverMessage: string | undefined;
  if (typeof body === 'object' && body !== null) {
    const b = body as Record<string, unknown>;
    if (typeof b.error === 'string') {
      code = b.error;
      // error がある応答だけ、message を日本語の文として信用する
      if (typeof b.message === 'string' && b.message !== '') serverMessage = b.message;
    }
  }
  return new ApiError(status, code, messageFor(status, code, serverMessage));
}

export function describeError(e: unknown): string {
  if (e instanceof ApiError || e instanceof AuthRequiredError) return e.message;
  if (e instanceof TypeError) return '通信に失敗しました。接続を確認してください。';
  if (e instanceof Error && e.message) return e.message;
  return 'エラーが起きました。';
}
