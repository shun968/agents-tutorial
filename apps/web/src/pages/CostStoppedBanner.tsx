import { MONTHLY_COST_STOPPED_MESSAGE } from '../api/errors';

// 今月の費用の上限で、新しい指示を止めているときの案内。金額は出さない
export function CostStoppedBanner() {
  return (
    <p role="status" aria-label="費用の上限" className="banner">
      {MONTHLY_COST_STOPPED_MESSAGE}
    </p>
  );
}
