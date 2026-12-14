// The paid plan ($24.99/mo) via Stripe Checkout + webhooks. Disabled unless env vars are set.
// Plan rules (what free vs. paid can do) live in plans.js.
const crypto = require('crypto');
const db = require('./db');

const enabled = () => !!(process.env.STRIPE_SECRET_KEY && process.env.STRIPE_PRICE_ID);
const base = () => process.env.BASE_URL || `http://localhost:${process.env.PORT || 3000}`;

async function stripe(path, params = {}, method = 'POST') {
  const body = new URLSearchParams(params).toString();
  const res = await fetch(`https://api.stripe.com/v1/${path}${method === 'GET' && body ? '?' + body : ''}`, {
    method,
    headers: { Authorization: `Bearer ${process.env.STRIPE_SECRET_KEY}`, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: method === 'GET' ? undefined : body,
  });
  const j = await res.json();
  if (!res.ok) throw new Error(j.error?.message || `Stripe ${res.status}`);
  return j;
}

async function checkout(req, res) {
  if (!enabled()) return res.redirect('/billing');
  const params = {
    mode: 'subscription',
    'line_items[0][price]': process.env.STRIPE_PRICE_ID,
    'line_items[0][quantity]': '1',
    success_url: `${base()}/billing?msg=${encodeURIComponent('You’re on the paid plan. Reminders now run on their own.')}`,
    cancel_url: `${base()}/billing`,
    client_reference_id: req.user.id,
  };
  if (req.user.stripeCustomerId) params.customer = req.user.stripeCustomerId;
  else params.customer_email = req.user.email;
  const session = await stripe('checkout/sessions', params);
  res.redirect(303, session.url);
}

async function portal(req, res) {
  if (!enabled() || !req.user.stripeCustomerId) return res.redirect('/billing');
  const s = await stripe('billing_portal/sessions', { customer: req.user.stripeCustomerId, return_url: `${base()}/billing` });
  res.redirect(303, s.url);
}

function verifySignature(raw, header, secret) {
  if (!header || !secret) return false;
  const parts = header.split(',').map((p) => p.split('='));
  const t = parts.find(([k]) => k === 't')?.[1];
  const sigs = parts.filter(([k]) => k === 'v1').map(([, v]) => v);
  if (!t || !sigs.length || Math.abs(Date.now() / 1000 - Number(t)) > 300) return false;
  const expected = crypto.createHmac('sha256', secret).update(`${t}.${raw}`).digest('hex');
  return sigs.some((s) => s.length === expected.length && crypto.timingSafeEqual(Buffer.from(s), Buffer.from(expected)));
}

function webhook(req, res) {
  const raw = req.body.toString('utf8');
  if (!verifySignature(raw, req.headers['stripe-signature'], process.env.STRIPE_WEBHOOK_SECRET)) return res.status(400).send('Bad signature');
  const event = JSON.parse(raw);
  const obj = event.data?.object || {};
  if (event.type === 'checkout.session.completed' && obj.client_reference_id) {
    db.update('users', obj.client_reference_id, { plan: 'active', stripeCustomerId: obj.customer, stripeSubscriptionId: obj.subscription });
  } else if (event.type.startsWith('customer.subscription.')) {
    const user = db.find('users', (u) => u.stripeCustomerId === obj.customer);
    if (user) {
      const active = ['active', 'trialing', 'past_due'].includes(obj.status) && event.type !== 'customer.subscription.deleted';
      db.update('users', user.id, { plan: active ? 'active' : 'free' });
    }
  }
  res.json({ received: true });
}

module.exports = { enabled, checkout, portal, webhook, verifySignature };
