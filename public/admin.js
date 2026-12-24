const $ = (id) => document.getElementById(id);
let albums = [];
let photosUrl = '';
let openAlbum = null;
let editor = null; // the album editor on screen, see albumEditor()
let submissions = [];

// ---- Requests -----------------------------------------------------------------

// Every admin request goes through here. When the login has run out,
// Cloudflare Access answers with a redirect to its sign-in page.
async function adminFetch(path, options = {}) {
  let res;
  try {
    res = await fetch('/admin/api' + path, { ...options, redirect: 'manual' });
  } catch {
    throw new Error('The connection was lost.');
  }
  if (res.type === 'opaqueredirect') throw new Error('Your login has expired. Reload this page to sign in again.');
  if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || 'HTTP ' + res.status);
  return res;
}

async function api(method, path, body) {
  const res = await adminFetch(path, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  return res.json().catch(() => ({}));
}

// ---- Helpers ------------------------------------------------------------------

const el = (tag, props = {}, ...children) => {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (key.startsWith('aria-') || key === 'role') node.setAttribute(key, value);
    else node[key] = value;
  }
  node.append(...children.flat().filter((c) => c != null && c !== false));
  return node;
};

function flash(msg) {
  $('flash').textContent = msg;
  $('flash').hidden = !msg;
}

const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

// The date here, not in UTC, which is already tomorrow in the evening.
function today() {
  const d = new Date();
  return [d.getFullYear(), d.getMonth() + 1, d.getDate()].map((n) => String(n).padStart(2, '0')).join('-');
}

// A caption made from a photo's file name: "Field_Day-antenna.jpg" -> "Field Day antenna".
// Stored names lose the suffix "Add photos" gives them (-9f777cda). Returns '' for camera names like IMG_4521.
function captionFromName(p) {
  let text = p.original_name ? p.original_name.replace(/\.[^.]*$/, '') : p.file.replace(/-[0-9a-f]{8}$/, '');
  text = text.replace(/[_-]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!text || /^(img|dsc[nf]?|pxl|mvimg|photo|image|dcim|p)(\s*\d.*)?$/i.test(text) || /^[\d\s]+$/.test(text)) return '';
  return text[0].toUpperCase() + text.slice(1);
}

const thumbUrl = (slug, file) => `${photosUrl}/albums/${slug}/t/${file}.webp`;

// ---- Tabs and start -------------------------------------------------------------

const tabs = [...document.querySelectorAll('[role=tab]')];
function selectTab(tab) {
  for (const t of tabs) {
    const on = t === tab;
    t.setAttribute('aria-selected', on);
    t.tabIndex = on ? 0 : -1;
    $(t.getAttribute('aria-controls')).hidden = !on;
  }
}
tabs.forEach((tab, i) => {
  tab.addEventListener('click', () => selectTab(tab));
  tab.addEventListener('keydown', (e) => {
    const to = { ArrowRight: i + 1, ArrowLeft: i - 1, Home: 0, End: tabs.length - 1 }[e.key];
    if (to === undefined) return;
    e.preventDefault();
    const next = tabs[(to + tabs.length) % tabs.length];
    selectTab(next);
    next.focus();
  });
});

async function start() {
  // Each tab loads by itself, so trouble with one doesn't close the other.
  const results = await Promise.allSettled([loadAlbums(), loadReview()]);
  const errors = [...new Set(results.filter((r) => r.status === 'rejected').map((r) => r.reason.message))];
  if (errors.length) {
    $('load-error').textContent = errors.join(' ');
    $('load-error').hidden = false;
  }
  if (results.every((r) => r.status === 'rejected')) return;
  $('app').hidden = false;
  $('toolbar').hidden = false;
}

// ---- Publishing -----------------------------------------------------------------

async function publish(auto = false) {
  clearTimeout(publishTimer);
  publishTimer = undefined;
  try {
    const out = await api('POST', '/rebuild');
    flash(out.message);
  } catch (err) {
    flash((auto ? 'Saved, but the site rebuild failed: ' : 'Rebuild failed: ') + err.message);
  }
}
$('rebuild-btn').addEventListener('click', () => publish());

// After a delete the website still shows the photo's place, so it is rebuilt
// without asking. The short wait turns several deletes into one rebuild.
let publishTimer;
function publishSoon() {
  clearTimeout(publishTimer);
  publishTimer = setTimeout(() => publish(true), 6000);
}
window.addEventListener('pagehide', () => {
  if (publishTimer) fetch('/admin/api/rebuild', { method: 'POST', keepalive: true });
});

