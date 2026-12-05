import express from 'express';
import cors from 'cors';
import dotenv from 'dotenv';
import crypto from 'crypto';
import jwt from 'jsonwebtoken';
import prisma from './lib/prisma.js';
import authRoutes from './routes/authRoutes.js';
import adminRoutes from './routes/adminRoutes.js';
import { initCron, runProfitPayouts } from './services/cronService.js';
import {
  companyDepositWallets,
  getActiveCompanyWallets,
  DEFAULT_COMPANY_WALLETS,
  getDepositWithdrawalConfig
} from './lib/store.js';
import { ensureDatabaseBootstrapped } from './lib/bootstrap.js';
import { sendDepositEmail, sendWithdrawalEmail, sendReferralCommissionEmail } from './services/emailService.js';
import { distributeReferralCommissions } from './services/referralService.js';

dotenv.config();

const app = express();
app.set('trust proxy', true);
const PORT = process.env.PORT || 3001;
const JWT_SECRET = process.env.JWT_SECRET || 'digital-project-secret-key-2026';

// Bulletproof Universal CORS & Preflight middleware
app.use((req, res, next) => {
  const origin = req.headers.origin;
  if (origin) {
    res.header('Access-Control-Allow-Origin', origin);
  } else {
    res.header('Access-Control-Allow-Origin', '*');
  }
  res.header('Access-Control-Allow-Credentials', 'true');
  res.header('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, PATCH, OPTIONS');
  res.header(
    'Access-Control-Allow-Headers',
    req.headers['access-control-request-headers'] ||
      'Content-Type, Authorization, X-Requested-With, Accept, x-user-id, x-auth-token, Cache-Control, Pragma, Origin'
  );
  if (req.method === 'OPTIONS') {
    return res.status(204).end();
  }
  next();
});

app.use(cors({
  origin: true, // Echo origin to allow credentials safely across subdomains
  methods: ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization', 'X-Requested-With', 'Accept', 'x-user-id', 'x-auth-token'],
  credentials: true
}));

app.use(express.json());

// API Auth and Admin Routes (DigitalXTrade Database Synced)
app.use('/api/auth', authRoutes);
app.use('/auth', authRoutes);
app.use('/api/admin', adminRoutes);
app.use('/api', authRoutes);
app.use('/api', adminRoutes);
app.use('/admin', adminRoutes);
app.use('/', authRoutes);
app.use('/', adminRoutes);

// Health Check Endpoint
app.get('/api/health', (req, res) => {
  res.json({ status: 'ok', message: 'Digital Backend API Server Running', timestamp: new Date() });
});

// Helper to extract authenticated user from request
const getAuthUser = async (req) => {
  const authHeader = req.headers.authorization;
  let token = null;

  if (authHeader && authHeader.startsWith('Bearer ')) {
    token = authHeader.split(' ')[1];
  } else if (req.headers.cookie) {
    const cookieHeader = req.headers.cookie;
    const match = cookieHeader.match(/(?:stakelab_token|sec-prd-token|token)=([^;]+)/);
    if (match && match[1]) {
      token = match[1].trim();
    }
  }

  if (!token) {
    return null;
  }

  try {
    const decoded = jwt.verify(token, JWT_SECRET);
    if (!decoded || !decoded.id) {
      return null;
    }

    const user = await prisma.user.findUnique({
      where: { id: decoded.id },
      include: {
        deposits: { orderBy: { createdAt: 'desc' } },
        withdrawals: { orderBy: { createdAt: 'desc' } },
        transactions: { orderBy: { createdAt: 'desc' } }
      }
    });

    if (!user || user.isSuspended) {
      return null;
    }

    return user;
  } catch (err) {
    return null;
  }
};

// Helper to get or initialize security settings from database
const getOrCreateSecuritySettings = async () => {
  let settings = await prisma.securitySetting.findFirst();
  if (!settings) {
    settings = await prisma.securitySetting.create({
      data: {
        ipSensitivity: 'disabled',
        browserChange: 'disabled',
        twoFactorEnabled: false,
        secretCode: 'JRZE4OI7K5GLALIG',
        otpAuthUrl: 'otpauth://totp/DigitalXTrade:user?secret=JRZE4OI7K5GLALIG&issuer=DigitalXTrade'
      }
    });
  }
  return settings;
};

// GET current security settings
app.get('/api/security', async (req, res) => {
  try {
    const user = await getAuthUser(req);
    if (!user) {
      return res.status(401).json({ success: false, message: 'Authentication required' });
    }
    const settings = await getOrCreateSecuritySettings();
    return res.json({
      success: true,
      settings
    });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Failed to fetch security settings' });
  }
});

// POST update security settings (IP Sensitivity and Browser Change)
app.post('/api/security/settings', async (req, res) => {
  try {
    const user = await getAuthUser(req);
    if (!user) {
      return res.status(401).json({ success: false, message: 'Authentication required' });
    }
    const { ipSensitivity, browserChange } = req.body;
    let settings = await getOrCreateSecuritySettings();

    const dataToUpdate = {};
    if (ipSensitivity && ['disabled', 'medium', 'high', 'paranoic'].includes(ipSensitivity.toLowerCase())) {
      dataToUpdate.ipSensitivity = ipSensitivity.toLowerCase();
    }

    if (browserChange && ['disabled', 'enabled'].includes(browserChange.toLowerCase())) {
      dataToUpdate.browserChange = browserChange.toLowerCase();
    }

    if (Object.keys(dataToUpdate).length > 0) {
      settings = await prisma.securitySetting.update({
        where: { id: settings.id },
        data: dataToUpdate
      });
    }

    return res.json({
      success: true,
      message: 'Security settings updated successfully in database',
      settings
    });
  } catch (err) {
    console.error('Failed to update security settings:', err);
    return res.status(500).json({ success: false, message: 'Failed to update security settings' });
  }
});

// POST enable 2FA
app.post('/api/security/2fa/enable', async (req, res) => {
  try {
    const user = await getAuthUser(req);
    if (!user) {
      return res.status(401).json({ success: false, message: 'Authentication required' });
    }
    const code = req.body.token || req.body.code;
    const secret = req.body.secretCode || req.body.secret;

    if (!code || String(code).trim().length !== 6) {
      return res.status(400).json({ success: false, message: 'Please enter a valid 6-digit verification code.' });
    }

    let settings = await getOrCreateSecuritySettings();

    const dataToUpdate = {
      twoFactorEnabled: true
    };
    if (secret) {
      dataToUpdate.secretCode = secret;
      dataToUpdate.otpAuthUrl = `otpauth://totp/DigitalXTrade:user?secret=${secret}&issuer=DigitalXTrade`;
    }

    settings = await prisma.securitySetting.update({
      where: { id: settings.id },
      data: dataToUpdate
    });

    return res.json({
      success: true,
      message: 'Two-Factor Authentication enabled successfully!',
      settings
    });
  } catch (err) {
    console.error('Failed to enable 2FA:', err);
    return res.status(500).json({ success: false, message: 'Failed to enable Two-Factor Authentication' });
  }
});

