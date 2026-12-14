import { $, $$, api, esc, fD, fDT, fDY, money, pct, msg, modal, closeModal, toast, qrSvg, SEG } from '/common.js';

let ME, CFG = {}, tab = location.hash.slice(1) || 'overview', drawer = null, logType = 'tx', custQ = '', custSeg = 'all';
const TABS = [['overview', 'Overview'], ['customers', 'Customers'], ['campaigns', 'Campaigns'], ['automations', 'Automations'], ['rules', 'Rules & settings'], ['staff', 'Staff'], ['activity', 'Activity log'], ['setup', 'Setup status']];
const DOW = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const isAdmin = () => ME?.role === 'admin';

async function boot() {
  CFG = await api('config').catch(() => ({ currency: '€' }));
  $$('.rname').forEach((e) => (e.textContent = CFG.restaurant || 'Takumi Sushi'));
  try { ME = await api('staff/me'); if (ME.role === 'staff') return denied(); shell(); } catch { login(); }
}
function denied() { $('#app').innerHTML = `<div class="panel" style="max-width:480px;margin:30px auto"><h2>Admin needs a manager or admin account</h2><p>You're signed in as staff. <a href="/staff">Go to the till</a>.</p></div>`; }
function login(err) {
  $('#app').innerHTML = `<form class="panel" id="login" style="max-width:420px;margin:30px auto"><h2>Admin sign-in</h2>
    <label for="le">Email</label><input id="le" name="email" type="email" autocomplete="username" required>
    <label for="lp">Password</label><input id="lp" name="password" type="password" autocomplete="current-password" required>
    <div id="lmsg"></div><button style="width:100%;margin-top:12px">Sign in</button></form>`;
  if (err) msg('#lmsg', false, err);
  $('#login').addEventListener('submit', async (e) => { e.preventDefault(); const f = new FormData(e.target);
    try { ME = await api('staff/login', { body: { email: f.get('email'), password: f.get('password') } }); ME.role === 'staff' ? denied() : shell(); } catch (x) { msg('#lmsg', false, x.message); } });
}
function shell() {
  $('#who').innerHTML = `${esc(ME.name)} · ${ME.role} · <a href="/staff" style="color:#ff8a7a">Till</a> · <a href="#" id="out" style="color:#ff8a7a">Sign out</a>`;
  $('#out').onclick = async (e) => { e.preventDefault(); await api('staff/logout', { body: {} }); location.reload(); };
  $('#app').innerHTML = `<div class="atabs" role="tablist">${TABS.filter(([k]) => isAdmin() || !['staff'].includes(k)).map(([k, l]) => `<button data-tab="${k}" aria-pressed="${tab === k}">${l}</button>`).join('')}</div><div id="body"></div><div id="drawer"></div>`;
  show();
}
async function show() {
  $$('.atabs button').forEach((b) => b.setAttribute('aria-pressed', b.dataset.tab === tab));
  history.replaceState(null, '', '#' + tab);
  $('#body').innerHTML = '<p class="mute"><span class="spin"></span></p>';
  try { await ({ overview, customers, campaigns, automations, rules, staff, activity, setup }[tab] || overview)(); }
  catch (e) { if (e.status === 401) return login('Session expired — sign in again.'); $('#body').innerHTML = `<div class="msg err">${esc(e.message)}</div>`; }
}

