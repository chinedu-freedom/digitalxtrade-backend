import 'dotenv/config';
import prisma from '../src/lib/prisma.js';
import { CRYPTO_BALANCE_FIELDS, getCurrencyBalanceField, roundCents } from '../src/lib/balances.js';

const APPLY = process.argv.includes('--apply');
const BACKUP_CONFIRMED = process.env.BALANCE_BACKUP_CONFIRMED === 'YES';
const FILTER_USER = process.argv.find((arg) => arg.startsWith('--user='))?.split('=')[1]?.toLowerCase() || '';
const APPROVE_REVIEWED = new Set(
  (process.argv.find((arg) => arg.startsWith('--approve-reviewed='))?.split('=')[1] || '')
    .split(',')
    .map((u) => u.trim().toLowerCase())
    .filter(Boolean)
);
const THRESHOLD = 0.02;

const differs = (a, b) => Math.abs(roundCents(a) - roundCents(b)) > THRESHOLD;

function parseTransactionCurrencyField(description) {
  const desc = String(description || '').toLowerCase();
  if (desc.includes('btc') || desc.includes('bitcoin')) return { field: 'btcBalance', explicit: true };
  if (desc.includes('bep20') || desc.includes('bep-20') || desc.includes('bsc')) return { field: 'usdtBep20Balance', explicit: true };
  if (desc.includes('ltc') || desc.includes('litecoin')) return { field: 'ltcBalance', explicit: true };
  if (desc.includes('trc20') || desc.includes('trc-20') || desc.includes('tron') || desc.includes('usdt')) {
    return { field: 'usdtTrc20Balance', explicit: true };
  }
  return { field: 'usdtTrc20Balance', explicit: false };
}

function emptyCoins() {
  return {
    btcBalance: 0,
    usdtTrc20Balance: 0,
    usdtBep20Balance: 0,
    ltcBalance: 0,
  };
}

function sumCoins(coins) {
  return roundCents(
    CRYPTO_BALANCE_FIELDS.reduce((sum, field) => sum + Number(coins[field] || 0), 0)
  );
}

/**
 * Reconstructs expected balances per user from Deposit, Withdrawal, and Transaction history.
 */
