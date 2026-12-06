// トークンの形をしたヘッダーがない要求を、Lambda に渡す前に断る。
// 署名の検証は Lambda で行う。ここは、認証していない大量の要求で Lambda を動かされないための、安い足切りである。
var TOKEN = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;

function handler(event) {
  var header = event.request.headers['x-id-token'];
  // 同じヘッダーが2つ以上ある要求も断る。WAF と Lambda で、見る値が食い違わないようにする
  var duplicated = header && header.multiValue && header.multiValue.length > 1;
  if (!header || duplicated || header.value.length > 8192 || !TOKEN.test(header.value)) {
    return {
      statusCode: 401,
      statusDescription: 'Unauthorized',
      headers: {
        'content-type': { value: 'application/json' },
        'cache-control': { value: 'no-store' },
      },
      body: { encoding: 'text', data: '{"error":"unauthorized"}' },
    };
  }
  return event.request;
}
