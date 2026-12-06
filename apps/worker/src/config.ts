// 環境変数(Terraform が設定する)を読む
export interface Config {
  agentRuntimeArn: string;
  runTimeoutSeconds: number;
  dsqlEndpoint: string;
  dsqlRole: string;
  filesBucket: string;
  memoryId: string;
  region: string;
  threadRetentionDays: number;
  // エージェントが報告するトークン数として、受け付ける最大(入力、出力のそれぞれ)
  maxReportedTokens: number;
}

export function loadConfig(env: Record<string, string | undefined>): Config {
  const need = (name: string): string => {
    const value = env[name];
    if (!value) throw new Error(`環境変数 ${name} がない`);
    return value;
  };
  const positiveInt = (name: string): number => {
    const value = Number(need(name));
    if (!Number.isInteger(value) || value <= 0) throw new Error(`環境変数 ${name} が正しくない`);
    return value;
  };
  return {
    agentRuntimeArn: need('AGENT_RUNTIME_ARN'),
    runTimeoutSeconds: positiveInt('RUN_TIMEOUT_SECONDS'),
    dsqlEndpoint: need('DSQL_ENDPOINT'),
    dsqlRole: need('DSQL_DB_ROLE'),
    filesBucket: need('FILES_BUCKET'),
    memoryId: need('MEMORY_ID'),
    region: need('AWS_REGION'),
    threadRetentionDays: positiveInt('LIMIT_THREAD_RETENTION_DAYS'),
    maxReportedTokens: maxReportedTokens(env.LIMIT_TOTAL_TOKENS_PER_RUN),
  };
}

const DEFAULT_TOTAL_TOKENS_PER_RUN = 600_000;

// エージェントは、1回の実行で使うトークン数を LIMIT_TOTAL_TOKENS_PER_RUN で抑えている。
// 報告された値は、その 2 倍までを信じる。環境変数がないか正しくなければ、既定の 600,000 を使う
export function maxReportedTokens(totalTokensPerRun: string | undefined): number {
  const value = Number(totalTokensPerRun);
  return 2 * (Number.isSafeInteger(value) && value > 0 ? value : DEFAULT_TOTAL_TOKENS_PER_RUN);
}
