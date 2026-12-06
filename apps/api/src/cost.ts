// 月の費用の見積もりと、上限での停止。
// 金額は、小数の誤差をためないように、整数(BigInt)で扱う。
// 単位は 10^-12 ドル。「100 万トークンあたりの単価(10^-6 ドル単位)× トークン数」が、そのままこの単位になる
import type { Queryable } from './db';

export interface CostConfig {
  // 10^-6 ドル単位
  limitMicroUsd: bigint;
  inputMicroUsdPerMtok: bigint;
  outputMicroUsdPerMtok: bigint;
  overheadMicroUsd: bigint;
  reserveMicroUsd: bigint;
  // 1人が使える割合(0〜1)を、100 万分の 1 単位にしたもの
  userShareMicro: bigint;
}

const MICRO_TO_PICO = 1_000_000n;

// "0.11" のような 10 進の文字列を、10^-6 ドル単位の整数にする。
// 負の数、指数の表記、小数点以下 7 桁以上、数でないものは null
export function parseUsdToMicro(value: string | undefined): bigint | null {
  const m = /^(\d{1,12})(?:\.(\d{1,6}))?$/.exec((value ?? '').trim());
  if (!m) return null;
  return BigInt(m[1]!) * 1_000_000n + BigInt((m[2] ?? '').padEnd(6, '0'));
}

// 値が1つでも欠けているか、正しくなければ null。呼び出し側は、停止として扱う(安全な側に倒す)
export function loadCostConfig(env: Record<string, string | undefined>): CostConfig | null {
  const values = {
    limitMicroUsd: parseUsdToMicro(env.LIMIT_MONTHLY_COST_USD),
    inputMicroUsdPerMtok: parseUsdToMicro(env.PRICE_INPUT_PER_MTOK_USD),
    outputMicroUsdPerMtok: parseUsdToMicro(env.PRICE_OUTPUT_PER_MTOK_USD),
    overheadMicroUsd: parseUsdToMicro(env.COST_PER_RUN_OVERHEAD_USD),
    reserveMicroUsd: parseUsdToMicro(env.COST_RESERVE_PER_RUN_USD),
    userShareMicro: parseUsdToMicro(env.LIMIT_USER_COST_SHARE),
  };
  for (const value of Object.values(values)) if (value === null) return null;
  // 割合は 0 から 1 まで
  if (values.userShareMicro! > 1_000_000n) return null;
  return values as CostConfig;
}

// 今月の usage_runs の集計
export interface MonthUsage {
  runs: bigint; // すべての行
  recorded: bigint; // トークン数が記録された行
  inputTokens: bigint; // 記録された行の合計
  outputTokens: bigint;
}

// 今月の見積もり(10^-12 ドル単位)。
// 記録のある実行は、トークンの費用と1回あたりの固定の費用。
// 記録のない実行(待ち、実行中、途中で止まった、時間切れ)は、1回あたりの見込みの額
export function estimateMonthPico(usage: MonthUsage, cost: CostConfig, extraReservedRuns = 0n): bigint {
  const unrecorded = usage.runs - usage.recorded + extraReservedRuns;
  return (
    usage.inputTokens * cost.inputMicroUsdPerMtok +
    usage.outputTokens * cost.outputMicroUsdPerMtok +
    usage.recorded * cost.overheadMicroUsd * MICRO_TO_PICO +
    unrecorded * cost.reserveMicroUsd * MICRO_TO_PICO
  );
}

// 新しい指示を受け付けると、全体の上限を超えるか(新しい指示の見込みの額を足して、上限より大きいか)。
// 指示の受け付けと、画面への知らせ(/me)の両方が、これを使う。設定が読めなければ、受け付けない
export function wouldExceedMonthlyCost(usage: MonthUsage, cost: CostConfig | null): boolean {
  if (!cost) return true;
  return estimateMonthPico(usage, cost, 1n) > cost.limitMicroUsd * MICRO_TO_PICO;
}

// 新しい指示を受け付けると、送る本人の分が、1人が使える額(全体の上限 × 割合)を超えるか。
// usage は、本人の行だけの集計。1人で全体を止められないようにする
export function wouldExceedUserCost(userUsage: MonthUsage, cost: CostConfig | null): boolean {
  if (!cost) return true;
  // 10^-6 ドル × 100 万分の 1 = 10^-12 ドル
  return estimateMonthPico(userUsage, cost, 1n) > cost.limitMicroUsd * cost.userShareMicro;
}

// 今月(monthStart 以降)の集計を読む。userSub を渡すと、その利用者の行だけ。
// 合計は numeric で返るので、文字列で受けて BigInt にする
export async function readMonthUsage(q: Queryable, monthStart: Date, userSub?: string): Promise<MonthUsage> {
  const res = await q.query(
    `SELECT count(*)::text AS runs,
            coalesce(sum(CASE WHEN input_tokens IS NOT NULL AND output_tokens IS NOT NULL THEN 1 ELSE 0 END), 0)::text AS recorded,
            coalesce(sum(CASE WHEN input_tokens IS NOT NULL AND output_tokens IS NOT NULL THEN input_tokens ELSE 0 END), 0)::text AS input_tokens,
            coalesce(sum(CASE WHEN input_tokens IS NOT NULL AND output_tokens IS NOT NULL THEN output_tokens ELSE 0 END), 0)::text AS output_tokens
       FROM app.usage_runs
      WHERE created_at >= $1${userSub === undefined ? '' : ' AND user_sub = $2'}`,
    userSub === undefined ? [monthStart] : [monthStart, userSub],
  );
  const row = res.rows[0] ?? {};
  const big = (value: unknown) => BigInt(String(value ?? '0').split('.')[0]!);
  return {
    runs: big(row.runs),
    recorded: big(row.recorded),
    inputTokens: big(row.input_tokens),
    outputTokens: big(row.output_tokens),
  };
}
