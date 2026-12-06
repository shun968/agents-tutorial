import { describe, expect, it } from 'vitest';
import {
  estimateMonthPico,
  loadCostConfig,
  parseUsdToMicro,
  readMonthUsage,
  wouldExceedMonthlyCost,
  wouldExceedUserCost,
  type MonthUsage,
} from '../src/cost';

const env = {
  LIMIT_MONTHLY_COST_USD: '7',
  PRICE_INPUT_PER_MTOK_USD: '0.11',
  PRICE_OUTPUT_PER_MTOK_USD: '0.55',
  COST_PER_RUN_OVERHEAD_USD: '0.005',
  COST_RESERVE_PER_RUN_USD: '0.05',
  LIMIT_USER_COST_SHARE: '0.5',
};
const cost = loadCostConfig(env)!;
const usage = (u: Partial<MonthUsage>): MonthUsage => ({ runs: 0n, recorded: 0n, inputTokens: 0n, outputTokens: 0n, ...u });
const USD = 1_000_000_000_000n; // 10^-12 ドル単位での 1 ドル

describe('parseUsdToMicro', () => {
  it('10 進の文字列を、10^-6 ドル単位の整数にする', () => {
    expect(parseUsdToMicro('7')).toBe(7_000_000n);
    expect(parseUsdToMicro('0.11')).toBe(110_000n);
    expect(parseUsdToMicro('0.005')).toBe(5_000n);
    expect(parseUsdToMicro('0.000001')).toBe(1n);
    expect(parseUsdToMicro('0')).toBe(0n);
    expect(parseUsdToMicro(' 1.5 ')).toBe(1_500_000n);
  });
  it('正しくない値は null', () => {
    for (const bad of [undefined, '', 'abc', '-1', '1e3', 'NaN', 'Infinity', '0.1234567', '1.', '.5', '1,5', '0x10', '7 USD']) {
      expect([bad, parseUsdToMicro(bad)]).toEqual([bad, null]);
    }
  });
});

describe('loadCostConfig', () => {
  it('環境変数を読む', () => {
    expect(cost).toEqual({
      limitMicroUsd: 7_000_000n,
      inputMicroUsdPerMtok: 110_000n,
      outputMicroUsdPerMtok: 550_000n,
      overheadMicroUsd: 5_000n,
      reserveMicroUsd: 50_000n,
      userShareMicro: 500_000n,
    });
  });
  it('1つでも欠けているか、正しくなければ null(停止として扱う)', () => {
    for (const name of Object.keys(env)) {
      expect(loadCostConfig({ ...env, [name]: undefined })).toBeNull();
      expect(loadCostConfig({ ...env, [name]: 'x' })).toBeNull();
      expect(loadCostConfig({ ...env, [name]: '-0.1' })).toBeNull();
    }
    expect(wouldExceedMonthlyCost(usage({}), null)).toBe(true);
    expect(wouldExceedUserCost(usage({}), null)).toBe(true);
  });
  it('1人が使える割合は 0 から 1 まで', () => {
    expect(loadCostConfig({ ...env, LIMIT_USER_COST_SHARE: '1' })?.userShareMicro).toBe(1_000_000n);
    expect(loadCostConfig({ ...env, LIMIT_USER_COST_SHARE: '0' })?.userShareMicro).toBe(0n);
    for (const bad of ['1.000001', '2', '-0.5', '50%', '']) {
      expect([bad, loadCostConfig({ ...env, LIMIT_USER_COST_SHARE: bad })]).toEqual([bad, null]);
    }
  });
});

