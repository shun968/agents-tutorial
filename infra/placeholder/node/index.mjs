// アプリのコードができるまでの仮のハンドラー。api と worker の両方で使う。
export const handler = async (event) => {
  if (event?.Records) {
    // SQS からの起動。失敗させて、メッセージを退避用のキューに送る
    throw new Error("worker is not deployed yet");
  }
  if (event?.requestContext?.http) {
    return {
      statusCode: 501,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ message: "api is not deployed yet" }),
    };
  }
  return { message: "not deployed yet" };
};
