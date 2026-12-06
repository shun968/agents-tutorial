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
  };
}
