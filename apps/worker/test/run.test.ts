import { describe, expect, it, vi } from 'vitest';
import { parseAgentResponse, parseUsage, invokeAgent, stopSession } from '../src/agent';
import { maxReportedTokens } from '../src/config';
import type { Db } from '../src/db';
import { processRun, type RunDeps } from '../src/run';

const RUN = '22222222-2222-4222-8222-222222222222';
const THREAD = '11111111-1111-4111-8111-111111111111';
const NOW = new Date('2026-12-06T03:00:00Z');
const MAX = 1_200_000;
const ZERO_USAGE = 'UPDATE app.usage_runs SET input_tokens = 0, output_tokens = 0';
const flat = (sql: string) => sql.replace(/\s+/g, ' ');

type Handler = (sql: string, params: unknown[]) => any[] | undefined;

function setup(handler: Handler, outcome: any = { result: 'ok' }) {
  const log: { sql: string; params: unknown[] }[] = [];
  const query = async (sql: string, params: unknown[] = []) => {
    log.push({ sql: sql.trim(), params });
    const rows = handler(sql.trim(), params) ?? [];
    return { rows, rowCount: rows.length };
  };
  const db: Db = { query, tx: (fn) => fn({ query }) };
  const deps: RunDeps = {
    db,
    invoke: vi.fn(async () => outcome),
    stopSession: vi.fn(async () => {}),
    headFile: vi.fn(async () => ({ size: 123, etag: '"e1"' })),
    deleteMemory: vi.fn(async () => {}),
    now: () => NOW,
  };
  return { deps, log };
}

const queued: Handler = (sql) => {
  if (sql.startsWith('SELECT r.id')) return [{ id: RUN, instruction: '確認して', status: 'queued' }];
  if (sql.startsWith('UPDATE')) return [{}];
  if (sql.startsWith('SELECT id, name')) {
    return [{ id: 'f1', name: 'a.pdf', content_type: 'application/pdf', size_bytes: '123', s3_key: `threads/${THREAD}/f1`, etag: '"e1"' }];
  }
  return undefined;
};

