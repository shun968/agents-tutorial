import { describe, expect, it } from 'vitest';
import { costStop, detectContentType, isCostStopCode, MAX_FILE_BYTES, validateFile } from './limits';

describe('ファイルの確認', () => {
  it('PDF と PNG だけを受け付ける', () => {
    expect(detectContentType({ name: 'a.pdf', type: 'application/pdf' })).toBe('application/pdf');
    expect(detectContentType({ name: 'A.PNG', type: '' })).toBe('image/png');
    expect(detectContentType({ name: 'a.png', type: 'image/jpeg' })).toBeNull();
    expect(validateFile({ name: 'a.jpg', type: 'image/jpeg', size: 10 }, 0)).toContain('PDF か PNG');
  });

  it('大きさと数の上限を確かめる', () => {
    const ok = { name: 'a.pdf', type: 'application/pdf', size: MAX_FILE_BYTES };
    expect(validateFile(ok, 0)).toBeNull();
    expect(validateFile({ ...ok, size: MAX_FILE_BYTES + 1 }, 0)).toContain('10 MB');
    expect(validateFile({ ...ok, size: 0 }, 0)).toContain('空');
    expect(validateFile(ok, 5)).toContain('5 個');
  });
});

describe('費用の上限', () => {
  const usage = { runsToday: 0, dailyLimit: 10, threads: 0, threadLimit: 20 };

  it('項目がない応答(古い API)は、止まっていない扱いにする', () => {
    expect(costStop({ usage })).toBeNull();
    expect(costStop({ usage: { ...usage, monthlyCostStopped: false, userCostStopped: false } })).toBeNull();
    expect(costStop({ usage: { ...usage, monthlyCostStopped: true } })).toBe('global');
    expect(costStop({ usage: { ...usage, userCostStopped: true } })).toBe('user');
  });

  it('両方で止まっているときは、全体のほうだけを伝える', () => {
    expect(costStop({ usage: { ...usage, monthlyCostStopped: true, userCostStopped: true } })).toBe('global');
  });

  it('費用の上限のコードを見分ける', () => {
    expect(isCostStopCode('limit_monthly_cost')).toBe(true);
    expect(isCostStopCode('limit_user_monthly_cost')).toBe(true);
    expect(isCostStopCode('limit_monthly_runs')).toBe(false);
  });
});
