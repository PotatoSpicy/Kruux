// Drafts reminder emails. Uses Claude when ANTHROPIC_API_KEY is set, otherwise solid templates.
const { pretty, daysBetween, today } = require('./dates');
const plans = require('./plans');
const insights = require('./insights');

const TONES = {
  warm: 'Warm and friendly, like a freelancer writing to a client they like. Light, personable, appreciative.',
  neutral: 'Professional and courteous. Clear and businesslike without being cold.',
  direct: 'Brief and direct. Polite but no small talk; gets straight to the point.',
};

const { money, plural } = require('./format');

// A late fee is only ever mentioned when the user has said their terms include one, the invoice
// is overdue, and the step is firm (4 or 5).
function lateFee(user, invoice, firmness, daysOverdue) {
  const f = user.lateFee;
  if (!f || !(Number(f.value) > 0) || daysOverdue <= 0 || firmness < 4) return null;
  const amount = f.kind === 'flat' ? Number(f.value) : Math.round(invoice.amount * Number(f.value)) / 100;
  return f.kind === 'flat' ? `a late fee of ${money(amount, invoice.currency)}, as set out in my payment terms`
    : `a late fee of ${f.value}% (${money(amount, invoice.currency)}), as set out in my payment terms`;
}

function buildContext({ user, client, invoice, step, history }) {
  const daysOverdue = daysBetween(invoice.dueDate, today());
  const firstContact = !history.length;
  const tone = client.id ? insights.toneFor(client) : (TONES[client.tone] ? client.tone : 'warm');
  const firmness = firstContact ? Math.min(step.firmness, 3) : step.firmness;
  return {
    sender_name: user.fromName || user.name || '',
    business_name: user.businessName || '',
    signature: user.signature || `${user.fromName || user.name || ''}${user.businessName ? '\n' + user.businessName : ''}`.trim(),
    client_company: client.name,
    client_contact_first_name: (client.contactName || '').split(' ')[0] || null,
    invoice_number: invoice.number,
    amount: money(invoice.amount, invoice.currency),
    issue_date: invoice.issueDate ? pretty(invoice.issueDate) : null,
    due_date: pretty(invoice.dueDate),
    timing: daysOverdue < 0 ? `due in ${plural(-daysOverdue, 'day')}` : daysOverdue === 0 ? 'due today' : `${plural(daysOverdue, 'day')} overdue`,
    payment_link: invoice.paymentUrl || invoice.clientPageUrl || null,
    payment_link_is_invoice_page: Boolean(invoice.clientPageUrl && !invoice.paymentUrl),
    client_reply_link: invoice.clientPageUrl && invoice.paymentUrl ? invoice.clientPageUrl : null,
    late_fee: lateFee(user, invoice, firmness, daysOverdue),
    reminder_stage: step.label,
    // Never open with a "final notice" if this is the first email the client gets about it.
    firmness_1_to_5: firmness,
    first_contact_about_this_invoice: firstContact,
    previous_reminders_sent: history.map((h) => ({ sent: h.sentAt?.slice(0, 10), subject: h.subject })),
    tone: TONES[tone] || TONES.warm,
    tone_key: TONES[tone] ? tone : 'warm',
    notes_about_this_client: client.notes || null,
  };
}

const SYSTEM = `You write payment-reminder emails on behalf of a freelancer or small agency, to their client.
Rules:
- Plain text, 50-130 words. Human, polite, never passive-aggressive.
- Match the requested tone and firmness (1 = gentle heads-up, 5 = clear final request asking for a payment date). Even at 5, stay courteous.
- Use ONLY the facts provided. Never invent late fees, interest, legal action, deadlines or consequences.
- If late_fee is given, mention it once, plainly and without threat. If it is null, never mention fees.
- If this is not the first reminder, acknowledge it briefly and don't repeat earlier wording.
- If a payment link is provided, put it on its own line. If payment_link_is_invoice_page is true, introduce it as the page to view the invoice, pay, or say when payment is coming.
- If client_reply_link is given, add one short line near the end inviting them to use it if they've already paid or need more time, with the link on its own line.
- Offer to resend the invoice or help if something is blocking payment.
- Greet the contact by first name if given, otherwise use a neutral greeting.
- End with the signature exactly as given.
Respond with ONLY a JSON object: {"subject": "...", "body": "..."}`;

