const $ = (id) => document.getElementById(id);
const form = $('photo-form');
const btn = $('submit-btn');
const TYPES = ['image/jpeg', 'image/png', 'image/webp'];
let config = { maxFiles: 50, maxFileBytes: 20 * 1024 * 1024, turnstileSiteKey: '' };
let turnstileToken = '';
let widgetId;
let botCheckBlocked = false;
// The upload in progress. Kept after a failure so it can continue from there.
let session = null;

// ---- Bot check --------------------------------------------------------------

function setBotCheckBlocked(blocked) {
  botCheckBlocked = blocked;
  $('turnstile').hidden = blocked;
  $('turnstile-blocked').hidden = !blocked;
}

const turnstileScript = new Promise((resolve, reject) => {
  const script = document.querySelector('script[src*="turnstile"]');
  if (window.turnstile) return resolve();
  script.addEventListener('load', resolve);
  script.addEventListener('error', reject);
});

async function setUp() {
  const res = await fetch('/api/config');
  if (!res.ok) throw new Error('No settings');
  config = await res.json();
  if (!config.turnstileSiteKey) return;
  // Some blockers leave the request hanging. If it does arrive late, the check still appears.
  const slow = setTimeout(() => setBotCheckBlocked(true), 15000);
  await turnstileScript;
  clearTimeout(slow);
  setBotCheckBlocked(false);
  widgetId = turnstile.render('#turnstile', {
    sitekey: config.turnstileSiteKey,
    theme: 'dark',
    callback: (t) => (turnstileToken = t),
    'expired-callback': () => (turnstileToken = ''),
  });
}
turnstileScript.catch(() => {}); // handled where it is awaited
setUp().catch(() => setBotCheckBlocked(true));

// ---- The form ---------------------------------------------------------------

form.photos.addEventListener('change', () => {
  const box = $('previews');
  box.querySelectorAll('img').forEach((img) => URL.revokeObjectURL(img.src));
  box.replaceChildren(
    ...[...form.photos.files].slice(0, 60).map((f) => {
      const img = new Image();
      img.src = URL.createObjectURL(f);
      img.alt = f.name;
      return img;
    })
  );
  const n = form.photos.files.length;
  $('file-hint').textContent = n
    ? `${n} photo${n === 1 ? '' : 's'} selected.`
    : 'Up to 50 photos, 20 MB each. JPEG, PNG or WebP.';
});

/** The first problem as [message, field], or null. */
function validate() {
  const files = [...form.photos.files];
  if (!form.name.value.trim()) return ['Please enter your name.', form.name];
  if (!/^[a-z0-9/]*$/i.test(form.callsign.value.trim())) return ['Please enter one callsign, using only letters, numbers and /.', form.callsign];
  if (!form.email.checkValidity() || !form.email.value) return ['Please enter a valid email address.', form.email];
  if (!form.event.value.trim()) return ['Please tell us which event the photos are from.', form.event];
  if (!files.length) return ['Please choose at least one photo.', form.photos];
  if (files.length > config.maxFiles) return [`Please choose ${config.maxFiles} photos or fewer.`, form.photos];
  const bad = files.find((f) => !TYPES.includes(f.type));
  if (bad) return [`${bad.name} isn't a JPEG, PNG or WebP photo.`, form.photos];
  const big = files.find((f) => f.size > config.maxFileBytes);
  if (big) return [`${big.name} is larger than 20 MB.`, form.photos];
  if (!form.consent.checked) return ['Please confirm you have permission to share these photos.', form.consent];
  if (botCheckBlocked) return ["The bot check couldn't load, so the photos can't be sent from here. See the note above the button.", null];
  if (config.turnstileSiteKey && !turnstileToken) return ['Please complete the bot check.', null];
  return null;
}

function showError(message, field) {
  $('error').textContent = message;
  form.querySelectorAll('[aria-invalid]').forEach((f) => {
    f.removeAttribute('aria-invalid');
    f.removeAttribute('aria-describedby');
  });
  if (!field) return;
  field.setAttribute('aria-invalid', 'true');
  field.setAttribute('aria-describedby', 'error');
  field.focus();
}

const lockFields = (locked) => form.querySelectorAll('input, textarea').forEach((f) => (f.disabled = locked));

// ---- Sending ----------------------------------------------------------------

