/* Nudgy v1: gentle, always-there checklist. Data is AES-GCM encrypted; the key lives only in the link's #fragment and this device. */
(() => {
'use strict';
const $ = s => document.querySelector(s);
const LS = {get: (k, d) => { try { const v = localStorage.getItem('nudgy.' + k); return v == null ? d : JSON.parse(v); } catch { return d; } },
            set: (k, v) => localStorage.setItem('nudgy.' + k, JSON.stringify(v))};
const DEV = LS.get('dev') || (() => { const d = (/Android/i.test(navigator.userAgent) ? 'phone-' : /Windows/i.test(navigator.userAgent) ? 'laptop-' : 'dev-') + Math.random().toString(36).slice(2, 7); LS.set('dev', d); return d; })();
let DATA = null, KEY = null, VIEW = 'now', OPEN = new Set(), REMOTE = [], lastPull = 0;

// ---------- crypto ----------
const b64d = s => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4)), c => c.charCodeAt(0));
const b64e = u => btoa(String.fromCharCode(...new Uint8Array(u)));
const AD = new TextEncoder().encode('nudgy-v1');
async function importKey(raw) { return crypto.subtle.importKey('raw', b64d(raw), 'AES-GCM', false, ['encrypt', 'decrypt']); }
async function dec(iv, ct) { const p = await crypto.subtle.decrypt({name: 'AES-GCM', iv: b64d(iv), additionalData: AD}, KEY, b64d(ct)); return JSON.parse(new TextDecoder().decode(p)); }
async function enc(obj) { const iv = crypto.getRandomValues(new Uint8Array(12)); const ct = await crypto.subtle.encrypt({name: 'AES-GCM', iv, additionalData: AD}, KEY, new TextEncoder().encode(JSON.stringify(obj))); return b64e(iv) + '.' + b64e(ct); }

