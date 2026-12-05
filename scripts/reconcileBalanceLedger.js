import 'dotenv/config';
import prisma from '../src/lib/prisma.js';

const THRESHOLD = 0.02;
const round2 = (value) => Math.round((Number(value || 0) + Number.EPSILON) * 100) / 100;
const differs = (left, right) => Math.abs(round2(left) - round2(right)) > THRESHOLD;

const addToGroup = (groups, key, amount) => {
  const group = groups.get(key) || { count: 0, amount: 0 };
  group.count += 1;
  group.amount = round2(group.amount + Number(amount || 0));
  groups.set(key, group);
};

const sanitizeDescription = (description) =>
  String(description || '')
    .replace(/\b0x[a-f0-9]{40}\b/gi, '[wallet address]')
    .replace(/\bT[1-9A-HJ-NP-Za-km-z]{33}\b/g, '[wallet address]')
    .replace(/\b[13][a-km-zA-HJ-NP-Z1-9]{25,34}\b/g, '[wallet address]');

async function main() {
  const users = await prisma.user.findMany({
    where: { role: 'USER' },
    include: {
      deposits: { orderBy: { createdAt: 'asc' } },
      withdrawals: { orderBy: { createdAt: 'asc' } },
      transactions: { orderBy: { createdAt: 'asc' } },
    },
    orderBy: { createdAt: 'asc' },
  });

  const accounts = [];

  for (const user of users) {
    const activeDeposits = user.deposits.filter((deposit) =>
      ['APPROVED', 'ACTIVE'].includes(deposit.status)
    );
    const activeDepositTotal = round2(
      activeDeposits.reduce((total, deposit) => total + Number(deposit.amount || 0), 0)
    );
    const subWallets = {
      btcBalance: round2(user.btcBalance),
      usdtTrc20Balance: round2(user.usdtTrc20Balance),
      usdtBep20Balance: round2(user.usdtBep20Balance),
      ltcBalance: round2(user.ltcBalance),
    };
    const subWalletTotal = round2(Object.values(subWallets).reduce((total, amount) => total + amount, 0));
    const flags = [];

    if (differs(user.balance, Number(user.depositBalance || 0) + Number(user.profitBalance || 0))) {
      flags.push('balance differs from depositBalance + profitBalance');
    }
    if (differs(subWalletTotal, user.balance)) {
      flags.push('crypto sub-wallet total differs from balance');
    }
    if (differs(user.stakedBalance, activeDepositTotal)) {
      flags.push('stakedBalance differs from active deposits');
    }

    const depositGroups = new Map();
    for (const deposit of user.deposits) {
      addToGroup(
        depositGroups,
        `${deposit.status}|${deposit.paymentMethod}|${deposit.currency}`,
        deposit.amount
      );
    }

    const withdrawalGroups = new Map();
    for (const withdrawal of user.withdrawals) {
      addToGroup(withdrawalGroups, `${withdrawal.status}|${withdrawal.currency}`, withdrawal.amount);
    }

    const transactionGroups = new Map();
    for (const transaction of user.transactions) {
      addToGroup(transactionGroups, `${transaction.status}|${transaction.type}`, transaction.amount);
    }

    const balanceFundedDeposits = user.deposits.filter(
      (deposit) => deposit.paymentMethod === 'balance' && ['APPROVED', 'ACTIVE', 'COMPLETED'].includes(deposit.status)
    );
    const adminAdjustments = user.transactions.filter(
      (transaction) => ['ADMIN_CREDIT', 'ADMIN_DEBIT'].includes(transaction.type)
    );
    const currencyValues = new Set([
      ...user.deposits.map((deposit) => deposit.currency).filter(Boolean),
      ...user.withdrawals.map((withdrawal) => withdrawal.currency).filter(Boolean),
    ]);
    const ambiguityFlags = [];

    if (balanceFundedDeposits.length > 0) {
      ambiguityFlags.push('balance-funded investments may have drawn from multiple crypto sub-wallets');
    }
    if (adminAdjustments.length > 0) {
      ambiguityFlags.push('admin balance adjustments may not identify the affected balance category');
    }
    if (currencyValues.size > 1) {
      ambiguityFlags.push('account has activity across multiple currencies/networks');
    }
    if (user.transactions.some((transaction) => transaction.type === 'BONUS' || transaction.type === 'COMMISSION')) {
      ambiguityFlags.push('bonus/commission records do not consistently identify a crypto sub-wallet');
    }

    if (flags.length === 0 && ambiguityFlags.length === 0) continue;

    const grouped = (map) =>
      Array.from(map.entries()).map(([key, value]) => ({
        key,
        count: value.count,
        amount: round2(value.amount),
      }));

    accounts.push({
      user: {
        id: user.id,
        email: user.email,
        username: user.username,
        createdAt: user.createdAt,
      },
      currentBalances: {
        balance: round2(user.balance),
        depositBalance: round2(user.depositBalance),
        profitBalance: round2(user.profitBalance),
        stakedBalance: round2(user.stakedBalance),
        activeDepositTotal,
        subWallets,
        subWalletTotal,
      },
      discrepancyFlags: flags,
      attributionFlags: ambiguityFlags,
      sourceTotals: {
        deposits: grouped(depositGroups),
        withdrawals: grouped(withdrawalGroups),
        transactions: grouped(transactionGroups),
      },
      deposits: user.deposits.map((deposit) => ({
        id: deposit.id,
        createdAt: deposit.createdAt,
        amount: round2(deposit.amount),
        currency: deposit.currency,
        paymentMethod: deposit.paymentMethod,
        status: deposit.status,
        planName: deposit.planName,
        totalProfitEarned: round2(deposit.totalProfitEarned),
        payoutsCount: deposit.payoutsCount,
        walletAddressCategory: deposit.walletAddress === 'Profit Balance' ? 'Profit Balance' : null,
      })),
      withdrawals: user.withdrawals.map((withdrawal) => ({
        id: withdrawal.id,
        createdAt: withdrawal.createdAt,
        amount: round2(withdrawal.amount),
        charge: round2(withdrawal.charge),
        netAmount: round2(withdrawal.netAmount),
        currency: withdrawal.currency,
        status: withdrawal.status,
      })),
      transactions: user.transactions.map((transaction) => ({
        id: transaction.id,
        createdAt: transaction.createdAt,
        type: transaction.type,
        amount: round2(transaction.amount),
        status: transaction.status,
        description: sanitizeDescription(transaction.description),
      })),
    });
  }

  console.log(
    JSON.stringify(
      {
        generatedAt: new Date().toISOString(),
        readOnly: true,
        usersChecked: users.length,
        accountsIncluded: accounts.length,
        notice:
          'Evidence report only. It does not calculate replacement balances or write to the database. Review events and attribution flags before any correction.',
        accounts,
      },
      null,
      2
    )
  );
}

main()
  .catch((error) => {
    console.error('Balance ledger report failed:', error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
