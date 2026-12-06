// Cognito の ID トークンの検証。
// API Gateway の検証がなくなったので、Lambda が自分で確かめる(CloudFront → Lambda の関数 URL)
import { GetParameterCommand } from '@aws-sdk/client-ssm';
import { CognitoJwtVerifier } from 'aws-jwt-verify';

// トークンを検証して、クレームを返す。正しくなければ投げる
export type TokenVerifier = (token: string) => Promise<Record<string, unknown>>;

export interface TokenVerifierOptions {
  userPoolId: string | undefined;
  // アプリクライアントの ID を取ってくる(Parameter Store から)。失敗したら投げる
  loadClientId: () => Promise<string>;
  // テスト用。渡すと、JWKS をネットワークから取らずに、これを使う
  jwks?: { keys: any[] };
}

// 署名(ユーザープールの JWKS)、発行元、対象(クライアント ID)、種類(ID トークン)、期限を確かめる。
// クライアント ID は、最初の呼び出しで取り、取れたら実行環境が続く間は使い回す(JWKS も、検証器の中に持つ)。
// 取れなかった場合は覚えず、次の呼び出しでもう一度取りにいく。
// ユーザープールの ID かクライアント ID が分からない間は、すべてのトークンを断る(投げる)
export function createTokenVerifier(options: TokenVerifierOptions): TokenVerifier {
  let verify: TokenVerifier | null = null;

  async function prepare(): Promise<TokenVerifier> {
    if (!options.userPoolId) throw new Error('USER_POOL_ID がない');
    const clientId = await options.loadClientId();
    if (!clientId) throw new Error('アプリクライアントの ID が空');
    const verifier = CognitoJwtVerifier.create({
      userPoolId: options.userPoolId,
      clientId,
      tokenUse: 'id',
    });
    if (options.jwks) verifier.cacheJwks(options.jwks as any);
    return async (token) => (await verifier.verify(token)) as unknown as Record<string, unknown>;
  }

  return async (token) => {
    if (!verify) {
      try {
        verify = await prepare();
      } catch (err) {
        console.error('ID トークンを検証する準備ができない。すべての呼び出しを断る', err);
        throw new Error('token verifier is not available');
      }
    }
    return verify(token);
  };
}

// 環境変数 USER_POOL_CLIENT_ID_PARAM が指す、Parameter Store のパラメーター(String)を読む。
// Terraform の依存の循環を避けるため、クライアント ID は Lambda の環境変数にできない
export function ssmClientIdLoader(
  ssm: { send(command: any): Promise<any> },
  parameterName: string | undefined,
): () => Promise<string> {
  return async () => {
    if (!parameterName) throw new Error('USER_POOL_CLIENT_ID_PARAM がない');
    const res = await ssm.send(new GetParameterCommand({ Name: parameterName }));
    const value: unknown = res.Parameter?.Value;
    if (typeof value !== 'string' || value.trim() === '') throw new Error('パラメーターの値がない');
    return value.trim();
  };
}