// ---------- actions (never lost: local log, resent until the box acks) ----------
const localActs = () => LS.get('actions', []);
function allActs() {
  const m = new Map();
  const synced = (DATA && DATA.synced && DATA.synced.log) || [];
  for (const a of [...synced, ...REMOTE, ...localActs()]) if (a && a.aid) m.set(a.aid, a);
  return [...m.values()].sort((a, b) => a.ts - b.ts);
}
function stateOf(id) {
  let s = null;
  for (const a of allActs()) if (a.card === id) s = a.type === 'undo' ? null : a;
  if (!s && DATA && DATA.synced && DATA.synced.cards && DATA.synced.cards[id]) s = DATA.synced.cards[id];
  return s; // {type:'done'|'snooze'|'notnow'|'drop', until, ts}
}
function act(card, type, until) {
  const a = {aid: DEV + '-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 5), card, type, until: until || null, ts: Date.now(), dev: DEV};
  const l = localActs(); l.push(a); LS.set('actions', l.slice(-500));
  push(); updateBadge(); return a;
}
async function push() {
  if (!DATA || !DATA.topic || !navigator.onLine) return;
  const acked = new Set((DATA.synced && DATA.synced.acked) || []);
  const sent = LS.get('sent', {});
  const now = Date.now();
  for (const a of localActs()) {
    if (acked.has(a.aid)) continue;
    if (sent[a.aid] && now - sent[a.aid] < 6 * 3600e3) continue;
    try {
      const r = await fetch(ntfy() + '/' + DATA.topic, {method: 'POST', body: await enc(a), headers: {'Title': 'nudgy'}});
      if (r.ok) sent[a.aid] = now;
    } catch {}
  }
  LS.set('sent', sent);
}
const ntfy = () => LS.get('ntfy') || (DATA && DATA.ntfy_base) || 'https://ntfy.sh';
async function pull(force) {
  if (!DATA || !DATA.topic || !navigator.onLine) return;
  if (!force && Date.now() - lastPull < 45e3) return;
  lastPull = Date.now();
  try {
    const r = await fetch(ntfy() + '/' + DATA.topic + '/json?poll=1&since=all', {cache: 'no-store'});
    if (!r.ok) return;
    const out = [];
    for (const line of (await r.text()).split('\n')) {
      if (!line.trim()) continue;
      try { const m = JSON.parse(line); if (m.event !== 'message' || !m.message.includes('.')) continue;
        const [iv, ct] = m.message.split('.'); out.push(await dec(iv, ct)); } catch {}
    }
    const before = JSON.stringify(REMOTE.map(a => a.aid));
    REMOTE = out; LS.set('remote', out);
    if (JSON.stringify(out.map(a => a.aid)) !== before) render();
  } catch {}
}

// ---------- time helpers ----------
const fmtT = ts => new Date(ts).toLocaleString([], {weekday: 'short', hour: 'numeric', minute: '2-digit'});
const localISODate = d => d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
function clampQuiet(d) { // never bring anything back before 9:00 or after 22:00 local
  if (d.getHours() < 9) d.setHours(9, 0, 0, 0);
  if (d.getHours() >= 22) { d.setDate(d.getDate() + 1); d.setHours(9, 30, 0, 0); }
  return d;
}
function snoozeOptions() {
  const now = new Date(), o = [];
  o.push({k: 'later', label: '🕒 Later today', at: clampQuiet(new Date(now.getTime() + 3 * 3600e3))});
  const t = new Date(now); t.setHours(20, 0, 0, 0); if (t > now) o.push({k: 'tonight', label: '🌙 Tonight', at: t});
  const tm = new Date(now); tm.setDate(tm.getDate() + 1); tm.setHours(9, 30, 0, 0); o.push({k: 'tomorrow', label: '☀️ Tomorrow morning', at: tm});
  if (DATA && DATA.landing_time && new Date(DATA.landing_time) > now) o.push({k: 'landing', label: '✈️ After I land', at: new Date(DATA.landing_time)});
  return o;
}

// ---------- model ----------
const cardById = id => DATA.cards.find(c => c.id === id);
function today() { const d = localISODate(new Date()); return DATA.days.find(x => x.date === d) || DATA.days.find(x => x.date > d) || DATA.days[0] || {now: [], flags: []}; }
function status(c) { // what the card looks like right now
  const s = stateOf(c.id), now = Date.now();
  if (s && (s.type === 'done' || s.type === 'drop')) return {k: 'done', s};
  if (s && s.type === 'snooze' && new Date(s.until) > now) return {k: 'snoozed', s};
  if (s && s.type === 'notnow' && new Date(s.until) > now) return {k: 'notnow', s};
  if (s && (s.type === 'snooze' || s.type === 'notnow')) return {k: 'back', s};
  if (c.after_landing && new Date(DATA.landing_time) > now) return {k: 'landing'};
  if (c.after_landing) return {k: 'back', s: {type: 'landing'}};
  return {k: 'open'};
}
function nowList() {
  const d = today(), out = [], seen = new Set();
  const add = (c, task, why) => { if (!c || seen.has(c.id)) return; seen.add(c.id); out.push({c, task, why}); };
  for (const c of DATA.cards) if (c.section !== 'done' && c.section !== 'dropped' && status(c).k === 'back') add(c, null, 'back');
  for (const n of d.now) { const c = cardById(n.card); if (c && status(c).k === 'open') add(c, n.task, 'today'); }
  return out;
}
function updateBadge() { try { if (DATA && navigator.setAppBadge) { const n = nowList().length; n ? navigator.setAppBadge(n) : navigator.clearAppBadge(); } } catch {} }

// ---------- render ----------
const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, ch => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'}[ch]));
const linkify = s => esc(s).replace(/https?:\/\/[^\s<>"')\]]+/g, u => `<a href="${u}" target="_blank" rel="noopener">${u.length > 48 ? u.slice(0, 45) + '…' : u}</a>`);
const greet = () => { const h = new Date().getHours(); return h < 12 ? 'Good morning' : h < 17 ? 'Good afternoon' : 'Good evening'; };
const CHEERS = ['Nice. One less nudge rattling around. 🎈', 'Done and dusted. ✨', 'Look at you go. 🙌', 'Boom. That nudge is off your plate. 🍽️', 'Lovely. Go hug someone. 🤗', 'Crossed off. Nudgy is proud. 🐥'];

function chipHTML(c, extra) {
  const ch = [];
  if (c.minutes) ch.push(`<span class="chip">⏱ ${esc(c.minutes)} min</span>`);
  if (c.contacts && c.contacts.length) ch.push(`<span class="chip">📱 phone-friendly</span>`);
  if (c.drafts && c.drafts.length) ch.push(`<span class="chip">✍️ text ready</span>`);
  if (c.deadline) ch.push(`<span class="chip">📅 ${esc(String(c.deadline).split(/[.;]/)[0].slice(0, 60))}</span>`);
  if (c.missing && c.missing.length) ch.push(`<span class="chip miss">🔎 ${c.missing.length} gap${c.missing.length > 1 ? 's' : ''} to fill</span>`);
  if (extra) ch.push(extra);
  return ch.length ? `<div class="chips">${ch.join('')}</div>` : '';
}
function cardHTML(c, task, why) {
  const st = status(c), open = OPEN.has(c.id);
  let extra = '';
  if (why === 'back') extra = `<span class="chip back">👋 Back, like I promised</span>`;
  if (st.k === 'snoozed') extra = `<span class="chip">💤 until ${esc(fmtT(st.s.until))}</span>`;
  if (st.k === 'notnow') extra = `<span class="chip">🙈 resting until ${esc(fmtT(st.s.until))}</span>`;
  if (st.k === 'landing') extra = `<span class="chip">✈️ ${esc(DATA.landing_label)}</span>`;
  if (st.k === 'done' && st.s && st.s.ts) extra = `<span class="chip back">✅ ${st.s.type === 'drop' ? 'dropped' : 'done'} ${esc(fmtT(st.s.ts))}</span>`;
  const head = task || c.title;
  const sub = task ? c.title : (c.next_step || c.summary || c.next_move || c.who || '');
  return `<article class="card ${esc(c.section)}" data-id="${esc(c.id)}">
    <button class="head" data-toggle="${esc(c.id)}" aria-expanded="${open}"><span class="dot"></span><span><div class="ttl">${esc(head)}</div>${sub ? `<div class="sub">${esc(sub)}</div>` : ''}${chipHTML(c, extra)}</span></button>
    ${open ? bodyHTML(c, st) : ''}</article>`;
}
function bodyHTML(c, st) {
  const h = [];
  if (c.rule_chip) h.push(`<div class="chips" style="margin-top:12px"><span class="chip rule">📌 ${esc(c.rule_chip)}</span></div>`);
  if (c.next_step) h.push(`<div class="callout"><b>Your next step:</b> ${linkify(c.next_step)}</div>`);
  if (c.drafts.length) {
    h.push(`<h4>Ready text (you send it)</h4>`);
    const phones = c.contacts.filter(x => (x.kind === 'phone' || x.kind === 'whatsapp') && x.digits);
    c.drafts.forEach((d, i) => {
      const meta = [d.to && 'To: ' + d.to, d.from && 'From: ' + d.from, d.subject && 'Subject: ' + d.subject, d.channel && !d.to && d.channel, d.note, d.why_now].filter(Boolean).map(esc).join('<br>');
      let open = '';
      if (d.channel === 'Email') {
        open = d.thread ? `<a class="btn" href="${esc(d.thread)}" target="_blank" rel="noopener">Open the Gmail thread</a>`
          : `<a class="btn" href="https://mail.google.com/mail/?${d.from ? 'authuser=' + encodeURIComponent(d.from) + '&' : ''}view=cm&to=${encodeURIComponent(d.to || '')}&body=${encodeURIComponent(d.body)}" target="_blank" rel="noopener">Open in Gmail</a>`;
      } else if (d.channel === 'WhatsApp' || /whatsapp/i.test(d.label)) {
        const num = d.wa || (phones.length === 1 ? phones[0].digits : '');
        open = `<a class="btn" href="https://wa.me/${num}?text=${encodeURIComponent(d.body)}" target="_blank" rel="noopener">💬 ${num ? 'Open in WhatsApp' : 'Open WhatsApp (pick the chat)'}</a>`;
      }
      h.push(`<div class="draft"><div class="meta"><b>${esc(d.label)}</b>${meta ? '<br>' + meta : ''}</div><pre>${esc(d.body)}</pre><div class="row"><button class="btn soft" data-copy-draft="${esc(c.id)}:${i}">📋 Copy text</button>${open}</div></div>`);
    });
  }
  if (c.steps && c.steps.length) h.push(`<h4>How to do it</h4><ol class="steps">${c.steps.map(x => `<li>${linkify(x)}</li>`).join('')}</ol>`);
  if (c.deadline) h.push(`<h4>When</h4><p>📅 ${linkify(c.deadline)}</p>`);
  if (c.context && c.context.length) h.push(`<h4>Context</h4><ul>${c.context.map(x => `<li>${linkify(x)}</li>`).join('')}</ul>`);
  if (c.next_move && !c.next_step) h.push(`<div class="callout"><b>Next move:</b> ${linkify(c.next_move)}</div>`);
  if (c.summary) h.push(`<details class="hist"><summary>Where it stands (full note)</summary><p>${linkify(c.summary)}</p></details>`);
  const meta = [['Who', c.who], ['They owe you', c.owes], ['Since', c.since], ['Next look', c.next_look], ['When', c.due], ['Last touch', c.last_touch]].filter(x => x[1]);
  if (meta.length) h.push(`<h4>People &amp; timing</h4>` + meta.map(([k, v]) => `<p><b>${k}:</b> ${linkify(v)}</p>`).join(''));
  if (c.contacts.length) {
    h.push(`<h4>People &amp; how to reach them</h4>` + c.contacts.map(x => {
      const nm = x.name ? `<b>${esc(x.name)}</b>` : '';
      const nt = x.note ? ` <span class="src">${esc(x.note)}</span>` : '';
      let btns = '';
      if (x.kind === 'email') btns = `<a class="btn" href="mailto:${esc(x.value)}">✉️ ${esc(x.value)}</a><button class="btn soft" data-copy="${esc(x.value)}">Copy</button>`;
      else if (x.kind === 'whatsapp' && x.digits) btns = `<a class="btn" href="tel:+${esc(x.digits)}">📞 Call ${esc(x.value)}</a><a class="btn" href="https://wa.me/${esc(x.digits)}" target="_blank" rel="noopener">💬 WhatsApp</a>`;
      else if (x.kind === 'phone' && x.digits) btns = `<a class="btn" href="tel:+${esc(x.digits)}">📞 Call ${esc(x.value)}</a>`;
      else if (x.kind === 'group') btns = `<span class="chip">💬 WhatsApp group: ${esc(x.value)}</span>`;
      else if (x.kind === 'whatsapp') btns = `<span class="chip">💬 WhatsApp chat (open it in WhatsApp)</span>`;
      else if (x.kind === 'phone' && x.value) btns = `<span class="chip">${esc(x.value)}</span>`;
      else if (x.value) btns = `<span class="chip">${esc(x.value)}</span>`;
      return `<p>${nm}${nt}</p><div class="row">${btns}</div>`;
    }).join(''));
  }
  if (c.links.length) h.push(`<h4>Links</h4><div class="row">` + c.links.map(l => `<a class="btn" href="${esc(l.url)}" target="_blank" rel="noopener">${esc(l.label)}</a>`).join('') + `</div>`);
  if (c.paths.length) h.push(`<h4>Files (laptop)</h4>` + c.paths.map(p => `<p class="path">${esc(p)} <button class="btn soft" data-copy="${esc(p)}">Copy path</button></p>`).join(''));
  for (const L of c.lists) h.push(`<h4>${esc(L.label)}</h4><ul>${L.items.map(x => `<li>${linkify(x)}</li>`).join('')}</ul>`);
  for (const d of c.details) {
    if (d.pairs) h.push(`<details class="hist"><summary>${esc(d.label)} (more detail)</summary><ul>${d.pairs.map(([k, v]) => `<li>${k ? `<b>${esc(k)}:</b> ` : ''}${linkify(v)}</li>`).join('')}</ul></details>`);
    else h.push(`<h4>${esc(d.label)}</h4><p>${linkify(d.text)}</p>`);
  }
  if (c.tell_bot) h.push(`<h4>Or just tell me in chat</h4><div class="row"><button class="btn soft" data-copy="${esc(c.tell_bot)}">📋 ${esc(c.tell_bot)}</button></div>`);
  if (c.missing && c.missing.length) h.push(`<div class="missing"><b>Missing:</b><ul>${c.missing.map(x => `<li>${linkify(x)}</li>`).join('')}</ul><span class="src">Tell Grok Bot any of these and it goes on this nudge.</span></div>`);
  if (c.history.length) h.push(`<details class="hist"><summary>History (${c.history.length})</summary><ul>${c.history.map(x => `<li>${linkify(x)}</li>`).join('')}</ul></details>`);
  if (c.source) h.push(`<div class="src">Source: ${esc(c.source)}</div>`);
  if (c.section === 'done' || c.section === 'dropped') { /* board history: no actions */ }
  else if (st.k === 'done') h.push(`<div class="actions" style="grid-template-columns:1fr"><button class="btn soft" data-act="undo" data-id="${esc(c.id)}">↩️ Bring it back</button></div>`);
  else h.push(`<div class="actions"><button class="btn primary" data-act="done" data-id="${esc(c.id)}">✅ Done</button><button class="btn" data-act="snooze" data-id="${esc(c.id)}">💤 Snooze</button><button class="btn" data-act="notnow" data-id="${esc(c.id)}">🙈 Not now</button></div>`);
  return `<div class="body">${h.join('')}</div>`;
}
function section(title, items) { return items.length ? `<h2 class="sec">${title}</h2>` + items.map(x => x.html).join('') : ''; }
function render() {
  if (!DATA) return;
  const m = $('#main'); const d = today();
  $('#hello').textContent = `${greet()}, Akiva`;
  document.querySelectorAll('.tabs button').forEach(b => b.classList.toggle('on', b.dataset.view === VIEW));
  let h = '';
  const live = c => c.section !== 'done' && c.section !== 'dropped' && c.section !== 'job';
  if (VIEW === 'now') {
    const list = nowList(), max = DATA.now_max || 3, showAll = LS.get('nowAll', false);
    const shown = showAll ? list : list.slice(0, max);
    h += `<div class="intro"><h1>${list.length ? (list.length === 1 ? 'Just one nudge.' : `${Math.min(list.length, max)} nudges that matter today.`) : 'All clear. 🌤️'}</h1><p>${list.length ? 'Grab one when you have a minute. The rest can wait, and I won’t forget any of them.' : 'No nudges need you right now. Go hug your kids. I’ll hold the rest.'}</p></div>`;
    if (d.flags && d.flags.length) h += `<details class="flags"><summary>🔔 Heads-up (${d.flags.length})</summary><ul>${d.flags.map(f => `<li>${linkify(f)}</li>`).join('')}</ul></details>`;
    h += shown.map(x => cardHTML(x.c, x.task, x.why)).join('');
    if (list.length > max) h += `<button class="btn soft more" data-nowall>${showAll ? 'Show fewer' : `+${list.length - max} more nudges, ready when you are`}</button>`;
  } else if (VIEW === 'all') {
    const g = {open: [], later: [], landing: [], snoozed: [], job: []};
    for (const c of DATA.cards) {
      if (c.section === 'done' || c.section === 'dropped' || c.section === 'waiting') continue;
      const st = status(c);
      if (st.k === 'done') continue;
      const html = cardHTML(c, null, st.k === 'back' ? 'back' : null);
      if (st.k === 'landing') g.landing.push({html}); else if (st.k === 'snoozed' || st.k === 'notnow') g.snoozed.push({html});
      else if (c.section === 'job') g.job.push({html}); else if (c.section === 'later') g.later.push({html}); else g.open.push({html});
    }
    h += `<div class="intro"><h1>All nudges</h1><p>Every open nudge, in one place. Nothing falls off this list until you say done.</p></div>`;
    h += section('Nudges for you', g.open) + section('Up next (nudges)', g.later) + section('✈️ Nudges for after you land', g.landing) + section('💤 Resting nudges (they come back on their own)', g.snoozed) + section('Bigger jobs (nudges)', g.job);
  } else if (VIEW === 'waiting') {
    const w = DATA.cards.filter(c => c.section === 'waiting' && status(c).k !== 'done');
    h += `<div class="intro"><h1>Nudges waiting on others</h1><p>Ball’s in their court. I keep an eye on these so you don’t have to.</p></div>`;
    h += w.map(c => cardHTML(c)).join('') || `<div class="empty"><span class="big">🧘</span>No nudge is waiting on anyone right now.</div>`;
  } else {
    const mine = DATA.cards.filter(c => live(c) || c.section === 'job').filter(c => status(c).k === 'done').sort((a, b) => stateOf(b.id).ts - stateOf(a.id).ts);
    h += `<div class="intro"><h1>Done nudges 🎉</h1><p>Look how many nudges you’ve handled.</p></div>`;
    h += section('Nudges you finished', mine.map(c => ({html: cardHTML(c)})));
    h += section('Finished before (from HQ)', DATA.cards.filter(c => c.section === 'done').slice().reverse().map(c => ({html: cardHTML(c)})));
    h += section('Dropped on purpose', DATA.cards.filter(c => c.section === 'dropped').slice().reverse().map(c => ({html: cardHTML(c)})));
  }
  h += `<p class="sync">Updated ${esc(fmtT(DATA.built))} · ${navigator.onLine ? 'online' : 'offline, still works'} · your taps sync on their own</p>`;
  m.innerHTML = h; updateBadge();
}

// ---------- interactions ----------
function toast(msg, undoFn) {
  const t = $('#toast'); t.innerHTML = `<span>${esc(msg)}</span>${undoFn ? '<button>Undo</button>' : ''}`; t.hidden = false;
  if (undoFn) t.querySelector('button').onclick = () => { undoFn(); t.hidden = true; };
  clearTimeout(toast._t); toast._t = setTimeout(() => t.hidden = true, 5000);
}
function sheet(c) {
  const s = $('#sheet'), opts = snoozeOptions();
  s.innerHTML = `<div class="panel" role="dialog" aria-label="Snooze"><h3>When should I bring it back?</h3><p>${esc(c.title)}</p>${opts.map(o => `<button class="btn" data-snz="${o.at.toISOString()}">${o.label}<small>${esc(fmtT(o.at))}</small></button>`).join('')}<button class="btn soft" data-close>Never mind</button></div>`;
  s.hidden = false;
  s.onclick = e => {
    const b = e.target.closest('button');
    if (!b && e.target !== s) return;
    if (b && b.dataset.snz) { const a = act(c.id, 'snooze', b.dataset.snz); OPEN.delete(c.id); render(); toast(`Snoozed. I’ll bring that nudge back ${fmtT(b.dataset.snz)}. 💤`, () => { act(c.id, 'undo'); render(); }); }
    s.hidden = true;
  };
}
function copy(text) { (navigator.clipboard ? navigator.clipboard.writeText(text) : Promise.reject()).then(() => toast('Copied. 📋'), () => { const ta = document.createElement('textarea'); ta.value = text; document.body.appendChild(ta); ta.select(); document.execCommand('copy'); ta.remove(); toast('Copied. 📋'); }); }
document.addEventListener('click', e => {
  const t = e.target.closest('[data-toggle],[data-act],[data-copy],[data-copy-draft],[data-view],[data-nowall]');
  if (!t) return;
  if (t.dataset.view) { VIEW = t.dataset.view; history.replaceState(null, '', '?view=' + VIEW); window.scrollTo(0, 0); render(); return; }
  if ('nowall' in t.dataset) { LS.set('nowAll', !LS.get('nowAll', false)); render(); return; }
  if (t.dataset.toggle) { const id = t.dataset.toggle; OPEN.has(id) ? OPEN.delete(id) : OPEN.add(id); render(); const el = document.querySelector(`[data-id="${CSS.escape(id)}"]`); if (el && OPEN.has(id)) el.scrollIntoView({block: 'nearest', behavior: 'smooth'}); return; }
  if (t.dataset.copy) { copy(t.dataset.copy); return; }
  if (t.dataset.copyDraft) { const [id, i] = t.dataset.copyDraft.split(':'); copy(cardById(id).drafts[+i].body); return; }
  if (t.dataset.act) {
    const c = cardById(t.dataset.id);
    if (t.dataset.act === 'done') {
      const el = t.closest('.card'); el && el.classList.add('leaving'); confetti(t);
      setTimeout(() => { act(c.id, 'done'); OPEN.delete(c.id); render(); toast(CHEERS[Math.floor(Math.random() * CHEERS.length)], () => { act(c.id, 'undo'); render(); }); }, 260);
    } else if (t.dataset.act === 'snooze') sheet(c);
    else if (t.dataset.act === 'notnow') {
      const tm = new Date(); tm.setDate(tm.getDate() + 1); tm.setHours(9, 30, 0, 0);
      act(c.id, 'notnow', tm.toISOString()); OPEN.delete(c.id); render(); toast('No problem. That nudge rests until tomorrow, then it’s back. 🙈', () => { act(c.id, 'undo'); render(); });
    } else if (t.dataset.act === 'undo') { act(c.id, 'undo'); render(); toast('That nudge is back on your list. 👍'); }
  }
});
document.addEventListener('keydown', e => {
  if (e.target.matches('input,textarea') || e.ctrlKey || e.metaKey || e.altKey) return;
  const v = {'1': 'now', '2': 'all', '3': 'waiting', '4': 'done', n: 'now', a: 'all', w: 'waiting', d: 'done'}[e.key];
  if (v) { VIEW = v; render(); }
});

// ---------- confetti (small, quick) ----------
function confetti(from) {
  if (matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  const cv = $('#confetti'), cx = cv.getContext('2d'); cv.width = innerWidth; cv.height = innerHeight;
  const r = from.getBoundingClientRect(), x0 = r.left + r.width / 2, y0 = r.top;
  const cols = ['#ff7a59', '#ffb347', '#2fb67c', '#7a8cff', '#ff5fa2'];
  const P = Array.from({length: 46}, () => ({x: x0, y: y0, vx: (Math.random() - .5) * 9, vy: -Math.random() * 9 - 3, s: 4 + Math.random() * 5, c: cols[Math.random() * 5 | 0], r: Math.random() * 6}));
  let f = 0; (function tick() { cx.clearRect(0, 0, cv.width, cv.height); for (const p of P) { p.x += p.vx; p.y += p.vy; p.vy += .35; p.r += .2; cx.save(); cx.translate(p.x, p.y); cx.rotate(p.r); cx.fillStyle = p.c; cx.fillRect(-p.s / 2, -p.s / 2, p.s, p.s * .6); cx.restore(); }
    if (++f < 70) requestAnimationFrame(tick); else cx.clearRect(0, 0, cv.width, cv.height); })();
}

// ---------- boot ----------
async function load() {
  try {
    const r = await fetch('data.enc.json?t=' + Date.now(), {cache: 'no-store'});
    const j = await r.json();
    DATA = await dec(j.iv, j.ct); LS.set('cache', j);
  } catch (e) {
    const j = LS.get('cache'); // offline and no SW cache: last copy on this device
    if (j && KEY) { try { DATA = await dec(j.iv, j.ct); } catch {} }
    if (!DATA) throw e;
  }
}
function lock(msg) {
  $('#main').innerHTML = `<div class="lock"><div class="big">🔐</div><h2>Nudgy is private</h2><p>${msg}</p></div>`;
}
async function boot() {
  const q = new URLSearchParams(location.search); if (q.get('view')) VIEW = q.get('view');
  const hp = new URLSearchParams(location.hash.slice(1));
  if (hp.get('k')) { LS.set('key', hp.get('k')); history.replaceState(null, '', location.pathname + location.search); }
  const raw = LS.get('key');
  if (!raw) return lock('Open your private Nudgy link once on this device (the one Grok Bot sent you). After that it just opens.');
  KEY = await importKey(raw);
  REMOTE = LS.get('remote', []);
  try { await load(); } catch (e) { return lock('I couldn’t unlock your list on this device. Open your private Nudgy link again.'); }
  render(); push(); pull(true);
  setInterval(() => { if (!document.hidden) { pull(); push(); render(); } }, 60e3);
  document.addEventListener('visibilitychange', async () => { if (!document.hidden) { try { await load(); } catch {} render(); pull(true); push(); } });
  addEventListener('online', () => { push(); pull(true); render(); });
  addEventListener('offline', render);
}
$('#refresh').onclick = async () => { try { await load(); } catch {} await pull(true); push(); render(); toast('Fresh. 🍃'); };
if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
boot();
})();