/* ---------------- overview ---------------- */
async function overview() {
  const o = await api('admin/overview'), k = o.kpi, cur = o.currency;
  const ret = k.cohort ? Math.round((k.retained / k.cohort) * 100) : null;
  const mx = Math.max(1, ...o.weeks.map((w) => w.n));
  const dist = Array.from({ length: o.visitsRequired }, (_, i) => o.dist.find((d) => d.s === i)?.n || 0).concat([o.dist.find((d) => d.s === -1)?.n || 0]); const md = Math.max(1, ...dist);
  const segs = ['active', 'vip', 'new', 'reward_ready', 'at_risk', 'lapsed', 'never'].map((s) => ({ s, n: o.segments.find((x) => x.segment === s)?.n || 0 })); const ms = Math.max(1, ...segs.map((x) => x.n));
  const push = o.channels.find((c) => c.channel === 'push') || { sent: 0, delivered: 0, clicked: 0 };
  $('#body').innerHTML = `<h2 class="lead">${ret === null ? `${k.total} members so far.` : `${ret}% of first-time guests came back within 60 days`}; ${k.ready} reward${k.ready === 1 ? ' is' : 's are'} waiting to be redeemed.</h2>
  <div class="kpis">
    <div class="kpi"><b>${k.total}</b><span>Registered customers</span><em>+${k.new30} in 30 days</em></div>
    <div class="kpi"><b>${k.active}</b><span>Active members (visit in 30 days)</span></div>
    <div class="kpi"><b>${k.returning_n}</b><span>Returning customers (2+ visits)</span></div>
    <div class="kpi"><b>${ret === null ? '—' : ret + '%'}</b><span>Retention: back within 60 days of first visit</span><em>cohort of ${k.cohort}</em></div>
    <div class="kpi"><b>${k.active ? (k.visits30 / k.active).toFixed(1) : '—'}</b><span>Visits per active member, 30 days</span></div>
    <div class="kpi"><b>${k.avg_gap ? k.avg_gap.toFixed(1) + ' d' : '—'}</b><span>Average time between visits</span></div>
    <div class="kpi"><b>${k.unlocked} / ${k.redeemed}</b><span>Rewards unlocked / redeemed</span><em>${pct(k.redeemed, k.unlocked)} redeemed</em></div>
    <div class="kpi"><b>${pct(push.delivered, push.sent)} · ${pct(push.clicked, push.delivered)}</b><span>Push delivery · click rate</span></div>
    <div class="kpi"><b>${money(k.rev30, cur)}</b><span>Member revenue, 30 days (receipts entered at stamp)</span><em>${money(k.rev, cur)} all time</em></div>
  </div>
  <div class="grid2">
    <div class="panel"><h3>Stamped visits per week</h3><div class="bars">${o.weeks.map((w) => `<div><b>${w.n}</b><i style="height:${(w.n / mx) * 100}%"></i><span>${esc(w.label)}</span></div>`).join('')}</div></div>
    <div class="panel"><h3>Where members are on the card</h3>${dist.map((n, i) => `<div class="hb"><span>${i < o.visitsRequired ? `${i} stamp${i === 1 ? '' : 's'}` : 'Reward ready'}</span><i class="${i === o.visitsRequired ? 'r' : ''}" style="width:${(n / md) * 100}%"></i><span>${n}</span></div>`).join('')}</div>
    <div class="panel"><h3>Customer segments</h3>${segs.map((x) => `<div class="hb"><span>${SEG[x.s]}</span><i class="${['at_risk', 'lapsed'].includes(x.s) ? 'r' : ''}" style="width:${(x.n / ms) * 100}%"></i><span>${x.n}</span></div>`).join('')}</div>
    <div class="panel"><h3>Message performance</h3><table class="stack"><thead><tr><th>Channel</th><th>Sent</th><th>Delivered</th><th>Clicked</th><th>Visit ≤ ${o.attributionDays} d</th></tr></thead><tbody>${['push', 'email', 'sms', 'inbox'].map((c) => { const x = o.channels.find((y) => y.channel === c) || { sent: 0, delivered: 0, clicked: 0, converted: 0 }; return `<tr><td><b>${c}</b></td><td>${x.sent}</td><td>${x.delivered} (${pct(x.delivered, x.sent)})</td><td>${x.clicked} (${pct(x.clicked, x.delivered)})</td><td>${x.converted}</td></tr>`; }).join('')}</tbody></table>
    <p class="mute" style="font-size:13px">Not delivered means suppressed (no consent, no device permission, frequency cap, provider not set up) or failed.</p></div>
  </div>
  <div class="row" style="margin-top:16px">${['kpi', 'customers', 'tx', 'notifications', 'consent'].map((t) => `<a class="btn ghost" href="/api/admin/export?type=${t}">Export ${t === 'kpi' ? 'KPI report' : t === 'tx' ? 'transactions' : t} (CSV)</a>`).join('')}</div>`;
}