function reconstructUserLedger(user, planMap) {
  const coins = emptyCoins();
  const flags = [];
  const notes = [];

  const validStatuses = new Set(['APPROVED', 'ACTIVE', 'COMPLETED']);
  const activeDeposits = user.deposits.filter((d) => ['APPROVED', 'ACTIVE'].includes(d.status));
  const completedDeposits = user.deposits.filter((d) => d.status === 'COMPLETED');
  const validDeposits = user.deposits.filter((d) => validStatuses.has(d.status));
  const cancelledDeposits = user.deposits.filter((d) => d.status === 'CANCELLED');

  const expectedStaked = roundCents(
    activeDeposits.reduce((sum, d) => sum + Number(d.amount || 0), 0)
  );

  const expectedTotalDeposits = roundCents(
    validDeposits.reduce((sum, d) => sum + Number(d.amount || 0), 0)
  );

  // 1. Earned profits from deposits + direct-to-wallet deposits
  let totalDepositProfits = 0;
  for (const dep of validDeposits) {
    const coinField = getCurrencyBalanceField(dep.currency);
    const profitEarned = Number(dep.totalProfitEarned || 0);
    totalDepositProfits += profitEarned;
    if (profitEarned > 0) {
      coins[coinField] = roundCents(coins[coinField] + profitEarned);
    }

    const isDirectWalletCredit =
      dep.walletAddress === 'Profit Balance' ||
      String(dep.adminNote || '').toLowerCase().includes('credited to profit balance');

    if (isDirectWalletCredit) {
      coins[coinField] = roundCents(coins[coinField] + Number(dep.amount || 0));
      notes.push(`Direct wallet deposit +$${Number(dep.amount).toFixed(2)} (${coinField})`);
    }
  }

  // 2. Capital returns from completed deposits
  for (const dep of completedDeposits) {
    const isDirectWalletCredit =
      dep.walletAddress === 'Profit Balance' ||
      String(dep.adminNote || '').toLowerCase().includes('credited to profit balance');
    if (isDirectWalletCredit) continue;

    const plan =
      (dep.planId && planMap.get(dep.planId)) ||
      (dep.planName && planMap.get(dep.planName.toLowerCase().trim()));
    const hasCapitalReturn = plan ? plan.capitalReturn !== false : true;
    if (hasCapitalReturn) {
      const coinField = getCurrencyBalanceField(dep.currency);
      coins[coinField] = roundCents(coins[coinField] + Number(dep.amount || 0));
    }
  }

  // 3. Early cancellation refunds (50% returned to original deposit currency)
  const cancelTxs = user.transactions.filter(
    (t) => t.type === 'STAKE_CANCEL' && t.status !== 'REJECTED'
  );
  for (const tx of cancelTxs) {
    const amt = Number(tx.amount || 0);
    if (amt <= 0) continue;
    const matchedDeposit = cancelledDeposits.find(
      (d) => Math.abs(Number(d.amount || 0) * 0.5 - amt) <= 0.05
    );
    const coinField = matchedDeposit
      ? getCurrencyBalanceField(matchedDeposit.currency)
      : parseTransactionCurrencyField(tx.description).field;
    if (!matchedDeposit) {
      flags.push(`STAKE_CANCEL ($${amt.toFixed(2)}) could not be matched to a cancelled deposit currency`);
    }
    coins[coinField] = roundCents(coins[coinField] + amt);
  }

  // 4. Referral commissions & bonuses
  let commissionSum = 0;
  let bonusSum = 0;
  for (const tx of user.transactions) {
    if (tx.status === 'REJECTED') continue;
    const amt = Number(tx.amount || 0);
    if (amt <= 0) continue;

    if (tx.type === 'COMMISSION') {
      commissionSum += amt;
      const parsed = parseTransactionCurrencyField(tx.description);
      coins[parsed.field] = roundCents(coins[parsed.field] + amt);
    } else if (tx.type === 'BONUS' || tx.type === 'GIFT_CODE') {
      bonusSum += amt;
      const parsed = parseTransactionCurrencyField(tx.description);
      coins[parsed.field] = roundCents(coins[parsed.field] + amt);
    } else if (tx.type === 'ADMIN_CREDIT') {
      const parsed = parseTransactionCurrencyField(tx.description);
      if (!parsed.explicit) {
        flags.push(`Ambiguous ADMIN_CREDIT ($${amt.toFixed(2)}): "${tx.description}"`);
      }
      coins[parsed.field] = roundCents(coins[parsed.field] + amt);
    } else if (tx.type === 'ADMIN_DEBIT') {
      const parsed = parseTransactionCurrencyField(tx.description);
      if (!parsed.explicit) {
        flags.push(`Ambiguous ADMIN_DEBIT ($${amt.toFixed(2)}): "${tx.description}"`);
      }
      coins[parsed.field] = roundCents(coins[parsed.field] - amt);
    }
  }

  // 5. Subtract balance-funded reinvestments
  for (const dep of validDeposits) {
    if (dep.paymentMethod === 'balance') {
      const coinField = getCurrencyBalanceField(dep.currency);
      coins[coinField] = roundCents(coins[coinField] - Number(dep.amount || 0));
    }
  }

  // 6. Subtract pending & approved withdrawals
  const activeWithdrawals = user.withdrawals.filter((w) => w.status !== 'REJECTED');
  const approvedWithdrawals = user.withdrawals.filter((w) => w.status === 'APPROVED');
  const expectedTotalWithdrawals = roundCents(
    approvedWithdrawals.reduce((sum, w) => sum + Number(w.amount || 0), 0)
  );

  for (const w of activeWithdrawals) {
    const coinField = getCurrencyBalanceField(w.currency);
    coins[coinField] = roundCents(coins[coinField] - Number(w.amount || 0));
  }

  // 7. Reconcile any cross-wallet negative coin balance against positive coins
  const rawNetTotal = sumCoins(coins);
  const negativeFields = CRYPTO_BALANCE_FIELDS.filter((f) => coins[f] < -THRESHOLD);
  if (negativeFields.length > 0) {
    flags.push(
      `Cross-wallet spillover or over-spend detected (${negativeFields
        .map((f) => `${f}: $${coins[f].toFixed(2)}`)
        .join(', ')})`
    );
    if (rawNetTotal >= 0) {
      let deficit = 0;
      for (const f of CRYPTO_BALANCE_FIELDS) {
        if (coins[f] < 0) {
          deficit = roundCents(deficit + Math.abs(coins[f]));
          coins[f] = 0;
        }
      }
      for (const f of ['usdtTrc20Balance', 'usdtBep20Balance', 'btcBalance', 'ltcBalance']) {
        if (deficit <= 0) break;
        if (coins[f] > 0) {
          const take = Math.min(coins[f], deficit);
          coins[f] = roundCents(coins[f] - take);
          deficit = roundCents(deficit - take);
        }
      }
    } else {
      flags.push(`Net ledger deficit of $${Math.abs(rawNetTotal).toFixed(2)} (spent/withdrew more than verified ledger credits)`);
      for (const f of CRYPTO_BALANCE_FIELDS) {
        if (coins[f] < 0) coins[f] = 0;
      }
    }
  }

  const expectedBalance = sumCoins(coins);
  const expectedTotalEarnings = roundCents(totalDepositProfits + commissionSum + bonusSum);

  // Detect probable OxaPay double-credit history vs unexplained balance excess
  const oxapayApproved = validDeposits.filter((d) => d.paymentMethod === 'crypto_automatic');
  if (Number(user.balance || 0) > expectedBalance + THRESHOLD) {
    if (oxapayApproved.length > 0) {
      notes.push(`Has ${oxapayApproved.length} crypto_automatic (OxaPay) deposit(s) that may have double-credited balance`);
    } else {
      flags.push(
        `Current balance ($${roundCents(user.balance).toFixed(2)}) exceeds reconstructed ledger ($${expectedBalance.toFixed(2)}) without OxaPay double-credit history`
      );
    }
  }

  return {
    expectedBalance,
    expectedStaked,
    expectedTotalDeposits,
    expectedTotalWithdrawals,
    expectedTotalEarnings,
    expectedCoins: coins,
    rawNetTotal,
    flags,
    notes,
  };
}