describe('processRun', () => {
  it('実行して、結果を保存する。ready のファイルだけを渡す', async () => {
    const { deps, log } = setup(queued);
    expect(await processRun(deps, { runId: RUN, threadId: THREAD })).toBe('succeeded');
    expect(deps.invoke).toHaveBeenCalledWith({
      thread_id: THREAD,
      run_id: RUN,
      instruction: '確認して',
      files: [{ file_id: 'f1', name: 'a.pdf', content_type: 'application/pdf', size_bytes: 123, s3_key: `threads/${THREAD}/f1` }],
    });
    expect(log.find((l) => l.sql.startsWith('SELECT id, name'))?.sql).toContain("status = 'ready'");
    expect(log.at(-1)?.params).toEqual([RUN, 'succeeded', 'ok', null, NOW]);
    expect(deps.headFile).toHaveBeenCalledWith(`threads/${THREAD}/f1`);
    expect(deps.stopSession).toHaveBeenCalledWith(RUN);
  });

  it('running にするのは、エージェントを呼ぶ直前。その前の失敗では、実行は queued のまま', async () => {
    const ok = setup(queued);
    await processRun(ok.deps, { runId: RUN, threadId: THREAD });
    expect(ok.log.map((l) => l.sql.split(' ').slice(0, 2).join(' '))).toEqual([
      'SELECT r.id,',
      'SELECT id,',
      'UPDATE app.runs', // running
      'UPDATE app.runs', // 結果
    ]);

    // ファイルの一覧で失敗
    const dbFail = setup((sql, params) => {
      if (sql.startsWith('SELECT id, name')) throw new Error('transient');
      return queued(sql, params);
    });
    await expect(processRun(dbFail.deps, { runId: RUN, threadId: THREAD })).rejects.toThrow('transient');
    expect(dbFail.log.some((l) => l.sql.startsWith('UPDATE'))).toBe(false);
    expect(dbFail.deps.invoke).not.toHaveBeenCalled();

    // S3 の確認で失敗
    const s3Fail = setup(queued);
    s3Fail.deps.headFile = vi.fn(async () => {
      throw new Error('s3 down');
    });
    await expect(processRun(s3Fail.deps, { runId: RUN, threadId: THREAD })).rejects.toThrow('s3 down');
    expect(s3Fail.log.some((l) => l.sql.startsWith('UPDATE'))).toBe(false);
  });

  it('ファイルが置き換えられていたら(ETag か大きさが違う、ない)、エージェントを呼ばずに失敗にする', async () => {
    for (const head of [{ size: 123, etag: '"other"' }, { size: 999, etag: '"e1"' }, null]) {
      const { deps, log } = setup(queued);
      deps.headFile = vi.fn(async () => head);
      expect(await processRun(deps, { runId: RUN, threadId: THREAD })).toBe('file_changed');
      expect(deps.invoke).not.toHaveBeenCalled();
      expect(log.at(-2)?.sql).toContain("status = 'failed'");
      expect(log.at(-2)?.params[1]).toContain('a.pdf');
      // エージェントを呼んでいないので、利用量は 0
      expect(flat(log.at(-1)!.sql)).toContain(ZERO_USAGE);
    }
  });

  it('ETag を控えていないファイルは、確かめられないので失敗にする', async () => {
    const { deps } = setup((sql, params) =>
      sql.startsWith('SELECT id, name') ? [{ id: 'f1', name: 'a.pdf', size_bytes: '123', s3_key: 'k', etag: null }] : queued(sql, params));
    expect(await processRun(deps, { runId: RUN, threadId: THREAD })).toBe('file_changed');
  });

  it('セッションを止められなくても、結果は保存する', async () => {
    const { deps, log } = setup(queued);
    deps.stopSession = vi.fn(async () => {
      throw new Error('denied');
    });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(await processRun(deps, { runId: RUN, threadId: THREAD })).toBe('succeeded');
    expect(log.at(-1)?.params[1]).toBe('succeeded');
  });

  it('エージェントが報告したトークン数を、成功でも失敗でも、利用量の行に書く', async () => {
    for (const outcome of [
      { result: 'ok', usage: { inputTokens: 1200, outputTokens: 34 } },
      { error: '時間切れ', usage: { inputTokens: 1200, outputTokens: 34 } },
    ]) {
      const { deps, log } = setup(queued, outcome);
      expect(await processRun(deps, { runId: RUN, threadId: THREAD })).toBe('result' in outcome ? 'succeeded' : 'failed');
      const usage = log.find((l) => l.sql.startsWith('UPDATE app.usage_runs'));
      expect(usage?.sql).toBe('UPDATE app.usage_runs SET input_tokens = $2, output_tokens = $3 WHERE run_id = $1');
      expect(usage?.params).toEqual([RUN, 1200, 34]);
    }
  });

  it('報告がなければ、利用量の行に触らない(見込みの額で数えられる)', async () => {
    const { deps, log } = setup(queued, { error: '時間切れになりました' });
    await processRun(deps, { runId: RUN, threadId: THREAD });
    expect(log.some((l) => l.sql.startsWith('UPDATE app.usage_runs'))).toBe(false);
  });

  it('トークン数を書けなくても、実行は失敗にしない', async () => {
    const { deps, log } = setup((sql, params) => {
      if (sql.startsWith('UPDATE app.usage_runs')) throw new Error('db down');
      return queued(sql, params);
    }, { result: 'ok', usage: { inputTokens: 1, outputTokens: 2 } });
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(await processRun(deps, { runId: RUN, threadId: THREAD })).toBe('succeeded');
    expect(log.at(-1)?.params.slice(0, 3)).toEqual([RUN, 'succeeded', 'ok']);
    expect(errors).toHaveBeenCalled();
    errors.mockRestore();
  });

  it('先に失敗として閉じられていた実行では、記憶を消さない', async () => {
    let updates = 0;
    const { deps } = setup((sql, params) => {
      if (sql.startsWith('UPDATE')) return ++updates === 1 ? [{}] : [];
      if (sql.startsWith('SELECT 1 FROM app.threads')) return [{}];
      return queued(sql, params);
    });
    expect(await processRun(deps, { runId: RUN, threadId: THREAD })).toBe('superseded');
    expect(deps.deleteMemory).not.toHaveBeenCalled();
  });

  it('エージェントの失敗は記録して、投げない', async () => {
    const { deps, log } = setup(queued, { error: '失敗' });
    expect(await processRun(deps, { runId: RUN, threadId: THREAD })).toBe('failed');
    expect(log.at(-1)?.params).toEqual([RUN, 'failed', null, '失敗', NOW]);
  });

  it('スレッドか実行が消されていたら、何もしない', async () => {
    const { deps, log } = setup(() => []);
    expect(await processRun(deps, { runId: RUN, threadId: THREAD })).toBe('dropped');
    expect(deps.invoke).not.toHaveBeenCalled();
    expect(log).toHaveLength(2);
  });

  describe('エージェントを呼ばずに終わった実行の利用量', () => {
    const zeroWrites = (log: { sql: string; params: unknown[] }[]) => log.filter((l) => flat(l.sql).startsWith(ZERO_USAGE));

    it('0 として記録する。すでに記録のある行は書き換えない', async () => {
      const { deps, log } = setup(() => []);
      await processRun(deps, { runId: RUN, threadId: THREAD });
      const writes = zeroWrites(log);
      expect(writes).toHaveLength(1);
      expect(flat(writes[0]!.sql)).toBe(`${ZERO_USAGE} WHERE run_id = $1 AND input_tokens IS NULL AND output_tokens IS NULL`);
      expect(writes[0]!.params).toEqual([RUN]);
    });

    it('一度も running にならずに閉じられた実行(待ちすぎで失敗にされた、など)は 0', async () => {
      const { deps, log } = setup((sql) => (sql.startsWith('SELECT r.id') ? [{ id: RUN, status: 'failed', started_at: null }] : [{}]));
      expect(await processRun(deps, { runId: RUN, threadId: THREAD })).toBe('dropped');
      expect(zeroWrites(log)).toHaveLength(1);
    });

    it('一度でも running になった実行は、エージェントを呼んだ可能性があるので、0 にしない', async () => {
      for (const status of ['failed', 'succeeded', 'running']) {
        const { deps, log } = setup((sql) => (sql.startsWith('SELECT r.id') ? [{ id: RUN, status, started_at: NOW }] : [{}]));
        await processRun(deps, { runId: RUN, threadId: THREAD });
        expect([status, zeroWrites(log).length]).toEqual([status, 0]);
        expect(deps.invoke).not.toHaveBeenCalled();
      }
    });

    it('running にする直前に、ほかで閉じられた実行は 0', async () => {
      const { deps, log } = setup((sql, params) => (sql.startsWith('UPDATE app.runs') ? [] : queued(sql, params)));
      expect(await processRun(deps, { runId: RUN, threadId: THREAD })).toBe('dropped');
      expect(deps.invoke).not.toHaveBeenCalled();
      expect(zeroWrites(log)).toHaveLength(1);
    });

    it('エージェントを呼んだ実行には、0 を書かない', async () => {
      for (const outcome of [{ result: 'ok' }, { error: '時間切れになりました' }]) {
        const { deps, log } = setup(queued, outcome);
        await processRun(deps, { runId: RUN, threadId: THREAD });
        expect(zeroWrites(log)).toHaveLength(0);
      }
    });

    it('0 を書けなくても、投げない', async () => {
      const { deps } = setup((sql) => {
        if (sql.startsWith('UPDATE app.usage_runs')) throw new Error('db down');
        return [];
      });
      const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
      expect(await processRun(deps, { runId: RUN, threadId: THREAD })).toBe('dropped');
      expect(errors).toHaveBeenCalled();
      errors.mockRestore();
    });
  });

  it('終わった実行は、もう一度実行しない', async () => {
    const { deps } = setup((sql) => (sql.startsWith('SELECT r.id') ? [{ id: RUN, status: 'succeeded' }] : undefined));
    expect(await processRun(deps, { runId: RUN, threadId: THREAD })).toBe('dropped');
    expect(deps.invoke).not.toHaveBeenCalled();
  });

  it('running のまま渡し直されたら、エージェントを呼ばずに失敗として閉じる', async () => {
    const { deps, log } = setup((sql) => (sql.startsWith('SELECT r.id') ? [{ id: RUN, status: 'running' }] : [{}]));
    expect(await processRun(deps, { runId: RUN, threadId: THREAD })).toBe('interrupted');
    expect(deps.invoke).not.toHaveBeenCalled();
    expect(log.at(-1)?.sql).toContain("status = 'failed'");
  });

  it('実行中にスレッドが消されたら、記憶を消す', async () => {
    let updates = 0;
    const { deps } = setup((sql, params) => {
      if (sql.startsWith('UPDATE')) return ++updates === 1 ? [{}] : [];
      return queued(sql, params);
    });
    expect(await processRun(deps, { runId: RUN, threadId: THREAD })).toBe('thread_deleted');
    expect(deps.deleteMemory).toHaveBeenCalledWith(THREAD);
  });

  it('エージェントを呼ぶ前の DSQL の失敗は投げる(SQS がやり直す)', async () => {
    const { deps } = setup(() => {
      throw new Error('unreachable');
    });
    await expect(processRun(deps, { runId: RUN, threadId: THREAD })).rejects.toThrow('unreachable');
    expect(deps.invoke).not.toHaveBeenCalled();
  });

  it('ID が UUID でないメッセージは捨てる', async () => {
    const { deps, log } = setup(queued);
    expect(await processRun(deps, { runId: 'x', threadId: THREAD })).toBe('dropped');
    expect(log).toHaveLength(0);
  });
});

