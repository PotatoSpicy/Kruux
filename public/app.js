// Load a chosen CSV file into the paste box.
document.querySelectorAll('input[type=file][data-csv-target]').forEach((input) => {
  input.addEventListener('change', async () => {
    const file = input.files[0];
    if (file) document.getElementById(input.dataset.csvTarget).value = await file.text();
  });
});

// Confirm destructive forms.
document.querySelectorAll('form[data-confirm]').forEach((form) => {
  form.addEventListener('submit', (e) => { if (!window.confirm(form.dataset.confirm)) e.preventDefault(); });
});

// Prevent double-submits (double emails).
document.querySelectorAll('form:not([data-async])').forEach((form) => {
  form.addEventListener('submit', (e) => {
    if (e.defaultPrevented) return;
    setTimeout(() => form.querySelectorAll('button').forEach((b) => { b.disabled = true; }), 0);
  });
});

// Landing-page demo: choose a step on the sequence and a tone, read the draft.
(function demo() {
  const dataEl = document.getElementById('demo-data');
  if (!dataEl) return;
  const drafts = JSON.parse(dataEl.textContent);
  const subject = document.getElementById('demo-subject');
  const body = document.getElementById('demo-body');
  const steps = [...document.querySelectorAll('.trail-demo .step')];
  const traveler = document.querySelector('.trail-demo .traveler');
  let step = 0;
  let tone = 'warm';

  function render() {
    const d = drafts[tone][step];
    subject.textContent = d.subject;
    body.textContent = d.body;
    for (const el of [subject, body]) { el.classList.remove('swap'); void el.offsetWidth; el.classList.add('swap'); }
    steps.forEach((s, i) => s.setAttribute('aria-pressed', String(i === step)));
    const mark = steps[step].querySelector('.mark');
    traveler.style.transform = `translateX(${mark.getAttribute('cx')}px)`;
  }

  steps.forEach((el, i) => {
    el.addEventListener('click', () => { step = i; render(); });
    el.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); step = i; render(); }
      if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
        e.preventDefault();
        step = Math.max(0, Math.min(steps.length - 1, i + (e.key === 'ArrowRight' ? 1 : -1)));
        steps[step].focus();
        render();
      }
    });
  });
  document.querySelectorAll('#demo-tone input').forEach((r) => r.addEventListener('change', () => { tone = r.value; render(); }));
})();

// Send the browser's time zone with sign-up and login, so reminders follow the user's calendar day.
try {
  const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
  document.querySelectorAll('[data-detect-tz]').forEach((el) => { el.value = tz; });
} catch (e) { /* older browsers: the server falls back to UTC */ }

// Templates page: one tone switch for every template, and a copy button on each.
const tpl = document.querySelector('.tpl');
if (tpl) {
  document.querySelectorAll('#tpl-tone input').forEach((r) => r.addEventListener('change', () => { tpl.dataset.tone = r.value; }));
  document.querySelectorAll('[data-copy]').forEach((btn) => btn.addEventListener('click', async () => {
    const letter = btn.closest('.tpl-letter');
    const text = `Subject: ${letter.querySelector('.tpl-subject').textContent}\n\n${letter.querySelector('.tpl-body').textContent}`;
    try { await navigator.clipboard.writeText(text); btn.textContent = 'Copied'; }
    catch (e) { btn.textContent = 'Select the text to copy'; }
    setTimeout(() => { btn.textContent = 'Copy email'; }, 2000);
  }));
}
