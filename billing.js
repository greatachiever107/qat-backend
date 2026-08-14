import Stripe from 'stripe';
import { supabaseAdmin } from './supabaseAdmin.js';

const STRIPE_SECRET_KEY = process.env.STRIPE_SECRET_KEY;
const STRIPE_PRICE_ID = process.env.STRIPE_PRICE_ID;
const STRIPE_WEBHOOK_SECRET = process.env.STRIPE_WEBHOOK_SECRET;
const FRONTEND_URL = process.env.FRONTEND_URL || 'http://localhost:5173';

export const stripeConfigured = Boolean(STRIPE_SECRET_KEY && STRIPE_PRICE_ID);

if (!stripeConfigured) {
  console.warn('[billing] STRIPE_SECRET_KEY / STRIPE_PRICE_ID are not set — subscription checkout will be unavailable until these are configured. See AUTH_BILLING_SETUP.md.');
}

const stripe = STRIPE_SECRET_KEY ? new Stripe(STRIPE_SECRET_KEY) : null;

// Creates (or reuses) a Stripe customer for this Supabase user, then
// returns a Checkout Session URL for a subscription to STRIPE_PRICE_ID.
export async function createCheckoutSession(user, profile) {
  if (!stripeConfigured) throw new Error('Billing is not configured on the server yet.');

  let customerId = profile?.stripe_customer_id;
  if (!customerId) {
    const customer = await stripe.customers.create({
      email: user.email,
      metadata: { supabase_user_id: user.id },
    });
    customerId = customer.id;
    await supabaseAdmin.from('profiles').update({ stripe_customer_id: customerId }).eq('id', user.id);
  }

  const session = await stripe.checkout.sessions.create({
    customer: customerId,
    mode: 'subscription',
    line_items: [{ price: STRIPE_PRICE_ID, quantity: 1 }],
    success_url: `${FRONTEND_URL}/?checkout=success`,
    cancel_url: `${FRONTEND_URL}/?checkout=cancelled`,
    metadata: { supabase_user_id: user.id },
  });

  return session.url;
}

// Returns a Stripe Customer Portal URL so a subscribed user can update
// payment methods or cancel — Stripe hosts this UI, we don't build it.
export async function createPortalSession(profile) {
  if (!stripeConfigured) throw new Error('Billing is not configured on the server yet.');
  if (!profile?.stripe_customer_id) throw new Error('No billing account found for this user yet.');

  const session = await stripe.billingPortal.sessions.create({
    customer: profile.stripe_customer_id,
    return_url: `${FRONTEND_URL}/`,
  });

  return session.url;
}

// Maps a Stripe subscription status to our simpler local vocabulary.
// Stripe's 'trialing' counts as active; everything else that isn't a
// clean 'active' gets stored as-is so it's visible in the dashboard.
function mapStatus(stripeStatus) {
  if (stripeStatus === 'active' || stripeStatus === 'trialing') return 'active';
  return stripeStatus; // 'past_due' | 'canceled' | 'unpaid' | 'incomplete' | ...
}

async function syncSubscriptionToProfile(subscription) {
  const status = mapStatus(subscription.status);
  const { error } = await supabaseAdmin
    .from('profiles')
    .update({
      stripe_subscription_id: subscription.id,
      subscription_status: status,
      plan: subscription.items.data[0]?.price?.id || null,
      current_period_end: subscription.current_period_end
        ? new Date(subscription.current_period_end * 1000).toISOString()
        : null,
    })
    .eq('stripe_customer_id', subscription.customer);

  if (error) console.error('[billing] failed to sync subscription to profile', error);
}

// Verifies and processes a Stripe webhook event. `rawBody` MUST be the
// unparsed request body (a Buffer) — signature verification fails on
// anything that's already been JSON-parsed and re-stringified, since the
// bytes have to match exactly what Stripe sent and signed.
export async function handleStripeWebhook(rawBody, signature) {
  if (!stripe || !STRIPE_WEBHOOK_SECRET) throw new Error('Stripe webhook secret is not configured.');
  if (!supabaseAdmin) throw new Error('Supabase is not configured — cannot process webhook.');

  const event = stripe.webhooks.constructEvent(rawBody, signature, STRIPE_WEBHOOK_SECRET);

  switch (event.type) {
    case 'checkout.session.completed': {
      const checkoutSession = event.data.object;
      if (checkoutSession.subscription) {
        const subscription = await stripe.subscriptions.retrieve(checkoutSession.subscription);
        await syncSubscriptionToProfile(subscription);
      }
      break;
    }
    case 'customer.subscription.created':
    case 'customer.subscription.updated': {
      await syncSubscriptionToProfile(event.data.object);
      break;
    }
    case 'customer.subscription.deleted': {
      const subscription = event.data.object;
      const { error } = await supabaseAdmin
        .from('profiles')
        .update({ subscription_status: 'canceled' })
        .eq('stripe_customer_id', subscription.customer);
      if (error) console.error('[billing] failed to mark subscription canceled', error);
      break;
    }
    default:
      break; // other event types are ignored on purpose
  }

  return event.type;
}