describe('月の見積もり', () => {
  it('記録のある実行は、トークンの費用と固定の費用', () => {
    // 100 万トークンずつ: 0.11 + 0.55 + 0.005 = 0.665 ドル
    const u = usage({ runs: 1n, recorded: 1n, inputTokens: 1_000_000n, outputTokens: 1_000_000n });
    expect(estimateMonthPico(u, cost)).toBe(665_000_000_000n);
  });
  it('記録のない実行は、見込みの額', () => {
    // 記録あり 1 件(トークン 0)と、記録なし 2 件: 0.005 + 0.05 * 2
    expect(estimateMonthPico(usage({ runs: 3n, recorded: 1n }), cost)).toBe(105_000_000_000n);
  });
  it('端数をためない(1 トークンずつ 3 件でも、誤差が出ない)', () => {
    const u = usage({ runs: 3n, recorded: 3n, inputTokens: 3n, outputTokens: 3n });
    expect(estimateMonthPico(u, cost)).toBe(3n * 110_000n + 3n * 550_000n + 3n * 5_000_000_000n);
  });
  it('受け付けの境目: 新しい指示の見込みを足して、ちょうど上限なら受け付ける。超えるなら断る', () => {
    // 記録なし 139 件 = 6.95 ドル。新しい指示で 7.00 ドル
    expect(wouldExceedMonthlyCost(usage({ runs: 139n }), cost)).toBe(false);
    // 140 件 = 7.00 ドル。新しい指示で 7.05 ドル
    expect(wouldExceedMonthlyCost(usage({ runs: 140n }), cost)).toBe(true);
    // ちょうど上限から、10^-12 ドルでも超えたら断る
    const exact = usage({ runs: 139n, recorded: 0n });
    expect(estimateMonthPico(exact, cost, 1n)).toBe(7n * USD);
    expect(wouldExceedMonthlyCost({ ...exact, recorded: 0n, inputTokens: 1n }, { ...cost, inputMicroUsdPerMtok: 1n })).toBe(true);
  });
  it('1人の分の境目: 全体の上限 × 割合(7 x 0.5 = 3.50)。ちょうどなら受け付け、超えるなら断る', () => {
    // 本人の記録なし 69 件 = 3.45 ドル。新しい指示で 3.50 ドル
    expect(estimateMonthPico(usage({ runs: 69n }), cost, 1n)).toBe(3_500_000_000_000n);
    expect(wouldExceedUserCost(usage({ runs: 69n }), cost)).toBe(false);
    // 70 件 = 3.50 ドル。新しい指示で 3.55 ドル
    expect(wouldExceedUserCost(usage({ runs: 70n }), cost)).toBe(true);
    // 割合が 1 なら、全体の上限と同じ
    const whole = { ...cost, userShareMicro: 1_000_000n };
    expect(wouldExceedUserCost(usage({ runs: 139n }), whole)).toBe(false);
    expect(wouldExceedUserCost(usage({ runs: 140n }), whole)).toBe(true);
    // 割合が 0 なら、誰も送れない
    expect(wouldExceedUserCost(usage({}), { ...cost, userShareMicro: 0n })).toBe(true);
  });
});

describe('readMonthUsage', () => {
  it('集計を BigInt にする(numeric は文字列で届く)', async () => {
    const monthStart = new Date('2026-11-30T15:00:00Z');
    let seen: unknown[] = [];
    const q = {
      async query(_sql: string, params: unknown[] = []) {
        seen = params;
        return { rows: [{ runs: '12', recorded: '10', input_tokens: '9007199254740993', output_tokens: '5000.0' }], rowCount: 1 };
      },
    };
    expect(await readMonthUsage(q, monthStart)).toEqual({ runs: 12n, recorded: 10n, inputTokens: 9007199254740993n, outputTokens: 5000n });
    expect(seen).toEqual([monthStart]);
  });
  it('利用者を渡すと、その人の行だけを集計する', async () => {
    const monthStart = new Date('2026-11-30T15:00:00Z');
    const calls: { sql: string; params: unknown[] }[] = [];
    const q = {
      async query(sql: string, params: unknown[] = []) {
        calls.push({ sql, params });
        return { rows: [{}], rowCount: 1 };
      },
    };
    expect(await readMonthUsage(q, monthStart, 'u1')).toEqual({ runs: 0n, recorded: 0n, inputTokens: 0n, outputTokens: 0n });
    await readMonthUsage(q, monthStart);
    expect(calls[0]!.sql).toContain('WHERE created_at >= $1 AND user_sub = $2');
    expect(calls[0]!.params).toEqual([monthStart, 'u1']);
    expect(calls[1]!.sql).not.toContain('user_sub =');
  });
});