/* ---------------- customers ---------------- */
async function customers() {
  $('#body').innerHTML = `<div class="row" style="margin-bottom:12px"><input id="cq" placeholder="Search name, email, phone, card" value="${esc(custQ)}" style="flex:2 1 220px">
    <select id="cs" style="flex:1 1 180px">${Object.keys(SEG).map((s) => `<option value="${s}" ${custSeg === s ? 'selected' : ''}>${SEG[s]}</option>`).join('')}</select>
    <a class="btn ghost" href="/api/admin/export?type=customers">Export</a>${isAdmin() ? '<button class="ghost" id="rmdemo">Remove demo data</button>' : ''}</div><div id="clist"></div>`;
  let t; $('#cq').oninput = (e) => { custQ = e.target.value; clearTimeout(t); t = setTimeout(list, 250); };
  $('#cs').onchange = (e) => { custSeg = e.target.value; list(); };
  $('#rmdemo') && ($('#rmdemo').onclick = () => { const m = modal(`<h3>Remove all demo customers?</h3><p>Deletes the sample customers, their history and the demo campaigns. Real customers are not touched.</p><div class="row"><button class="red" id="rmyes">Remove</button><button class="ghost" data-close>Cancel</button></div>`);
    m.querySelector('#rmyes').onclick = async () => { const r = await api('admin/demo/remove', { body: {} }); closeModal(); toast('Demo data removed', `${r.removed} customers deleted.`); list(); }; });
  await list();
}
async function list() {
  const rows = await api(`admin/customers?q=${encodeURIComponent(custQ)}&seg=${custSeg}`);
  $('#clist').innerHTML = `<p class="mute" style="font-size:14px">${rows.length} customer${rows.length === 1 ? '' : 's'}${rows.length === 500 ? ' (first 500)' : ''}</p>
  <div class="panel" style="padding:8px 14px"><table class="stack"><thead><tr><th>Customer</th><th>Contact</th><th>Registered</th><th>Visits</th><th>Card</th><th>Last visit</th><th>Segment</th><th>Consent</th></tr></thead><tbody>
  ${rows.map((c) => `<tr><td><a href="#" data-cust="${c.id}"><b>${esc(c.first_name)} ${esc(c.last_name || '')}</b></a>${c.is_demo ? ' <span class="pill">demo</span>' : ''}<br><small>${esc(c.card_number)}</small></td>
    <td><small>${esc(c.phone)}<br>${esc(c.email)}</small></td><td>${fD(c.created_at)}</td><td>${c.total_visits}</td>
    <td>${c.reward_status === 'unlocked' ? '<span class="pill r">Reward ready</span>' : `${c.stamps}`}</td><td>${fD(c.last_visit_at)}</td><td><small>${SEG[c.segment] || c.segment}</small></td>
    <td><small>${[c.push_device && 'push', c.consent.email && 'email', c.consent.sms && 'sms', c.consent.marketing && 'offers'].filter(Boolean).join(', ') || 'none'}</small></td></tr>`).join('') || '<tr><td colspan="8" class="mute">No customers match.</td></tr>'}</tbody></table></div>`;
}
async function openDrawer(id) {
  drawer = id; const d = await api('admin/customer?id=' + id), c = d.customer;
  $('#drawer').innerHTML = `<aside class="drawer" aria-label="Customer detail"><div class="row" style="justify-content:space-between"><h2>${esc(c.first_name)} ${esc(c.last_name || '')}</h2><button class="ghost" id="dclose">Close</button></div>
  <p class="mute" style="margin-top:0">${esc(c.card_number)} · ${esc(c.phone)} · ${esc(c.email)}<br>Registered ${fDY(c.created_at)} · ${SEG[c.segment] || ''} · favourite: ${esc(c.favourite_plate)} · Wallet: ${[c.wallet_apple && 'Apple', c.wallet_google && 'Google'].filter(Boolean).join(', ') || 'none'}</p>
  <div class="kpis" style="grid-template-columns:repeat(4,minmax(0,1fr))"><div class="kpi"><b>${c.total_visits}</b><span>Visits</span></div><div class="kpi"><b>${c.reward_status === 'unlocked' ? 'Ready' : c.stamps}</b><span>Stamps</span></div><div class="kpi"><b>${c.rewards_redeemed}</b><span>Redeemed</span></div><div class="kpi"><b>${money(c.spend_cents, CFG.currency)}</b><span>Spend</span></div></div>
  <form id="adj" class="row"><input name="delta" type="number" value="1" min="-20" max="20" style="width:80px" aria-label="Stamps to add or remove"><input name="reason" placeholder="Reason (required, logged)" style="flex:1 1 180px" required><button class="ghost">Adjust stamps</button></form>
  <form id="dm" class="row" style="margin-top:8px"><input name="body" placeholder="One-off message to ${esc(c.first_name)} (inbox, push, email)" style="flex:1 1 220px" required><button class="ghost">Send</button></form>
  <div class="row" style="margin-top:8px"><button class="ghost" id="link">New card link</button>${isAdmin() ? '<button class="ghost" id="del">Delete customer</button>' : ''}</div><div id="dmsg"></div>
  <h3 style="margin-top:18px">Transactions</h3><table><tbody>${d.transactions.map((x) => `<tr><td>${fDT(x.created_at)}</td><td>${x.type}${x.stamps_after != null ? ' → ' + x.stamps_after : ''}</td><td><small>${esc(x.reason || x.receipt_no || (x.plates || []).join(', '))}${x.amount_cents ? ' · ' + money(x.amount_cents, CFG.currency) : ''}${x.source ? ' · ' + x.source : ''}</small></td><td><small>${esc(x.staff || '')}</small></td></tr>`).join('') || '<tr><td class="mute">None</td></tr>'}</tbody></table>
  <h3 style="margin-top:18px">Messages</h3><table><tbody>${d.notifications.map((n) => `<tr><td>${fDT(n.created_at)}</td><td>${n.channel}${n.automation ? ' · ' + n.automation : ''}</td><td><small>${esc(n.title)}</small></td><td><small>${n.status === 'delivered' ? (n.clicked_at ? 'clicked' : 'delivered') + (n.converted_tx ? ' · visited' : '') : esc(n.status + (n.reason ? ': ' + n.reason : ''))}</small></td></tr>`).join('')}</tbody></table>
  <h3 style="margin-top:18px">Consent record</h3><table><tbody>${d.consent.map((x) => `<tr><td>${fDT(x.created_at)}</td><td>${x.kind}</td><td>${x.granted ? 'granted' : 'withdrawn'}</td><td><small>${esc(x.source)}</small></td></tr>`).join('')}</tbody></table></aside>`;
  $('#dclose').onclick = () => { drawer = null; $('#drawer').innerHTML = ''; };
  $('#adj').onsubmit = async (e) => { e.preventDefault(); const f = new FormData(e.target); try { await api('admin/customer/adjust', { body: { id, delta: f.get('delta'), reason: f.get('reason') } }); await openDrawer(id); toast('Stamps adjusted'); } catch (x) { msg('#dmsg', false, x.message); } };
  $('#dm').onsubmit = async (e) => { e.preventDefault(); const f = new FormData(e.target); try { const r = await api('admin/customer/message', { body: { id, body: f.get('body') } }); await openDrawer(id); msg('#dmsg', true, r.results.map((x) => `${x.channel}: ${x.status}${x.reason ? ' (' + x.reason + ')' : ''}`).join(' · ')); } catch (x) { msg('#dmsg', false, x.message); } };
  $('#link').onclick = async () => { const r = await api('admin/customer/link', { body: { id } }); const url = location.origin + r.path;
    modal(`<h3>New card link for ${esc(c.first_name)}</h3><p class="mute">The old link no longer works. Let the customer scan this with their phone camera, or send them the link.</p><div style="width:220px;margin:auto;background:#fff;padding:10px;border-radius:12px">${qrSvg(url)}</div><p><code>${esc(url)}</code></p><div class="row"><button id="cp">Copy link</button><button class="ghost" data-close>Close</button></div>`);
    $('#cp').onclick = () => navigator.clipboard.writeText(url).then(() => toast('Copied')); };
  $('#del') && ($('#del').onclick = () => { const m = modal(`<h3>Delete ${esc(c.first_name)}?</h3><p>Personal details are erased and the card stops working. Transactions stay, anonymised, for your records.</p><div class="row"><button class="red" id="dy">Delete</button><button class="ghost" data-close>Cancel</button></div>`);
    m.querySelector('#dy').onclick = async () => { await api('admin/customer/delete', { body: { id } }); closeModal(); drawer = null; $('#drawer').innerHTML = ''; list(); }; });
}