const deletedMessage = (what, out) =>
  `${what} deleted. The website will be rebuilt in a moment.` +
  (out.cachePurged ? '' : ' Anyone with a direct link may still see the picture until saved copies expire.');

// ---- Review: previews -------------------------------------------------------------

// Each preview makes the server open the full original, so only a few load at once.
const previews = new Map(); // upload id -> promise of a blob URL
const queue = [];
let loading = 0;

function preview(uploadId) {
  if (!previews.has(uploadId)) {
    previews.set(uploadId, new Promise((resolve, reject) => {
      queue.push(async () => {
        try {
          const res = await adminFetch(`/uploads/${uploadId}/preview`);
          resolve(URL.createObjectURL(await res.blob()));
        } catch (err) {
          previews.delete(uploadId); // try again next time
          reject(err);
        }
      });
      runQueue();
    }));
  }
  return previews.get(uploadId);
}

async function runQueue() {
  if (loading >= 3 || !queue.length) return;
  loading++;
  await queue.shift()();
  loading--;
  runQueue();
}

// ---- Review: submissions waiting ----------------------------------------------------

// What the officer has chosen on each submission. Kept apart from the page so
// that reloading the list never changes a tick, an album or a new title.
const choices = new Map();

function choiceFor(s) {
  if (!choices.has(s.id)) {
    choices.set(s.id, { dropped: new Set(), errors: new Map(), album: '', title: s.event, date: s.event_date || today(), busy: false, status: '', refresh() {} });
  }
  return choices.get(s.id);
}

async function loadReview() {
  submissions = await api('GET', '/submissions');
  renderReview();
}

function renderReview() {
  const waiting = submissions.reduce((n, s) => n + s.uploads.filter((u) => u.status === 'pending').length, 0);
  $('pending-count').textContent = waiting ? `(${waiting})` : '';
  $('waiting').replaceChildren(
    submissions.length
      ? el('p', { className: 'muted small', textContent: 'Tick the photos to keep, choose an album, and approve. Unticked photos are rejected.' })
      : el('p', { className: 'muted', textContent: 'Nothing waiting for review.' }),
    ...submissions.map(submissionCard)
  );
}

const senderLine = (s) =>
  `${s.callsign ? `${s.name} (${s.callsign})` : s.name} · ${s.email} · ${s.uploads.length} of ${s.expected_files} photos` +
  (s.event_date ? ` · event ${s.event_date}` : '') +
  ` · sent ${new Date(s.created_at.replace(' ', 'T') + 'Z').toLocaleString()}`;

function albumOptions(selected) {
  return [
    el('option', { value: '', textContent: 'Choose an album…' }),
    el('option', { value: '__new', textContent: '+ New album' }),
    ...albums.map((a) => el('option', { value: a.slug, textContent: `${a.title} (${a.date.slice(0, 4)})` })),
  ].map((o) => Object.assign(o, { selected: o.value === selected }));
}

