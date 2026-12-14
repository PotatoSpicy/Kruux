// Deployment settings that change what the server exposes, and the checks run before it starts.

// LANDING_ONLY=true serves just the landing page, the waitlist and the owner's waitlist view.
// The invoice app, logins, billing and the reminder schedule are all switched off.
const landingOnly = () => /^(1|true|yes)$/i.test(process.env.LANDING_ONLY || '');

const isProduction = () => process.env.NODE_ENV === 'production';

// Paths a landing-only deployment answers. Everything else is a 404.
const LANDING_PATHS = [/^\/$/, /^\/static\//, /^\/waitlist(\/|$)/, /^\/admin\/waitlist(\.csv)?$/, /^\/privacy$/, /^\/healthz$/, /^\/robots\.txt$/, /^\/sitemap\.xml$/];
const isLandingPath = (path) => LANDING_PATHS.some((re) => re.test(path));

// Returns { errors, warnings } for a production start. Errors stop the server: without them,
// people could sign up and never get their confirmation email.
function productionCheck({ emailMode }) {
  const errors = [];
  const warnings = [];
  const base = process.env.BASE_URL || '';
  if (!/^https:\/\/[^/]+/.test(base)) errors.push('BASE_URL must be your public https:// address (it goes in the confirmation links).');
  if (emailMode === 'preview') errors.push('No email provider is set. Set RESEND_API_KEY (or SMTP_HOST and friends), or confirmation emails will never be sent.');
  if (!process.env.EMAIL_FROM) errors.push('EMAIL_FROM must be an address on a domain you have verified with your email provider.');
  if (!process.env.ADMIN_PASSWORD) warnings.push('ADMIN_PASSWORD is not set, so /admin/waitlist is off and you can only read sign-ups from the data file.');
  if (!process.env.DATA_FILE) warnings.push('DATA_FILE is not set. Point it at a persistent disk (for example /data/kruux.db) or sign-ups are lost on redeploy.');
  if (!landingOnly() && !process.env.ENCRYPTION_KEY) warnings.push('ENCRYPTION_KEY is not set, so a key file was generated next to the data file. Set ENCRYPTION_KEY (64 hex characters) so stored API keys survive a move.');
  if (!process.env.WAITLIST_NOTIFY) warnings.push('WAITLIST_NOTIFY is not set, so you won’t get an email when someone confirms.');
  return { errors, warnings };
}

module.exports = { landingOnly, isProduction, isLandingPath, productionCheck };