/* ---------------- campaigns ---------------- */
async function campaigns() {
  const d = await api('admin/campaigns');
  $('#body').innerHTML = `<div class="grid2"><form class="panel" id="cf"><h3>New campaign</h3>
    <label for="cn">Name</label><input id="cn" name="name" placeholder="Friday omakase" required maxlength="80">
    <label for="cs">Audience</label><select id="cs" name="segment">${Object.keys(SEG).map((s) => `<option value="${s}">${SEG[s]} (${d.audiences[s]})</option>`).join('')}</select>
    <label>Channels</label><div class="row">${['inbox', 'push', 'email', 'sms'].map((c) => `<label class="check" style="margin:0"><input type="checkbox" name="ch" value="${c}" ${c !== 'sms' ? 'checked' : ''}> ${c === 'inbox' ? 'card inbox' : c}</label>`).join('')}</div>
    <label for="ct">Title</label><input id="ct" name="title" placeholder="A seat at the counter, {first}" maxlength="80">
    <label for="cb">Message</label><textarea id="cb" name="body" rows="3" maxlength="500" required placeholder="Use {first}, {fav}, {plates} to personalise"></textarea>
    <label for="cw">Send at</label><input id="cw" name="when" type="datetime-local"><p class="mute" style="font-size:13px;margin:4px 0">Leave empty to send now. Only customers who agreed to offers receive it, on channels they allowed, with a frequency cap. Scheduled campaigns go out with the daily job, or as soon as someone opens this admin after the time.</p>
    <div id="cmsg"></div><button>Create campaign</button></form>
  <div class="panel"><h3>Campaigns</h3><table class="stack"><thead><tr><th>Campaign</th><th>Status</th><th>Delivered</th><th>Clicked</th><th>Visited</th><th></th></tr></thead><tbody>${d.campaigns.map((c) => `<tr><td><b>${esc(c.name)}</b><br><small>${esc(SEG[c.segment] || c.segment)} · ${c.channels.join(' + ')}</small></td>
    <td>${c.status === 'scheduled' ? `<span class="pill">Scheduled ${fDT(c.scheduled_at)}</span>` : c.status === 'sent' ? `<span class="pill g">Sent ${fD(c.sent_at)}</span>` : `<span class="pill">${c.status}</span>`}</td>
    <td>${c.delivered}/${c.sent}</td><td>${pct(c.clicked, c.delivered)}</td><td>${pct(c.converted, c.delivered)}</td>
    <td>${c.status === 'scheduled' ? `<button class="ghost" data-send="${c.id}">Send now</button> <button class="ghost" data-cancel="${c.id}">Cancel</button>` : ''}</td></tr>`).join('') || '<tr><td class="mute">No campaigns yet.</td></tr>'}</tbody></table></div></div>`;
  $('#cf').onsubmit = async (e) => { e.preventDefault(); const f = new FormData(e.target);
    try { const r = await api('admin/campaigns/create', { body: { name: f.get('name'), segment: f.get('segment'), channels: f.getAll('ch'), title: f.get('title'), body: f.get('body'), scheduledAt: f.get('when') ? new Date(f.get('when')).toISOString() : null } });
      toast(r.result ? 'Campaign sent' : 'Campaign scheduled', r.result ? `${r.result.recipients} recipients · ${r.result.delivered} delivered · ${r.result.suppressed} suppressed` : ''); campaigns(); }
    catch (x) { msg('#cmsg', false, x.message); } };
  $$('[data-send]').forEach((b) => (b.onclick = async () => { b.disabled = true; const r = await api('admin/campaigns/send', { body: { id: b.dataset.send } }); toast('Campaign sent', `${r.result.delivered} delivered`); campaigns(); }));
  $$('[data-cancel]').forEach((b) => (b.onclick = async () => { await api('admin/campaigns/cancel', { body: { id: b.dataset.cancel } }); campaigns(); }));
}