function submissionCard(s) {
  const c = choiceFor(s);
  const pending = s.uploads.filter((u) => u.status === 'pending');
  const keepList = () => pending.filter((u) => !c.dropped.has(u.id));
  const dropList = () => pending.filter((u) => c.dropped.has(u.id));

  const tiles = s.uploads.map((u) => {
    const isPending = u.status === 'pending';
    const img = el('img', { alt: '' });
    const missing = el('span', { className: 'no-preview', hidden: true, textContent: 'No preview' });
    const box = isPending && el('input', { type: 'checkbox', checked: !c.dropped.has(u.id), 'aria-label': `Keep ${u.original_name}` });
    const error = c.errors.get(u.id);
    const tile = el('div', { className: `tile ${isPending ? (box.checked ? 'picked' : '') : 'dim'}`, title: u.original_name },
      img, missing, box,
      !isPending && el('span', { className: `badge ${u.status}`, textContent: u.status }),
      error && el('p', { className: 'tile-error', textContent: error }));
    if (box) {
      box.addEventListener('change', () => {
        if (box.checked) c.dropped.delete(u.id);
        else c.dropped.add(u.id);
        tile.classList.toggle('picked', box.checked);
        update();
      });
      tile.addEventListener('click', (e) => { if (e.target !== box) box.click(); });
    }
    preview(u.id).then((url) => (img.src = url), () => { img.hidden = true; missing.hidden = false; });
    return { box, tile };
  });

  const select = el('select', {}, albumOptions(c.album));
  const newTitle = el('input', { value: c.title });
  const newDate = el('input', { type: 'date', value: c.date });
  newTitle.addEventListener('input', () => (c.title = newTitle.value));
  newDate.addEventListener('input', () => (c.date = newDate.value));
  const newBox = el('div', { className: 'new-album' }, el('label', {}, 'New album title', newTitle), el('label', {}, 'Date', newDate));
  select.addEventListener('change', () => { c.album = select.value; update(); });

  const go = el('button', { type: 'button' });
  const status = el('span', { className: 'muted small', role: 'status' });
  const del = el('button', { type: 'button', className: 'danger sm', textContent: 'Delete submission' });

  function update() {
    const keep = keepList().length;
    const drop = dropList().length;
    go.textContent = keep ? `Add ${plural(keep, 'photo')}${drop ? `, reject ${drop}` : ''}` : `Reject ${drop}`;
    // select.value is '' when the chosen album has since been deleted.
    go.disabled = c.busy || !pending.length || (keep > 0 && !select.value);
    del.disabled = select.disabled = newTitle.disabled = newDate.disabled = c.busy;
    tiles.forEach((t) => { if (t.box) t.box.disabled = c.busy; });
    newBox.hidden = select.value !== '__new';
    status.textContent = c.status;
  }
  c.refresh = update;
  update();

  // c.refresh() rather than update(): the card may have been redrawn meanwhile.
  const say = (text) => { c.status = text; c.refresh(); };

  go.addEventListener('click', async () => {
    const keep = keepList();
    const drop = dropList();
    c.busy = true;
    c.errors.clear();
    let added = 0;
    let rejected = 0;
    let problem = '';
    try {
      // Rejecting comes first, so nothing that fails later can bring those photos back.
      for (const u of drop) {
        say(`Rejecting photo ${rejected + 1} of ${drop.length}…`);
        await api('PATCH', `/uploads/${u.id}`, { status: 'rejected' });
        rejected++;
      }
      if (keep.length && c.album === '__new') {
        c.album = (await api('POST', '/albums', { title: c.title, date: c.date })).slug;
      }
      for (const [i, u] of keep.entries()) {
        say(`Adding photo ${i + 1} of ${keep.length}…`);
        try {
          await api('POST', `/uploads/${u.id}/approve`, { album: c.album });
          added++;
        } catch (err) {
          c.errors.set(u.id, err.message);
        }
      }
    } catch (err) {
      problem = err.message;
    }
    c.busy = false;
    c.status = '';
    try {
      await loadAlbums();
      await loadReview();
    } catch (err) {
      problem ||= err.message;
      c.refresh();
    }
    if (added) await publish(true);
    const failed = c.errors.size;
    if (problem || failed) {
      const done = [added && `${plural(added, 'photo')} added`, rejected && `${rejected} rejected`].filter(Boolean).join(', ');
      flash([done && `${done}.`, failed && `${plural(failed, 'photo')} couldn't be added and still need${failed === 1 ? 's' : ''} a decision. The reason is shown on the photo.`, problem].filter(Boolean).join(' '));
    } else if (!added) flash(`Rejected ${plural(rejected, 'photo')}.`);
    refreshFinished();
  });

  del.addEventListener('click', async () => {
    if (!confirm(`Delete submission #${s.id} and its original files? Photos already added to albums stay. This can't be undone.`)) return;
    try {
      await api('DELETE', `/submissions/${s.id}`);
      choices.delete(s.id);
      await loadReview();
      flash(`Submission #${s.id} deleted.`);
    } catch (err) { flash(err.message); }
  });

  return el('article', { className: 'card' },
    el('div', { className: 'card-head' },
      el('h2', { textContent: `#${s.id} · ${s.event}` }),
      el('span', { className: `badge ${s.status}`, textContent: s.status })),
    el('p', { className: 'muted small', textContent: senderLine(s) }),
    s.notes && el('p', { className: 'notes', textContent: s.notes }),
    el('div', { className: 'grid' }, tiles.map((t) => t.tile)),
    pending.length > 0 && el('div', { className: 'approve-row' }, el('label', {}, 'Album', select), el('span'), go),
    newBox,
    el('div', { className: 'actions' }, status, el('span', { style: 'flex:1' }), del));
}

