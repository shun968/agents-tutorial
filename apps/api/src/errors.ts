// API が返すエラー。{ error, message } の形で返す
export class HttpError extends Error {
  constructor(
    readonly status: 400 | 401 | 403 | 404 | 409 | 429 | 500,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

// 権限がない場合も、あることを知らせないように 404 を返す
export const notFound = () => new HttpError(404, 'not_found', '見つかりません。');