/* ---------------- automations ---------------- */
async function automations() {
  const list = await api('admin/automations'), ro = !isAdmin();
  $('#body').innerHTML = `<p class="mute">Automations run on loyalty events (sign-up, stamp, unlock) and in the daily job (inactivity, reminders, weekly offers, expiry). Each message respects the customer's consent and device permissions. Use <b>{first}</b>, <b>{plates}</b>, <b>{left}</b>, <b>{fav}</b> and <b>{restaurant}</b> in messages.</p>
  <div class="row" style="margin-bottom:14px"><button id="run">Run daily job now</button><label class="check" style="margin:0"><input type="checkbox" id="force"> include weekly offers today</label></div><div id="runmsg"></div>
  ${list.map((a) => `<form class="auto" data-code="${a.code}"><div class="row" style="justify-content:space-between"><b style="font-size:17px">${a.code} · ${esc(a.name)}</b><label class="check" style="margin:0"><input type="checkbox" name="enabled" ${a.enabled ? 'checked' : ''} ${ro ? 'disabled' : ''}> On</label></div>
    <p class="mute" style="margin:4px 0;font-size:14px">${esc(a.trigger_desc)} · ${a.kind === 'marketing' ? 'needs offer consent' : 'service message'}</p>
    ${'n' in a.params ? `<label>Visit number</label><input name="n" type="number" min="1" value="${a.params.n}" style="width:110px">` : ''}
    ${'days' in a.params ? `<label>Days</label><input name="days" type="number" min="1" value="${a.params.days}" style="width:110px">` : ''}
    ${a.code === 'G' ? `<label>Send on</label><select name="weekday" style="width:140px">${DOW.map((d, i) => `<option value="${i}" ${+a.params.weekday === i ? 'selected' : ''}>${d}</option>`).join('')}</select>` : ''}
    <div class="row" style="margin-top:8px">${['inbox', 'push', 'email', 'sms'].map((c) => `<label class="check" style="margin:0"><input type="checkbox" name="ch" value="${c}" ${a.channels.includes(c) ? 'checked' : ''}> ${c}</label>`).join('')}</div>
    ${a.code === 'G' ? Object.entries(a.params.offers).map(([s, o]) => `<label>${SEG[s] || s}</label><input name="ot_${s}" value="${esc(o.t)}" maxlength="80"><input name="ob_${s}" value="${esc(o.b)}" maxlength="300" style="margin-top:4px">`).join('')
    : `<label>Title</label><input name="title" value="${esc(a.title_tpl)}" maxlength="80"><label>Message</label><textarea name="body" rows="2" maxlength="500">${esc(a.body_tpl)}</textarea>`}
    ${ro ? '' : '<button style="margin-top:10px">Save</button>'}<span class="amsg"></span></form>`).join('')}`;
  $('#run').onclick = async (e) => { e.target.disabled = true; try { const r = await api('admin/automations/run', { body: { forceOffers: $('#force').checked } }); msg('#runmsg', true, `Done: ${r.inactive} inactivity messages, ${r.reminders} reward reminders, ${r.offers} personalised offers, ${r.expired} expired rewards, ${r.campaigns} scheduled campaigns sent.`); } catch (x) { msg('#runmsg', false, x.message); } e.target.disabled = false; };
  $$('form.auto').forEach((f) => (f.onsubmit = async (e) => { e.preventDefault(); const d = new FormData(f), code = f.dataset.code;
    const offers = {}; for (const [k, v] of d) { const m = /^o([tb])_(\w+)$/.exec(k); if (m) (offers[m[2]] ||= {})[m[1]] = v; }
    try { await api('admin/automations/save', { body: { code, enabled: d.get('enabled') === 'on', channels: d.getAll('ch'), title: d.get('title'), body: d.get('body'), params: { n: d.get('n'), days: d.get('days'), weekday: d.get('weekday'), offers } } }); toast(`Automation ${code} saved`); }
    catch (x) { toast('Not saved', x.message); } }));
}

