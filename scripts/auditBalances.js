import 'dotenv/config';
import prisma from '../src/lib/prisma.js';

const APPLY = process.argv.includes('--apply');
const round2 = (n) => Math.round((Number(n || 0) + Number.EPSILON) * 100) / 100;
const differs = (a, b) => Math.abs(round2(a) - round2(b)) > 0.02;

async function main() {
  console.log(`\n=== DigitalXTrade Balance Audit (${APPLY ? 'APPLY MODE' : 'DRY-RUN MODE'}) ===\n`);

  const [users, plans] = await Promise.all([
    prisma.user.findMany({
      where: { role: 'USER' },
      include: {
        deposits: true,
        withdrawals: true,
        transactions: true,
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

  let mismatchCount = 0;
  let updatedCount = 0;

  for (const u of users) {
    const activeDeposits = u.deposits.filter((d) => d.status === 'APPROVED' || d.status === 'ACTIVE');
    const completedDeposits = u.deposits.filter((d) => d.status === 'COMPLETED');
    const validDeposits = u.deposits.filter((d) => ['APPROVED', 'ACTIVE', 'COMPLETED'].includes(d.status));

    const expectedStaked = round2(activeDeposits.reduce((s, d) => s + Number(d.amount || 0), 0));

    // Earned profit from deposits + referral commissions + bonuses
    const depositProfits = validDeposits.reduce((s, d) => s + Number(d.totalProfitEarned || 0), 0);
    const commissionTx = u.transactions
      .filter((t) => t.type === 'COMMISSION' && t.status !== 'REJECTED')
      .reduce((s, t) => s + Number(t.amount || 0), 0);
    const bonusTx = u.transactions
      .filter((t) => (t.type === 'BONUS' || t.type === 'GIFT_CODE') && t.status !== 'REJECTED')
      .reduce((s, t) => s + Number(t.amount || 0), 0);

    // Capital returned from completed plans + early cancel refunds
    let capitalReturned = 0;
    for (const d of completedDeposits) {
      const plan = (d.planId && planMap.get(d.planId)) || (d.planName && planMap.get(d.planName.toLowerCase().trim()));
      const hasCapitalReturn = plan ? plan.capitalReturn !== false : true;
      if (hasCapitalReturn && d.walletAddress !== 'Profit Balance') {
        capitalReturned += Number(d.amount || 0);
      }
    }

    const cancelRefunds = u.transactions
      .filter((t) => t.type === 'STAKE_CANCEL' && t.status !== 'REJECTED')
      .reduce((s, t) => s + Number(t.amount || 0), 0);

    const adminCredits = u.transactions
      .filter((t) => t.type === 'ADMIN_CREDIT' && t.status !== 'REJECTED')
      .reduce((s, t) => s + Number(t.amount || 0), 0);
    const adminDebits = u.transactions
      .filter((t) => t.type === 'ADMIN_DEBIT' && t.status !== 'REJECTED')
      .reduce((s, t) => s + Number(t.amount || 0), 0);

    const reinvestedFromBalance = validDeposits
      .filter((d) => d.paymentMethod === 'balance')
      .reduce((s, d) => s + Number(d.amount || 0), 0);

    const withdrawnTotal = u.withdrawals
      .filter((w) => w.status !== 'REJECTED')
      .reduce((s, w) => s + Number(w.amount || 0), 0);

    const depositPool = capitalReturned + cancelRefunds + adminCredits - adminDebits;
    const fromDeposit = Math.min(Math.max(0, depositPool), reinvestedFromBalance);
    const fromProfit = Math.max(0, reinvestedFromBalance - fromDeposit);

    const rawProfitBalance = round2(depositProfits + commissionTx + bonusTx - withdrawnTotal - fromProfit);
    const overSpentDeficit = rawProfitBalance < 0 ? round2(Math.abs(rawProfitBalance)) : 0;

    const expectedDepositBalance = Math.max(0, round2(depositPool - fromDeposit));
    const expectedProfitBalance = Math.max(0, rawProfitBalance);
    const expectedBalance = round2(expectedDepositBalance + expectedProfitBalance);

    const curSub = {
      btcBalance: Math.max(0, Number(u.btcBalance || 0)),
      usdtTrc20Balance: Math.max(0, Number(u.usdtTrc20Balance || 0)),
      usdtBep20Balance: Math.max(0, Number(u.usdtBep20Balance || 0)),
      ltcBalance: Math.max(0, Number(u.ltcBalance || 0)),
    };
    const curSubTotal = round2(curSub.btcBalance + curSub.usdtTrc20Balance + curSub.usdtBep20Balance + curSub.ltcBalance);

    const expectedSub = { ...curSub };
    if (differs(curSubTotal, expectedBalance)) {
      if (expectedBalance <= 0) {
        expectedSub.btcBalance = 0;
        expectedSub.usdtTrc20Balance = 0;
        expectedSub.usdtBep20Balance = 0;
        expectedSub.ltcBalance = 0;
      } else if (curSubTotal > 0) {
        const ratio = expectedBalance / curSubTotal;
        expectedSub.btcBalance = round2(curSub.btcBalance * ratio);
        expectedSub.usdtBep20Balance = round2(curSub.usdtBep20Balance * ratio);
        expectedSub.ltcBalance = round2(curSub.ltcBalance * ratio);
        expectedSub.usdtTrc20Balance = Math.max(
          0,
          round2(expectedBalance - expectedSub.btcBalance - expectedSub.usdtBep20Balance - expectedSub.ltcBalance)
        );
      } else {
        expectedSub.usdtTrc20Balance = expectedBalance;
      }
    }

    const hasMismatch =
      overSpentDeficit > 0.02 ||
      differs(u.stakedBalance, expectedStaked) ||
      differs(u.depositBalance, expectedDepositBalance) ||
      differs(u.profitBalance, expectedProfitBalance) ||
      differs(u.balance, expectedBalance) ||
      differs(curSubTotal, expectedBalance);

    if (hasMismatch) {
      mismatchCount += 1;
      console.log(`User: ${u.email} (${u.username || u.id})`);
      console.log(`  stakedBalance   : ${round2(u.stakedBalance)} -> ${expectedStaked}`);
      console.log(`  depositBalance  : ${round2(u.depositBalance)} -> ${expectedDepositBalance}`);
      console.log(`  profitBalance   : ${round2(u.profitBalance)} -> ${expectedProfitBalance}`);
      console.log(`  balance         : ${round2(u.balance)} -> ${expectedBalance}`);
      console.log(`  cryptoSubWallets: ${curSubTotal} -> ${expectedBalance} (TRC20: ${round2(curSub.usdtTrc20Balance)} -> ${expectedSub.usdtTrc20Balance}, BEP20: ${round2(curSub.usdtBep20Balance)} -> ${expectedSub.usdtBep20Balance}, BTC: ${round2(curSub.btcBalance)} -> ${expectedSub.btcBalance}, LTC: ${round2(curSub.ltcBalance)} -> ${expectedSub.ltcBalance})`);

      if (overSpentDeficit > 0.02) {
        console.log(`  [!] OVER-SPENT DEFICIT: $${overSpentDeficit.toFixed(2)} (reinvested/withdrew more than true funds)`);
        const balDeposits = validDeposits
          .filter((d) => d.paymentMethod === 'balance')
          .sort((a, b) => new Date(a.createdAt) - new Date(b.createdAt));
        for (const bd of balDeposits) {
          console.log(`      - Balance Deposit ${bd.id}: $${Number(bd.amount).toFixed(2)} | ${bd.status} | Profit: $${Number(bd.totalProfitEarned || 0).toFixed(2)} | ${new Date(bd.createdAt).toISOString()}`);
        }
      }

      if (APPLY) {
        await prisma.user.update({
          where: { id: u.id },
          data: {
            stakedBalance: expectedStaked,
            depositBalance: expectedDepositBalance,
            profitBalance: expectedProfitBalance,
            balance: expectedBalance,
            ...expectedSub,
          },
        });
        updatedCount += 1;
        console.log('  [UPDATED]');
      }
      console.log('');
    }
  }

  console.log(`Checked ${users.length} users. Mismatches found: ${mismatchCount}.`);
  if (APPLY) {
    console.log(`Updated ${updatedCount} users.`);
  } else if (mismatchCount > 0) {
    console.log('Run with --apply to write these corrected balances to PostgreSQL.');
  }
}

main()
  .catch((err) => {
    console.error('Audit error:', err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
