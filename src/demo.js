// Sample content for the landing page: the real drafting engine's output for one sample invoice.
// Shared by the server and the static GitHub Pages build.
const scheduler = require('./scheduler');
const plans = require('./plans');
const { templateDraft, buildContext, TONES } = require('./ai');
const { today, addDays } = require('./dates');

function demoDrafts() {
  const sequence = scheduler.DEFAULT_SEQUENCE;
  const user = { name: 'Maya Chen', businessName: 'Chen Studio' };
  const drafts = {};
  for (const tone of Object.keys(TONES)) {
    const client = { name: 'Harbor Dental', contactName: 'Priya Nair', tone };
    drafts[tone] = sequence.map((step, i) => {
      const invoice = { number: 'INV-2041', amount: 1850, currency: 'USD', dueDate: addDays(today(), -step.offset), paymentUrl: '' };
      const history = sequence.slice(0, i).map((s) => ({ sentAt: today(), subject: s.label }));
      return templateDraft(buildContext({ user, client, invoice, step, history }));
    });
  }
  return { sequence, demo: { to: 'Priya Nair, Harbor Dental', company: 'Harbor Dental', invoice: 'INV-2041', amount: '$1,850', drafts } };
}

// The landing page shows one moment of that sequence: the reminder for an invoice 7 days late, in each tone.
function landingDemo() {
  const { sequence, demo } = demoDrafts();
  const i = Math.max(0, sequence.findIndex((s) => s.offset === 7));
  return { price: plans.PRICE, freeLimit: plans.FREE_OPEN_INVOICES, demo: { ...demo, drafts: Object.fromEntries(Object.entries(demo.drafts).map(([tone, list]) => [tone, list[i]])) } };
}

module.exports = { landingDemo };
