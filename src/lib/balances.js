export const CRYPTO_BALANCE_FIELDS = [
  'btcBalance',
  'usdtTrc20Balance',
  'usdtBep20Balance',
  'ltcBalance',
];

export const roundCents = (value) =>
  Math.round((Number(value || 0) + Number.EPSILON) * 100) / 100;

/**
 * Maps any currency/processor identifier or label to its Prisma User coin balance field.
 */
export function getCurrencyBalanceField(currency) {
  const raw = String(currency || '').toLowerCase().trim();
  if (raw.includes('btc') || raw.includes('bitcoin')) return 'btcBalance';
  if (raw.includes('bep20') || raw.includes('bep-20') || raw.includes('bsc')) return 'usdtBep20Balance';
  if (raw.includes('ltc') || raw.includes('litecoin')) return 'ltcBalance';
  return 'usdtTrc20Balance';
}

/**
 * Returns whether the user has at least one approved/active/completed investment on the platform.
 */
export function hasUserInvested(user) {
  if (!user) return false;
  if (Array.isArray(user.deposits)) {
    const investedDeposit = user.deposits.some((d) =>
      ['APPROVED', 'ACTIVE', 'COMPLETED'].includes(String(d.status || '').toUpperCase())
    );
    if (investedDeposit) return true;
  }
  return Number(user.stakedBalance || 0) > 0 || Number(user.totalDeposits || 0) > 0;
}

/**
 * Computes a consistent unified balance breakdown where:
 *   totalBalance === btcBalance + usdtTrc20Balance + usdtBep20Balance + ltcBalance
 *
 * When a legacy account's raw crypto sub-wallet sum differs from `user.balance`,
 * this reconciles the returned view to `user.balance` (or `depositBalance + profitBalance`
 * if `balance` is zero) so Dashboard, Deposit, and Withdraw never show contradictory totals.
 */
export function getUnifiedBalanceBreakdown(user) {
  if (!user) {
    return {
      totalBalance: 0,
      btcBalance: 0,
      usdtTrc20Balance: 0,
      usdtBep20Balance: 0,
      ltcBalance: 0,
      isDrifted: false,
    };
  }

  const rawCoins = {
    btcBalance: roundCents(Math.max(0, Number(user.btcBalance || 0))),
    usdtTrc20Balance: roundCents(Math.max(0, Number(user.usdtTrc20Balance || 0))),
    usdtBep20Balance: roundCents(Math.max(0, Number(user.usdtBep20Balance || 0))),
    ltcBalance: roundCents(Math.max(0, Number(user.ltcBalance || 0))),
  };

  const subSum = roundCents(
    rawCoins.btcBalance +
      rawCoins.usdtTrc20Balance +
      rawCoins.usdtBep20Balance +
      rawCoins.ltcBalance
  );

  const rawBalance = roundCents(Math.max(0, Number(user.balance || 0)));
  const legacySplit = roundCents(
    Math.max(0, Number(user.depositBalance || 0) + Number(user.profitBalance || 0))
  );

  if (Math.abs(subSum - rawBalance) <= 0.02) {
    return {
      totalBalance: subSum,
      ...rawCoins,
      isDrifted: false,
    };
  }

  const targetTotal = rawBalance > 0 ? rawBalance : legacySplit;
  if (targetTotal <= 0) {
    return {
      totalBalance: 0,
      btcBalance: 0,
      usdtTrc20Balance: 0,
      usdtBep20Balance: 0,
      ltcBalance: 0,
      isDrifted: true,
    };
  }

  if (subSum <= 0) {
    return {
      totalBalance: targetTotal,
      btcBalance: 0,
      usdtTrc20Balance: targetTotal,
      usdtBep20Balance: 0,
      ltcBalance: 0,
      isDrifted: true,
    };
  }

  if (subSum > targetTotal) {
    const ratio = targetTotal / subSum;
    const scaled = {
      btcBalance: Math.floor(rawCoins.btcBalance * ratio * 100) / 100,
      usdtTrc20Balance: Math.floor(rawCoins.usdtTrc20Balance * ratio * 100) / 100,
      usdtBep20Balance: Math.floor(rawCoins.usdtBep20Balance * ratio * 100) / 100,
      ltcBalance: Math.floor(rawCoins.ltcBalance * ratio * 100) / 100,
    };

    const scaledSum = roundCents(
      scaled.btcBalance +
        scaled.usdtTrc20Balance +
        scaled.usdtBep20Balance +
        scaled.ltcBalance
    );
    const remainder = roundCents(targetTotal - scaledSum);
    if (remainder !== 0) {
      const largestField = CRYPTO_BALANCE_FIELDS.reduce((best, field) =>
        rawCoins[field] > rawCoins[best] ? field : best
      , 'usdtTrc20Balance');
      scaled[largestField] = roundCents(Math.max(0, scaled[largestField] + remainder));
    }

    return {
      totalBalance: targetTotal,
      ...scaled,
      isDrifted: true,
    };
  }

  // subSum < targetTotal: attribute remaining unallocated balance to primary non-zero coin or TRC20
  const gap = roundCents(targetTotal - subSum);
  const targetField =
    rawCoins.usdtTrc20Balance > 0
      ? 'usdtTrc20Balance'
      : CRYPTO_BALANCE_FIELDS.find((f) => rawCoins[f] > 0) || 'usdtTrc20Balance';

  return {
    totalBalance: targetTotal,
    ...rawCoins,
    [targetField]: roundCents(rawCoins[targetField] + gap),
    isDrifted: true,
  };
}