async function callClaude(ctx) {
  const res = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: {
      'x-api-key': process.env.ANTHROPIC_API_KEY,
      'anthropic-version': '2023-06-01',
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      model: process.env.ANTHROPIC_MODEL || 'claude-haiku-5-5',
      max_tokens: 700,
      system: SYSTEM,
      messages: [{ role: 'user', content: `Write the reminder email for this situation:\n${JSON.stringify(ctx, null, 2)}` }],
    }),
    signal: AbortSignal.timeout(30000),
  });
  if (!res.ok) throw new Error(`Anthropic API ${res.status}: ${(await res.text()).slice(0, 200)}`);
  const json = await res.json();
  const text = (json.content || []).map((c) => c.text || '').join('');
  const match = text.match(/\{[\s\S]*\}/);
  if (!match) throw new Error('No JSON in model response');
  const out = JSON.parse(match[0]);
  if (!out.subject || !out.body) throw new Error('Model response missing subject/body');
  return { subject: String(out.subject).trim(), body: String(out.body).trim() };
}

// Three genuinely different voices x five firmness levels. Used when no AI key is set, or if the AI call fails.
function templateDraft(ctx) {
  const t = ctx.tone_key || 'warm';
  const f = ctx.firmness_1_to_5;
  const n = ctx.invoice_number;
  const prior = (ctx.previous_reminders_sent || []).length;
  const first = ctx.client_contact_first_name;
  const hi = first ? (t === 'neutral' ? `Hello ${first},` : `Hi ${first},`) : t === 'warm' ? 'Hi there,' : 'Hello,';
  const ref = `invoice ${n} for ${ctx.amount}`;
  const Ref = `Invoice ${n} for ${ctx.amount}`;
  const link = !ctx.payment_link ? '' : ctx.payment_link_is_invoice_page
    ? `${{ warm: 'You can view the invoice and pay here, or let me know when it\'s coming:', neutral: 'You can view and pay the invoice here, or tell me when payment is scheduled:', direct: 'View and pay, or give a payment date:' }[t]}\n${ctx.payment_link}`
    : `You can pay here:\n${ctx.payment_link}`;
  const replyLine = ctx.client_reply_link ? `${{ warm: 'Already paid, or need a few more days? You can let me know in one click here:', neutral: 'If it is already paid or you need more time, you can let me know here:', direct: 'Already paid or need more time? Tell me here:' }[t]}\n${ctx.client_reply_link}` : '';
  const fee = ctx.late_fee ? `Please note that ${ctx.late_fee} now applies.` : '';
  const earlier = prior >= 2 ? "I've reached out a couple of times already" : prior === 1 ? "I've reached out once already" : '';

  const opener = {
    warm: ['Hope all is well on your end!', 'Hope your week is going well.', 'Hope things are good with you.', '', ''][f - 1],
    neutral: ['', '', '', '', ''][f - 1],
    direct: ['', '', '', '', ''][f - 1],
  }[t];

  const S = [
    { subject: `Invoice ${n} is due ${ctx.due_date}`,
      core: { warm: `Just a quick heads-up that ${ref} is due on ${ctx.due_date}.`,
              neutral: `This is a reminder that ${ref} is due on ${ctx.due_date}.`,
              direct: `${Ref} is due ${ctx.due_date}.` },
      help: { warm: "If you need me to resend it or anything's missing, just reply here.", neutral: 'Please let me know if you need a copy of the invoice.', direct: '' } },
    { subject: `Checking in on invoice ${n}`,
      core: { warm: `${Ref} was due on ${ctx.due_date}, and I wanted to make sure it hadn't slipped through the cracks.`,
              neutral: `${Ref} was due on ${ctx.due_date} and is still showing as unpaid.`,
              direct: `${Ref} was due ${ctx.due_date} and hasn't been paid yet.` },
      help: { warm: "If it's already on its way, thank you, and please ignore this.", neutral: 'If payment has already been sent, thank you, and please disregard this note.', direct: 'If it is already paid, ignore this.' } },
    { subject: `Following up on invoice ${n}`,
      core: { warm: `I'm following up on ${ref}, which is now ${ctx.timing}. When do you think I can expect payment?`,
              neutral: `I'm following up on ${ref}, which is now ${ctx.timing}. Could you let me know when payment will be made?`,
              direct: `${Ref} is now ${ctx.timing}. When will it be paid?` },
      help: { warm: "If it's stuck in an approval process or something's off with the invoice, I'm happy to help sort it out.", neutral: 'If there is a problem with the invoice, let me know and I will correct it.', direct: '' } },
    { subject: `Invoice ${n} is ${ctx.timing}`,
      core: { warm: `I still haven't received payment for ${ref}, now ${ctx.timing}${earlier ? `, and ${earlier}` : ''}. I'd really appreciate it if you could arrange payment this week, or reply with a date I can expect it.`,
              neutral: `Payment for ${ref} is now ${ctx.timing}${earlier ? `, and ${earlier}` : ''}. Please arrange payment this week, or reply with an expected payment date.`,
              direct: `${Ref} is ${ctx.timing}. Please pay it this week or reply with a payment date.` },
      help: { warm: 'If someone else handles payments, could you point me to them?', neutral: 'If payments are handled by someone else, please forward this to them or send me their details.', direct: 'If someone else handles payments, please forward this to them.' } },
    { subject: `Final reminder: invoice ${n}`,
      core: { warm: `This is my last reminder about ${ref}, which is now ${ctx.timing}. Could you arrange payment, or reply with a firm payment date, so we can close this out?`,
              neutral: `This is a final reminder that ${ref} is now ${ctx.timing}. Please arrange payment or confirm a firm payment date by reply.`,
              direct: `Final reminder: ${ref} is ${ctx.timing}. Please pay now or reply with a firm payment date.` },
      help: { warm: `I've really valued working with ${ctx.client_company} and would like to get this settled. If anything is blocking payment, tell me and I'll help.`, neutral: 'If anything is preventing payment, please let me know so we can resolve it.', direct: '' } },
  ][Math.min(5, Math.max(1, f)) - 1];

  const signoff = { warm: 'Thanks so much,', neutral: 'Thank you,', direct: 'Thanks,' }[t];
  const parts = [hi, [opener, S.core[t], fee].filter(Boolean).join(' '), link, S.help[t], replyLine, `${signoff}\n${ctx.signature}`].filter(Boolean);
  return { subject: S.subject, body: parts.join('\n\n') };
}

