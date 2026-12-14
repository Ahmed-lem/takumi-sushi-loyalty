import { $, $$, api, esc, fD, fDY, msg, modal, closeModal, toast, qrSvg, nigiri } from '/common.js';

const KEY = window.CARD_KEY;
const H = { 'x-card-key': KEY };
const call = (p, body) => api(p, { body, headers: H });
let V = null, CFG = {}, tab = 'card', lastStamps = null, tokenTimer, tokenExp = 0, deferredInstall = null;

const isIOS = /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const standalone = matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
addEventListener('beforeinstallprompt', (e) => { e.preventDefault(); deferredInstall = e; if (V) render(); });
if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});

async function load(first) {
  if (!KEY) {
    $('#app').innerHTML = `<div class="panel" style="margin-top:30px"><h2>Open your card</h2><p>Your card opens from the personal link you got when you signed up. On this phone we don't have it yet.</p><div class="row"><a class="btn red" href="/">Join the programme</a><a class="btn ghost" href="/#lost">Lost your link?</a></div></div>`;
    return;
  }
  try {
    const [v, c] = await Promise.all([call('card/view'), first ? api('config') : Promise.resolve(CFG)]);
    CFG = c;
    const grew = lastStamps !== null && v.card.stamps > lastStamps;
    if (grew && !v.reward) toast('Visit stamped', `${v.card.stamps} of ${v.rules.visits} — ${v.rules.visits - v.card.stamps} to go.`);
    V = v; document.title = `My ${v.restaurant} card`;
    render(grew ? v.card.stamps : 0);
    lastStamps = v.card.stamps;
    if (v.reward && !v.reward.seen) showWon();
  } catch (e) {
    if (e.status === 404 || e.status === 401) { try { localStorage.removeItem('tk_card'); } catch {} }
    $('#app').innerHTML = `<div class="panel" style="margin-top:30px"><h2>We couldn't open this card</h2><p>${esc(e.message)}</p><a class="btn red" href="/">Back to the start</a></div>`;
  }
}