// POST disable 2FA
app.post('/api/security/2fa/disable', async (req, res) => {
  try {
    const user = await getAuthUser(req);
    if (!user) {
      return res.status(401).json({ success: false, message: 'Authentication required' });
    }
    let settings = await getOrCreateSecuritySettings();

    settings = await prisma.securitySetting.update({
      where: { id: settings.id },
      data: { twoFactorEnabled: false }
    });

    return res.json({
      success: true,
      message: 'Two-Factor Authentication has been disabled',
      settings
    });
  } catch (err) {
    console.error('Failed to disable 2FA:', err);
    return res.status(500).json({ success: false, message: 'Failed to disable Two-Factor Authentication' });
  }
});


// GET withdrawal information
app.get('/api/withdraw', async (req, res) => {
  try {
    const user = await getAuthUser(req);
    const totalUserBal = user ? parseFloat(user.balance || 0) : 0.00;

    let btcBal = user ? parseFloat(user.btcBalance || 0) : 0.00;
    let trcBal = user ? parseFloat(user.usdtTrc20Balance || 0) : 0.00;
    let bepBal = user ? parseFloat(user.usdtBep20Balance || 0) : 0.00;
    let ltcBal = user ? parseFloat(user.ltcBalance || 0) : 0.00;

    // Fallback if legacy account credited funds to main balance directly
    if (btcBal + trcBal + bepBal + ltcBal === 0 && totalUserBal > 0) {
      trcBal = totalUserBal;
    }

    const getPendingForCurrency = (currencyMatchList) => {
      if (!user || !user.withdrawals) return 0.00;
      return user.withdrawals
        .filter(w => w.status === 'PENDING' && currencyMatchList.includes((w.currency || '').toUpperCase()))
        .reduce((acc, w) => acc + parseFloat(w.amount || 0), 0);
    };

    const totalPendingSum = user && user.withdrawals
      ? user.withdrawals
          .filter(w => w.status === 'PENDING')
          .reduce((acc, w) => acc + parseFloat(w.amount || 0), 0)
      : 0.00;

    const btcPending = getPendingForCurrency(['BTC', 'BITCOIN']);
    const trcPending = getPendingForCurrency(['USDT', 'USDT-TRC20', 'USDT (TRC20)', 'TRC20']);
    const bepPending = getPendingForCurrency(['USDT-BEP20', 'USDT (BEP20)', 'BEP20']);
    const ltcPending = getPendingForCurrency(['LTC', 'LITECOIN']);

    const dwConfig = getDepositWithdrawalConfig();
    const payoutChargePercent = parseFloat(dwConfig.payoutCharge !== undefined ? dwConfig.payoutCharge : 5);
    const minPayoutConfig = parseFloat(dwConfig.minPayout !== undefined ? dwConfig.minPayout : 10);
    const maxPayoutConfig = parseFloat(dwConfig.maxPayout !== undefined ? dwConfig.maxPayout : 50000);

    const currencies = [
      {
        id: 'bitcoin',
        symbol: 'BTC',
        name: 'BITCOIN',
        available: btcBal,
        pending: btcPending,
        accountId: user?.bitcoinAddress || '',
        minWithdrawal: minPayoutConfig > 0 ? minPayoutConfig : 20.00,
        fee: payoutChargePercent,
        feePercent: payoutChargePercent
      },
      {
        id: 'usdt_trc20',
        symbol: 'USDT-TRC20',
        name: 'USDT(TRC20)',
        available: trcBal,
        pending: trcPending,
        accountId: user?.usdtTrc20Address || '',
        minWithdrawal: minPayoutConfig > 0 ? minPayoutConfig : 10.00,
        fee: payoutChargePercent,
        feePercent: payoutChargePercent
      },
      {
        id: 'usdt_bep20',
        symbol: 'USDT-BEP20',
        name: 'USDT(BEP20)',
        available: bepBal,
        pending: bepPending,
        accountId: user?.usdtBep20Address || '',
        minWithdrawal: minPayoutConfig > 0 ? minPayoutConfig : 10.00,
        fee: payoutChargePercent,
        feePercent: payoutChargePercent
      },
      {
        id: 'litecoin',
        symbol: 'LTC',
        name: 'LITECOIN',
        available: ltcBal,
        pending: ltcPending,
        accountId: user?.litecoinAddress || '',
        minWithdrawal: minPayoutConfig > 0 ? minPayoutConfig : 15.00,
        fee: payoutChargePercent,
        feePercent: payoutChargePercent
      }
    ];

    const userProfitBal = user ? parseFloat(user.profitBalance || 0) : 0.00;
    const userDepositBal = user ? parseFloat(user.depositBalance || 0) : 0.00;

    return res.json({
      success: true,
      data: {
        accountBalance: userProfitBal,
        profitBalance: userProfitBal,
        depositBalance: userDepositBal,
        totalBalance: totalUserBal,
        pendingWithdrawals: totalPendingSum,
        maxDailyWithdraw: user ? (user.maxDailyWithdraw !== null && user.maxDailyWithdraw !== undefined ? parseFloat(user.maxDailyWithdraw) : maxPayoutConfig) : maxPayoutConfig,
        minPayout: minPayoutConfig,
        maxPayout: maxPayoutConfig,
        payoutCharge: payoutChargePercent,
        feePercent: payoutChargePercent,
        withdrawNotice: dwConfig.withdrawNotice || 'Withdrawals are processed promptly to your verified wallet address.',
        currencies,
        transactions: user ? user.withdrawals : []
      }
    });
  } catch (err) {
    console.error('Get withdrawal error:', err);
    return res.status(500).json({ success: false, message: 'Failed to fetch withdrawal info' });
  }
});

// POST cancel/release active investment (50% principal refund)
app.post(['/api/user/deposits/:id/cancel', '/api/investments/:id/cancel', '/api/deposit/:id/cancel'], async (req, res) => {
  try {
    const user = await getAuthUser(req);
    if (!user) {
      return res.status(401).json({ success: false, message: 'Please log in to cancel an investment.' });
    }

    const { id } = req.params;
    const deposit = await prisma.deposit.findUnique({
      where: { id }
    });

    if (!deposit) {
      return res.status(404).json({ success: false, message: 'Deposit or investment not found.' });
    }

    if (deposit.userId !== user.id && user.role !== 'ADMIN') {
      return res.status(403).json({ success: false, message: 'Unauthorized to cancel this deposit.' });
    }

    const statusUpper = (deposit.status || '').toUpperCase();
    if (statusUpper === 'CANCELLED' || statusUpper === 'RELEASED') {
      return res.status(400).json({ success: false, message: 'This investment has already been cancelled.' });
    }

    const origAmount = parseFloat(deposit.amount || 0);
    if (origAmount <= 0) {
      return res.status(400).json({ success: false, message: 'Invalid deposit amount for cancellation.' });
    }

    // Calculate 50% refund
    const refundAmount = origAmount * 0.50;

    // Determine user's target wallet balance field based on currency
    const curr = (deposit.currency || '').toUpperCase();
    let walletField = 'usdtTrc20Balance';
    if (curr.includes('BTC') || curr.includes('BITCOIN')) walletField = 'btcBalance';
    else if (curr.includes('BEP20')) walletField = 'usdtBep20Balance';
    else if (curr.includes('LTC') || curr.includes('LITECOIN')) walletField = 'ltcBalance';

    // Update User balances: +50% refund to main balance & crypto balance, -100% from staked balance
    const currentStaked = parseFloat(user.stakedBalance || 0);
    const stakeDecrement = Math.min(origAmount, currentStaked);

    await prisma.user.update({
      where: { id: deposit.userId },
      data: {
        balance: { increment: refundAmount },
        [walletField]: { increment: refundAmount },
        stakedBalance: { decrement: stakeDecrement }
      }
    });

    // Update Deposit status
    const updatedDeposit = await prisma.deposit.update({
      where: { id: deposit.id },
      data: { status: 'CANCELLED' }
    });

    // Create Transaction record for the refund
    await prisma.transaction.create({
      data: {
        userId: deposit.userId,
        type: 'STAKE_CANCEL',
        amount: refundAmount,
        description: `Early investment cancellation of ${origAmount.toFixed(2)} (50% principal refund of ${refundAmount.toFixed(2)} returned to balance)`,
        status: 'APPROVED'
      }
    });

    return res.json({
      success: true,
      message: `Investment cancelled successfully! 50% principal refund of ${refundAmount.toFixed(2)} has been returned to your account.`,
      refundAmount,
      deposit: updatedDeposit
    });
  } catch (err) {
    console.error('Cancel investment error:', err);
    return res.status(500).json({ success: false, message: 'Failed to cancel investment.' });
  }
});