/* ---------------- rules & settings ---------------- */
async function rules() {
  const { rules: r, settings: s } = await api('admin/rules'), ro = !isAdmin() ? 'disabled' : '';
  const plates = [...new Set([...r.eligible_plates, 'Salmon nigiri', 'Tuna nigiri', 'Yellowtail nigiri', 'Ebi nigiri', 'Tamago nigiri', 'Salmon avocado maki', 'California maki', 'Cucumber maki', 'Inari', 'Aburi salmon', 'Eel nigiri', 'Edamame'])];
  $('#body').innerHTML = `<form class="panel" id="rf" style="max-width:860px"><fieldset ${ro} style="border:0;padding:0;margin:0"><h3>Loyalty rules</h3><p class="mute" style="margin-top:0">Changes apply from the next stamp. Progress is kept; cards that already meet a lower target unlock right away.</p>
  <div class="grid2" style="gap:0 18px">
    <div><label>Visits to unlock</label><input name="visits_required" type="number" min="2" max="20" value="${r.visits_required}"></div>
    <div><label>Free plates in the reward</label><input name="reward_plates" type="number" min="1" max="20" value="${r.reward_plates}"></div>
    <div><label>Minimum qualifying purchase (${esc(s.currency)})</label><input name="min_spend" type="number" min="0" step="0.5" value="${r.min_spend_cents / 100}"></div>
    <div><label>Hours between stamps</label><input name="cooldown_hours" type="number" min="0" max="168" value="${r.cooldown_hours}"></div>
    <div><label>Max stamps per card per day</label><input name="max_stamps_per_day" type="number" min="1" max="10" value="${r.max_stamps_per_day}"></div>
    <div><label>Reward valid for (days)</label><input name="reward_validity_days" type="number" min="1" value="${r.reward_validity_days}"></div>
    <div><label>Visit attribution window (days)</label><input name="attribution_days" type="number" min="1" max="60" value="${r.attribution_days}"></div>
  </div>
  <label class="check"><input type="checkbox" name="dine_in_only" ${r.dine_in_only ? 'checked' : ''}> <span>Only dine-in orders qualify</span></label>
  <label class="check"><input type="checkbox" name="lock_before_redeem" ${r.lock_before_redeem ? 'checked' : ''}> <span>A full card must be redeemed before new stamps</span></label>
  <label>Rewards can't be redeemed on</label><div class="row">${DOW.map((d, i) => `<label class="check" style="margin:0"><input type="checkbox" name="dow" value="${i}" ${r.blocked_redeem_dow.includes(i) ? 'checked' : ''}> ${d}</label>`).join('')}</div>
  <label>Eligible free plates</label><div class="platepick">${plates.map((p) => `<label><input type="checkbox" name="plate" value="${esc(p)}" ${r.eligible_plates.includes(p) ? 'checked' : ''}> ${esc(p)}</label>`).join('')}</div>
  <div class="row" style="margin-top:8px"><input id="np" placeholder="Add another plate" style="flex:1" maxlength="60"><button type="button" class="ghost" id="npb">Add</button></div>
  <h3 style="margin-top:24px">Restaurant settings</h3>
  <div class="grid2" style="gap:0 18px">
    <div><label>Restaurant name</label><input name="restaurant_name" value="${esc(s.restaurant_name)}" maxlength="60"></div>
    <div><label>Currency symbol</label><input name="currency" value="${esc(s.currency)}" maxlength="4"></div>
    <div><label>Time zone</label><input name="timezone" value="${esc(s.timezone)}" placeholder="Europe/Paris"></div>
    <div><label>Marketing frequency cap (hours)</label><input name="freq_cap_hours" type="number" min="0" value="${s.freq_cap_hours}"></div>
  </div>
  <label>Message shown on every card</label><input name="promo_message" value="${esc(s.promo_message)}" maxlength="160">
  <label class="check"><input type="checkbox" name="sms_enabled" ${s.sms_enabled ? 'checked' : ''}> <span>SMS channel switched on (needs Twilio keys)</span></label>
  <div id="rmsg"></div>${ro ? '<p class="mute">Only an admin can change rules.</p>' : '<button style="margin-top:12px">Save</button>'}</fieldset></form>`;
  $('#npb')?.addEventListener('click', () => { const v = $('#np').value.trim(); if (!v) return; $('.platepick').insertAdjacentHTML('beforeend', `<label><input type="checkbox" name="plate" value="${esc(v)}" checked> ${esc(v)}</label>`); $('#np').value = ''; });
  $('#rf').onsubmit = async (e) => { e.preventDefault(); const f = new FormData(e.target), on = (n) => f.get(n) === 'on';
    const body = { rules: { visits_required: f.get('visits_required'), reward_plates: f.get('reward_plates'), min_spend: f.get('min_spend'), cooldown_hours: f.get('cooldown_hours'), max_stamps_per_day: f.get('max_stamps_per_day'), reward_validity_days: f.get('reward_validity_days'), attribution_days: f.get('attribution_days'), dine_in_only: on('dine_in_only'), lock_before_redeem: on('lock_before_redeem'), blocked_redeem_dow: f.getAll('dow').map(Number), eligible_plates: f.getAll('plate') },
      settings: { restaurant_name: f.get('restaurant_name'), currency: f.get('currency'), timezone: f.get('timezone'), freq_cap_hours: f.get('freq_cap_hours'), promo_message: f.get('promo_message'), sms_enabled: on('sms_enabled') } };
    try { const r = await api('admin/rules/save', { body }); msg('#rmsg', true, 'Saved.' + (r.unlockedNow ? ` ${r.unlockedNow} card(s) unlocked their reward.` : '')); } catch (x) { msg('#rmsg', false, x.message); } };
}