function render(newStamp = 0) {
  const v = V, r = v.rules, won = !!v.reward, left = Math.max(0, r.visits - v.card.stamps);
  $('#tabs').classList.remove('hide');
  $$('#tabs button').forEach((b) => b.setAttribute('aria-pressed', b.dataset.tab === tab));
  const unread = v.inbox.filter((n) => !n.clicked_at).length;
  $('#tabs [data-tab=activity]').textContent = 'Activity' + (unread ? ` (${unread})` : '');
  let html = '';
  if (tab === 'card') {
    const stamps = Array.from({ length: r.visits }, (_, i) => i < v.card.stamps ? `<span class="st on ${newStamp === i + 1 ? 'new' : ''}">${nigiri(i)}</span>` : `<span class="st">${i + 1}</span>`).join('');
    html = `<div class="card">
      <div class="ctop"><div class="row" style="gap:10px"><span class="mark">匠</span><div><b>${esc(v.restaurant)}</b><small>Membership card</small></div></div><span class="pill" style="background:rgba(0,0,0,.35);color:#fff">${v.card.totalVisits >= 10 ? 'Regular' : 'Member'}</span></div>
      <div class="cname"><b>${esc(v.customer.first)}</b><small>${esc(v.card.number)} · member since ${new Date(v.card.memberSince).toLocaleDateString('en-GB', { month: 'short', year: 'numeric' })}</small></div>
      <div class="stamps" style="--n:${r.visits}" role="img" aria-label="${v.card.stamps} of ${r.visits} visits">${stamps}</div>
      <p class="cstat">${won ? `<b>${v.reward.plates} free sushi plates are ready.</b> Show this code at the till · valid until ${fDY(v.reward.expiresAt)}` : left === r.visits ? `Your journey starts now: <b>${r.visits} visits</b> unlock ${r.plates} free plates.` : `<b>${left} more visit${left > 1 ? 's' : ''}</b> to unlock ${r.plates} free sushi plates.`}</p>
      <div class="qrbox"><div id="qr" role="img" aria-label="Your live QR code"></div><div class="qrmeta"><b>Show to staff</b>Live code. It refreshes every 30 s, so screenshots can't be reused.<div class="ring"><i id="qrbar"></i></div><small id="qrc" style="color:#6b645b"></small></div></div>
      <p class="promo">${esc(v.promo)}</p></div>
      <div class="acts">${installHtml()}${CFG.walletApple ? `<a class="btn wbtn" href="/api/wallet/apple?k=${encodeURIComponent(KEY)}">Add to Apple Wallet</a>` : ''}${CFG.walletGoogle ? `<a class="btn wbtn" href="/api/wallet/google?k=${encodeURIComponent(KEY)}">Add to Google Wallet</a>` : ''}</div>
      ${pushHtml()}`;
  } else if (tab === 'activity') {
    html = `<div class="panel"><h3>Inbox</h3><ul class="list">${v.inbox.map((n) => `<li class="${n.clicked_at ? '' : 'unread'}" data-read="${n.id}"><span><b>${esc(n.title)}</b><br><span style="font-size:14px">${esc(n.body)}</span><br><small>${fD(n.created_at)}</small></span></li>`).join('') || '<li class="mute">No messages yet.</li>'}</ul>
      <h3 style="margin-top:20px">Visits</h3><ul class="list">${v.visits.map((x) => `<li><span>${x.type === 'redeem' ? `<b>Free plates enjoyed</b><br><small>${esc((x.plates || []).join(', '))}</small>` : x.type === 'adjust' ? `<b>Adjusted by the restaurant</b>` : x.type === 'expire' ? `<b>Reward expired</b>` : `<b>Visit stamped</b><br><small>${esc(x.order_type || '')} · receipt ${esc(x.receipt_no)}</small>`}</span><small style="text-align:right">${fD(x.created_at)}${x.stamps_after != null ? `<br>${x.stamps_after}/${r.visits}` : ''}</small></li>`).join('') || '<li class="mute">No visits yet. Show your card on your next visit.</li>'}</ul></div>`;
  } else if (tab === 'offers') {
    html = `${v.offer ? `<div class="offer"><small>Picked for you</small><h3>${esc(v.offer.title)}</h3><p style="margin:0">${esc(v.offer.body)}</p></div>` : ''}
      <div class="offer" style="background:var(--panel)"><small>At the restaurant</small><h3 style="color:var(--ink)">${esc(v.promo)}</h3></div>
      <div class="panel"><h3>How it works</h3><p class="mute" style="margin:0">You get one stamp per qualifying visit of ${esc(CFG.currency || '€')}${r.minSpend} or more${r.dineInOnly ? ' (dine-in)' : ''}. After ${r.visits} visits you get ${r.plates} free plates, chosen from: ${esc(r.eligible.join(', '))}. The reward is valid for ${r.validityDays} days.</p></div>`;
  } else {
    const c = v.customer;
    html = `<form class="panel" id="pf"><h3>Your details</h3>
      <label for="f1">First name</label><input id="f1" name="first" value="${esc(c.first)}" maxlength="60">
      <label for="f2">Last name</label><input id="f2" name="last" value="${esc(c.last || '')}" maxlength="60">
      <label for="f3">Mobile</label><input id="f3" name="phone" type="tel" value="${esc(c.phone)}">
      <label for="f4">Email</label><input id="f4" name="email" type="email" value="${esc(c.email)}">
      <label for="f5">Favourite plate</label><select id="f5" name="fav">${['salmon', 'tuna', 'yellowtail', 'ebi', 'tamago', 'eel'].map((f) => `<option ${f === c.fav ? 'selected' : ''}>${f}</option>`).join('')}</select>
      <h3 style="margin-top:20px">Messages</h3>
      <label class="check"><input type="checkbox" name="email_c" ${v.consent.email ? 'checked' : ''}> <span>Email updates</span></label>
      <label class="check"><input type="checkbox" name="sms_c" ${v.consent.sms ? 'checked' : ''}> <span>Text messages (SMS)</span></label>
      <label class="check"><input type="checkbox" name="marketing" ${v.consent.marketing ? 'checked' : ''}> <span>Personalised offers and news</span></label>
      <p class="mute" style="font-size:13px">Push alerts on this phone: <b>${v.consent.push ? 'on' : 'off'}</b>. ${v.consent.push ? '<a href="#" data-act="pushoff">Turn off</a>' : 'Turn them on from the Card tab.'}</p>
      <div id="pmsg"></div><div class="row"><button>Save</button><button type="button" class="ghost" data-act="del">Delete my card</button></div></form>`;
  }
  $('#app').innerHTML = html;
  if (tab === 'card') { tokenExp = 0; tickToken(); }
}