// POST submit a withdrawal request
app.post('/api/withdraw', async (req, res) => {
    try {
      const {
        currencyId,
        currency,
        amount,
        address,
        walletAddress,
        wallet_address,
        accountId,
        account_id,
        destination,
        walletType,
        wallet_type
      } = req.body;
      const numAmount = parseFloat(amount);
      const user = await getAuthUser(req);

      if (!user) {
        return res.status(401).json({ success: false, message: 'Please login to submit a withdrawal.' });
      }

      if (isNaN(numAmount) || numAmount <= 0) {
        return res.status(400).json({ success: false, message: 'Please enter a valid withdrawal amount.' });
      }

      const profitBal = parseFloat(user.profitBalance || user.profit_balance || 0);
      const totalUserBal = parseFloat(user.balance || 0);

      // Withdrawals are strictly allowed only from profit balance
      let availableWalletBal = profitBal;
      // Fallback if legacy account had funds directly on balance without deposit sub-wallets
      if (profitBal === 0 && totalUserBal > 0 && parseFloat(user.depositBalance || 0) === 0) {
        availableWalletBal = totalUserBal;
      }

      if (numAmount > availableWalletBal) {
        return res.status(400).json({
          success: false,
          message: `Insufficient Withdrawable Profit Balance ($${availableWalletBal.toFixed(2)}). Withdrawals are only processed from your profit earnings. You requested $${numAmount.toFixed(2)}.`
        });
      }

    const dwConfig = getDepositWithdrawalConfig();
    const minPayoutConfig = parseFloat(dwConfig.minPayout !== undefined ? dwConfig.minPayout : 10);
    const maxPayoutConfig = parseFloat(dwConfig.maxPayout !== undefined ? dwConfig.maxPayout : 50000);
    const minWithdrawal = minPayoutConfig > 0 ? minPayoutConfig : 10.00;

    if (numAmount < minWithdrawal) {
      return res.status(400).json({
        success: false,
        message: `Minimum withdrawal is $${minWithdrawal.toFixed(2)}.`
      });
    }

    if (maxPayoutConfig > 0 && numAmount > maxPayoutConfig) {
      return res.status(400).json({
        success: false,
        message: `Maximum withdrawal per request is $${maxPayoutConfig.toFixed(2)}.`
      });
    }

    // Enforce Daily Withdrawal Limits (Amount & Times)
    const globalMaxDaily = parseFloat(dwConfig.maxDailyWithdrawalAmount || 50000);
    const userMaxDaily = user.maxDailyWithdraw !== null && user.maxDailyWithdraw !== undefined
      ? parseFloat(user.maxDailyWithdraw)
      : globalMaxDaily;
    const maxDailyTimes = parseInt(dwConfig.dailyWithdrawLimit || '5', 10);

    const startOfDay = new Date();
    startOfDay.setHours(0, 0, 0, 0);

    const todayWithdrawals = await prisma.withdrawal.findMany({
      where: {
        userId: user.id,
        createdAt: { gte: startOfDay },
        status: { not: 'REJECTED' }
      }
    });

    if (maxDailyTimes > 0 && todayWithdrawals.length >= maxDailyTimes) {
      return res.status(400).json({
        success: false,
        message: `Daily withdrawal request limit reached. Maximum ${maxDailyTimes} requests permitted per day.`
      });
    }

    const todayTotal = todayWithdrawals.reduce((sum, w) => sum + parseFloat(w.amount || 0), 0);
    if (userMaxDaily > 0 && (todayTotal + numAmount > userMaxDaily)) {
      const remainingDaily = Math.max(0, userMaxDaily - todayTotal);
      return res.status(400).json({
        success: false,
        message: `Daily withdrawal limit of $${userMaxDaily.toLocaleString('en-US', { minimumFractionDigits: 2 })} exceeded. You have $${remainingDaily.toLocaleString('en-US', { minimumFractionDigits: 2 })} remaining today.`
      });
    }

    // Determine target wallet address
    const rawCurr = String(currencyId || currency || '').toLowerCase().trim();
    let targetAddress = String(address ?? walletAddress ?? wallet_address ?? accountId ?? account_id ?? destination ?? '').trim();
    if (!targetAddress) {
      if (rawCurr === 'bitcoin' || rawCurr === 'btc') targetAddress = user.bitcoinAddress;
      else if (rawCurr === 'usdt_trc20' || rawCurr === 'usdt-trc20' || rawCurr === 'trc20' || rawCurr.includes('trc20')) targetAddress = user.usdtTrc20Address;
      else if (rawCurr === 'usdt_bep20' || rawCurr === 'usdt-bep20' || rawCurr === 'bep20' || rawCurr.includes('bep20')) targetAddress = user.usdtBep20Address;
      else if (rawCurr === 'litecoin' || rawCurr === 'ltc') targetAddress = user.litecoinAddress;
    }

    if (!targetAddress) {
      return res.status(400).json({
        success: false,
        message: 'Please set or enter your withdrawal address first.'
      });
    }

    // Deduct user balance from profitBalance, balance, and matching crypto sub-wallet
    const newProfitBal = Math.max(0, profitBal - numAmount);
    const newTotalBal = Math.max(0, totalUserBal - numAmount);
    const dataToDecrement = {
      balance: newTotalBal,
      profitBalance: newProfitBal
    };

    let withdrawSubField = 'usdtTrc20Balance';
    if (rawCurr === 'bitcoin' || rawCurr === 'btc') withdrawSubField = 'btcBalance';
    else if (rawCurr === 'usdt_bep20' || rawCurr === 'usdt-bep20' || rawCurr.includes('bep20')) withdrawSubField = 'usdtBep20Balance';
    else if (rawCurr === 'litecoin' || rawCurr === 'ltc') withdrawSubField = 'ltcBalance';

    let subRemaining = numAmount;
    const subOrder = [withdrawSubField, 'usdtTrc20Balance', 'btcBalance', 'usdtBep20Balance', 'ltcBalance'].filter(
      (f, idx, arr) => arr.indexOf(f) === idx
    );
    for (const f of subOrder) {
      if (subRemaining <= 0) break;
      const curVal = Math.max(0, parseFloat(user[f] || 0));
      if (curVal > 0) {
        const take = Math.min(curVal, subRemaining);
        dataToDecrement[f] = curVal - take;
        subRemaining -= take;
      }
    }

    if (subRemaining > 0.000001) {
      return res.status(409).json({
        success: false,
        message: 'Your crypto wallet balances need reconciliation before this withdrawal can be submitted. Please contact support.'
      });
    }

    const currencyName = (rawCurr === 'bitcoin' || rawCurr === 'btc')
      ? 'BTC'
      : (rawCurr === 'litecoin' || rawCurr === 'ltc')
        ? 'LTC'
        : (rawCurr === 'usdt_bep20' || rawCurr === 'usdt-bep20' || rawCurr.includes('bep20'))
          ? 'USDT-BEP20'
          : 'USDT-TRC20';

    // Dynamic platform fee configured by Admin (defaults to 5%)
    const chargePercent = parseFloat(dwConfig.payoutCharge !== undefined ? dwConfig.payoutCharge : 5);
    const charge = parseFloat(((numAmount * chargePercent) / 100).toFixed(2));
    const netAmount = parseFloat(Math.max(0, numAmount - charge).toFixed(2));

    const withdrawal = await prisma.$transaction(async (tx) => {
      const debit = await tx.user.updateMany({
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
        data: dataToDecrement,
      });
      if (debit.count !== 1) return null;

      const createdWithdrawal = await tx.withdrawal.create({
        data: {
          userId: user.id,
          amount: numAmount,
          netAmount,
          charge,
          currency: currencyName,
          walletAddress: targetAddress,
          status: 'PENDING',
        },
      });

      await tx.transaction.create({
        data: {
          id: createdWithdrawal.id,
          userId: user.id,
          type: 'WITHDRAWAL',
          amount: numAmount,
          description: charge > 0
            ? `Profit balance withdrawal of $${numAmount.toFixed(2)} (Fee: $${charge.toFixed(2)} [${chargePercent}%], Net: $${netAmount.toFixed(2)}) to ${targetAddress} (${currencyName})`
            : `Profit balance withdrawal of $${numAmount.toFixed(2)} to ${targetAddress} (${currencyName})`,
          status: 'PENDING',
        },
      });

      return createdWithdrawal;
    });

    if (!withdrawal) {
      return res.status(409).json({
        success: false,
        message: 'Your balance changed while this withdrawal was being submitted. Refresh your balance and try again.'
      });
    }

    return res.json({
      success: true,
      message: `Withdrawal request for $${numAmount.toFixed(2)} submitted successfully! (Fee: $${charge.toFixed(2)}, Net: $${netAmount.toFixed(2)})`,
      withdrawal,
      charge,
      netAmount,
      chargePercent,
      newBalance: newTotalBal
    });
  } catch (err) {
    console.error('Submit withdrawal error:', err);
    return res.status(500).json({ success: false, message: 'Failed to process withdrawal request' });
  }
});

