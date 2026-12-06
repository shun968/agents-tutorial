// 利用者の識別と、アクセスの判定。
// 「この人がこのスレッドを見てよいか」は、getThreadAccess の1か所で決める。
import { isUuid, type Queryable, type Row } from './db';

export interface Identity {
  sub: string;
  email: string;
  name: string;
  groups: string[];
}

// cognito:groups は、配列で届く場合と、"[members other]" のような文字列で届く場合がある
// (HTTP API は、配列のクレームを文字列にする)。ない場合は、グループなし
export function parseGroups(claim: unknown): string[] {
  if (Array.isArray(claim)) {
    // 数字だけのグループ名が、数値で届いても落とさない
    return claim
      .filter((g) => typeof g === 'string' || typeof g === 'number')
      .map(String)
      .filter((g) => g !== '');
  }
  if (typeof claim !== 'string') return [];
  const text = claim.trim();
  if (text === '') return [];
  if (text.startsWith('[') && text.endsWith(']')) {
    try {
      const parsed: unknown = JSON.parse(text);
      // 文字列だけの配列のときだけ、JSON として読む。"[123]" は JSON では数値になるので、下で読む
      if (Array.isArray(parsed) && parsed.every((g) => typeof g === 'string')) return parseGroups(parsed);
    } catch {
      // JSON ではない。下で "[a b]" の形として読む
    }
    return splitGroups(text.slice(1, -1));
  }
  return splitGroups(text);
}

// 空白かカンマで区切る。ALLOWED_GROUPS もカンマ区切りなので、カンマを含むグループ名は扱わない
function splitGroups(text: string): string[] {
  return text
    .split(/[\s,]+/)
    .map((g) => g.replace(/^["']|["']$/g, ''))
    .filter((g) => g !== '');
}

// ID トークンだけを受け付ける。アクセストークンも、API Gateway の検証(発行元と対象)を通りうる
export function isIdToken(claims: unknown): boolean {
  return typeof claims === 'object' && claims !== null && (claims as Record<string, unknown>).token_use === 'id';
}

// API Gateway が検証した ID トークンのクレームから、利用者を作る
export function identityFromClaims(claims: unknown): Identity | null {
  if (typeof claims !== 'object' || claims === null) return null;
  const c = claims as Record<string, unknown>;
  if (typeof c.sub !== 'string' || c.sub === '') return null;
  const email = typeof c.email === 'string' ? c.email : '';
  const name = typeof c.name === 'string' && c.name !== '' ? c.name : email;
  return { sub: c.sub, email, name, groups: parseGroups(c['cognito:groups']) };
}

// 利用者のグループのうち、許可されているもの
export function allowedGroupsOf(groups: string[], allowed: string[]): string[] {
  return groups.filter((g) => allowed.includes(g));
}

// 許可されたグループのどれかに入っていれば、招待済み
export function isInvited(groups: string[], allowed: string[]): boolean {
  return allowedGroupsOf(groups, allowed).length > 0;
}

export type ThreadRole = 'owner' | 'member';

export interface ThreadAccess {
  role: ThreadRole;
  thread: Row;
}

// 所有者か、共有されたメンバーだけが、スレッドに触れる
export function decideRole(sub: string, ownerSub: string, isMember: boolean): ThreadRole | null {
  if (sub === ownerSub) return 'owner';
  return isMember ? 'member' : null;
}

// スレッドを扱うすべての処理が、最初にこれを呼ぶ。
// null は、スレッドがないか、見る権限がない(呼び出し側は、どちらも 404 にする)
export async function getThreadAccess(
  q: Queryable,
  sub: string,
  threadId: string,
): Promise<ThreadAccess | null> {
  if (!isUuid(threadId)) return null;
  const res = await q.query(
    `SELECT t.id, t.owner_sub, t.owner_name, t.title, t.created_at, t.last_run_at,
            EXISTS (SELECT 1 FROM app.thread_members m
                     WHERE m.thread_id = t.id AND m.user_sub = $2) AS is_member
       FROM app.threads t
      WHERE t.id = $1`,
    [threadId, sub],
  );
  const thread = res.rows[0];
  if (!thread) return null;
  const role = decideRole(sub, thread.owner_sub, thread.is_member === true);
  return role ? { role, thread } : null;
}
