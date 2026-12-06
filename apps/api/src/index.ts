// Lambda の入口。クライアントと接続は、呼び出しをまたいで使い回す
import { BedrockAgentCoreClient } from '@aws-sdk/client-bedrock-agentcore';
import { S3Client } from '@aws-sdk/client-s3';
import { SSMClient } from '@aws-sdk/client-ssm';
import { handle } from 'hono/aws-lambda';
import { createApp } from './app';
import { createAws } from './aws';
import { loadConfig } from './config';
import { connectDsql, createDb } from './db';
import { deleteThread } from './thread-deletion';
import { createTokenVerifier, ssmClientIdLoader } from './token';

const config = loadConfig(process.env);
if (!config.cost) {
  // 画面の表示は続けられるように、起動は止めない。新しい指示だけを断る
  console.error('費用の上限の環境変数(LIMIT_MONTHLY_COST_USD、LIMIT_USER_COST_SHARE、PRICE_*、COST_*)が正しくない。新しい指示を受け付けない');
}
const db = createDb(() => connectDsql(config.dsqlEndpoint, config.dsqlRole, config.region));
const s3 = new S3Client({});
const agentcore = new BedrockAgentCoreClient({});

const app = createApp({
  db,
  aws: createAws(config, s3),
  config,
  verifyToken: createTokenVerifier({
    userPoolId: config.userPoolId,
    loadClientId: ssmClientIdLoader(new SSMClient({}), config.userPoolClientIdParam),
  }),
  deleteThread: (threadId) =>
    deleteThread({ db, s3, agentcore, bucket: config.filesBucket, memoryId: config.memoryId }, threadId),
});

// 関数 URL のイベント(ペイロード形式 2.0)を受ける
export const handler = handle(app);
