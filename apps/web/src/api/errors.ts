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

// 利用者にそのまま見せてよい、日本語の文を持つエラー(設定の読み込み、ログインの途中の失敗など)
export class AppError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AppError';
  }
}

// ログインし直しが必要なとき(トークンがない、更新できない)
export class AuthRequiredError extends Error {
  constructor() {
    super('ログインの有効期限が切れました。もう一度ログインしてください。');
    this.name = 'AuthRequiredError';
  }
}

// サーバーに届かなかった、または応答が返らなかったとき。もう一度試せば直ることがある
export class NetworkError extends Error {
  constructor(message = '通信に失敗しました。接続を確認してください。') {
    super(message);
    this.name = 'NetworkError';
  }
}

// fetch 自体の失敗(接続できない、時間切れ)だけを NetworkError にする。ほかはそのまま返す
export function toNetworkError(e: unknown): unknown {
  if (e instanceof DOMException && (e.name === 'TimeoutError' || e.name === 'AbortError')) {
    return new NetworkError('応答がありませんでした。少し待ってからお試しください。');
  }
  if (e instanceof TypeError) return new NetworkError();
  return e;
}

// 今月の費用の上限で、新しい指示を止めているときの文。エラーと、画面の上の案内の両方で使う
export const MONTHLY_COST_STOPPED_MESSAGE = '今月の費用の上限に達したため、新しい指示を受け付けていません。来月になると再開します。';

// 利用者ごとの、今月の費用の上限で止めているときの文
export const USER_COST_STOPPED_MESSAGE = '今月、あなたが使える費用の上限に達しました。来月になると再開します。';

const CODE_MESSAGES: Record<string, string> = {
  limit_monthly_cost: MONTHLY_COST_STOPPED_MESSAGE,
  limit_user_monthly_cost: USER_COST_STOPPED_MESSAGE,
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

// API の手前(CloudFront と WAF)が返した 403 / 429 に付けるコード。
// API 自身の 403 / 429 は、必ず JSON の error を持つので、それがないものを手前の制限として扱う
export const EDGE_BLOCKED = 'edge_blocked';
export const EDGE_BLOCKED_MESSAGE = 'アクセスが集中しているか、一時的に制限されています。しばらく待ってから、もう一度お試しください。';

export function isEdgeBlocked(e: unknown): boolean {
  return e instanceof ApiError && e.code === EDGE_BLOCKED;
}

// 応答の本文は { error, message } の形。そうでない応答(CloudFront や WAF が返すエラーなど)も受ける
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
  if (code === '' && (status === 403 || status === 429)) return new ApiError(status, EDGE_BLOCKED, EDGE_BLOCKED_MESSAGE);
  return new ApiError(status, code, messageFor(status, code, serverMessage));
}

export function describeError(e: unknown): string {
  if (e instanceof ApiError || e instanceof AuthRequiredError || e instanceof NetworkError || e instanceof AppError) return e.message;
  // それ以外(画面の側の不具合など)は、中身の英語の文を出さない
  return 'エラーが起きました。画面を読み込み直してください。';
}