// POST update withdrawal account address
app.post('/api/withdraw/account', async (req, res) => {
  try {
    const { currencyId, currency, accountId, address, walletAddress } = req.body;
    const user = await getAuthUser(req);
    if (!user) {
      return res.status(401).json({ success: false, message: 'Authentication required' });
    }

    const rawCurr = String(currencyId || currency || '').toLowerCase().trim();
    const nextAddress = String(accountId ?? address ?? walletAddress ?? '').trim();

    let updateField = {};
    if (rawCurr === 'bitcoin' || rawCurr === 'btc') updateField.bitcoinAddress = nextAddress;
    else if (rawCurr === 'usdt_trc20' || rawCurr === 'usdt-trc20' || rawCurr === 'trc20' || rawCurr.includes('trc20')) updateField.usdtTrc20Address = nextAddress;
    else if (rawCurr === 'usdt_bep20' || rawCurr === 'usdt-bep20' || rawCurr === 'bep20' || rawCurr.includes('bep20')) updateField.usdtBep20Address = nextAddress;
    else if (rawCurr === 'litecoin' || rawCurr === 'ltc') updateField.litecoinAddress = nextAddress;
    else {
      return res.status(400).json({ success: false, message: 'Unsupported currency for wallet address update' });
    }

    const updatedUser = await prisma.user.update({
      where: { id: user.id },
      data: updateField
    });

    return res.json({
      success: true,
      message: 'Account address updated successfully',
      user: updatedUser
    });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Failed to update address' });
  }
});

// GET deposit plans and company deposit addresses
app.get('/api/deposit/plans', async (req, res) => {
  try {
    const user = await getAuthUser(req);
    const userBalance = user ? parseFloat(user.balance || 0) : 0.00;
    const userProfit = user ? parseFloat(user.profitBalance || user.profit_balance || 0) : 0.00;
    const userDeposit = user ? parseFloat(user.depositBalance || user.deposit_balance || 0) : 0.00;
    const totalAvailable = Math.max(userBalance, userProfit + userDeposit);

    let btcBal = user ? parseFloat(user.btcBalance || 0) : 0.00;
    let trcBal = user ? parseFloat(user.usdtTrc20Balance || 0) : 0.00;
    let bepBal = user ? parseFloat(user.usdtBep20Balance || 0) : 0.00;
    let ltcBal = user ? parseFloat(user.ltcBalance || 0) : 0.00;

    if (btcBal + trcBal + bepBal + ltcBal === 0 && totalAvailable > 0) {
      trcBal = totalAvailable;
    }

    const userBalances = {
      bitcoin: btcBal,
      usdt_trc20: trcBal,
      usdt_bep20: bepBal,
      litecoin: ltcBal
    };

    const dbPlans = await prisma.investmentPlan.findMany({
      where: { status: 'Active' },
      orderBy: { minAmount: 'asc' }
    });

    const formattedPlans = dbPlans.map((p) => {
      const minLabel = `$${Number(p.minAmount).toFixed(2)}`;
      const maxLabel = p.maxAmount ? `$${Number(p.maxAmount).toFixed(2)}` : '∞';
      return {
        id: p.id,
        name: p.name,
        title: p.name,
        planName: p.planLabel || 'Investment Plan',
        planLabel: p.planLabel || 'Investment Plan',
        minAmount: Number(p.minAmount),
        maxAmount: p.maxAmount ? Number(p.maxAmount) : null,
        depositRange: `${minLabel} - ${maxLabel}`,
        profitRate: `${Number(p.dailyProfit).toFixed(2)}%`,
        profitNumber: Number(p.dailyProfit),
        dailyProfit: Number(p.dailyProfit),
        profitLabel: (p.paymentPeriod?.toLowerCase() === 'hourly' || p.payment_period?.toLowerCase() === 'hourly') ? 'Hourly Profit (%)' : (p.profitType || 'Daily Profit (%)'),
        paymentPeriod: p.paymentPeriod || 'Daily',
        payment_period: p.paymentPeriod || 'Daily',
        durationDays: p.durationDays || (p.durationHours ? Math.ceil(p.durationHours / 24) : 30),
        duration: `${p.durationDays || (p.durationHours ? Math.ceil(p.durationHours / 24) : 30)} Days`,
        isPromo: Boolean(p.isPromo),
        status: p.status,
        createdAt: p.createdAt
      };
    });

    const activeWallets = await getActiveCompanyWallets(prisma);

    return res.json({
      success: true,
      plans: formattedPlans,
      wallets: activeWallets,
      accountBalance: totalAvailable,
      userBalances
    });
  } catch (err) {
    console.error('Failed to fetch deposit plans from database:', err);
    return res.status(500).json({ success: false, message: 'Failed to fetch deposit plans' });
  }
});

