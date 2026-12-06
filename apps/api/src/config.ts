// 環境変数(Terraform が設定する)を読む
import { loadCostConfig, type CostConfig } from './cost';
import { loadLimits, type Limits } from './limits';

export interface Config {
  allowedGroups: string[];
  // ID トークンの検証に使う。どちらかがなければ、すべての呼び出しを 401 にする(起動は止めない)
  userPoolId: string;
  // アプリクライアントの ID を入れた、Parameter Store のパラメーターの名前
  userPoolClientIdParam: string;
  dsqlEndpoint: string;
  dsqlRole: string;
  filesBucket: string;
  queueUrl: string;
  memoryId: string;
  region: string;
  limits: Limits;
  // 月の費用の上限と単価。読めなければ null(新しい指示を受け付けない)
  cost: CostConfig | null;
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
    userPoolId: env.USER_POOL_ID ?? '',
    userPoolClientIdParam: env.USER_POOL_CLIENT_ID_PARAM ?? '',
    dsqlEndpoint: need('DSQL_ENDPOINT'),
    dsqlRole: need('DSQL_DB_ROLE'),
    filesBucket: need('FILES_BUCKET'),
    queueUrl: need('QUEUE_URL'),
    memoryId: need('MEMORY_ID'),
    region: need('AWS_REGION'),
    limits: loadLimits(env),
    cost: loadCostConfig(env),
  };
}
