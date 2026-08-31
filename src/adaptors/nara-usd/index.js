const sdk = require('@defillama/sdk');
const utils = require('../utils');

// NaraUSD+ is an ERC4626 vault over NaraUSD. Depositors receive NaraUSD+ shares
// whose redemption value grows as rewards are transferred in and vest linearly
// over vestingPeriod, so the yield is entirely intrinsic to the share price -
// there are no reward tokens and no emissions.
const NARAUSD = '0x5C6263904CCFD3Bcf1aAa6e7063dDd29743b3Bb7';
const NARAUSD_PLUS = '0x1aa23CDFC941f6b54251C72012A9Bfa4bF5394D6';

const CHAIN = 'ethereum';
const DECIMALS = 18;
const ONE_SHARE = '1000000000000000000'; // 1e18, NaraUSD+ has 18 decimals
const DAY = 86400;

const ABI = {
  convertToAssets: 'function convertToAssets(uint256 shares) view returns (uint256)',
  totalAssets: 'uint256:totalAssets',
  cooldownDuration: 'uint24:cooldownDuration',
};

const call = async (abi, params, block) =>
  (await sdk.api.abi.call({ target: NARAUSD_PLUS, chain: CHAIN, abi, params, block })).output;

// Redemption value of one NaraUSD+ share, in NaraUSD.
const shareRate = async (block) =>
  Number(await call(ABI.convertToAssets, [ONE_SHARE], block)) / 10 ** DECIMALS;

// Realised yield over a window, annualised and compounded at the same cadence.
// Returns null when the window predates the vault or the rate did not move, so
// a young vault reports no APY rather than a misleading one.
const rateGrowthApy = (rateNow, ratePast, days) => {
  if (!Number.isFinite(rateNow) || !Number.isFinite(ratePast)) return null;
  if (ratePast <= 0 || rateNow <= ratePast) return null;
  const periodsPerYear = 365 / days;
  const apr = ((rateNow - ratePast) / ratePast) * periodsPerYear * 100;
  const apy = utils.aprToApy(apr, periodsPerYear);
  return Number.isFinite(apy) ? apy : null;
};

const safe = (promise) => promise.catch(() => null);

// NaraUSD is fully collateralised 1:1 and is the unit of account for the vault.
// Prefer the DefiLlama price so this self-corrects once NaraUSD is priced, and
// fall back to the peg until then.
const naraUsdPrice = async () => {
  const key = `${CHAIN}:${NARAUSD}`;
  try {
    const data = await utils.getPriceApiData(`/prices/current/${key}`);
    const price = data?.coins?.[key]?.price;
    return Number.isFinite(price) && price > 0 ? price : 1;
  } catch (e) {
    return 1;
  }
};

const apy = async () => {
  const now = Math.floor(Date.now() / 1000);

  const [block7d, block30d] = await Promise.all([
    safe(utils.getBlocksByTime([now - DAY * 7], CHAIN).then((b) => b[0])),
    safe(utils.getBlocksByTime([now - DAY * 30], CHAIN).then((b) => b[0])),
  ]);

  const [totalAssets, rateNow, rate7d, rate30d, cooldown, price] = await Promise.all([
    call(ABI.totalAssets),
    shareRate(),
    block7d ? safe(shareRate(block7d)) : null,
    block30d ? safe(shareRate(block30d)) : null,
    safe(call(ABI.cooldownDuration)),
    naraUsdPrice(),
  ]);

  const apyBase7d = rateGrowthApy(rateNow, rate7d, 7);
  const apyBase30d = rateGrowthApy(rateNow, rate30d, 30);

  // The 30d window is the steadier read because rewards are transferred in
  // discretely; fall back to 7d while the vault is younger than 30 days.
  const apyBase = apyBase30d ?? apyBase7d;

  const cooldownDays = cooldown ? Math.round(Number(cooldown) / DAY) : null;

  return [
    {
      pool: `${NARAUSD_PLUS.toLowerCase()}-${CHAIN}`,
      chain: utils.formatChain(CHAIN),
      project: 'nara-usd',
      symbol: 'NaraUSD+',
      tvlUsd: (Number(totalAssets) / 10 ** DECIMALS) * price,
      apyBase,
      apyBase7d,
      pricePerShare: rateNow,
      token: NARAUSD_PLUS,
      underlyingTokens: [NARAUSD],
      poolMeta: cooldownDays ? `${cooldownDays} day unstaking cooldown` : undefined,
      isIntrinsicSource: true,
      url: 'https://app.nara.io/stake',
    },
  ];
};

module.exports = {
  // TODO: replace with the id from https://api.llama.fi/protocols once the TVL
  // listing (DefiLlama-Adapters projects/nara-usd) has been merged.
  protocolId: 'REPLACE_AFTER_TVL_LISTING_MERGES',
  timetravel: false,
  apy,
  url: 'https://app.nara.io/stake',
};
