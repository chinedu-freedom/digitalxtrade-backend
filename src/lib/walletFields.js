const WALLET_FIELD_MAP = {
  bitcoinAddress: [
    ['bitcoinAddress', 'bitcoin_address', 'btcAddress', 'btc_address', 'bitcoin_account_id'],
    ['bitcoin', 'btc']
  ],
  usdtTrc20Address: [
    ['usdtTrc20Address', 'usdt_trc20_address', 'usdtAddress', 'usdt_address', 'trc20Address', 'trc20_address', 'usdt_trc20_account_id'],
    ['usdtTrc20', 'usdt_trc20', 'trc20', 'usdt']
  ],
  usdtBep20Address: [
    ['usdtBep20Address', 'usdt_bep20_address', 'bep20Address', 'bep20_address', 'usdt_bep20_account_id'],
    ['usdtBep20', 'usdt_bep20', 'bep20']
  ],
  litecoinAddress: [
    ['litecoinAddress', 'litecoin_address', 'ltcAddress', 'ltc_address', 'litecoin_account_id'],
    ['litecoin', 'ltc']
  ]
};

/**
 * Extracts normalized Prisma wallet address fields from a request body,
 * supporting camelCase, snake_case, *_account_id, and nested wallet objects.
 */
export function extractWalletUpdates(body) {
  if (!body || typeof body !== 'object') return {};

  const walletSources = [body, body.user, body.wallets, body.walletAddresses].filter(
    (src) => src && typeof src === 'object'
  );
  const nestedWalletSources = [body.wallets, body.walletAddresses].filter(
    (src) => src && typeof src === 'object'
  );

  const resolveValue = (topKeys, nestedKeys) => {
    for (const src of walletSources) {
      for (const key of topKeys) {
        if (src[key] !== undefined) {
          return typeof src[key] === 'string' ? src[key].trim() : (src[key] ?? '');
        }
      }
    }
    for (const src of nestedWalletSources) {
      for (const key of nestedKeys) {
        if (src[key] !== undefined) {
          return typeof src[key] === 'string' ? src[key].trim() : (src[key] ?? '');
        }
      }
    }
    return undefined;
  };

  const updates = {};
  for (const [prismaField, [topKeys, nestedKeys]] of Object.entries(WALLET_FIELD_MAP)) {
    const val = resolveValue(topKeys, nestedKeys);
    if (val !== undefined) {
      updates[prismaField] = val;
    }
  }
  return updates;
}

/**
 * Formats user wallet address fields with camelCase and snake_case aliases.
 */
export function formatUserWallets(user) {
  return {
    bitcoinAddress: user?.bitcoinAddress || '',
    bitcoin_address: user?.bitcoinAddress || '',
    btc_address: user?.bitcoinAddress || '',
    usdtTrc20Address: user?.usdtTrc20Address || '',
    usdt_trc20_address: user?.usdtTrc20Address || '',
    usdt_address: user?.usdtTrc20Address || '',
    usdtBep20Address: user?.usdtBep20Address || '',
    usdt_bep20_address: user?.usdtBep20Address || '',
    litecoinAddress: user?.litecoinAddress || '',
    litecoin_address: user?.litecoinAddress || '',
    ltc_address: user?.litecoinAddress || '',
  };
}