describe('parseAgentResponse', () => {
  it('result と error を読む', () => {
    expect(parseAgentResponse('{"result":"はい"}', MAX)).toEqual({ result: 'はい' });
    expect(parseAgentResponse('{"error":"だめ"}', MAX)).toEqual({ error: 'だめ' });
  });
  it('文字列になった JSON と、逐次の形式も読む', () => {
    expect(parseAgentResponse(JSON.stringify('{"result":"a"}'), MAX)).toEqual({ result: 'a' });
    expect(parseAgentResponse('data: {"result":"a"}\n\n', MAX)).toEqual({ result: 'a' });
  });
  it('読めない応答は error', () => {
    expect(parseAgentResponse('', MAX)).toHaveProperty('error');
    expect(parseAgentResponse('<html>', MAX)).toHaveProperty('error');
    expect(parseAgentResponse('{"other":1}', MAX)).toHaveProperty('error');
  });
});

describe('usage の読み取り', () => {
  it('result にも error にも付く', () => {
    expect(parseAgentResponse('{"result":"a","usage":{"input_tokens":10,"output_tokens":2}}', MAX)).toEqual({ result: 'a', usage: { inputTokens: 10, outputTokens: 2 } });
    expect(parseAgentResponse('{"error":"x","usage":{"input_tokens":0,"output_tokens":0}}', MAX)).toEqual({ error: 'x', usage: { inputTokens: 0, outputTokens: 0 } });
  });
  it('形が違う usage は無視する(結果はそのまま)', () => {
    for (const bad of [
      null, 'x', 5, [], {},
      { input_tokens: 1 },
      { input_tokens: -1, output_tokens: 1 },
      { input_tokens: 1.5, output_tokens: 1 },
      { input_tokens: '10', output_tokens: 1 },
      { input_tokens: 1e300, output_tokens: 1 },
      { input_tokens: null, output_tokens: 1 },
    ]) {
      expect([bad, parseUsage(bad, MAX)]).toEqual([bad, undefined]);
      expect(parseAgentResponse(JSON.stringify({ result: 'a', usage: bad }), MAX)).toEqual({ result: 'a' });
    }
  });
  it('ありえない大きさは、上限(1回の実行のトークン数の上限の 2 倍)にする', () => {
    expect(parseUsage({ input_tokens: MAX + 1, output_tokens: 9_000_000_000_000 }, MAX)).toEqual({ inputTokens: MAX, outputTokens: MAX });
    expect(parseUsage({ input_tokens: MAX, output_tokens: 1 }, MAX)).toEqual({ inputTokens: MAX, outputTokens: 1 });
    expect(parseAgentResponse('{"error":"x","usage":{"input_tokens":100000000,"output_tokens":5}}', MAX)).toEqual({
      error: 'x',
      usage: { inputTokens: MAX, outputTokens: 5 },
    });
  });
  it('上限は LIMIT_TOTAL_TOKENS_PER_RUN の 2 倍。なければ 600,000 の 2 倍', () => {
    expect(maxReportedTokens('600000')).toBe(1_200_000);
    expect(maxReportedTokens('50000')).toBe(100_000);
    for (const missing of [undefined, '', 'abc', '0', '-5', '1.5']) {
      expect([missing, maxReportedTokens(missing)]).toEqual([missing, 1_200_000]);
    }
  });
});