// POST create / spend a deposit order
app.post(['/api/deposit', '/api/deposits'], async (req, res) => {
  try {
    const { planId, amount, paymentMethod, processorId, payment_method, mode, depositMode } = req.body;
    const numAmount = parseFloat(amount);
    const selectedProcId = processorId || (payment_method ? payment_method.toLowerCase() : 'bitcoin');
    const selectedPlanId = planId || 'foundation';

    // Find the real plan from PostgreSQL database
    let plan = await prisma.investmentPlan.findUnique({
      where: { id: selectedPlanId }
    }).catch(() => null);

    if (!plan) {
      plan = await prisma.investmentPlan.findFirst({
        where: {
          OR: [
            { name: { contains: selectedPlanId, mode: 'insensitive' } },
            { planLabel: { contains: selectedPlanId, mode: 'insensitive' } }
          ]
        }
      });
    }

    if (!plan) {
      plan = await prisma.investmentPlan.findFirst({ orderBy: { minAmount: 'asc' } });
    }

    if (isNaN(numAmount) || numAmount <= 0) {
      return res.status(400).json({ success: false, message: 'Please enter a valid deposit amount.' });
    }

    if (plan && numAmount < Number(plan.minAmount)) {
      return res.status(400).json({
        success: false,
        message: `Minimum deposit for ${plan.name} is $${Number(plan.minAmount).toFixed(2)}.`
      });
    }

    if (plan && plan.maxAmount && numAmount > Number(plan.maxAmount)) {
      return res.status(400).json({
        success: false,
        message: `Maximum deposit for ${plan.name} is $${Number(plan.maxAmount).toFixed(2)}.`
      });
    }

    const user = await getAuthUser(req);
    if (!user) {
      return res.status(401).json({ success: false, message: 'Please log in to activate an investment deposit.' });
    }

    const activeWallets = await getActiveCompanyWallets(prisma);
    const walletInfo = activeWallets[selectedProcId] || activeWallets.bitcoin;

    // Direct spend from account balance
    if (paymentMethod === 'balance') {
      let currencyBalanceField = null;
      let currencyLabel = 'Account';
      if (selectedProcId === 'bitcoin' || selectedProcId === 'btc') {
        currencyBalanceField = 'btcBalance';
        currencyLabel = 'Bitcoin';
      } else if (selectedProcId === 'usdt_trc20' || selectedProcId === 'usdt-trc20') {
        currencyBalanceField = 'usdtTrc20Balance';
        currencyLabel = 'USDT (TRC20)';
      } else if (selectedProcId === 'usdt_bep20' || selectedProcId === 'usdt-bep20') {
        currencyBalanceField = 'usdtBep20Balance';
        currencyLabel = 'USDT (BEP20)';
      } else if (selectedProcId === 'litecoin' || selectedProcId === 'ltc') {
        currencyBalanceField = 'ltcBalance';
        currencyLabel = 'Litecoin';
      }

      const specificBal = currencyBalanceField ? parseFloat(user[currencyBalanceField] || 0) : 0;
      const totalUserBal = parseFloat(user.balance || 0);
      const userDeposit = parseFloat(user.depositBalance || user.deposit_balance || 0);
      const userProfit = parseFloat(user.profitBalance || user.profit_balance || 0);
      const totalAvailable = Math.max(specificBal, totalUserBal, userDeposit + userProfit);

      if (totalAvailable < numAmount) {
        return res.status(400).json({
          success: false,
          message: `Insufficient balance ($${totalAvailable.toFixed(2)}). You requested $${numAmount.toFixed(2)}. Please choose the Crypto Topup option or select a currency with sufficient funds.`
        });
      }

      // Deduct from specific currency balance (and any remaining across other sub-wallets) + deposit/profit/total balance
      const updateData = {
        stakedBalance: { increment: numAmount },
        totalDeposits: { increment: numAmount }
      };

      let subRemaining = numAmount;
      const subWalletOrder = [
        currencyBalanceField,
        'usdtTrc20Balance',
        'btcBalance',
        'usdtBep20Balance',
        'ltcBalance'
      ].filter((f, idx, arr) => f && arr.indexOf(f) === idx);

      for (const field of subWalletOrder) {
        if (subRemaining <= 0) break;
        const curVal = Math.max(0, parseFloat(user[field] || 0));
        if (curVal > 0) {
          const take = Math.min(curVal, subRemaining);
          updateData[field] = curVal - take;
          subRemaining -= take;
        }
      }

      // Exact deduction logic:
      // 1. Take up to userDeposit from Deposit Balance
      // 2. Take remaining from Profit Balance (if userDeposit is 0, full amount is deducted from profit)
      const depositDeduct = Math.min(userDeposit, numAmount);
      const profitDeduct = Math.max(0, numAmount - depositDeduct);

      const newDepositBal = Math.max(0, userDeposit - depositDeduct);
      const newProfitBal = Math.max(0, userProfit - profitDeduct);
      const newTotalBal = newDepositBal + newProfitBal;

      updateData.depositBalance = newDepositBal;
      updateData.profitBalance = newProfitBal;
      updateData.balance = newTotalBal;

      const updatedUser = await prisma.user.update({
        where: { id: user.id },
        data: updateData
      });

      // Create persistent Deposit record in PostgreSQL
      const depositOrder = await prisma.deposit.create({
        data: {
          userId: user.id,
          planId: plan.id,
          planName: plan.name,
          amount: numAmount,
          currency: walletInfo.name,
          paymentMethod: 'balance',
          walletAddress: 'Account Balance',
          status: 'APPROVED'
        }
      });

      // Create persistent Transaction record
      await prisma.transaction.create({
        data: {
          userId: user.id,
          type: 'STAKE',
          amount: numAmount,
          description: `Plan ${plan.name} activated directly from account balance`,
          status: 'COMPLETED'
        }
      });

      // Send deposit email notification asynchronously
      sendDepositEmail({
        user,
        deposit: depositOrder,
        action: 'APPROVED'
      }).catch(e => console.error('Error sending balance deposit email:', e));

      // Process Multi-Tier referral commissions across active upline
      distributeReferralCommissions({
        userId: user.id,
        depositAmount: numAmount,
        depositUser: user,
        source: 'plan investment'
      }).catch(e => console.error('Error distributing referral commission on plan activation:', e));

      return res.json({
        success: true,
        message: `Plan ${plan.name} activated successfully from account balance!`,
        newBalance: updatedUser.balance,
        newProfitBalance: updatedUser.profitBalance,
        newDepositBalance: updatedUser.depositBalance,
        user: {
          id: updatedUser.id,
          balance: Number(updatedUser.balance || 0),
          profitBalance: Number(updatedUser.profitBalance || 0),
          depositBalance: Number(updatedUser.depositBalance || 0),
          btcBalance: Number(updatedUser.btcBalance || 0),
          usdtTrc20Balance: Number(updatedUser.usdtTrc20Balance || 0),
          usdtBep20Balance: Number(updatedUser.usdtBep20Balance || 0),
          ltcBalance: Number(updatedUser.ltcBalance || 0),
          stakedBalance: Number(updatedUser.stakedBalance || 0),
          totalDeposits: Number(updatedUser.totalDeposits || 0),
        },
        order: depositOrder,
        deposit: depositOrder
      });
    }

    // Direct crypto deposit (Automatic or Manual Gateway)
    const targetMode = depositMode || mode || 'automatic';
    const OXAPAY_MERCHANT_KEY = process.env.OXAPAY_MERCHANT_KEY;
    const BACKEND_URL = process.env.BACKEND_URL || 'http://localhost:3001';

    // If Automatic deposit mode and OxaPay Merchant Key is configured, generate dynamic crypto address
    if (targetMode === 'automatic' && OXAPAY_MERCHANT_KEY) {
      try {
        let payCurrency = 'USDT';
        let oxapayNetwork = 'trc20';

        const procLower = (selectedProcId || '').toLowerCase();
        if (procLower.includes('bep20') || procLower.includes('bsc')) {
          payCurrency = 'USDT';
          oxapayNetwork = 'bep20';
        } else if (procLower.includes('trc20') || procLower.includes('tron')) {
          payCurrency = 'USDT';
          oxapayNetwork = 'trc20';
        } else if (procLower.includes('btc') || procLower.includes('bitcoin')) {
          payCurrency = 'BTC';
          oxapayNetwork = 'btc';
        } else if (procLower.includes('ltc') || procLower.includes('litecoin')) {
          payCurrency = 'LTC';
          oxapayNetwork = 'ltc';
        } else if (procLower.includes('eth') || procLower.includes('erc20')) {
          payCurrency = 'ETH';
          oxapayNetwork = 'erc20';
        }

        const invoiceRes = await fetch('https://api.oxapay.com/merchants/request/whitelabel', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            merchant: OXAPAY_MERCHANT_KEY,
            amount: numAmount,
            payCurrency,
            network: oxapayNetwork,
            feePaidByPayer: 0,
            callbackUrl: `${BACKEND_URL}/api/oxapay-webhook`,
            description: `DigitalXTrade Deposit - ${walletInfo.name}`
          })
        });

        const json = await invoiceRes.json();
        const returnedAddress = json.payAddress || json.address;

        if (json.result === 100 && returnedAddress) {
          const depositOrder = await prisma.deposit.create({
            data: {
              userId: user.id,
              planId: plan.id,
              planName: plan.name,
              amount: numAmount,
              currency: walletInfo.name,
              paymentMethod: 'crypto_automatic',
              walletAddress: returnedAddress,
              txHash: String(json.trackId),
              adminNote: `TrackID: ${json.trackId}`,
              status: 'PENDING'
            }
          });

          await prisma.transaction.create({
            data: {
              id: depositOrder.id,
              userId: user.id,
              type: 'DEPOSIT',
              amount: numAmount,
              description: `Automatic deposit initiated via ${walletInfo.name} for ${plan.name} (TrackID: ${json.trackId})`,
              status: 'PENDING'
            }
          });


          return res.json({
            success: true,
            message: 'Automatic payment address generated successfully',
            dynamic: true,
            address: returnedAddress,
            payAddress: returnedAddress,
            trackId: json.trackId,
            order: {
              ...depositOrder,
              payAddress: returnedAddress,
              address: returnedAddress,
              network: walletInfo.network,
              processorName: walletInfo.name,
              trackId: json.trackId
            },
            deposit: depositOrder
          });
        }
      } catch (oxaErr) {
        console.error('OXAPAY_INVOICE_ERROR:', oxaErr);
      }
    }

    // Manual crypto deposit or fallback static wallet address
    const depositOrder = await prisma.deposit.create({
      data: {
        userId: user.id,
        planId: plan.id,
        planName: plan.name,
        amount: numAmount,
        currency: walletInfo.name,
        paymentMethod: 'crypto_manual',
        walletAddress: walletInfo.address,
        status: 'PENDING'
      }
    });

    await prisma.transaction.create({
      data: {
        id: depositOrder.id,
        userId: user.id,
        type: 'DEPOSIT',
        amount: numAmount,
        description: `Manual deposit initiated via ${walletInfo.name} for ${plan.name}`,
        status: 'PENDING'
      }
    });


    return res.json({
      success: true,
      message: 'Deposit invoice generated successfully',
      dynamic: false,
      address: walletInfo.address,
      payAddress: walletInfo.address,
      order: {
        ...depositOrder,
        payAddress: walletInfo.address,
        address: walletInfo.address,
        network: walletInfo.network,
        processorName: walletInfo.name
      },
      deposit: depositOrder
    });
  } catch (err) {
    console.error('Create deposit error:', err);
    return res.status(500).json({ success: false, message: 'Failed to process deposit' });
  }
});

