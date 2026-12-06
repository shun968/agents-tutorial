// HTTP の API。CloudFront の後ろの、Lambda の関数 URL で動く。経路は /api の下。
// ID トークンは、ここで検証する(X-Id-Token ヘッダー)
import { randomUUID } from 'node:crypto';
import { Hono } from 'hono';
import {
  allowedGroupsOf,
  getThreadAccess,
  identityFromClaims,
  isInvited,
  type Identity,
  type ThreadAccess,
  type ThreadRole,
} from './auth';
import type { Aws, Member } from './aws';
import type { Config } from './config';
import { readMonthUsage, wouldExceedMonthlyCost, wouldExceedUserCost } from './cost';
import { isUuid, type Db, type Queryable, type Row } from './db';
import { HttpError, notFound } from './errors';
import { checkFileLimit, checkRunLimits, checkThreadLimit, limitError } from './limits';
import { threadPrefix, uploadKey } from './thread-deletion';
import { failStaleRuns, staleRunError } from './stale-runs';
import type { TokenVerifier } from './token';
import { jstDayStart, jstMonthKey, jstMonthStart } from './time';

export interface Deps {
  db: Db;
  aws: Aws;
  config: Config;
  // ID トークンの検証(token.ts)。正しくなければ投げる。準備ができない間も投げる
  verifyToken: TokenVerifier;
  // 行、S3 のファイル、記憶を消す(thread-deletion.ts)
  deleteThread(threadId: string): Promise<unknown>;
  now?: () => Date;
}

type Env = {
  Variables: { user: Identity };
};

const CONTENT_TYPES = ['application/pdf', 'image/png'];

// 署名付き URL の期限(5 分)を過ぎても pending のままの行は、もうアップロードできない。
// 作ってから 10 分を過ぎた pending は、期限切れとして扱う(数えない、返さない、次のアップロードのときに消す)
const PENDING_EXPIRY_MINUTES = 10;

const iso = (value: Date | null): string | null => (value ? new Date(value).toISOString() : null);

function toThread(row: Row, role: ThreadRole) {
  return {
    id: row.id as string,
    title: row.title as string,
    ownerSub: row.owner_sub as string,
    ownerName: row.owner_name as string,
    role,
    createdAt: iso(row.created_at)!,
    lastRunAt: iso(row.last_run_at),
  };
}

function toFile(row: Row) {
  return {
    id: row.id as string,
    name: row.name as string,
    contentType: row.content_type as string,
    sizeBytes: Number(row.size_bytes),
    status: row.status as string,
    uploadedBy: row.uploaded_by as string,
    createdAt: iso(row.created_at)!,
  };
}

function toRun(row: Row) {
  return {
    id: row.id as string,
    senderSub: row.sender_sub as string,
    senderName: row.sender_name as string,
    instruction: row.instruction as string,
    status: row.status as string,
    result: (row.result as string | null) ?? null,
    error: (row.error as string | null) ?? null,
    createdAt: iso(row.created_at)!,
    startedAt: iso(row.started_at),
    finishedAt: iso(row.finished_at),
  };
}

const toMember = (row: Row): Member => ({
  sub: row.user_sub,
  email: row.user_email,
  name: row.user_name,
});

// 文字数は、コードポイントで数える
const length = (text: string) => [...text].length;

const count = async (q: Queryable, sql: string, params: unknown[]): Promise<number> =>
  Number((await q.query(sql, params)).rows[0]?.n ?? 0);

