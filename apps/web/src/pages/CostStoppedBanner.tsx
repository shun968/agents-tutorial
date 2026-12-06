import { MONTHLY_COST_STOPPED_MESSAGE, USER_COST_STOPPED_MESSAGE } from '../api/errors';
import type { CostStop } from '../limits';

// 費用の上限で、新しい指示を止めているときの案内。金額は出さない。
// 全体と利用者ごとの両方で止まっているときは、全体のほうだけが渡される
export function CostStoppedBanner(props: { kind: CostStop | null }) {
  if (!props.kind) return null;
  return (
    <p role="status" aria-label="費用の上限" className="banner">
      {props.kind === 'global' ? MONTHLY_COST_STOPPED_MESSAGE : USER_COST_STOPPED_MESSAGE}
    </p>
  );
}
