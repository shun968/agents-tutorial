import { describe, expect, it } from 'vitest';
import {
  decideRole,
  getThreadAccess,
  identityFromClaims,
  isIdToken,
  isInvited,
  parseGroups,
} from '../src/auth';
import type { Queryable } from '../src/db';

describe('parseGroups', () => {
  it('配列をそのまま読む', () => {
    expect(parseGroups(['members', 'other'])).toEqual(['members', 'other']);
  });
  it('HTTP API が文字列にした形を読む', () => {
    expect(parseGroups('[members other]')).toEqual(['members', 'other']);
    expect(parseGroups('[members]')).toEqual(['members']);
    expect(parseGroups('[members, other]')).toEqual(['members', 'other']);
  });
  it('JSON の配列の文字列を読む', () => {
    expect(parseGroups('["members","other"]')).toEqual(['members', 'other']);
  });
  it('括弧のない文字列を読む', () => {
    expect(parseGroups('members')).toEqual(['members']);
    expect(parseGroups('members other')).toEqual(['members', 'other']);
  });
  it('数字だけのグループ名を落とさない', () => {
    expect(parseGroups('[123]')).toEqual(['123']);
    expect(parseGroups('[2026 members]')).toEqual(['2026', 'members']);
    expect(parseGroups('[1, 2]')).toEqual(['1', '2']);
    expect(parseGroups('123')).toEqual(['123']);
    expect(parseGroups([123, 'members'])).toEqual(['123', 'members']);
    expect(parseGroups('[true]')).toEqual(['true']);
  });
  it('ない場合と空の場合は、グループなし', () => {
    expect(parseGroups(undefined)).toEqual([]);
    expect(parseGroups(null)).toEqual([]);
    expect(parseGroups('')).toEqual([]);
    expect(parseGroups('[]')).toEqual([]);
    expect(parseGroups(42)).toEqual([]);
  });
});

describe('identityFromClaims', () => {
  it('クレームから利用者を作る', () => {
    expect(
      identityFromClaims({ sub: 's1', email: 'a@example.com', name: 'A', 'cognito:groups': '[members]' }),
    ).toEqual({ sub: 's1', email: 'a@example.com', name: 'A', groups: ['members'] });
  });
  it('名前がなければ、メールアドレスを使う', () => {
    expect(identityFromClaims({ sub: 's1', email: 'a@example.com' })?.name).toBe('a@example.com');
  });
  it('sub がなければ null', () => {
    expect(identityFromClaims({ email: 'a@example.com' })).toBeNull();
    expect(identityFromClaims(undefined)).toBeNull();
  });
});

describe('isIdToken', () => {
  it('token_use が id のときだけ true', () => {
    expect(isIdToken({ sub: 's1', token_use: 'id' })).toBe(true);
    expect(isIdToken({ sub: 's1', token_use: 'access' })).toBe(false);
    expect(isIdToken({ sub: 's1' })).toBe(false);
    expect(isIdToken(undefined)).toBe(false);
  });
});

describe('isInvited', () => {
  it('許可されたグループのどれかに入っていれば true', () => {
    expect(isInvited(['x', 'members'], ['members', 'team'])).toBe(true);
  });
  it('入っていなければ false', () => {
    expect(isInvited(['x'], ['members'])).toBe(false);
    expect(isInvited([], ['members'])).toBe(false);
  });
});

describe('decideRole', () => {
  it('所有者は owner', () => expect(decideRole('a', 'a', false)).toBe('owner'));
  it('共有された人は member', () => expect(decideRole('b', 'a', true)).toBe('member'));
  it('それ以外は null', () => expect(decideRole('b', 'a', false)).toBeNull());
});

describe('getThreadAccess', () => {
  const id = '11111111-1111-4111-8111-111111111111';
  const q = (rows: any[]): Queryable & { calls: number } => ({
    calls: 0,
    async query() {
      this.calls++;
      return { rows, rowCount: rows.length };
    },
  });

  it('UUID でない ID は、DB に聞かずに null', async () => {
    const db = q([]);
    expect(await getThreadAccess(db, 'a', "x' OR 1=1")).toBeNull();
    expect(db.calls).toBe(0);
  });
  it('スレッドがなければ null', async () => {
    expect(await getThreadAccess(q([]), 'a', id)).toBeNull();
  });
  it('所有者', async () => {
    const access = await getThreadAccess(q([{ id, owner_sub: 'a', is_member: false }]), 'a', id);
    expect(access?.role).toBe('owner');
  });
  it('メンバー', async () => {
    const access = await getThreadAccess(q([{ id, owner_sub: 'a', is_member: true }]), 'b', id);
    expect(access?.role).toBe('member');
  });
  it('共有されていない人は null', async () => {
    expect(await getThreadAccess(q([{ id, owner_sub: 'a', is_member: false }]), 'b', id)).toBeNull();
  });
});