class RequestError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status; // 0 = never got an answer
  }
}

async function call(url, options) {
  let res;
  try {
    res = await fetch(url, options);
  } catch {
    throw new RequestError('The connection was lost.', 0);
  }
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new RequestError(body.error || `The server answered with an error (HTTP ${res.status}).`, res.status);
  return body;
}

/** Repeats a request that is safe to repeat while the connection or server is having trouble. */
async function callWithRetry(url, options) {
  for (const wait of [1000, 3000, 8000]) {
    try {
      return await call(url, options);
    } catch (err) {
      if (err.status !== 0 && err.status < 500) throw err;
      await new Promise((r) => setTimeout(r, wait));
    }
  }
  return call(url, options);
}

async function start(files) {
  const { id, token } = await call('/api/submissions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name: form.name.value,
      callsign: form.callsign.value,
      email: form.email.value,
      event: form.event.value,
      event_date: form.event_date.value,
      notes: form.notes.value,
      file_count: files.length,
      consent: form.consent.checked,
      turnstile: turnstileToken,
    }),
  });
  return { url: `/api/submissions/${id}`, qs: `token=${encodeURIComponent(token)}`, files, next: 0, skipped: [] };
}

async function sendAll(s) {
  const total = s.files.length;
  for (; s.next < total; s.next++) {
    const file = s.files[s.next];
    $('status-text').textContent = `Uploading photo ${s.next + 1} of ${total}…`;
    $('progress').value = s.next;
    try {
      await callWithRetry(`${s.url}/files?${s.qs}&n=${s.next + 1}&name=${encodeURIComponent(file.name)}`, {
        method: 'PUT',
        headers: { 'Content-Type': file.type },
        body: file,
      });
    } catch (err) {
      // Something wrong with this one file: leave it out and carry on.
      if (![413, 415].includes(err.status)) throw err;
      s.skipped.push(file.name);
    }
  }
  $('progress').value = total;
  if (s.skipped.length === total) throw new RequestError("None of these files could be read as photos.", 415);
  $('status-text').textContent = 'Finishing…';
  return callWithRetry(`${s.url}/complete?${s.qs}`, { method: 'POST' });
}

const warnBeforeLeaving = (e) => e.preventDefault();

function showDone(count, skipped) {
  form.hidden = true;
  $('done').hidden = false;
  $('done-text').textContent =
    `We received ${count} photo${count === 1 ? '' : 's'}. An officer will review ${count === 1 ? 'it' : 'them'} and choose photos for the gallery.` +
    (skipped.length ? ` These files couldn't be read as photos and were left out: ${skipped.join(', ')}.` : '');
  $('done-title').focus();
}

/** Back to an editable form that starts a new submission. */
function startOver() {
  session = null;
  btn.textContent = 'Upload Photos';
  $('start-over').hidden = true;
  $('status').hidden = true;
  lockFields(false);
  if (widgetId !== undefined) {
    turnstile.reset(widgetId);
    turnstileToken = '';
  }
}

$('start-over').addEventListener('click', () => {
  startOver();
  showError('');
  form.photos.focus();
});

form.addEventListener('submit', async (e) => {
  e.preventDefault();
  const problem = session ? null : validate();
  showError(...(problem ?? ['']));
  if (problem) return;

  btn.disabled = true;
  $('start-over').hidden = true;
  lockFields(true);
  $('status').hidden = false;
  window.addEventListener('beforeunload', warnBeforeLeaving);
  try {
    if (!session) {
      $('status-text').textContent = 'Starting upload…';
      $('progress').value = 0;
      session = await start([...form.photos.files]);
      $('progress').max = session.files.length;
    }
    const { count } = await sendAll(session);
    showDone(count, session.skipped);
  } catch (err) {
    if (session && (err.status === 0 || err.status >= 500)) {
      // What was sent is safe on the server, so offer to continue.
      $('status-text').textContent = `${session.next - session.skipped.length} of ${session.files.length} photos sent.`;
      btn.textContent = 'Continue Upload';
      $('start-over').hidden = false;
      showError(`${err.message} Your photos so far are saved. Check your connection, then click “Continue Upload”.`);
    } else {
      startOver();
      showError(err.message);
    }
    btn.disabled = false;
    btn.focus();
  } finally {
    window.removeEventListener('beforeunload', warnBeforeLeaving);
  }
});