function installHtml() {
  if (standalone) return '';
  if (deferredInstall) return `<button class="red" data-act="install">Add card to Home Screen</button>`;
  if (isIOS) return `<button class="red" data-act="iosinstall">Add card to Home Screen</button>`;
  return `<button class="ghost" data-act="otherinstall">Save this card on your phone</button>`;
}
function pushHtml() {
  if (V.consent.push) return '';
  if (!CFG.vapidPublicKey) return '';
  if (isIOS && !standalone) return `<div class="ask"><p><b>Want reward alerts?</b><br>On iPhone, first add the card to your Home Screen, then open it from there to turn alerts on.</p></div>`;
  if (!('PushManager' in window) || !('Notification' in window)) return '';
  if (Notification.permission === 'denied') return `<div class="ask"><p>Alerts are blocked for this site in your browser settings.</p></div>`;
  return `<div class="ask"><p><b>Get reward alerts?</b><br>We'll tell you when a visit is stamped and when your free plates unlock.</p><button data-act="push" style="flex:none">Turn on</button></div>`;
}

/* live QR */
async function tickToken() {
  clearTimeout(tokenTimer);
  if (tab !== 'card' || !$('#qr')) return;
  const now = Date.now();
  if (now >= tokenExp - 1500) {
    try { const t = await call('card/token'); $('#qr').innerHTML = qrSvg(t.token); tokenExp = Date.now() + t.expiresIn; }
    catch { $('#qrc') && ($('#qrc').textContent = 'Offline: reconnect to show your code'); tokenExp = Date.now() + 5000; }
  }
  const s = Math.max(0, Math.ceil((tokenExp - Date.now()) / 1000));
  if ($('#qrbar')) { $('#qrbar').style.width = Math.min(100, (s / 30) * 100) + '%'; $('#qrc').textContent = `New code in ${s} s`; }
  tokenTimer = setTimeout(tickToken, 1000);
}

function showWon() {
  call('card/seen', {}).catch(() => {});
  V.reward.seen = true;
  const ov = document.createElement('div'); ov.className = 'won'; ov.id = 'won';
  ov.innerHTML = `<div><div class="sun"></div><p style="letter-spacing:.2em;margin:16px 0 0;color:#ff8a7a">おめでとう</p><h2>${V.reward.plates} free sushi plates</h2><p>Congratulations, ${esc(V.customer.first)}. Your next sushi experience is on us.</p>
    <div class="plates">${Array.from({ length: Math.min(9, V.reward.plates) }, (_, i) => `<span style="animation-delay:${0.5 + i * 0.18}s">${nigiri(i)}</span>`).join('')}</div>
    <p style="color:#bdb4a7">Valid until ${fDY(V.reward.expiresAt)}. Show your card at the till.</p><button class="red" data-act="closewon">View my card</button></div>`;
  document.body.append(ov);
}