/* ---------------- staff ---------------- */
async function staff() {
  const rows = await api('admin/staff');
  $('#body').innerHTML = `<div class="grid2"><div class="panel"><h3>Team</h3><table class="stack"><thead><tr><th>Name</th><th>Email</th><th>Role</th><th>Status</th><th></th></tr></thead><tbody>${rows.map((s) => `<tr><td>${esc(s.name)}</td><td><small>${esc(s.email)}</small></td>
    <td><select data-role="${s.id}" style="padding:6px">${['staff', 'manager', 'admin'].map((r) => `<option ${r === s.role ? 'selected' : ''}>${r}</option>`).join('')}</select></td>
    <td>${s.active ? '<span class="pill g">active</span>' : '<span class="pill">off</span>'}${s.locked_until && new Date(s.locked_until) > new Date() ? ' <span class="pill r">locked</span>' : ''}</td>
    <td><button class="ghost" data-toggle="${s.id}" data-active="${s.active}">${s.active ? 'Deactivate' : 'Activate'}</button> <button class="ghost" data-pw="${s.id}">New password</button></td></tr>`).join('')}</tbody></table>
    <p class="mute" style="font-size:13px">Staff can scan and stamp. Managers can also do manual lookups, see the admin dashboard and send campaigns. Admins can change rules, automations and the team.</p></div>
  <form class="panel" id="sf"><h3>Add a team member</h3><label>Name</label><input name="name" required maxlength="60"><label>Email</label><input name="email" type="email" required>
    <label>Role</label><select name="role"><option>staff</option><option>manager</option><option>admin</option></select><label>Temporary password (8+ characters)</label><input name="password" type="text" minlength="8" required autocomplete="new-password">
    <div id="smsg"></div><button style="margin-top:12px">Add</button></form></div>`;
  const upd = async (body) => { try { await api('admin/staff/update', { body }); toast('Saved'); staff(); } catch (x) { toast('Not saved', x.message); staff(); } };
  $$('[data-role]').forEach((s) => (s.onchange = () => upd({ id: s.dataset.role, role: s.value })));
  $$('[data-toggle]').forEach((b) => (b.onclick = () => upd({ id: b.dataset.toggle, active: b.dataset.active !== 'true' })));
  $$('[data-pw]').forEach((b) => (b.onclick = () => { const m = modal(`<h3>Set a new password</h3><input id="npw" type="text" minlength="8" autocomplete="new-password"><div class="row" style="margin-top:12px"><button id="npwb">Save</button><button class="ghost" data-close>Cancel</button></div>`);
    m.querySelector('#npwb').onclick = () => { const pw = m.querySelector('#npw').value; closeModal(); upd({ id: b.dataset.pw, password: pw }); }; }));
  $('#sf').onsubmit = async (e) => { e.preventDefault(); const f = new FormData(e.target); try { await api('admin/staff/create', { body: Object.fromEntries(f) }); toast('Team member added'); staff(); } catch (x) { msg('#smsg', false, x.message); } };
}