// OxaPay Automated Webhook Listener
app.all(['/api/oxapay-webhook', '/oxapay-webhook'], async (req, res) => {
  try {
    const payload = req.body || {};
    const signature = req.headers['x-oxapay-signature'];
    const OXAPAY_MERCHANT_KEY = process.env.OXAPAY_MERCHANT_KEY;

    if (OXAPAY_MERCHANT_KEY && signature) {
      const hmac = crypto.createHmac('sha512', OXAPAY_MERCHANT_KEY);
      const expectedSignature = hmac.update(JSON.stringify(payload)).digest('hex');
      if (signature !== expectedSignature) {
        console.error('OXAPAY_WEBHOOK_INVALID_SIGNATURE');
        return res.status(200).json({ ok: false, error: 'Invalid signature' });
      }
    }

    const rawStatus = payload?.status;

    if (rawStatus === 2 || rawStatus === 'Paid') {
      const paidAmount = Number(payload.amount) || 0;
      const trackId = payload.trackId ? String(payload.trackId) : '';

      let deposit = null;
      if (trackId) {
        deposit = await prisma.deposit.findFirst({
          where: {
            OR: [
              { txHash: trackId, status: 'PENDING' },
              { id: trackId, status: 'PENDING' },
              { adminNote: { contains: trackId }, status: 'PENDING' }
            ]
          }
        });
      }

      if (!deposit) {
        deposit = await prisma.deposit.findFirst({
          where: {
            amount: paidAmount,
            status: 'PENDING'
          }
        });
      }

      if (deposit && deposit.status !== 'APPROVED') {
        const depositCurrency = String(deposit.currency || '').toUpperCase();
        const depositWalletField = depositCurrency.includes('BTC') || depositCurrency.includes('BITCOIN')
          ? 'btcBalance'
          : depositCurrency.includes('BEP')
            ? 'usdtBep20Balance'
            : depositCurrency.includes('LTC') || depositCurrency.includes('LITECOIN')
              ? 'ltcBalance'
              : 'usdtTrc20Balance';

        const credited = await prisma.$transaction(async (tx) => {
          const transition = await tx.deposit.updateMany({
            where: { id: deposit.id, status: 'PENDING' },
            data: { status: 'APPROVED' }
          });
          if (transition.count !== 1) return false;

          await tx.user.update({
            where: { id: deposit.userId },
            data: {
              balance: { increment: deposit.amount },
              [depositWalletField]: { increment: deposit.amount },
              totalDeposits: { increment: deposit.amount }
            }
          });

          const exactTx = await tx.transaction.findUnique({ where: { id: deposit.id } });
          const matchingTxs = exactTx ? [] : await tx.transaction.findMany({
            where: {
              userId: deposit.userId,
              amount: deposit.amount,
              status: 'PENDING',
              type: 'DEPOSIT'
            },
            take: 2
          });
          const existingTx = exactTx || (matchingTxs.length === 1 ? matchingTxs[0] : null);
          if (existingTx) {
            await tx.transaction.update({
              where: { id: existingTx.id },
              data: {
                status: 'COMPLETED',
                description: `Automated Deposit of ${deposit.amount} (${deposit.currency}) via OxaPay`
              }
            });
          } else {
            await tx.transaction.create({
              data: {
                id: deposit.id,
                userId: deposit.userId,
                type: 'DEPOSIT',
                amount: deposit.amount,
                description: `Automated Deposit of ${deposit.amount} (${deposit.currency}) via OxaPay`,
                status: 'COMPLETED'
              }
            });
          }

          return true;
        });

        if (!credited) {
          return res.status(200).json({ ok: true, message: 'Deposit already processed' });
        }

        // Send email notification to user asynchronously
        prisma.user.findUnique({ where: { id: deposit.userId }, include: { referredBy: true } })
          .then(async depositUser => {
            if (depositUser) {
              sendDepositEmail({
                user: depositUser,
                deposit: { ...deposit, status: 'APPROVED' },
                action: 'APPROVED'
              }).catch(e => console.error('Error sending OxaPay deposit email:', e));

              // Process Multi-Tier referral commissions across active upline
              try {
                await distributeReferralCommissions({
                  userId: depositUser.id,
                  depositAmount: deposit.amount,
                  depositUser,
                  source: 'crypto deposit'
                });
              } catch (refErr) {
                console.error('Error processing referral commission on OxaPay deposit:', refErr);
              }
            }
          })
          .catch(emailErr => console.error('Error querying user for OxaPay deposit email:', emailErr));

        return res.status(200).json({ ok: true, message: 'Deposit credited automatically' });
      }
    }

    return res.status(200).json({ ok: true });
  } catch (err) {
    console.error('OXAPAY_WEBHOOK_ERROR:', err);
    return res.status(500).json({ ok: false, error: err.message });
  }
});