// ---- Review: finished submissions ------------------------------------------------------

$('finished').addEventListener('toggle', () => refreshFinished());

async function refreshFinished() {
  if (!$('finished').open) return;
  try {
    const subs = await api('GET', '/submissions?view=finished');
    $('finished-list').replaceChildren(
      ...(subs.length ? subs.map(finishedCard) : [el('p', { className: 'muted', textContent: 'No finished submissions.' })]));
  } catch (err) {
    $('finished-list').replaceChildren(el('p', { className: 'error-msg', textContent: err.message }));
  }
}

function finishedCard(s) {
  const unfinished = s.status === 'uploading';
  const act = (fn) => async () => {
    try { await fn(); await loadReview(); } catch (err) { flash(err.message); }
    refreshFinished();
  };
  const del = el('button', { type: 'button', className: 'danger sm', textContent: 'Delete originals', 'aria-label': `Delete originals of submission #${s.id}`,
    onclick: () => {
      if (!confirm(`Delete submission #${s.id}, its original files and the sender's details? Photos in albums stay. This can't be undone.`)) return;
      act(async () => { await api('DELETE', `/submissions/${s.id}`); choices.delete(s.id); flash(`Submission #${s.id} deleted.`); })();
    } });
  return el('article', { className: 'card' },
    el('div', { className: 'card-head' },
      el('h3', { textContent: `#${s.id} · ${s.event}` }),
      el('span', { className: 'badge', textContent: unfinished ? 'never finished' : 'done' })),
    el('p', { className: 'muted small', textContent: senderLine(s) }),
    s.uploads.length > 0 && el('ul', { className: 'uploads' }, s.uploads.map((u) => el('li', {},
      `${u.original_name} `,
      !unfinished && el('span', { className: `badge ${u.status}`, textContent: u.status }),
      u.status === 'rejected' && el('button', { type: 'button', className: 'ghost sm', textContent: 'Put back', 'aria-label': `Put back ${u.original_name}`,
        onclick: act(() => api('PATCH', `/uploads/${u.id}`, { status: 'pending' })) })))),
    el('div', { className: 'actions' }, el('span', { style: 'flex:1' }), del));
}

// ---- Albums ------------------------------------------------------------------------------

async function loadAlbums() {
  const out = await api('GET', '/albums');
  albums = out.albums;
  photosUrl = out.photosUrl;
  renderAlbums();
  renderReview(); // its album lists
}

function renderAlbums() {
  const a = albums.find((x) => x.slug === openAlbum);
  if (a) {
    // An editor that is already open is updated, never rebuilt: it may hold unsaved text.
    if (editor?.slug === a.slug) return editor.refresh(a);
    editor = albumEditor(a);
    return $('albums').replaceChildren(editor.node);
  }
  openAlbum = null;
  editor = null;
  $('albums').replaceChildren(...albums.map(albumRow), newAlbumForm());
}

function albumRow(a) {
  const cover = a.photos.find((p) => p.id === a.cover_photo_id) ?? a.photos[0];
  const open = () => { openAlbum = a.slug; renderAlbums(); $('albums').querySelector('button').focus(); };
  return el('div', { className: 'card album-row', tabIndex: 0, role: 'button', onclick: open,
    onkeydown: (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); open(); } } },
    el('img', { alt: '', ...(cover && { src: thumbUrl(a.slug, cover.file) }) }),
    el('div', {},
      el('h2', { textContent: a.title }),
      el('p', { className: 'muted small', style: 'margin:0', textContent:
        `${a.date} · ${plural(a.photos.length, 'photo')} · /gallery/${a.slug}/` + (a.pinned ? ' · pinned' : '') + (a.published ? '' : ' · hidden') })));
}

