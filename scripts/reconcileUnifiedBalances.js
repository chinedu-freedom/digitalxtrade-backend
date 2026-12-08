import 'dotenv/config';
import prisma from '../src/lib/prisma.js';
import { CRYPTO_BALANCE_FIELDS, getUnifiedBalanceBreakdown, roundCents } from '../src/lib/balances.js';

const APPLY = process.argv.includes('--apply');
const BACKUP_CONFIRMED = process.env.BALANCE_BACKUP_CONFIRMED === 'YES';

async function main() {
  if (APPLY && !BACKUP_CONFIRMED) {
    throw new Error('Apply mode requires BALANCE_BACKUP_CONFIRMED=YES after verifying a database backup.');
  }

  const users = await prisma.user.findMany({
    where: { role: 'USER' },
    orderBy: { createdAt: 'asc' },
  });

  let updatedCount = 0;

  for (const user of users) {
    const unified = getUnifiedBalanceBreakdown(user);
    const needsUpdate =
      unified.isDrifted ||
      Math.abs(roundCents(user.depositBalance) - 0) > 0.01 ||
      Math.abs(roundCents(user.profitBalance) - unified.totalBalance) > 0.01 ||
      Math.abs(roundCents(user.balance) - unified.totalBalance) > 0.01 ||
      CRYPTO_BALANCE_FIELDS.some(
        (f) => Math.abs(roundCents(user[f]) - unified[f]) > 0.01
      );

    if (!needsUpdate) continue;

    const record = {
      email: user.email,
      username: user.username,
      before: {
        balance: roundCents(user.balance),
        depositBalance: roundCents(user.depositBalance),
        profitBalance: roundCents(user.profitBalance),
        btcBalance: roundCents(user.btcBalance),
        usdtTrc20Balance: roundCents(user.usdtTrc20Balance),
        usdtBep20Balance: roundCents(user.usdtBep20Balance),
        ltcBalance: roundCents(user.ltcBalance),
      },
      after: {
        balance: unified.totalBalance,
        depositBalance: 0,
        profitBalance: unified.totalBalance,
        btcBalance: unified.btcBalance,
        usdtTrc20Balance: unified.usdtTrc20Balance,
        usdtBep20Balance: unified.usdtBep20Balance,
        ltcBalance: unified.ltcBalance,
      },
    };

    if (APPLY) {
      const res = await prisma.user.updateMany({
        where: {
          id: user.id,
          balance: user.balance,
          depositBalance: user.depositBalance,
          profitBalance: user.profitBalance,
          btcBalance: user.btcBalance,
          usdtTrc20Balance: user.usdtTrc20Balance,
          usdtBep20Balance: user.usdtBep20Balance,
          ltcBalance: user.ltcBalance,
        },
        data: record.after,
      });
      record.status = res.count === 1 ? 'UPDATED' : 'SKIPPED_CONCURRENT_CHANGE';
      if (res.count === 1) updatedCount += 1;
    } else {
      record.status = 'WOULD_UPDATE';
      updatedCount += 1;
    }

    console.log(JSON.stringify(record));
  }

  console.log(
    JSON.stringify({
      mode: APPLY ? 'APPLY' : 'DRY_RUN',
      usersChecked: users.length,
      accountsAffected: updatedCount,
    })
  );
}

main()
  .catch((err) => {
    console.error('Unified balance reconciliation failed:', err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
