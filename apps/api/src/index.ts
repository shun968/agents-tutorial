// Lambda の入口。クライアントと接続は、呼び出しをまたいで使い回す
import { BedrockAgentCoreClient } from '@aws-sdk/client-bedrock-agentcore';
import { S3Client } from '@aws-sdk/client-s3';
import { handle } from 'hono/aws-lambda';
import { createApp } from './app';
import { createAws } from './aws';
import { loadConfig } from './config';
import { connectDsql, createDb } from './db';
import { deleteThread } from './thread-deletion';

const config = loadConfig(process.env);
const db = createDb(() => connectDsql(config.dsqlEndpoint, config.dsqlRole, config.region));
const s3 = new S3Client({});
const agentcore = new BedrockAgentCoreClient({});

const app = createApp({
  db,
  aws: createAws(config, s3),
  config,
  deleteThread: (threadId) =>
    deleteThread({ db, s3, agentcore, bucket: config.filesBucket, memoryId: config.memoryId }, threadId),
});

export const handler = handle(app);
