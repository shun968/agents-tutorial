// 環境変数(Terraform が設定する)を読む
import { loadLimits, type Limits } from './limits';

export interface Config {
  allowedGroups: string[];
  userPoolId: string;
  dsqlEndpoint: string;
  dsqlRole: string;
  filesBucket: string;
  queueUrl: string;
  memoryId: string;
  region: string;
  limits: Limits;
}

export function loadConfig(env: Record<string, string | undefined>): Config {
  const need = (name: string): string => {
    const value = env[name];
    if (!value) throw new Error(`環境変数 ${name} がない`);
    return value;
  };
  return {
    allowedGroups: need('ALLOWED_GROUPS')
      .split(',')
      .map((g) => g.trim())
      .filter((g) => g !== ''),
    userPoolId: need('USER_POOL_ID'),
    dsqlEndpoint: need('DSQL_ENDPOINT'),
    dsqlRole: need('DSQL_DB_ROLE'),
    filesBucket: need('FILES_BUCKET'),
    queueUrl: need('QUEUE_URL'),
    memoryId: need('MEMORY_ID'),
    region: need('AWS_REGION'),
    limits: loadLimits(env),
  };
}