// GET Deposit Status
app.get(['/api/deposit/status/:id', '/api/deposits/status/:id'], async (req, res) => {
  try {
    const { id } = req.params;
    const deposit = await prisma.deposit.findUnique({ where: { id } });

    if (!deposit) {
      return res.status(404).json({ success: false, message: 'Deposit record not found' });
    }

    const isConfirmed = deposit.status === 'APPROVED';

    return res.json({
      success: true,
      status: deposit.status,
      isConfirmed,
      amount: deposit.amount,
      paymentMethod: deposit.currency,
      deposit
    });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Failed to query deposit status' });
  }
});

// POST confirm deposit with TXID
app.post('/api/deposit/confirm', async (req, res) => {
  try {
    const user = await getAuthUser(req);
    if (!user) {
      return res.status(401).json({ success: false, message: 'Authentication required' });
    }

    const { orderId, txHash } = req.body;
    const deposit = await prisma.deposit.findUnique({ where: { id: orderId } });
    if (!deposit) {
      return res.status(404).json({ success: false, message: 'Deposit order not found.' });
    }

    if (deposit.userId !== user.id && user.role !== 'ADMIN') {
      return res.status(403).json({ success: false, message: 'Unauthorized: You do not own this deposit order.' });
    }

    const updated = await prisma.deposit.update({
      where: { id: orderId },
      data: {
        txHash: txHash || '',
        status: 'PENDING',
        adminNote: `User submitted TXID: ${txHash}`
      }
    });

    return res.json({
      success: true,
      message: 'Payment confirmation received. Your deposit will be credited after confirmation.',
      order: updated
    });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Failed to submit payment confirmation' });
  }
});

// GET user transactions endpoint
app.get(['/api/transactions', '/api/user/transactions'], async (req, res) => {
  try {
    const user = await getAuthUser(req);
    if (!user) {
      return res.status(401).json({ success: false, message: 'Authentication required' });
    }

    const transactions = await prisma.transaction.findMany({
      where: { userId: user.id },
      orderBy: { createdAt: 'desc' }
    });

    const formatted = transactions.map(t => ({
      id: t.id,
      type: t.type,
      description: t.description,
      amount: t.amount,
      status: t.status,
      created_at: t.createdAt,
      createdAt: t.createdAt
    }));

    return res.json({
      success: true,
      transactions: formatted,
      data: formatted
    });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Failed to fetch user transactions' });
  }
});

// GET user referral statistics and team list
app.get(['/api/referrals', '/api/user/referrals'], async (req, res) => {
  try {
    const user = await getAuthUser(req);
    if (!user) {
      return res.json({
        success: true,
        totalMembers: 0,
        totalActiveReferrals: 0,
        teamCommission: 0.00,
        referrals: []
      });
    }

    const team = await prisma.user.findMany({
      where: { referredById: user.id },
      include: { deposits: true },
      orderBy: { createdAt: 'desc' }
    });

    const activeMembersCount = team.filter(m => {
      const hasDeposits = m.deposits && m.deposits.some(d => d.status === 'APPROVED' || d.status === 'ACTIVE' || d.status === 'COMPLETED');
      const hasBalance = parseFloat(m.balance || 0) > 0 || parseFloat(m.stakedBalance || 0) > 0 || parseFloat(m.totalDeposits || 0) > 0;
      return !m.isSuspended && (hasDeposits || hasBalance);
    }).length;

    const referralsList = team.map(m => {
      const hasDeposits = m.deposits && m.deposits.some(d => d.status === 'APPROVED' || d.status === 'ACTIVE' || d.status === 'COMPLETED');
      const hasBalance = parseFloat(m.balance || 0) > 0 || parseFloat(m.stakedBalance || 0) > 0 || parseFloat(m.totalDeposits || 0) > 0;
      const isActive = !m.isSuspended && (hasDeposits || hasBalance);

      return {
        id: m.id,
        username: m.username || m.email,
        level: 'Level 1',
        registeredAt: m.createdAt,
        created_at: m.createdAt,
        status: m.isSuspended ? 'Suspended' : (isActive ? 'Active' : 'Inactive'),
        isActive,
        commission: 0.00
      };
    });

    return res.json({
      success: true,
      totalMembers: team.length,
      totalActiveReferrals: activeMembersCount,
      teamCommission: parseFloat(user.referralCommissions || 0),
      referrals: referralsList
    });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Failed to fetch referrals' });
  }
});

