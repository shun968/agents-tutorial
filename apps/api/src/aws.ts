// AWS の呼び出し(S3 の署名付き URL、SQS、Cognito)。テストでは Aws を差し替える
import {
  CognitoIdentityProviderClient,
  ListUsersInGroupCommand,
} from '@aws-sdk/client-cognito-identity-provider';
import {
  CopyObjectCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  type S3Client,
} from '@aws-sdk/client-s3';
import { SendMessageCommand, SQSClient } from '@aws-sdk/client-sqs';
import { createPresignedPost } from '@aws-sdk/s3-presigned-post';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import type { Config } from './config';

export interface Member {
  sub: string;
  email: string;
  name: string;
}

export interface Upload {
  url: string;
  fields: Record<string, string>;
}

export interface Aws {
  presignUpload(key: string, contentType: string): Promise<Upload>;
  presignDownload(key: string, fileName: string): Promise<string>;
  // オブジェクトの大きさと ETag。なければ null
  objectInfo(key: string): Promise<{ size: number; etag: string } | null>;
  // バケットの中でコピーする。etag は、コピー元がこの ETag のときだけコピーする条件
  copyObject(fromKey: string, toKey: string, etag: string): Promise<void>;
  deleteObject(key: string): Promise<void>;
  enqueueRun(runId: string, threadId: string): Promise<void>;
  listGroupUsers(group: string): Promise<Member[]>;
}

// 署名付き URL の有効期間(秒)
const PRESIGN_SECONDS = 300;

export function createAws(config: Config, s3: S3Client): Aws {
  const sqs = new SQSClient({});
  const cognito = new CognitoIdentityProviderClient({});
  const bucket = config.filesBucket;

  return {
    // 大きさ、種類、キーを、署名の条件で固定する。
    // fields には key と Content-Type も入る。画面は fields をそのまま送り、最後に file を足す
    async presignUpload(key, contentType) {
      const { url, fields } = await createPresignedPost(s3, {
        Bucket: bucket,
        Key: key,
        Conditions: [
          ['content-length-range', 1, config.limits.fileMaxBytes],
          ['eq', '$Content-Type', contentType],
        ],
        Fields: { 'Content-Type': contentType },
        Expires: PRESIGN_SECONDS,
      });
      return { url, fields };
    },

    presignDownload(key, fileName) {
      return getSignedUrl(
        s3,
        new GetObjectCommand({
          Bucket: bucket,
          Key: key,
          // ブラウザーの中で開かせず、保存させる
          ResponseContentDisposition: `attachment; filename*=UTF-8''${encodeURIComponent(fileName)}`,
        }),
        { expiresIn: PRESIGN_SECONDS },
      );
    },

    async objectInfo(key) {
      try {
        const head = await s3.send(new HeadObjectCommand({ Bucket: bucket, Key: key }));
        return { size: head.ContentLength ?? 0, etag: head.ETag ?? '' };
      } catch (err) {
        const e = err as { name?: string; $metadata?: { httpStatusCode?: number } };
        if (e.name === 'NotFound' || e.$metadata?.httpStatusCode === 404) return null;
        throw err;
      }
    },

    async copyObject(fromKey, toKey, etag) {
      await s3.send(
        new CopyObjectCommand({
          Bucket: bucket,
          Key: toKey,
          CopySource: `${bucket}/${fromKey.split('/').map(encodeURIComponent).join('/')}`,
          CopySourceIfMatch: etag,
        }),
      );
    },

    async deleteObject(key) {
      await s3.send(new DeleteObjectCommand({ Bucket: bucket, Key: key }));
    },

    // スレッドの ID をグループにして、同じスレッドの実行を順番にする
    async enqueueRun(runId, threadId) {
      await sqs.send(
        new SendMessageCommand({
          QueueUrl: config.queueUrl,
          MessageBody: JSON.stringify({ runId, threadId }),
          MessageGroupId: threadId,
          MessageDeduplicationId: runId,
        }),
      );
    },

    async listGroupUsers(group) {
      const users: Member[] = [];
      let token: string | undefined;
      do {
        const page = await cognito.send(
          new ListUsersInGroupCommand({
            UserPoolId: config.userPoolId,
            GroupName: group,
            Limit: 60,
            NextToken: token,
          }),
        );
        for (const u of page.Users ?? []) {
          if (u.Enabled === false) continue;
          const attr = (name: string) => u.Attributes?.find((a) => a.Name === name)?.Value ?? '';
          const sub = attr('sub');
          if (sub === '') continue;
          const email = attr('email');
          users.push({ sub, email, name: attr('name') || email });
        }
        token = page.NextToken;
      } while (token);
      return users;
    },
  };
}
