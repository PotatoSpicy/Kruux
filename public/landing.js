// Landing page: the invoice field behind the hero, the tone sample, and the waitlist forms.
import * as THREE from 'three';

const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;

// ---------------------------------------------------------------------------
// Background: a tilted sheet of invoices. A slow wave turns some of them over,
// and the ones that turn are paid (canary). Nothing else moves.
// ---------------------------------------------------------------------------
function invoiceField(canvas) {
  let renderer;
  try {
    renderer = new THREE.WebGLRenderer({ canvas, antialias: true, powerPreference: 'low-power' });
  } catch {
    return; // No WebGL: the section's flat blue is the fallback.
  }
  const BG = new THREE.Color('#1f2ab0');
  const TILE = new THREE.Color('#2b38c6');
  const PAID = new THREE.Color('#f5e7a1');
  renderer.setClearColor(BG);
  renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));

  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(32, 1, 0.1, 200);
  camera.position.set(0, 0, 34);

  const COLS = 34;
  const ROWS = 20;
  const W = 0.78; // invoice proportions, roughly A4 on its side
  const H = 1.0;
  const GAP = 0.42;
  const count = COLS * ROWS;
  const mesh = new THREE.InstancedMesh(new THREE.PlaneGeometry(W, H), new THREE.MeshBasicMaterial({ side: THREE.DoubleSide }), count);
  const sheet = new THREE.Group();
  sheet.rotation.set(-0.95, 0, -0.32);
  sheet.position.set(5, -1.5, 0);
  sheet.add(mesh);
  scene.add(sheet);

  // Seeded randomness so the field looks the same on every visit.
  let seed = 7;
  const rand = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  const tiles = [];
  for (let r = 0; r < ROWS; r++) {
    for (let c = 0; c < COLS; c++) {
      tiles.push({
        x: (c - COLS / 2) * (W + GAP),
        y: (r - ROWS / 2) * (H + GAP),
        delay: c * 0.55 + r * 0.3 + rand() * 4, // the wave travels across the sheet, a little ragged
        paid: rand() < 0.42, // not every invoice is paid on this pass
      });
    }
  }

  const PERIOD = 34; // seconds between waves
  const dummy = new THREE.Object3D();
  const smooth = (a, b, x) => { const t = Math.min(1, Math.max(0, (x - a) / (b - a))); return t * t * (3 - 2 * t); };

  function draw(time) {
    tiles.forEach((tile, i) => {
      const phase = (((time * 0.9 - tile.delay) % PERIOD) + PERIOD) % PERIOD;
      // Turn over, stay paid for a while, then quietly return to the pile.
      const flip = tile.paid ? smooth(0, 1.1, phase) - smooth(9, 10.1, phase) : 0;
      dummy.position.set(tile.x, tile.y, flip * 0.35);
      dummy.rotation.set(0, flip * Math.PI, 0);
      dummy.updateMatrix();
      mesh.setMatrixAt(i, dummy.matrix);
      mesh.setColorAt(i, flip > 0.5 ? PAID : TILE);
    });
    mesh.instanceMatrix.needsUpdate = true;
    mesh.instanceColor.needsUpdate = true;
    renderer.render(scene, camera);
  }

  function resize() {
    const { clientWidth: w, clientHeight: h } = canvas;
    if (!w || !h) return;
    renderer.setSize(w, h, false);
    camera.aspect = w / h;
    // Keep the sheet filling narrow screens too.
    camera.position.z = w / h < 1 ? 46 : 34;
    camera.updateProjectionMatrix();
  }

  resize();
  // A frozen moment mid-wave, so the still version still shows some paid invoices.
  const STILL = 21;
  if (reduceMotion) {
    draw(STILL);
    new ResizeObserver(() => { resize(); draw(STILL); }).observe(canvas);
    return;
  }

  let visible = true;
  let start = performance.now() - STILL * 1000;
  let frozenAt = 0;
  new IntersectionObserver(([e]) => { visible = e.isIntersecting; }).observe(canvas);
  new ResizeObserver(resize).observe(canvas);
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) frozenAt = performance.now();
    else if (frozenAt) start += performance.now() - frozenAt; // resume where it left off
  });
  renderer.setAnimationLoop((now) => {
    if (visible && !document.hidden) draw((now - start) / 1000);
  });
}

const canvas = document.querySelector('.field-canvas');
if (canvas) invoiceField(canvas);

// ---------------------------------------------------------------------------
// Tone sample: the same late invoice, three ways.
// ---------------------------------------------------------------------------
(function toneSample() {
  const dataEl = document.getElementById('sample-data');
  if (!dataEl) return;
  const drafts = JSON.parse(dataEl.textContent);
  const subject = document.getElementById('sample-subject');
  const body = document.getElementById('sample-body');
  document.querySelectorAll('#sample-tone input').forEach((input) => input.addEventListener('change', () => {
    const d = drafts[input.value];
    subject.textContent = d.subject;
    body.textContent = d.body;
    for (const el of [subject, body]) { el.classList.remove('swap'); void el.offsetWidth; el.classList.add('swap'); }
  }));
})();

// ---------------------------------------------------------------------------
// Waitlist forms: submit in place. On the Node server they post to /waitlist
// (which emails a confirmation link). On the static GitHub Pages build they add
// a row to the Supabase waitlist table directly; visitors can insert, never read.
// ---------------------------------------------------------------------------
const DONE = 'You’re on the list. We’ll email you once when early access opens.';
const EMAIL_RE = /^[^\s@<>"]{1,64}@[^\s@<>"]+\.[a-z]{2,}$/i;

async function submitToServer(form) {
  const res = await fetch(form.action, {
    method: 'POST',
    headers: { Accept: 'application/json', 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(new FormData(form)),
  });
  return res.json();
}

async function submitToSupabase(form) {
  const data = new FormData(form);
  const email = String(data.get('email') || '').trim().toLowerCase();
  if (data.get('company')) return { ok: true, message: DONE }; // honeypot: bots get the same answer and nothing is stored
  if (!EMAIL_RE.test(email) || email.length > 254) return { ok: false, message: 'Enter a full email address, like you@yourstudio.com.' };
  const res = await fetch(form.dataset.endpoint, {
    method: 'POST',
    headers: { apikey: form.dataset.key, 'Content-Type': 'application/json', Prefer: 'return=minimal' },
    body: JSON.stringify({ email, source: String(data.get('source') || '').slice(0, 40) }),
  });
  // 409 means the address is already on the list. Same answer, so the form can't be used to look people up.
  if (res.status === 201 || res.status === 409) return { ok: true, message: DONE };
  if (res.status === 400) return { ok: false, message: 'Enter a full email address, like you@yourstudio.com.' };
  return { ok: false, message: 'We couldn’t add you just now. Try again in a minute.' };
}

document.querySelectorAll('form.join').forEach((form) => {
  const note = form.querySelector('.join-note');
  const button = form.querySelector('button');
  const remote = Boolean(form.dataset.endpoint);
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    button.disabled = true;
    form.classList.remove('is-error');
    note.textContent = 'Sending…';
    try {
      const out = await (remote ? submitToSupabase(form) : submitToServer(form));
      note.textContent = out.message;
      if (out.ok) {
        form.classList.add('is-done');
        form.querySelector('input[type=email]').readOnly = true;
        button.textContent = remote ? 'Added' : 'Link sent';
        return;
      }
      form.classList.add('is-error');
    } catch {
      form.classList.add('is-error');
      note.textContent = 'We couldn’t reach Kruux. Check your connection and try again.';
    }
    button.disabled = false;
  });
});
