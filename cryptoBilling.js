// Crypto payments work differently from the other two: there's no
// checkout redirect and no webhook. The user sends USDT to a fixed
// wallet address themselves, then submits the transaction hash here —
// we look that transaction up on-chain (via Etherscan's V2 API, which
// now covers BNB Smart Chain too) and verify it actually is a payment
// of the right size to the right address before granting access.
//
// This is inherently a ONE-TIME payment, not a subscription — there's no
// way for a wallet to "auto-renew" the way a card or M-Pesa can. Each
// verified payment grants CRYPTO_ACCESS_DAYS of access from the moment
// it's verified; the user pays again (any time) to extend it.
import { supabaseAdmin } from './supabaseAdmin.js';

const ETHERSCAN_API_KEY = process.env.ETHERSCAN_API_KEY;
const BSC_CHAIN_ID = 56;
const USDT_BEP20_CONTRACT = '0x55d398326f99059fF775485246999027B3197955'; // well-known, static — Binance-pegged USDT on BNB Smart Chain
const WALLET_ADDRESS = (process.env.CRYPTO_WALLET_ADDRESS || '').toLowerCase();
const PRICE_USDT = parseFloat(process.env.CRYPTO_PRICE_USDT || '20');
const ACCESS_DAYS = parseInt(process.env.CRYPTO_ACCESS_DAYS || '30', 10);
// Small tolerance for on-chain rounding/dust — a payment 1% short of the
// sticker price still counts, so nobody gets rejected over a fraction of
// a cent from a wallet's own rounding.
const AMOUNT_TOLERANCE = 0.99;

export const cryptoConfigured = Boolean(ETHERSCAN_API_KEY && WALLET_ADDRESS);

if (!cryptoConfigured) {
  console.warn('[billing] ETHERSCAN_API_KEY / CRYPTO_WALLET_ADDRESS are not set — USDT payments will be unavailable until these are configured. See AUTH_BILLING_SETUP.md.');
}

export function cryptoPaymentInfo() {
  return {
    walletAddress: process.env.CRYPTO_WALLET_ADDRESS || null,
    priceUsdt: PRICE_USDT,
    network: 'BNB Smart Chain (BEP-20)',
    accessDays: ACCESS_DAYS,
  };
}

async function fetchRecentUsdtTransfers() {
  const url = `https://api.etherscan.io/v2/api?chainid=${BSC_CHAIN_ID}&module=account&action=tokentx&contractaddress=${USDT_BEP20_CONTRACT}&address=${WALLET_ADDRESS}&sort=desc&page=1&offset=100&apikey=${ETHERSCAN_API_KEY}`;

  let res;
  try {
    res = await fetch(url);
  } catch (err) {
    throw new Error('Could not reach the blockchain explorer to verify payment — please try again in a moment.');
  }

  let data;
  try {
    data = await res.json();
  } catch (err) {
    throw new Error('Blockchain explorer returned an unexpected response — please try again in a moment.');
  }

  // Etherscan returns status "0" both for real errors AND for "no
  // transactions found yet" — the message field is what tells them apart.
  if (data.status !== '1') {
    if (data.message === 'No transactions found') return [];
    throw new Error(data.result || data.message || 'Could not reach the blockchain explorer to verify payment.');
  }
  return data.result;
}

// Looks up a submitted transaction hash and verifies it's a real USDT
// (BEP-20) transfer of at least the required amount to our wallet.
// Throws a user-facing error message on any failure to verify.
export async function verifyUsdtPayment(txHash) {
  if (!cryptoConfigured) throw new Error('Crypto payment is not configured on the server yet.');
  if (!/^0x[0-9a-fA-F]{64}$/i.test(txHash)) throw new Error('That doesn\'t look like a valid transaction hash.');

  const transfers = await fetchRecentUsdtTransfers();
  const tx = transfers.find((t) => t.hash.toLowerCase() === txHash.toLowerCase());

  if (!tx) {
    throw new Error('Transaction not found among recent transfers to this wallet. It may still be confirming (wait a minute and try again), or it may have been sent to the wrong address or on the wrong network — this only accepts USDT on BNB Smart Chain (BEP-20).');
  }
  if (tx.to.toLowerCase() !== WALLET_ADDRESS) {
    throw new Error('That transaction was not sent to the correct wallet address.');
  }

  const decimals = parseInt(tx.tokenDecimal, 10) || 18;
  const amount = parseFloat(tx.value) / 10 ** decimals;

  if (amount < PRICE_USDT * AMOUNT_TOLERANCE) {
    throw new Error(`That transaction sent ${amount.toFixed(2)} USDT, which is less than the required ${PRICE_USDT} USDT.`);
  }

  return { amount, blockTimestamp: parseInt(tx.timeStamp, 10) * 1000 };
}

// Records the verified payment and activates the account. The unique
// constraint on tx_hash in the database is the real defense against reuse
// — this insert will fail if the hash was already credited to any
// account (including this same one), which we treat as a clean rejection
// rather than an error.
export async function creditCryptoPayment(user, txHash, amount) {
  const { error: insertError } = await supabaseAdmin
    .from('crypto_payments')
    .insert({ user_id: user.id, tx_hash: txHash.toLowerCase(), amount_usdt: amount });

  if (insertError) {
    if (insertError.code === '23505') { // unique_violation
      throw new Error('This transaction has already been used to activate an account.');
    }
    throw new Error('Failed to record payment — please try again.');
  }

  const periodEnd = new Date(Date.now() + ACCESS_DAYS * 24 * 60 * 60 * 1000).toISOString();
  const { error: updateError } = await supabaseAdmin
    .from('profiles')
    .update({ subscription_status: 'active', plan: 'crypto', current_period_end: periodEnd })
    .eq('id', user.id);

  if (updateError) throw new Error('Payment recorded, but failed to activate account — please contact support.');

  return { periodEnd };
}
