// 画面の中の経路(/threads/xxx、/callback など)を、index.html に書き換える。
// 配っているファイル(/assets/ 以下、/index.html、/config.json)は、そのまま通す。
// それ以外で、最後の区切りに「.」がある要求は、S3 に渡さずに 404 を返す。
// でたらめなファイル名を大量に要求して、S3 の料金を増やされないためである。
function handler(event) {
  var request = event.request;
  var uri = request.uri;
  if (uri === '/index.html' || uri === '/config.json' || uri.indexOf('/assets/') === 0) {
    return request;
  }
  var last = uri.substring(uri.lastIndexOf('/') + 1);
  if (last.indexOf('.') !== -1) {
    return {
      statusCode: 404,
      statusDescription: 'Not Found',
      headers: { 'cache-control': { value: 'public, max-age=300' } },
    };
  }
  request.uri = '/index.html';
  return request;
}