async function main() {
  if (APPLY && !BACKUP_CONFIRMED) {
    throw new Error('Apply mode requires BALANCE_BACKUP_CONFIRMED=YES after verifying a valid database backup.');
  }

  const [users, plans] = await Promise.all([
    prisma.user.findMany({
      where: { role: 'USER' },
      include: {
        deposits: { orderBy: { createdAt: 'asc' } },
        withdrawals: { orderBy: { createdAt: 'asc' } },
        transactions: { orderBy: { createdAt: 'asc' } },
      },
      orderBy: { createdAt: 'asc' },
    }),
    prisma.investmentPlan.findMany(),
  ]);

  const planMap = new Map();
  plans.forEach((p) => {
    planMap.set(p.id, p);
    if (p.name) planMap.set(p.name.toLowerCase().trim(), p);
  });

  const report = [];
  let mismatchCount = 0;
  let safeAutoFixCount = 0;
  let flaggedCount = 0;
  let appliedCount = 0;

  for (const user of users) {
    const matchesFilter =
      !FILTER_USER ||
      String(user.username || '').toLowerCase() === FILTER_USER ||
      String(user.email || '').toLowerCase().includes(FILTER_USER) ||
      String(user.id || '').toLowerCase() === FILTER_USER;

    const ledger = reconstructUserLedger(user, planMap);
    const currentCoins = {
      btcBalance: roundCents(user.btcBalance),
      usdtTrc20Balance: roundCents(user.usdtTrc20Balance),
      usdtBep20Balance: roundCents(user.usdtBep20Balance),
      ltcBalance: roundCents(user.ltcBalance),
    };

    const hasDiff =
      differs(user.balance, ledger.expectedBalance) ||
      differs(user.profitBalance, ledger.expectedBalance) ||
      differs(user.depositBalance, 0) ||
      differs(user.stakedBalance, ledger.expectedStaked) ||
      CRYPTO_BALANCE_FIELDS.some((f) => differs(currentCoins[f], ledger.expectedCoins[f]));

    if (!hasDiff && !FILTER_USER) continue;
    if (!matchesFilter) continue;

    if (hasDiff) mismatchCount += 1;
    if (ledger.flags.length > 0) flaggedCount += 1;
    else if (hasDiff) safeAutoFixCount += 1;

    const entry = {
      user: {
        id: user.id,
        username: user.username,
        email: user.email,
      },
      current: {
        balance: roundCents(user.balance),
        depositBalance: roundCents(user.depositBalance),
        profitBalance: roundCents(user.profitBalance),
        stakedBalance: roundCents(user.stakedBalance),
        totalDeposits: roundCents(user.totalDeposits),
        ...currentCoins,
      },
      expected: {
        balance: ledger.expectedBalance,
        depositBalance: 0,
        profitBalance: ledger.expectedBalance,
        stakedBalance: ledger.expectedStaked,
        totalDeposits: ledger.expectedTotalDeposits,
        ...ledger.expectedCoins,
      },
      counts: {
        deposits: user.deposits.length,
        activeDeposits: user.deposits.filter((d) => ['APPROVED', 'ACTIVE'].includes(d.status)).length,
        completedDeposits: user.deposits.filter((d) => d.status === 'COMPLETED').length,
        withdrawals: user.withdrawals.length,
        transactions: user.transactions.length,
      },
      flags: ledger.flags,
      notes: ledger.notes,
      status: hasDiff ? (ledger.flags.length > 0 ? 'NEEDS_REVIEW' : 'SAFE_TO_APPLY') : 'IN_SYNC',
    };

    const isApprovedReviewed = APPROVE_REVIEWED.has(String(user.username || '').toLowerCase());
    if (APPLY && hasDiff && (ledger.flags.length === 0 || isApprovedReviewed)) {
      const updated = await prisma.user.updateMany({
        where: {
          id: user.id,
          updatedAt: user.updatedAt,
        },
        data: {
          balance: ledger.expectedBalance,
          depositBalance: 0,
          profitBalance: ledger.expectedBalance,
          stakedBalance: ledger.expectedStaked,
          ...ledger.expectedCoins,
        },
      });
      entry.status =
        updated.count === 1
          ? isApprovedReviewed && ledger.flags.length > 0
            ? 'APPLIED_REVIEWED'
            : 'APPLIED'
          : 'SKIPPED_CONCURRENT_CHANGE';
      if (updated.count === 1) appliedCount += 1;
    }

    report.push(entry);
  }

  console.log(
    JSON.stringify(
      {
        mode: APPLY ? 'APPLY' : 'DRY_RUN',
        usersChecked: users.length,
        mismatchesFound: mismatchCount,
        safeAutoFixCount,
        flaggedForReviewCount: flaggedCount,
        appliedCount,
        accounts: report,
      },
      null,
      2
    )
  );
}

main()
  .catch((err) => {
    console.error('Ledger audit failed:', err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