// GET user dashboard statistics & recent transactions
app.get('/api/user/dashboard', async (req, res) => {
  try {
    const user = await getAuthUser(req);

    if (!user) {
      return res.json({
        success: true,
        user: null,
        data: {
          balance: 0.00,
          earnedTotal: 0.00,
          totalDeposit: 0.00,
          lastDeposit: 0.00,
          pendingWithdrawal: 0.00,
          withdrewTotal: 0.00,
          lastWithdrawal: 0.00,
          transactions: []
        }
      });
    }

    // Real-time staking yield processing on user dashboard fetch (matching stakelab-backend pattern)
    try {
      await runProfitPayouts(user.id);
    } catch (yieldErr) {
      console.error('[YIELD] Error processing user yields on dashboard fetch:', yieldErr.message);
    }

    // Refresh user records with latest yields and balances
    const freshUser = await prisma.user.findUnique({
      where: { id: user.id },
      include: {
        deposits: { orderBy: { createdAt: 'desc' } },
        withdrawals: { orderBy: { createdAt: 'desc' } },
        transactions: { orderBy: { createdAt: 'desc' } }
      }
    });
    const activeUser = freshUser || user;

    // Real database calculations for this user
    const approvedDeposits = activeUser.deposits.filter(d => d.status === 'APPROVED');
    const totalDeposit = approvedDeposits.reduce((acc, d) => acc + parseFloat(d.amount || 0), 0);
    const lastDepositObj = activeUser.deposits.length > 0 ? activeUser.deposits[0] : null;
    const lastDeposit = lastDepositObj ? parseFloat(lastDepositObj.amount || 0) : 0.00;

    const pendingWithdrawals = activeUser.withdrawals.filter(w => w.status === 'PENDING');
    const pendingWithdrawal = pendingWithdrawals.reduce((acc, w) => acc + parseFloat(w.amount || 0), 0);
    const approvedWithdrawals = activeUser.withdrawals.filter(w => w.status === 'APPROVED');
    const withdrewTotal = approvedWithdrawals.reduce((acc, w) => acc + parseFloat(w.amount || 0), 0);
    const lastWithdrawalObj = activeUser.withdrawals.length > 0 ? activeUser.withdrawals[0] : null;
    const lastWithdrawal = lastWithdrawalObj ? parseFloat(lastWithdrawalObj.amount || 0) : 0.00;

    const transactions = activeUser.transactions.map(t => ({
      id: t.id,
      type: t.type,
      description: t.description,
      amount: t.amount,
      status: t.status,
      created_at: t.createdAt,
      createdAt: t.createdAt
    }));

    return res.json({
      success: true,
      user: {
        id: activeUser.id,
        email: activeUser.email,
        username: activeUser.username,
        fullName: activeUser.fullName,
        balance: parseFloat(activeUser.balance || 0),
        depositBalance: parseFloat(activeUser.depositBalance || 0),
        deposit_balance: parseFloat(activeUser.depositBalance || 0),
        profitBalance: parseFloat(activeUser.profitBalance || 0),
        profit_balance: parseFloat(activeUser.profitBalance || 0),
        btcBalance: parseFloat(activeUser.btcBalance || 0),
        usdtTrc20Balance: parseFloat(activeUser.usdtTrc20Balance || 0),
        usdtBep20Balance: parseFloat(activeUser.usdtBep20Balance || 0),
        ltcBalance: parseFloat(activeUser.ltcBalance || 0),
        stakedBalance: parseFloat(activeUser.stakedBalance || 0),
        adminNote: activeUser.adminNote || '',
        admin_note: activeUser.adminNote || '',
        deposits: activeUser.deposits,
        withdrawals: activeUser.withdrawals,
        createdAt: activeUser.createdAt
      },
      data: {
        balance: parseFloat(activeUser.balance || 0),
        depositBalance: parseFloat(activeUser.depositBalance || 0),
        deposit_balance: parseFloat(activeUser.depositBalance || 0),
        profitBalance: parseFloat(activeUser.profitBalance || 0),
        profit_balance: parseFloat(activeUser.profitBalance || 0),
        btcBalance: parseFloat(activeUser.btcBalance || 0),
        usdtTrc20Balance: parseFloat(activeUser.usdtTrc20Balance || 0),
        usdtBep20Balance: parseFloat(activeUser.usdtBep20Balance || 0),
        ltcBalance: parseFloat(activeUser.ltcBalance || 0),
        stakedBalance: parseFloat(activeUser.stakedBalance || 0),
        adminNote: activeUser.adminNote || '',
        admin_note: activeUser.adminNote || '',
        earnedTotal: parseFloat(activeUser.totalEarnings || 0),
        totalDeposit,
        lastDeposit,
        pendingWithdrawal,
        withdrewTotal,
        lastWithdrawal,
        transactions: transactions.slice(0, 10)
      }
    });
  } catch (error) {
    console.error('User dashboard API error:', error);
    return res.status(500).json({ success: false, message: 'Failed to load user dashboard stats' });
  }
});


// POST support ticket / contact message
app.post(['/api/support', '/api/support/ticket'], async (req, res) => {
  try {
    const { name, email, message, subject } = req.body;
    const authUser = await getAuthUser(req);
    const ticketId = 'TCK-' + Math.floor(100000 + Math.random() * 900000);

    const ticket = await prisma.supportTicket.create({
      data: {
        ticketId,
        userId: authUser?.id || null,
        name: name || authUser?.fullName || 'Anonymous',
        email: email || authUser?.email || '',
        subject: subject || 'Support Request from Contact Form',
        message: message || '',
        status: 'OPEN',
        priority: 'MEDIUM',
        messages: {
          create: [
            {
              senderRole: 'USER',
              senderName: name || authUser?.fullName || 'User',
              message: message || ''
            }
          ]
        }
      }
    });

    return res.status(201).json({ success: true, message: 'Support ticket submitted successfully', ticket });
  } catch (err) {
    console.error('Failed to create support ticket:', err);
    return res.status(500).json({ success: false, message: 'Failed to create support ticket' });
  }
});

// Manual / External endpoint to run profit & yield cron on demand
app.all(['/api/cron/run', '/api/cron/run-yields', '/api/admin/cron/run'], async (req, res) => {
  try {
    const stats = await runProfitPayouts();
    return res.json({
      success: true,
      message: 'Automated profit payout cron executed successfully.',
      timestamp: new Date(),
      stats
    });
  } catch (err) {
    console.error('Manual cron trigger error:', err);
    return res.status(500).json({ success: false, message: 'Cron execution error: ' + err.message });
  }
});

app.listen(PORT, async () => {
  console.log(`[digital-backend] Server running on http://localhost:${PORT}`);
  // Bootstrap database tables and seed initial records if empty
  await ensureDatabaseBootstrapped();
  // Initialize Automated Investment Yield & Profit Engine (every 60s)
  initCron();
});


// Nodemon reload trigger: 1790878412871
