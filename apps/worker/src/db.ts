// DSQL への接続と、競合したときのやり直し。
// apps/api と apps/worker は、このファイルを同じ内容で持つ(共有パッケージにしない)。
import { DsqlSigner } from '@aws-sdk/dsql-signer';
import pg from 'pg';

export type Row = Record<string, any>;

export interface QueryResult {
  rows: Row[];
  rowCount: number | null;
}

export interface Queryable {
  query(text: string, params?: unknown[]): Promise<QueryResult>;
}

export interface Db extends Queryable {
  // BEGIN から COMMIT までを実行する。競合(40001)なら、fn を最初からやり直す。
  // fn は、やり直されてもよいように書く(ID は fn の外で作る、など)
  tx<T>(fn: (q: Queryable) => Promise<T>): Promise<T>;
}

export interface Conn extends Queryable {
  end(): Promise<void>;
  on?(event: 'error', listener: (err: Error) => void): unknown;
}

// DSQL は、競合をコミット時に SQLSTATE 40001(OC000、OC001)で返す
export function isOccConflict(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { code?: unknown }).code === '40001';
}

// サーバーが返した SQL のエラー以外(切断など)と、接続に関するエラー
function isConnectionError(err: unknown): boolean {
  const e = err as { severity?: unknown; code?: unknown } | null;
  if (e && typeof e.severity === 'string' && typeof e.code === 'string') {
    return e.code.startsWith('08') || e.code.startsWith('57');
  }
  return true;
}

export interface RetryOptions {
  retries?: number;
  sleep?: (ms: number) => Promise<void>;
}

export async function withOccRetry<T>(fn: () => Promise<T>, opts: RetryOptions = {}): Promise<T> {
  const retries = opts.retries ?? 4;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  for (let attempt = 0; ; attempt++) {
    try {
      return await fn();
    } catch (err) {
      if (!isOccConflict(err) || attempt >= retries) throw err;
      // 少しずつ間隔を広げ、ばらつきを入れる
      await sleep(2 ** attempt * 20 + Math.random() * 20);
    }
  }
}

// DSQL の接続は 60 分で切れる。その前に作り直す
const MAX_CONN_AGE_MS = 50 * 60 * 1000;

export interface DbOptions extends RetryOptions {
  now?: () => number;
}

// 接続を1本だけ持ち、Lambda の呼び出しをまたいで使い回す。
// 古くなった接続と、エラーの出た接続は捨てて、つなぎ直す(トークンも取り直す)
export function createDb(connect: () => Promise<Conn>, opts: DbOptions = {}): Db {
  const now = opts.now ?? Date.now;
  let current: { conn: Conn; at: number; broken: boolean } | null = null;

  async function acquire() {
    if (current && (current.broken || now() - current.at > MAX_CONN_AGE_MS)) {
      const old = current;
      current = null;
      old.conn.end().catch(() => {});
    }
    if (!current) {
      const conn = await connect();
      const entry = { conn, at: now(), broken: false };
      conn.on?.('error', () => {
        entry.broken = true;
      });
      current = entry;
    }
    return current;
  }

  // 1つの操作(1文、または1つのトランザクション)を実行する。
  // 最初の文が切断で失敗したときだけ、つなぎ直して1回やり直す
  // (Lambda が止まっている間に切れた接続は、使ってみるまで分からない)
  async function run<T>(op: (q: Queryable) => Promise<T>): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      const entry = await acquire();
      let count = 0;
      let firstFailed = false;
      const q: Queryable = {
        async query(text, params) {
          count++;
          try {
            return await entry.conn.query(text, params);
          } catch (err) {
            if (isConnectionError(err)) {
              entry.broken = true;
              if (count === 1) firstFailed = true;
            }
            throw err;
          }
        },
      };
      try {
        return await op(q);
      } catch (err) {
        if (firstFailed && attempt === 0) continue;
        throw err;
      }
    }
  }

  return {
    query: (text, params) => withOccRetry(() => run((q) => q.query(text, params)), opts),
    tx: (fn) =>
      withOccRetry(
        () =>
          run(async (q) => {
            await q.query('BEGIN');
            try {
              const result = await fn(q);
              try {
                await q.query('COMMIT');
              } catch (err) {
                // 並行するトランザクションが同じキーの行を先に作った場合、DSQL がコミットで
                // 競合(40001)ではなく、一意性の違反(23505)を返すことがありうる。同じようにやり直す
                if ((err as { code?: unknown } | null)?.code === '23505') {
                  throw Object.assign(new Error('unique violation at commit', { cause: err }), { code: '40001' });
                }
                throw err;
              }
              return result;
            } catch (err) {
              await q.query('ROLLBACK').catch(() => {});
              throw err;
            }
          }),
        opts,
      ),
  };
}

// IAM のトークンをパスワードにして接続する。トークンは接続のたびに作る(既定で 15 分有効)
export async function connectDsql(host: string, user: string, region: string): Promise<Conn> {
  const token = await new DsqlSigner({ hostname: host, region }).getDbConnectAuthToken();
  const client = new pg.Client({
    host,
    port: 5432,
    user,
    password: token,
    database: 'postgres',
    ssl: { rejectUnauthorized: true },
    connectionTimeoutMillis: 5000,
  });
  await client.connect();
  return client as unknown as Conn;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isUuid(value: unknown): value is string {
  return typeof value === 'string' && UUID_RE.test(value);
}