/* ---------------- activity ---------------- */
async function activity() {
  const types = [['tx', 'Transactions'], ['rejected', 'Rejected attempts'], ['notifications', 'Messages'], ['consent', 'Consent'], ['audit', 'Admin changes']];
  const q = logType === 'rejected' ? 'admin/logs?type=tx&filter=rejected' : logType === 'tx' ? 'admin/logs?type=tx&filter=ok' : `admin/logs?type=${logType}`;
  const rows = await api(q);
  const cols = rows.length ? Object.keys(rows[0]) : [];
  const fmt = (k, v) => v == null ? '' : k === 'created_at' || k === 'clicked_at' ? fDT(v) : k === 'amount_cents' ? money(v, CFG.currency) : typeof v === 'boolean' ? (v ? 'yes' : 'no') : esc(v);
  $('#body').innerHTML = `<div class="atabs">${types.map(([k, l]) => `<button data-log="${k}" aria-pressed="${logType === k}">${l}</button>`).join('')}<a class="btn ghost" href="/api/admin/export?type=${logType === 'rejected' ? 'tx' : logType}">Export CSV</a></div>
  <div class="panel scroll" style="padding:8px 14px"><table><thead><tr>${cols.map((c) => `<th>${esc(c.replace(/_/g, ' '))}</th>`).join('')}</tr></thead><tbody>${rows.map((r) => `<tr>${cols.map((c) => `<td><small>${fmt(c, r[c])}</small></td>`).join('')}</tr>`).join('') || '<tr><td class="mute">Nothing yet.</td></tr>'}</tbody></table></div><p class="mute" style="font-size:13px">Latest 200 entries; the export has everything.</p>`;
  $$('[data-log]').forEach((b) => (b.onclick = () => { logType = b.dataset.log; activity(); }));
}

/* ---------------- setup status ---------------- */
async function setup() {
  const s = await api('admin/status');
  const item = (ok, title, text) => `<li><span class="pill ${ok ? 'g' : 'r'}">${ok ? 'on' : 'off'}</span><span><b>${title}</b><br><small>${text}</small></span></li>`;
  $('#body').innerHTML = `<div class="panel" style="max-width:820px"><h3>What's switched on</h3><ul class="list status">
    ${item(true, 'Card, staff till, admin, analytics', 'Always on.')}
    ${item(s.push, 'Push alerts (PWA)', 'Needs VAPID_PUBLIC_KEY and VAPID_PRIVATE_KEY. Run <code>npm run setup -- --secrets</code> to generate them.')}
    ${item(s.cron, 'Daily automations (Vercel Cron)', 'Needs CRON_SECRET. Runs every day at 09:00 UTC; you can also run it from Automations.')}
    ${item(s.email, 'Email (Resend)', 'Needs RESEND_API_KEY and EMAIL_FROM on a verified domain.')}
    ${item(s.sms, 'SMS (Twilio)', 'Optional. Needs TWILIO_SID, TWILIO_TOKEN, TWILIO_FROM, and SMS switched on in Rules & settings.')}
    ${item(s.walletApple, 'Apple Wallet', 'Needs an Apple Developer account, a Pass Type ID certificate and the APPLE_* variables (see README).')}
    ${item(s.walletGoogle, 'Google Wallet', 'Needs a Google Wallet issuer account and a service account (GOOGLE_ISSUER_ID, GOOGLE_SERVICE_ACCOUNT).')}
  </ul><p class="mute" style="font-size:14px">Customers can always save their card to the Home Screen; Wallet buttons appear on cards automatically once Wallet is set up.</p></div>`;
}

document.addEventListener('click', (e) => {
  const t = e.target.closest('[data-tab],[data-cust]'); if (!t) return;
  if (t.dataset.tab) { tab = t.dataset.tab; drawer = null; $('#drawer').innerHTML = ''; show(); }
  if (t.dataset.cust) { e.preventDefault(); openDrawer(t.dataset.cust).catch((x) => toast('Error', x.message)); }
});
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') { closeModal(); if (drawer) { drawer = null; $('#drawer').innerHTML = ''; } } });
boot();