async function draftReminder(args) {
  // Each reminder links to the invoice's client page (pay, "I've paid", "I'll pay by..."), unless switched off.
  if (args.invoice.id && args.user.clientPage !== false) {
    const portal = require('./portal');
    args = { ...args, invoice: { ...args.invoice, clientPageUrl: portal.urlFor(args.invoice) } };
  }
  const ctx = buildContext(args);
  let draft, aiGenerated = false;
  // Claude-written drafts are a paid feature; the free plan uses the templates.
  if (process.env.ANTHROPIC_API_KEY && plans.isPaid(args.user)) {
    try { draft = await callClaude(ctx); aiGenerated = true; }
    catch (e) { console.error('[ai] Draft failed, falling back to template:', e.message); }
  }
  if (!draft) draft = templateDraft(ctx);
  if (ctx.payment_link && !draft.body.includes(ctx.payment_link)) draft.body += `\n\n${ctx.payment_link_is_invoice_page ? 'View and pay the invoice' : 'Pay online'}: ${ctx.payment_link}`;
  if (ctx.client_reply_link && !draft.body.includes(ctx.client_reply_link)) draft.body += `\n\nAlready paid, or need more time? ${ctx.client_reply_link}`;
  return { ...draft, aiGenerated };
}

module.exports = { draftReminder, templateDraft, buildContext, money, TONES, lateFee };