async function enablePush() {
  try {
    const reg = await navigator.serviceWorker.ready;
    const perm = await Notification.requestPermission();
    if (perm !== 'granted') { toast('Alerts not turned on', 'You can change this later in your browser settings.'); return render(); }
    const key = Uint8Array.from(atob(CFG.vapidPublicKey.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (CFG.vapidPublicKey.length % 4)) % 4)), (c) => c.charCodeAt(0));
    const sub = (await reg.pushManager.getSubscription()) || (await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key }));
    await call('card/push', { subscription: sub.toJSON() });
    toast('Alerts are on', "We'll let you know when your visit is stamped.");
    await load();
  } catch (e) { toast('Could not turn on alerts', e.message); }
}

document.addEventListener('click', async (e) => {
  const t = e.target.closest('[data-tab],[data-act],[data-read]'); if (!t) return;
  if (t.dataset.tab) { tab = t.dataset.tab; scrollTo(0, 0); return render(); }
  if (t.dataset.read) { const n = V.inbox.find((x) => x.id === t.dataset.read); if (n && !n.clicked_at) { n.clicked_at = new Date().toISOString(); call('card/click', { id: n.id }).catch(() => {}); render(); } return; }
  const a = t.dataset.act;
  if (a === 'closewon') $('#won')?.remove();
  if (a === 'push') { t.disabled = true; enablePush(); }
  if (a === 'pushoff') { e.preventDefault(); try { const reg = await navigator.serviceWorker.getRegistration(); const s = await reg?.pushManager.getSubscription(); await s?.unsubscribe(); } catch {} await call('card/push-off', {}); await load(); }
  if (a === 'install') { deferredInstall.prompt(); await deferredInstall.userChoice; deferredInstall = null; render(); }
  if (a === 'iosinstall') modal(`<h3>Add your card to the Home Screen</h3><ol class="steps"><li>Tap the <b>Share</b> button <span aria-hidden="true">⎋</span> at the bottom of Safari (in Chrome on iPhone it's at the top right).</li><li>Choose <b>Add to Home Screen</b>.</li><li>Tap <b>Add</b>. Your card now opens like an app, and you can turn on reward alerts from it.</li></ol><p class="mute" style="font-size:14px">If you opened this link inside another app (Instagram, Gmail…), first choose “Open in Safari”.</p><button data-close>Got it</button>`);
  if (a === 'otherinstall') modal(`<h3>Save this card</h3><p>Open your browser menu (⋮) and choose <b>Install app</b> or <b>Add to Home screen</b>. You can also bookmark this page, since it's your personal link.</p><button data-close>OK</button>`);
  if (a === 'del') modal(`<h3>Delete your card?</h3><p>Your stamps and any reward will be lost and your details erased.</p><div class="row"><button class="red" data-act="delyes">Delete my card</button><button class="ghost" data-close>Keep it</button></div>`);
  if (a === 'delyes') { await call('card/delete', {}); try { localStorage.removeItem('tk_card'); } catch {} closeModal(); location.href = '/'; }
});
document.addEventListener('submit', async (e) => {
  if (e.target.id !== 'pf') return; e.preventDefault();
  const f = new FormData(e.target), on = (n) => f.get(n) === 'on';
  try {
    await call('card/profile', { first: f.get('first'), last: f.get('last'), phone: f.get('phone'), email: f.get('email'), fav: f.get('fav'),
      consent: { email: on('email_c'), sms: on('sms_c'), marketing: on('marketing') } });
    await load(); tab = 'profile'; render(); msg('#pmsg', true, 'Saved.');
  } catch (err) { msg('#pmsg', false, err.message); }
});
if (location.hash === '#inbox') tab = 'activity';
if (location.hash === '#welcome') { history.replaceState(null, '', location.pathname); setTimeout(() => toast('Your card is ready', isIOS ? 'Tip: add it to your Home Screen so it’s always one tap away.' : 'Tip: save it to your Home Screen.'), 600); }
load(true);
// live updates while the card is open (e.g. at the till)
setInterval(() => { if (document.visibilityState === 'visible' && KEY && V && !$('#modal') && tab !== 'profile') load(); }, 12000);
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && V) { tokenExp = 0; load(); } });