describe('invokeAgent', () => {
  const request = { thread_id: THREAD, run_id: RUN, instruction: 'x', files: [] };

  it('実行の ID をセッションにして呼び、応答を読む', async () => {
    const client = {
      send: vi.fn(async (_cmd: any, _opts?: any) => ({ response: { transformToString: async () => '{"result":"ok"}' } })),
    };
    expect(await invokeAgent(client, 'arn:runtime', request, 1000, MAX)).toEqual({ result: 'ok' });
    const input = client.send.mock.calls[0]![0].input;
    expect(input.agentRuntimeArn).toBe('arn:runtime');
    expect(input.runtimeSessionId).toBe(RUN);
    expect(JSON.parse(new TextDecoder().decode(input.payload))).toEqual(request);
  });

  it('時間切れは error として返し、呼び出しを中断する', async () => {
    let signal: AbortSignal | undefined;
    const client = {
      send: (_cmd: any, opts?: any) => {
        signal = opts.abortSignal;
        return new Promise<any>(() => {});
      },
    };
    const outcome = await invokeAgent(client, 'arn:runtime', request, 20, MAX);
    expect(outcome).toHaveProperty('error');
    expect(signal?.aborted).toBe(true);
  });

  it('呼び出しの失敗は error として返す', async () => {
    const client = {
      send: async () => {
        throw Object.assign(new Error('denied'), { name: 'AccessDeniedException' });
      },
    };
    const outcome = await invokeAgent(client, 'arn:runtime', request, 1000, MAX);
    expect(outcome).toEqual({ error: 'エージェントを呼び出せませんでした(AccessDeniedException)。' });
  });
});

describe('stopSession', () => {
  it('実行の ID のセッションを止める', async () => {
    const client = { send: vi.fn(async (_cmd: any, _opts?: any) => ({})) };
    await stopSession(client, 'arn:runtime', RUN);
    const cmd = client.send.mock.calls[0]![0];
    expect(cmd.constructor.name).toBe('StopRuntimeSessionCommand');
    expect(cmd.input).toEqual({ agentRuntimeArn: 'arn:runtime', runtimeSessionId: RUN });
  });
});
