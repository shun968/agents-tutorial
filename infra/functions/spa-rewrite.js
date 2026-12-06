// 画面の中の経路(/threads/xxx、/callback など)を、index.html に書き換える。
// 最後の区切りに「.」がある要求(/assets/app.js、/config.json)は、ファイルとしてそのまま通す。
function handler(event) {
  var request = event.request;
  var last = request.uri.substring(request.uri.lastIndexOf('/') + 1);
  if (last.indexOf('.') === -1) {
    request.uri = '/index.html';
  }
  return request;
}
