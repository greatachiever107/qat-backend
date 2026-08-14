// Paystack handles card AND M-Pesa payments and works for Kenya-based
// merchants, unlike Stripe. Recurring billing works differently here than
// Stripe: instead of a "Price" you reference at checkout time, you create
// a Plan once in the Paystack dashboard, and Paystack auto-charges the
// customer's saved card on that plan's interval, firing a webhook each
// time. There's no separate "Customer Portal" product like Stripe's — the
// closest equivalent is a direct API call to disable the subscription,
// which is what the /api/billing/paystack/cancel route below does.
import crypto from 'crypto';
import { supabaseAdmin } from './supabaseAdmin.js';

const PAYSTACK_SECRET_KEY = process.env.PAYSTACK_SECRET_KEY;
const PAYSTACK_PLAN_CODE = process.env.PAYSTACK_PLAN_CODE;
const FRONTEND_URL = process.env.FRONTEND_URL || 'http://localhost:5173';
const PAYSTACK_API = 'https://api.paystack.co';

export const paystackConfigured = Boolean(PAYSTACK_SECRET_KEY && PAYSTACK_PLAN_CODE);

if (!paystackConfigured) {
  console.warn('[billing] PAYSTACK_SECRET_KEY / PAYSTACK_PLAN_CODE are not set — card/M-Pesa checkout will be unavailable until these are configured. See AUTH_BILLING_SETUP.md.');
}

async function paystackRequest(path, options = {}) {
  const res = await fetch(`${PAYSTACK_API}${path}`, {
    ...options,
    headers: {
      Authorization: `Bearer ${PAYSTACK_SECRET_KEY}`,
      'Content-Type': 'application/json',
      ...(options.headers || {}),
    },
  });
  const body = await res.json();
  if (!body.status) throw new Error(body.message || `Paystack request failed (${res.status})`);
  return body.data;
}

// Starts a Paystack Checkout for the given plan — first charge happens
// immediately, and Paystack auto-renews on the plan's interval after that.
export async function createPaystackCheckout(user) {
  if (!paystackConfigured) throw new Error('Card/M-Pesa billing is not configured on the server yet.');

  const data = await paystackRequest('/transaction/initialize', {
    method: 'POST',
    body: JSON.stringify({
      email: user.email,
      plan: PAYSTACK_PLAN_CODE,
      callback_url: `${FRONTEND_URL}/?checkout=success`,
      metadata: { supabase_user_id: user.id },
    }),
  });

  return data.authorization_url;
}

export async function cancelPaystackSubscription(profile) {
  if (!paystackConfigured) throw new Error('Card/M-Pesa billing is not configured on the server yet.');
  if (!profile?.paystack_subscription_code) throw new Error('No active card/M-Pesa subscription found for this account.');

  // Paystack requires both the subscription code AND its email token to
  // disable it — the token is only ever present on the
  // subscription.create webhook payload, so we stash it there.
  if (!profile.paystack_email_token) throw new Error('Missing subscription token — please contact support to cancel.');

  await paystackRequest('/subscription/disable', {
    method: 'POST',
    body: JSON.stringify({
      code: profile.paystack_subscription_code,
      token: profile.paystack_email_token,
    }),
  });

  await supabaseAdmin
    .from('profiles')
    .update({ subscription_status: 'canceled' })
    .eq('id', profile.id);
}

function verifySignature(rawBody, signature) {
  if (!signature) return false;
  const expected = crypto.createHmac('sha512', PAYSTACK_SECRET_KEY).update(rawBody).digest('hex');
  // Constant-time comparison — a plain === here would leak timing
  // information about how many leading bytes matched, which is exactly
  // the kind of thing a signature check exists to prevent.
  const a = Buffer.from(expected, 'hex');
  const b = Buffer.from(signature, 'hex');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// `rawBody` must be the unparsed request Buffer — same reasoning as the
// Stripe webhook: signature verification needs the exact bytes Paystack
// signed, not a re-serialized copy.
export async function handlePaystackWebhook(rawBody, signature) {
  if (!paystackConfigured) throw new Error('Paystack is not configured.');
  if (!supabaseAdmin) throw new Error('Supabase is not configured — cannot process webhook.');
  if (!verifySignature(rawBody, signature)) throw new Error('Invalid Paystack webhook signature.');

  const event = JSON.parse(rawBody.toString());
  const data = event.data;

  switch (event.event) {
    case 'subscription.create': {
      const userId = data.metadata?.supabase_user_id;
      const customerCode = data.customer?.customer_code;
      const update = {
        paystack_subscription_code: data.subscription_code,
        paystack_email_token: data.email_token,
        paystack_customer_code: customerCode,
        subscription_status: 'active',
        plan: 'paystack',
        // Deliberately NOT setting current_period_end here: Paystack
        // keeps renewing this on its own schedule and tells us via
        // charge.success/invoice.payment_failed/subscription.disable
        // webhooks, so subscription_status is the accurate signal for a
        // Paystack-sourced plan. Setting a fixed expiry from the first
        // payment and never refreshing it would incorrectly lock out an
        // actively-paying subscriber once that first date passed — worse
        // than not checking expiry at all. (current_period_end is used
        // for crypto payments instead, which have no renewal webhook and
        // need a self-managed expiry.)
      };
      if (userId) {
        await supabaseAdmin.from('profiles').update(update).eq('id', userId);
      } else if (customerCode) {
        await supabaseAdmin.from('profiles').update(update).eq('paystack_customer_code', customerCode);
      }
      break;
    }
    case 'charge.success': {
      // Fires for every successful charge, including subsequent renewals.
      // Only relevant here when it's a subscription charge (has a plan).
      if (!data.plan) break;
      const customerCode = data.customer?.customer_code;
      if (!customerCode) break;
      await supabaseAdmin
        .from('profiles')
        .update({ subscription_status: 'active', plan: 'paystack' })
        .eq('paystack_customer_code', customerCode);
      break;
    }
    case 'invoice.payment_failed': {
      const customerCode = data.customer?.customer_code;
      if (!customerCode) break;
      await supabaseAdmin
        .from('profiles')
        .update({ subscription_status: 'past_due' })
        .eq('paystack_customer_code', customerCode);
      break;
    }
    case 'subscription.disable': {
      const customerCode = data.customer?.customer_code;
      if (!customerCode) break;
      await supabaseAdmin
        .from('profiles')
        .update({ subscription_status: 'canceled' })
        .eq('paystack_customer_code', customerCode);
      break;
    }
    default:
      break;
  }

  return event.event;
}