function newAlbumForm() {
  const title = el('input', { required: true, placeholder: 'e.g. Field Day 2027' });
  const date = el('input', { type: 'date', required: true, value: today() });
  const slug = el('input', { placeholder: 'made from the title', pattern: '[a-z0-9]+(-[a-z0-9]+)*' });
  const create = el('form', { className: 'card' },
    el('h2', { textContent: 'New album' }),
    el('div', { className: 'new-album' }, el('label', {}, 'Title', title), el('label', {}, 'Date', date)),
    el('label', { style: 'margin-top:0.75rem' }, 'Web address /gallery/… ', el('span', { className: 'optional', textContent: 'Optional' }), slug),
    el('div', { className: 'actions' }, el('button', { type: 'submit', className: 'sm', textContent: 'Create album' })));
  create.addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      const out = await api('POST', '/albums', { title: title.value, date: date.value, ...(slug.value.trim() ? { slug: slug.value.trim() } : {}) });
      openAlbum = out.slug;
      await loadAlbums();
      flash('Album created. Use “Add photos” to upload pictures to it.');
    } catch (err) { flash(err.message); }
  });
  return create;
}

/** Moves an album to a new web address: copies its files, then switches over. */
async function moveAlbum(a, to, say) {
  let ids = a.photos.map((p) => p.id);
  // Photos someone else added meanwhile come back as missing and are copied too.
  for (let round = 0; round < 5; round++) {
    for (const [i, id] of ids.entries()) {
      say(`Moving photo ${i + 1} of ${ids.length}…`);
      await api('POST', `/albums/${a.slug}/rename/photos/${id}`, { to });
    }
    say('Finishing the move…');
    const out = await api('POST', `/albums/${a.slug}/rename`, { to });
    if (out.slug) return out.slug;
    ids = out.missing;
  }
  throw new Error('Photos keep being added to this album. Nothing was moved. Please try again later.');
}

