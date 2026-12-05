import 'dotenv/config';
import prisma from '../src/lib/prisma.js';

const APPLY = process.argv.includes('--apply');
const BACKUP_CONFIRMED = process.env.BALANCE_BACKUP_CONFIRMED === 'YES';
const THRESHOLD = 0.02;
const round2 = (value) => Math.round((Number(value || 0) + Number.EPSILON) * 100) / 100;
const differs = (left, right) => Math.abs(round2(left) - round2(right)) > THRESHOLD;

const currencyField = (currency) => {
  const value = String(currency || '').toUpperCase();
  if (value.includes('BTC') || value.includes('BITCOIN')) return 'btcBalance';
  if (value.includes('BEP20')) return 'usdtBep20Balance';
  if (value.includes('TRC20')) return 'usdtTrc20Balance';
  if (value.includes('LTC') || value.includes('LITECOIN')) return 'ltcBalance';
  return null;
};

const add = (data, field, amount) => {
  data[field] = round2((data[field] || 0) + Number(amount || 0));
};

async function main() {
  if (APPLY && !BACKUP_CONFIRMED) {
    throw new Error('Apply mode requires BALANCE_BACKUP_CONFIRMED=YES after verifying a valid database backup.');
  }

  const users = await prisma.user.findMany({
    where: { role: 'USER' },
    include: {
      deposits: true,
      withdrawals: true,
      transactions: true,
    },
    orderBy: { createdAt: 'asc' },
  });

  const corrections = [];
  let skippedCount = 0;

  for (const user of users) {
    const activeDeposits = user.deposits.filter((deposit) =>
      ['APPROVED', 'ACTIVE'].includes(deposit.status)
    );
    const activeDepositTotal = round2(
      activeDeposits.reduce((sum, deposit) => sum + Number(deposit.amount || 0), 0)
    );
    const subWallets = {
      btcBalance: round2(user.btcBalance),
      usdtTrc20Balance: round2(user.usdtTrc20Balance),
      usdtBep20Balance: round2(user.usdtBep20Balance),
      ltcBalance: round2(user.ltcBalance),
    };
    const subWalletTotal = round2(Object.values(subWallets).reduce((sum, value) => sum + value, 0));
    const nonZeroWallets = Object.entries(subWallets).filter(([, value]) => Math.abs(value) > THRESHOLD);
    if (!differs(subWalletTotal, user.balance)) continue;

    const reasons = [];
    if (user.withdrawals.length > 0) reasons.push('has withdrawal history');
    if (user.deposits.some((deposit) => deposit.paymentMethod === 'balance')) {
      reasons.push('has balance-funded investments');
    }

    const allowedTransactionTypes = new Set(['DEPOSIT', 'STAKE', 'STAKE_PROFIT', 'CAPITAL_RETURN']);
    if (user.transactions.some((transaction) => !allowedTransactionTypes.has(transaction.type))) {
      reasons.push('has transaction types requiring separate attribution');
    }

    const currencies = new Set(user.deposits.map((deposit) => currencyField(deposit.currency)));
    if (currencies.has(null) || currencies.size !== 1) {
      reasons.push('deposit currencies do not identify exactly one supported wallet');
    }

    const targetField = currencies.size === 1 ? Array.from(currencies)[0] : null;
    if (!targetField || nonZeroWallets.length !== 1 || nonZeroWallets[0][0] !== targetField) {
      reasons.push('current crypto balances do not map to one deposit currency');
    }
    if (differs(user.balance, Number(user.depositBalance || 0) + Number(user.profitBalance || 0))) {
      reasons.push('balance does not equal depositBalance plus profitBalance');
    }
    if (differs(user.stakedBalance, activeDepositTotal)) {
      reasons.push('stakedBalance does not match active deposits');
    }

    const validDeposits = user.deposits.filter((deposit) =>
      ['APPROVED', 'ACTIVE', 'COMPLETED'].includes(deposit.status)
    );
    const directProfitDeposits = validDeposits
      .filter((deposit) => deposit.walletAddress === 'Profit Balance')
      .reduce((sum, deposit) => sum + Number(deposit.amount || 0), 0);
    const recordedProfit = validDeposits.reduce(
      (sum, deposit) => sum + Number(deposit.totalProfitEarned || 0),
      0
    ) + directProfitDeposits;
    const recordedCapitalReturns = user.transactions
      .filter((transaction) => transaction.type === 'CAPITAL_RETURN' && transaction.status !== 'REJECTED')
      .reduce((sum, transaction) => sum + Number(transaction.amount || 0), 0);

    if (differs(user.profitBalance, recordedProfit)) {
      reasons.push('profitBalance does not match recorded deposit profits');
    }
    if (differs(user.depositBalance, recordedCapitalReturns)) {
      reasons.push('depositBalance does not match recorded capital returns');
    }

    if (reasons.length > 0) {
      skippedCount += 1;
      console.log(JSON.stringify({
        status: 'SKIPPED',
        email: user.email,
        currentBalance: round2(user.balance),
        subWalletTotal,
        reasons,
      }));
      continue;
    }

    const correction = {
      userId: user.id,
      email: user.email,
      field: targetField,
      before: subWallets[targetField],
      after: round2(user.balance),
    };

    if (APPLY) {
      const result = await prisma.user.updateMany({
        where: {
          id: user.id,
          balance: user.balance,
          depositBalance: user.depositBalance,
          profitBalance: user.profitBalance,
          stakedBalance: user.stakedBalance,
          btcBalance: user.btcBalance,
          usdtTrc20Balance: user.usdtTrc20Balance,
          usdtBep20Balance: user.usdtBep20Balance,
          ltcBalance: user.ltcBalance,
        },
        data: { [targetField]: user.balance },
      });
      correction.status = result.count === 1 ? 'UPDATED' : 'SKIPPED_CONCURRENT_CHANGE';
    } else {
      correction.status = 'WOULD_UPDATE';
    }

    corrections.push(correction);
    console.log(JSON.stringify(correction));
  }

  console.log(JSON.stringify({
    mode: APPLY ? 'APPLY' : 'DRY_RUN',
    usersChecked: users.length,
    correctionsFound: corrections.length,
    skippedForReview: skippedCount,
    databaseChanged: APPLY && corrections.some((correction) => correction.status === 'UPDATED'),
  }));
}

main()
  .catch((error) => {
    console.error('Safe wallet reconciliation failed:', error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