export function createApp(deps: Deps) {
  const { db, aws, config } = deps;
  const limits = config.limits;
  const now = deps.now ?? (() => new Date());
  // 関数 URL には、/api を含む経路が届く
  const root = new Hono<Env>();
  // すべての応答(成功、エラー、401、404。/api の外も含む)を、CloudFront にもブラウザーにも保存させない
  root.use('*', async (c, next) => {
    await next();
    c.header('Cache-Control', 'no-store');
  });
  const app = root.basePath('/api');
  const pendingExpiry = () => new Date(now().getTime() - PENDING_EXPIRY_MINUTES * 60_000);

  root.onError((err, c) => {
    if (err instanceof HttpError) {
      return c.json({ error: err.code, message: err.message }, err.status);
    }
    console.error(err);
    return c.json({ error: 'internal', message: 'サーバーでエラーが起きました。' }, 500);
  });

  root.notFound((c) => c.json({ error: 'not_found', message: '見つかりません。' }, 404));

  // すべての経路で、最初に ID トークンを検証する。
  // Authorization ヘッダーは使わない(CloudFront が、関数 URL への署名で上書きする)。
  // ない、正しくない、期限切れは、どれも 401。理由は返さない
  async function verifiedClaims(token: string | undefined): Promise<Record<string, unknown>> {
    const unauthorized = () => new HttpError(401, 'unauthorized', '認証が必要です。');
    if (!token) throw unauthorized();
    try {
      return await deps.verifyToken(token);
    } catch (err) {
      // トークンそのものは、記録しない
      console.warn('ID トークンを検証できなかった', (err as { name?: string }).name ?? 'Error');
      throw unauthorized();
    }
  }

  // 招待されていない利用者は、DSQL に触る前に、ここで断る
  app.use('*', async (c, next) => {
    const claims = await verifiedClaims(c.req.header('x-id-token'));
    const user = identityFromClaims(claims);
    if (!user || !isInvited(user.groups, config.allowedGroups)) {
      throw new HttpError(
        403,
        'not_invited',
        '招待されていません。管理者にグループへの追加を依頼し、ログインし直してください。',
      );
    }
    c.set('user', user);
    await next();
  });

  // スレッドを扱う処理は、最初にこれを通す
  async function requireAccess(user: Identity, threadId: string, ownerOnly = false): Promise<ThreadAccess> {
    const access = await getThreadAccess(db, user.sub, threadId);
    if (!access) throw notFound();
    if (ownerOnly && access.role !== 'owner') {
      throw new HttpError(403, 'forbidden', 'この操作は、スレッドの所有者だけができます。');
    }
    return access;
  }

  // DSQL が見つけるのは、同じ行への書き込みどうしの競合だけ。「数えてから足す」は、そのままでは
  // 並行する呼び出しがどちらも通ってしまう。数える前に、共通の行に実際に書き込んで、
  // 並行するトランザクションの片方をコミットで失敗させる(db.tx がやり直し、数え直す)。

  // スレッドの行に書き込む。スレッドごとの上限(ファイル、指示)と、並行する削除に対して使う
  async function lockThread(q: Queryable, threadId: string, lastRunAt?: Date): Promise<void> {
    const res = lastRunAt
      ? await q.query('UPDATE app.threads SET version = version + 1, last_run_at = $2 WHERE id = $1', [
          threadId,
          lastRunAt,
        ])
      : await q.query('UPDATE app.threads SET version = version + 1 WHERE id = $1', [threadId]);
    if (res.rowCount === 0) throw notFound();
  }

  // app.locks の行に書き込む。利用者ごとの上限と、月の上限に対して使う
  async function bumpLock(q: Queryable, key: string): Promise<void> {
    const res = await q.query('UPDATE app.locks SET version = version + 1 WHERE key = $1', [key]);
    if (res.rowCount !== 0) return;
    try {
      await q.query('INSERT INTO app.locks (key, version) VALUES ($1, 1)', [key]);
    } catch (err) {
      // 並行する呼び出しが、先に同じ行を作った。競合として扱い、やり直させる
      if ((err as { code?: string }).code === '23505') {
        throw Object.assign(new Error('lock row was created concurrently'), { code: '40001' });
      }
      throw err;
    }
  }

  async function readBody(c: { req: { json(): Promise<unknown> } }): Promise<Record<string, unknown>> {
    const body = await c.req.json().catch(() => null);
    if (typeof body !== 'object' || body === null || Array.isArray(body)) {
      throw new HttpError(400, 'invalid_request', 'リクエストの形式が正しくありません。');
    }
    return body as Record<string, unknown>;
  }

  // 自分と同じグループ(許可されたものに限る)の利用者。自分は除く
  async function listShareableUsers(user: Identity): Promise<Member[]> {
    const bySub = new Map<string, Member>();
    for (const group of allowedGroupsOf(user.groups, config.allowedGroups)) {
      for (const member of await aws.listGroupUsers(group)) {
        if (member.sub !== user.sub) bySub.set(member.sub, member);
      }
    }
    return [...bySub.values()].sort((a, b) => a.name.localeCompare(b.name, 'ja'));
  }

  async function listMembers(threadId: string): Promise<Member[]> {
    const res = await db.query(
      `SELECT user_sub, user_email, user_name FROM app.thread_members
        WHERE thread_id = $1 ORDER BY added_at, user_sub`,
      [threadId],
    );
    return res.rows.map(toMember);
  }

  async function findFile(threadId: string, fileId: string): Promise<Row> {
    if (!isUuid(fileId)) throw notFound();
    const res = await db.query('SELECT * FROM app.files WHERE id = $1 AND thread_id = $2', [
      fileId,
      threadId,
    ]);
    const row = res.rows[0];
    if (!row) throw notFound();
    return row;
  }

  // ---- 自分の情報 ----

  app.get('/me', async (c) => {
    const user = c.get('user');
    const runsToday = await count(
      db,
      'SELECT count(*)::int AS n FROM app.usage_runs WHERE user_sub = $1 AND created_at >= $2',
      [user.sub, jstDayStart(now())],
    );
    const threads = await count(db, 'SELECT count(*)::int AS n FROM app.threads WHERE owner_sub = $1', [
      user.sub,
    ]);
    // 金額は返さない。いま指示を送ると断られるかどうかだけを返す(指示の受け付けと同じ判定)
    const monthStart = jstMonthStart(now());
    const monthlyCostStopped = wouldExceedMonthlyCost(await readMonthUsage(db, monthStart), config.cost);
    const userCostStopped = wouldExceedUserCost(await readMonthUsage(db, monthStart, user.sub), config.cost);
    return c.json({
      sub: user.sub,
      email: user.email,
      name: user.name,
      groups: user.groups,
      usage: {
        runsToday,
        dailyLimit: limits.dailyRunsPerUser,
        threads,
        threadLimit: limits.threadsPerUser,
        monthlyCostStopped,
        userCostStopped,
      },
    });
  });

  app.get('/users', async (c) => c.json({ users: await listShareableUsers(c.get('user')) }));

  // ---- スレッド ----

  app.get('/threads', async (c) => {
    const user = c.get('user');
    const owned = await db.query('SELECT * FROM app.threads WHERE owner_sub = $1', [user.sub]);
    const shared = await db.query(
      `SELECT t.* FROM app.threads t
         JOIN app.thread_members m ON m.thread_id = t.id
        WHERE m.user_sub = $1`,
      [user.sub],
    );
    const threads = [
      ...owned.rows.map((r) => toThread(r, 'owner')),
      ...shared.rows.map((r) => toThread(r, 'member')),
    ];
    // 最後に動きがあったものを先に
    const activity = (t: { lastRunAt: string | null; createdAt: string }) => t.lastRunAt ?? t.createdAt;
    threads.sort((a, b) => activity(b).localeCompare(activity(a)));
    return c.json({ threads });
  });

  app.post('/threads', async (c) => {
    const user = c.get('user');
    const body = await readBody(c);
    const title = typeof body.title === 'string' ? body.title.trim() : '';
    if (length(title) < 1 || length(title) > 100) {
      throw new HttpError(400, 'invalid_title', 'タイトルは 1〜100 文字で入力してください。');
    }
    const id = randomUUID();
    const row = await db.tx(async (q) => {
      await bumpLock(q, `user:${user.sub}`);
      const owned = await count(q, 'SELECT count(*)::int AS n FROM app.threads WHERE owner_sub = $1', [
        user.sub,
      ]);
      const over = checkThreadLimit(owned, limits);
      if (over) throw limitError(over, limits);
      const res = await q.query(
        `INSERT INTO app.threads (id, owner_sub, owner_name, title, created_at)
         VALUES ($1, $2, $3, $4, $5) RETURNING *`,
        [id, user.sub, user.name, title, now()],
      );
      return res.rows[0]!;
    });
    return c.json({ thread: toThread(row, 'owner') });
  });

  app.get('/threads/:id', async (c) => {
    const { role, thread } = await requireAccess(c.get('user'), c.req.param('id'));
    // 期限の切れた pending のファイルは、返さない
    const files = await db.query(
      `SELECT * FROM app.files
        WHERE thread_id = $1 AND (status = 'ready' OR created_at >= $2)
        ORDER BY created_at, id`,
      [thread.id, pendingExpiry()],
    );
    const selectRuns = () =>
      db.query('SELECT * FROM app.runs WHERE thread_id = $1 ORDER BY created_at, id', [thread.id]);
    let runs = await selectRuns();
    // 止まったままの実行があれば、失敗として閉じてから返す(画面が待ち続けないように)
    if (runs.rows.some((r) => staleRunError(r as any, now()) !== null)) {
      await failStaleRuns(db, now(), thread.id);
      runs = await selectRuns();
    }
    return c.json({
      thread: toThread(thread, role),
      members: await listMembers(thread.id),
      files: files.rows.map(toFile),
      runs: runs.rows.map(toRun),
    });
  });

  app.delete('/threads/:id', async (c) => {
    const { thread } = await requireAccess(c.get('user'), c.req.param('id'), true);
    await deps.deleteThread(thread.id);
    return c.body(null, 204);
  });

  // ---- ファイル ----

  app.post('/threads/:id/files', async (c) => {
    const user = c.get('user');
    const { thread } = await requireAccess(user, c.req.param('id'));
    const body = await readBody(c);
    const name = typeof body.name === 'string' ? body.name.trim() : '';
    const contentType = body.contentType;
    const sizeBytes = body.sizeBytes;
    if (length(name) < 1 || length(name) > 200) {
      throw new HttpError(400, 'invalid_file_name', 'ファイル名は 1〜200 文字にしてください。');
    }
    if (typeof contentType !== 'string' || !CONTENT_TYPES.includes(contentType)) {
      throw new HttpError(400, 'invalid_file_type', '添付できるのは PDF と PNG だけです。');
    }
    if (typeof sizeBytes !== 'number' || !Number.isInteger(sizeBytes) || sizeBytes < 1 || sizeBytes > limits.fileMaxBytes) {
      throw new HttpError(
        400,
        'invalid_file_size',
        `ファイルの大きさは ${Math.floor(limits.fileMaxBytes / 1024 / 1024)} MB までです。`,
      );
    }

    const id = randomUUID();
    // エージェントが読む場所(s3_key)には、署名付き URL では書かせない。
    // 画面は uploads/ に置き、完了のときに API がコピーする
    const key = threadPrefix(thread.id) + id;
    const { row, expiredKeys } = await db.tx(async (q) => {
      await lockThread(q, thread.id);
      // アップロードされないまま期限が切れた行は、数えずに消す(枠を埋め続けないようにする)
      const expired = await q.query(
        `DELETE FROM app.files WHERE thread_id = $1 AND status = 'pending' AND created_at < $2
         RETURNING id, s3_key`,
        [thread.id, pendingExpiry()],
      );
      const files = await count(q, 'SELECT count(*)::int AS n FROM app.files WHERE thread_id = $1', [
        thread.id,
      ]);
      const over = checkFileLimit(files, limits);
      if (over) throw limitError(over, limits);
      const res = await q.query(
        `INSERT INTO app.files (id, thread_id, name, content_type, size_bytes, s3_key, status, uploaded_by, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, 'pending', $7, $8) RETURNING *`,
        [id, thread.id, name, contentType, sizeBytes, key, user.sub, now()],
      );
      const expiredKeys = expired.rows.flatMap((r) => [uploadKey(thread.id, r.id), r.s3_key as string]);
      return { row: res.rows[0]!, expiredKeys };
    });
    // 消した行のファイルが、S3 に置かれていることがある。失敗しても、スレッドの削除で消える
    for (const expiredKey of expiredKeys) {
      await aws.deleteObject(expiredKey).catch((err) => console.error(err));
    }
    const upload = await aws.presignUpload(uploadKey(thread.id, id), contentType);
    return c.json({ file: toFile(row), upload });
  });

  app.post('/threads/:id/files/:fileId/complete', async (c) => {
    const { thread } = await requireAccess(c.get('user'), c.req.param('id'));
    const file = await findFile(thread.id, c.req.param('fileId'));
    if (file.status === 'ready') return c.json({ file: toFile(file) });
    const staging = uploadKey(thread.id, file.id);
    const uploaded = await aws.objectInfo(staging);
    if (uploaded === null) {
      throw new HttpError(409, 'file_not_uploaded', 'ファイルが、まだアップロードされていません。');
    }
    // 署名付きの POST は、5 分の間もう一度使える。エージェントが読む場所へコピーして、
    // そのあとの置き換えが届かないようにする。控えるのは、コピー先の大きさと ETag
    await aws.copyObject(staging, file.s3_key, uploaded.etag);
    const info = await aws.objectInfo(file.s3_key);
    if (info === null) throw new Error('コピーしたファイルが見つからない');
    // 並行する完了の呼び出しのうち、pending から変えられるのは1つだけ
    const res = await db.query(
      `UPDATE app.files SET status = 'ready', size_bytes = $3, etag = $4
        WHERE id = $1 AND thread_id = $2 AND status = 'pending' RETURNING *`,
      [file.id, thread.id, info.size, info.etag],
    );
    await aws.deleteObject(staging).catch((err) => console.error(err));
    // 先を越された場合は、いまの行を返す
    return c.json({ file: toFile(res.rows[0] ?? (await findFile(thread.id, file.id))) });
  });

  app.get('/threads/:id/files/:fileId/url', async (c) => {
    const { thread } = await requireAccess(c.get('user'), c.req.param('id'));
    const file = await findFile(thread.id, c.req.param('fileId'));
    if (file.status !== 'ready') {
      throw new HttpError(409, 'file_not_uploaded', 'ファイルが、まだアップロードされていません。');
    }
    return c.json({ url: await aws.presignDownload(file.s3_key, file.name) });
  });

  // ---- 実行(指示) ----

  app.post('/threads/:id/runs', async (c) => {
    const user = c.get('user');
    const { thread } = await requireAccess(user, c.req.param('id'));
    const body = await readBody(c);
    const instruction = typeof body.instruction === 'string' ? body.instruction.trim() : '';
    if (length(instruction) < 1 || length(instruction) > 4000) {
      throw new HttpError(400, 'invalid_instruction', '指示は 1〜4000 文字で入力してください。');
    }

    const id = randomUUID();
    // 上限の判定、実行と利用量の追加、last_run_at の更新を、1つのトランザクションで行う
    const row = await db.tx(async (q) => {
      const at = now();
      // 数える前に、スレッド、送る本人、今月の行に書き込む
      await lockThread(q, thread.id, at);
      await bumpLock(q, `user:${user.sub}`);
      await bumpLock(q, `month:${jstMonthKey(at)}`);
      // 今月の usage_runs の集計(件数と、記録されたトークン数)
      const month = await readMonthUsage(q, jstMonthStart(at));
      const over = checkRunLimits(
        {
          threadRuns: await count(q, 'SELECT count(*)::int AS n FROM app.runs WHERE thread_id = $1', [
            thread.id,
          ]),
          dailyRuns: await count(
            q,
            'SELECT count(*)::int AS n FROM app.usage_runs WHERE user_sub = $1 AND created_at >= $2',
            [user.sub, jstDayStart(at)],
          ),
          monthlyRuns: Number(month.runs),
        },
        limits,
      );
      if (over) throw limitError(over, limits);
      // 月の費用の見積もり。この指示の見込みの額を足して、上限を超えるなら断る。
      // 月のロックの行に書き込んだあとなので、並行する指示とは、片方がやり直しになる
      if (wouldExceedMonthlyCost(month, config.cost)) throw limitError('limit_monthly_cost', limits);
      // 続けて、送る本人の分。1人で全体の上限を使い切れないようにする
      const mine = await readMonthUsage(q, jstMonthStart(at), user.sub);
      if (wouldExceedUserCost(mine, config.cost)) throw limitError('limit_user_monthly_cost', limits);
      const res = await q.query(
        `INSERT INTO app.runs (id, thread_id, sender_sub, sender_name, instruction, status, created_at)
         VALUES ($1, $2, $3, $4, $5, 'queued', $6) RETURNING *`,
        [id, thread.id, user.sub, user.name, instruction, at],
      );
      await q.query('INSERT INTO app.usage_runs (run_id, user_sub, created_at) VALUES ($1, $2, $3)', [
        id,
        user.sub,
        at,
      ]);
      return res.rows[0]!;
    });

    try {
      await aws.enqueueRun(id, thread.id);
    } catch (err) {
      // キューに入らなかった実行が queued のまま残らないようにする。利用量は戻さない
      console.error(err);
      await db.query(
        `UPDATE app.runs SET status = 'failed', error = $2, finished_at = $3 WHERE id = $1 AND status = 'queued'`,
        [id, '実行を受け付けられませんでした。', now()],
      );
      throw new HttpError(500, 'internal', '実行を受け付けられませんでした。');
    }
    return c.json({ run: toRun(row) }, 202);
  });

  // ---- 共有 ----

  app.post('/threads/:id/members', async (c) => {
    const user = c.get('user');
    const { thread } = await requireAccess(user, c.req.param('id'), true);
    const body = await readBody(c);
    // 相手が、所有者と同じグループにいることを、サーバーでも確かめる
    const target = (await listShareableUsers(user)).find((m) => m.sub === body.sub);
    if (!target) {
      throw new HttpError(400, 'invalid_member', '共有できるのは、同じグループの利用者だけです。');
    }
    await db.tx(async (q) => {
      await lockThread(q, thread.id);
      const exists = await q.query(
        'SELECT 1 FROM app.thread_members WHERE thread_id = $1 AND user_sub = $2',
        [thread.id, target.sub],
      );
      if (exists.rows.length > 0) return;
      await q.query(
        `INSERT INTO app.thread_members (thread_id, user_sub, user_email, user_name, added_at)
         VALUES ($1, $2, $3, $4, $5)`,
        [thread.id, target.sub, target.email, target.name, now()],
      );
    });
    return c.json({ members: await listMembers(thread.id) });
  });

  // 所有者は誰でも外せる。メンバーは、自分だけを外せる(共有を抜ける)
  app.delete('/threads/:id/members/:sub', async (c) => {
    const user = c.get('user');
    const { role, thread } = await requireAccess(user, c.req.param('id'));
    const sub = c.req.param('sub');
    if (role !== 'owner' && sub !== user.sub) {
      throw new HttpError(403, 'forbidden', 'この操作は、スレッドの所有者だけができます。');
    }
    await db.query('DELETE FROM app.thread_members WHERE thread_id = $1 AND user_sub = $2', [
      thread.id,
      sub,
    ]);
    return c.body(null, 204);
  });

  return root;
}