/** The editor for one album. refresh(a) brings in new data without touching what is being typed. */
function albumEditor(a) {
  const slug = a.slug;
  const f = {
    title: el('input', { value: a.title }),
    date: el('input', { type: 'date', value: a.date }),
    description: el('textarea', { rows: 3, value: a.description }),
    published: el('input', { type: 'checkbox', checked: !!a.published }),
    pinned: el('input', { type: 'checkbox', checked: !!a.pinned }),
    slug: el('input', { value: slug, required: true, pattern: '[a-z0-9]+(-[a-z0-9]+)*' }),
  };
  const save = el('button', { type: 'submit', className: 'sm', textContent: 'Save details' });
  const details = el('form', { className: 'card' },
    el('div', { className: 'editor-fields' },
      el('label', {}, 'Title', f.title),
      el('label', {}, 'Date', f.date),
      el('label', { className: 'full' }, 'Web address /gallery/…', f.slug),
      el('label', { className: 'full' }, 'Description ', el('span', { className: 'optional', textContent: 'Optional' }), f.description),
      el('label', { className: 'checkbox-label full' }, f.published, 'Show this album on the website'),
      el('label', { className: 'checkbox-label full' }, f.pinned, 'Pin to the top of the gallery')),
    el('div', { className: 'actions' }, save));
  details.addEventListener('submit', async (e) => {
    e.preventDefault();
    const to = f.slug.value.trim();
    const renaming = to !== slug;
    if (renaming && !confirm(`Move this album to /gallery/${to}/? The old address will stop working.`)) return;
    save.disabled = true;
    try {
      await api('PATCH', `/albums/${slug}`, {
        title: f.title.value, date: f.date.value, description: f.description.value, published: f.published.checked, pinned: f.pinned.checked,
      });
      if (renaming) openAlbum = await moveAlbum(a, to, (text) => (save.textContent = text));
      await loadAlbums();
      // The old image files are gone, so rebuild the site right away.
      if (renaming) await publish(true);
      else flash('Album saved. Use “Publish changes” when you are done editing.');
    } catch (err) {
      flash(err.message);
    }
    save.disabled = false;
    save.textContent = 'Save details';
  });

  // ---- Photos

  const grid = el('div', { className: 'grid photo-grid' });
  const none = el('p', { className: 'muted', textContent: 'No photos yet. Click “Add photos”, or approve photos sent through /submit on the Review tab.' });
  const count = el('h2', { className: 'section', style: 'margin:0' });
  const tiles = new Map(); // photo id -> tile, reused so typing and focus survive

  // Order changes show at once and are saved one after the other.
  let saving = null;
  let unsavedOrder = false;
  async function saveOrder() {
    unsavedOrder = true;
    if (saving) return;
    saving = (async () => {
      try {
        while (unsavedOrder) {
          unsavedOrder = false;
          await api('PUT', `/albums/${slug}/order`, { ids: a.photos.map((p) => p.id) });
        }
      } catch (err) {
        unsavedOrder = false;
        flash(`The new order wasn't saved: ${err.message}`);
        await loadAlbums().catch(() => {});
      }
      saving = null;
    })();
  }

  function move(p, dir, button) {
    const i = a.photos.findIndex((x) => x.id === p.id);
    const j = i + dir;
    if (j < 0 || j >= a.photos.length) return;
    [a.photos[i], a.photos[j]] = [a.photos[j], a.photos[i]];
    layOut();
    button.focus();
    tiles.get(p.id).say(`Now photo ${j + 1} of ${a.photos.length}`);
    saveOrder();
  }

  function photoTile(p) {
    // The submitted file's name if known, otherwise the gallery's stored name.
    const name = p.original_name || `${p.file}.webp`;
    const note = el('p', { className: 'tile-note', role: 'status' });
    const say = (text, bad = false) => { note.textContent = text; note.classList.toggle('error-msg', bad); };
    const alt = el('input', { value: p.alt, placeholder: 'Describe the photo' });
    const caption = el('input', { value: p.caption, placeholder: 'Shown under the photo' });
    const img = el('img', { src: thumbUrl(slug, p.file), alt: p.alt, loading: 'lazy' });
    const saveField = (field, input) => input.addEventListener('change', async () => {
      const value = input.value;
      say('Saving…');
      try {
        await api('PATCH', `/photos/${p.id}`, { [field]: value });
        p[field] = value;
        img.alt = p.alt;
        say('Saved');
        updateFill();
      } catch (err) { say(`Not saved: ${err.message}`, true); }
    });
    saveField('alt', alt);
    saveField('caption', caption);
    const setCaption = (text) => { caption.value = text; caption.dispatchEvent(new Event('change')); };
    const fromName = captionFromName(p);

    const btn = (text, label, onclick, cls = 'ghost sm') =>
      el('button', { type: 'button', className: cls, textContent: text, 'aria-label': `${label}: ${name}`, onclick });
    const earlier = btn('←', 'Move earlier', () => move(p, -1, earlier));
    const later = btn('→', 'Move later', () => move(p, 1, later));
    const isCover = el('span', { className: 'is-cover', textContent: '★ Cover' });
    const makeCover = btn('Make cover', 'Make cover', async () => {
      try {
        await api('PATCH', `/albums/${slug}`, { cover_photo_id: p.id });
        a.cover_photo_id = p.id;
        layOut();
        say('This is now the cover');
      } catch (err) { say(err.message, true); }
    });
    const del = btn('Delete', 'Delete', async () => {
      if (!confirm('Delete this photo from the gallery? This can’t be undone.')) return;
      try {
        const out = await api('DELETE', `/photos/${p.id}`);
        const i = a.photos.findIndex((x) => x.id === p.id);
        await loadAlbums();
        (tiles.get(a.photos[Math.min(i, a.photos.length - 1)]?.id)?.del ?? addBtn).focus();
        flash(deletedMessage('Photo', out));
        publishSoon();
      } catch (err) { say(err.message, true); }
    }, 'danger sm');

    const node = el('div', { className: 'photo-edit', role: 'group', 'aria-label': name },
      el('a', { href: `${photosUrl}/albums/${slug}/d/${p.file}.webp`, target: '_blank', 'aria-label': `View full size: ${name}` }, img),
      el('div', { className: 'fields' },
        el('p', { className: 'filename', title: name, textContent: name }),
        el('label', {}, 'Alt text', alt),
        el('label', {}, 'Caption', caption),
        fromName && el('div', { className: 'row', style: 'margin-bottom:0.4rem' }, btn('Use file name', 'Use file name as caption', () => setCaption(fromName))),
        el('div', { className: 'row' }, earlier, later, isCover, makeCover, del),
        note));
    return { node, say, del, caption, setCaption,
      update(photo, cover) { p = photo; isCover.hidden = !cover; makeCover.hidden = cover; } };
  }

  /** Puts the tiles in the album's order, adding and removing as needed. */
  function layOut() {
    const coverId = a.photos.some((p) => p.id === a.cover_photo_id) ? a.cover_photo_id : a.photos[0]?.id;
    const ids = new Set(a.photos.map((p) => p.id));
    for (const [id, t] of tiles) if (!ids.has(id)) { t.node.remove(); tiles.delete(id); }
    a.photos.forEach((p, i) => {
      if (!tiles.has(p.id)) tiles.set(p.id, photoTile(p));
      const t = tiles.get(p.id);
      t.update(p, p.id === coverId);
      if (grid.children[i] !== t.node) grid.insertBefore(t.node, grid.children[i] ?? null);
    });
    count.textContent = `Photos (${a.photos.length})`;
    none.hidden = a.photos.length > 0;
    updateFill();
  }

  // Admin upload: each photo goes straight into this album, one request per photo.
  const picker = el('input', { type: 'file', multiple: true, accept: 'image/jpeg,image/png,image/webp', hidden: true, 'aria-label': 'Photos to add' });
  const addBtn = el('button', { type: 'button', className: 'sm', textContent: 'Add photos', onclick: () => picker.click() });
  const addStatus = el('span', { className: 'muted small', role: 'status' });
  picker.addEventListener('change', async () => {
    const files = [...picker.files];
    picker.value = '';
    if (!files.length) return;
    addBtn.disabled = true;
    const failed = [];
    for (const [i, file] of files.entries()) {
      addStatus.textContent = `Adding photo ${i + 1} of ${files.length}…`;
      try {
        await adminFetch(`/albums/${slug}/photos?name=${encodeURIComponent(file.name)}`, {
          method: 'POST',
          headers: { 'Content-Type': file.type || 'application/octet-stream' },
          body: file,
        });
      } catch (err) {
        failed.push(`${file.name}: ${err.message}`);
      }
    }
    addStatus.textContent = '';
    addBtn.disabled = false;
    const added = files.length - failed.length;
    try { await loadAlbums(); } catch (err) { flash(err.message); }
    if (added) await publish(true);
    if (failed.length) flash(`Added ${added} of ${files.length}. Failed: ${failed.join('; ')}`);
  });

  // Fills every empty caption that has a usable file name.
  const fillable = () => a.photos.filter((p) => !p.caption && !tiles.get(p.id)?.caption.value && captionFromName(p));
  const fillBtn = el('button', { type: 'button', className: 'ghost sm', onclick: () => {
    const list = fillable();
    if (!confirm(`Set ${plural(list.length, 'empty caption')} from the file names? You can edit them afterwards.`)) return;
    list.forEach((p) => tiles.get(p.id).setCaption(captionFromName(p)));
    flash('Filling in captions. Each photo shows when its caption is saved. Use “Publish changes” when you are done editing.');
  } });
  function updateFill() {
    const n = fillable().length;
    fillBtn.hidden = !n;
    fillBtn.textContent = `Fill ${plural(n, 'empty caption')} from file names`;
  }

  const back = el('button', { type: 'button', className: 'ghost sm', textContent: '← All albums', onclick: () => {
    openAlbum = null;
    renderAlbums();
    $('albums').querySelector('[tabindex]')?.focus();
  } });
  const delAlbum = el('button', { type: 'button', className: 'danger sm', textContent: 'Delete album', onclick: async () => {
    if (!confirm(`Delete “${a.title}” and all ${a.photos.length} of its photos? This can't be undone.`)) return;
    try {
      const out = await api('DELETE', `/albums/${slug}`);
      openAlbum = null;
      await loadAlbums();
      flash(deletedMessage('Album', out));
      publishSoon();
    } catch (err) { flash(err.message); }
  } });

  const node = el('div', {},
    el('div', { className: 'actions', style: 'margin:0 0 1rem' }, back, el('span', { style: 'flex:1' }),
      el('a', { href: `https://w4trc.org/gallery/${slug}/`, target: '_blank', className: 'small', textContent: 'View on site ↗' })),
    details,
    el('div', { className: 'actions', style: 'align-items:center' }, count, el('span', { style: 'flex:1' }), addStatus, fillBtn, addBtn, picker),
    none, grid,
    el('div', { className: 'actions', style: 'margin-top:2rem' }, delAlbum));
  layOut();

  return { slug, node, refresh(fresh) {
    // While an order change is being saved, the one on screen is newer.
    if (saving) {
      const at = new Map(a.photos.map((p, i) => [p.id, i]));
      fresh.photos.sort((x, y) => (at.get(x.id) ?? Infinity) - (at.get(y.id) ?? Infinity) || 0);
    }
    a = fresh;
    layOut();
  } };
}

start();
