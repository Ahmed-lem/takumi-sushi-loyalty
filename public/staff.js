import { $, $$, api, esc, fDT, fDY, fT, ago, money, msg } from '/common.js';

let ME = null, CFG = {}, S = null, stream = null, scanning = false, busy = false, detector = null, lastCode = '', lastCodeAt = 0;

async function boot() {
  CFG = await api('config').catch(() => ({ currency: '€' }));
  $$('.rname').forEach((e) => (e.textContent = CFG.restaurant || 'Takumi Sushi'));
  try { ME = await api('staff/me'); renderMain(); } catch { renderLogin(); }
}
export function renderLogin(err) {
  stopCamera(); $('#who').innerHTML = '';
  $('#app').innerHTML = `<form class="panel" id="login" style="max-width:420px;margin:30px auto"><h2>Staff sign-in</h2>
    <label for="le">Email</label><input id="le" name="email" type="email" autocomplete="username" required>
    <label for="lp">Password</label><input id="lp" name="password" type="password" autocomplete="current-password" required>
    <div id="lmsg"></div><button style="width:100%;margin-top:12px">Sign in</button></form>`;
  if (err) msg('#lmsg', false, err);
  $('#login').addEventListener('submit', async (e) => {
    e.preventDefault(); const f = new FormData(e.target);
    try { ME = await api('staff/login', { body: { email: f.get('email'), password: f.get('password') } }); renderMain(); }
    catch (x) { msg('#lmsg', false, x.message); }
  });
}
function renderMain() {
  $('#who').innerHTML = `${esc(ME.name)} · ${ME.role} ${ME.role !== 'staff' ? '· <a href="/admin" style="color:#ff8a7a">Admin</a>' : ''} · <a href="#" id="out" style="color:#ff8a7a">Sign out</a>`;
  $('#app').innerHTML = `<div class="grid2"><section class="scan" aria-label="Scanner">
    <div class="vf" id="vf"><span id="vfmsg">Tap <b>Start camera</b> and point it at the customer's card.</span></div>
    <div class="row"><button class="red" id="cam" style="flex:1">Start camera</button></div>
    <label for="photo">Or scan a photo of the code</label><input id="photo" type="file" accept="image/*" capture="environment">
    <label for="paste">Or paste/type the code</label><div class="row"><input id="paste" placeholder="TK1.TK-…" style="flex:1" autocomplete="off"><button class="ghost" id="pastego">Check</button></div>
    ${ME.role !== 'staff' ? `<label for="man">Manual lookup (card number or phone)</label><div class="row"><input id="man" placeholder="TK-ABC123 or last digits of phone" style="flex:1"><button class="ghost" id="mango">Find</button></div>` : ''}
  </section><section class="panel cust" id="cust" aria-live="polite"></section></div>
  <div class="panel" style="margin-top:18px"><h3>Your transactions today</h3><div id="today"></div></div>`;
  $('#out').addEventListener('click', async (e) => { e.preventDefault(); await api('staff/logout', { body: {} }); ME = null; renderLogin(); });
  $('#cam').addEventListener('click', () => (stream ? stopCamera() : startCamera()));
  $('#photo').addEventListener('change', photoScan);
  $('#pastego').addEventListener('click', () => doScan({ token: $('#paste').value }));
  $('#paste').addEventListener('keydown', (e) => { if (e.key === 'Enter') doScan({ token: $('#paste').value }); });
  $('#mango')?.addEventListener('click', () => doScan({ manual: $('#man').value }));
  renderCust(); loadToday();
}

/* ---------- camera ---------- */
async function startCamera() {
  if (!navigator.mediaDevices?.getUserMedia) return msg('#cust', false, 'This browser cannot use the camera. Use the photo option instead.');
  try {
    stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 } }, audio: false });
  } catch (e) { stream = null; return msg('#cust', false, 'Camera blocked: allow camera access for this site in your browser settings, then try again.'); }
  const vf = $('#vf'); vf.innerHTML = '<video playsinline muted autoplay></video><span class="frame"></span>';
  const v = vf.querySelector('video'); v.srcObject = stream; await v.play().catch(() => {});
  $('#cam').textContent = 'Stop camera';
  if ('BarcodeDetector' in window) { try { detector = new BarcodeDetector({ formats: ['qr_code'] }); } catch { detector = null; } }
  scanning = true; loop(v);
}
function stopCamera() {
  scanning = false; stream?.getTracks().forEach((t) => t.stop()); stream = null;
  if ($('#vf')) { $('#vf').innerHTML = '<span>Camera off.</span>'; $('#cam').textContent = 'Start camera'; }
}
const canvas = document.createElement('canvas'), ctx = canvas.getContext('2d', { willReadFrequently: true });
async function decodeFrom(source, w, h) {
  if (detector) { try { const r = await detector.detect(source); if (r[0]) return r[0].rawValue; } catch {} }
  const s = Math.min(1, 900 / Math.max(w, h)); canvas.width = Math.round(w * s); canvas.height = Math.round(h * s);
  ctx.drawImage(source, 0, 0, canvas.width, canvas.height);
  const img = ctx.getImageData(0, 0, canvas.width, canvas.height);
  return window.jsQR?.(img.data, img.width, img.height, { inversionAttempts: 'dontInvert' })?.data || null;
}
async function loop(v) {
  if (!scanning) return;
  if (v.readyState >= 2 && !busy) {
    const code = await decodeFrom(v, v.videoWidth, v.videoHeight);
    if (code && !(code === lastCode && Date.now() - lastCodeAt < 4000)) { lastCode = code; lastCodeAt = Date.now(); navigator.vibrate?.(60); await doScan({ token: code }); }
  }
  setTimeout(() => loop(v), 180);
}
async function photoScan(e) {
  const f = e.target.files[0]; if (!f) return;
  const img = new Image(); img.src = URL.createObjectURL(f); await img.decode().catch(() => {});
  const code = await decodeFrom(img, img.naturalWidth, img.naturalHeight); e.target.value = '';
  if (!code) return msg('#cust', false, 'No QR code found in that photo. Try again closer, with the code filling the frame.');
  doScan({ token: code });
}

/* ---------- till actions ---------- */
async function doScan(body) {
  if (busy) return; busy = true;
  try { S = await api('staff/scan', { body }); S.msg = null; renderCust(); $('#rc')?.focus(); }
  catch (e) { if (e.status === 401) return renderLogin('Session expired — sign in again.'); S = null; renderCust(); msg('#cust', false, e.message); flash(false, e.message); }
  finally { busy = false; }
}
function renderCust() {
  const el = $('#cust'); if (!el) return;
  if (!S) { el.innerHTML = `<h2>Ready to scan</h2><p class="mute">Scan a customer's card to see their stamps and history.</p>`; return; }
  const c = S.card, won = c.reward_status === 'unlocked', min = Math.max(0, Math.ceil((new Date(S.expiresAt) - Date.now()) / 60000));
  el.innerHTML = `${S.msg ? `<div class="msg ${S.msg.ok ? 'ok' : 'err'}">${esc(S.msg.text)}</div>` : ''}
    <div class="row" style="justify-content:space-between"><div><small class="mute">${esc(c.card_number)} · ${S.source === 'qr' ? 'live code verified' : S.source === 'wallet' ? 'Wallet pass' : 'manual lookup'} · session ${min} min</small><h2>${esc(c.first_name)} ${esc(c.last_name || '')}</h2></div>
    <span class="pill ${won ? 'r' : ''}">${won ? 'Reward ready' : `${c.stamps} / ${c.visits_required} stamps`}</span></div>
    <div class="mini">${Array.from({ length: c.visits_required }, (_, i) => `<i class="${i < c.stamps ? 'on' : ''}"></i>`).join('')}</div>
    <p class="mute" style="margin:0 0 6px;font-size:14px">${c.total_visits} visit${c.total_visits === 1 ? '' : 's'} in total · last visit ${ago(c.last_visit_at)} · ${c.rewards_redeemed} reward${c.rewards_redeemed === 1 ? '' : 's'} redeemed</p>
    ${won ? `<h3 style="margin-top:16px">Redeem ${c.reward_plates} free plates</h3><p class="mute" style="margin:0 0 8px;font-size:14px">Valid until ${fDY(c.reward_expires)}. Enter what the customer is having.</p>
      <div class="platepick">${c.eligible.map((p) => `<label><input type="number" min="0" max="${c.reward_plates}" value="0" inputmode="numeric" data-plate="${esc(p)}" aria-label="${esc(p)}"> ${esc(p)}</label>`).join('')}</div>
      <p id="pc" class="mute" style="font-size:14px">0 of ${c.reward_plates} chosen</p><button class="red" id="redeem" ${S.used ? 'disabled' : ''}>Redeem reward</button>`
    : `<h3 style="margin-top:16px">Validate this visit</h3><form id="sf"><div class="row"><div style="flex:1 1 140px"><label for="rc">Receipt no.</label><input id="rc" name="receipt" autocomplete="off" maxlength="40" required></div>
      <div style="flex:1 1 110px"><label for="am">Amount (${esc(CFG.currency || '€')})</label><input id="am" name="amount" inputmode="decimal" required></div>
      <div style="flex:1 1 120px"><label for="ot">Order</label><select id="ot" name="order"><option>dine-in</option><option>takeaway</option></select></div></div>
      <button class="red" style="width:100%;margin-top:14px" ${S.used ? 'disabled' : ''}>${S.used ? 'Stamp added — scan again for a new visit' : 'Add 1 stamp'}</button></form>`}
    <h3 style="margin-top:18px">History</h3><table><tbody>${c.history.map((x) => `<tr><td>${fDT(x.created_at)}</td><td>${x.type === 'stamp' ? `Stamp ${x.stamps_after}` : x.type === 'rejected' ? '<span style="color:var(--red)">Rejected</span>' : esc(x.type)}</td><td><small>${esc(x.receipt_no || x.reason || '')}</small></td><td><small>${esc((x.staff || '').split(' ')[0])}</small></td></tr>`).join('') || '<tr><td class="mute">No history yet.</td></tr>'}</tbody></table>`;
  $('#sf')?.addEventListener('submit', async (e) => {
    e.preventDefault(); const f = new FormData(e.target); const b = e.target.querySelector('button'); b.disabled = true;
    try {
      const r = await api('staff/stamp', { body: { scan: S.scan, receipt: f.get('receipt'), amount: f.get('amount'), order: f.get('order') } });
      S.card = r.card; S.used = true;
      const text = r.unlocked ? `Stamp ${r.stamps}/${r.card.visits_required}. ${r.card.first_name} just unlocked ${r.card.reward_plates} free plates!` : `Stamp added: ${r.card.first_name} is now at ${r.stamps}/${r.card.visits_required}.`;
      S.msg = { ok: true, text }; flash(true, text);
    } catch (x) { if (x.status === 401) return renderLogin('Session expired — sign in again.'); S.msg = { ok: false, text: x.message }; flash(false, x.message); }
    renderCust(); loadToday();
  });
  $$('[data-plate]').forEach((i) => i.addEventListener('input', () => { const n = $$('[data-plate]').reduce((a, x) => a + Math.max(0, Math.floor(+x.value || 0)), 0); $('#pc').textContent = `${n} of ${c.reward_plates} chosen`; $('#pc').style.color = n > c.reward_plates ? 'var(--red)' : ''; }));
  $('#redeem')?.addEventListener('click', async (e) => {
    const plates = []; $$('[data-plate]').forEach((i) => { for (let k = 0; k < Math.max(0, Math.floor(+i.value || 0)); k++) plates.push(i.dataset.plate); });
    e.target.disabled = true;
    try { const r = await api('staff/redeem', { body: { scan: S.scan, plates } }); S.card = r.card; S.used = true; S.msg = { ok: true, text: `Reward redeemed: ${plates.length} plates for ${r.card.first_name}. Card reset to 0.` }; flash(true, S.msg.text); }
    catch (x) { S.msg = { ok: false, text: x.message }; flash(false, x.message); }
    renderCust(); loadToday();
  });
}
function flash(ok, text) {
  const d = document.createElement('div'); d.className = `done ${ok ? 'ok' : 'err'}`; d.setAttribute('role', 'alert');
  d.innerHTML = `<div><h2>${ok ? '✓' : '✕'}</h2><p style="font-size:20px;max-width:28ch">${esc(text)}</p></div>`;
  d.addEventListener('click', () => d.remove()); document.body.append(d); setTimeout(() => d.remove(), ok ? 1800 : 3200);
}
async function loadToday() {
  try {
    const rows = await api('staff/today');
    $('#today').innerHTML = `<table class="stack"><thead><tr><th>Time</th><th>Customer</th><th>Result</th></tr></thead><tbody>${rows.map((x) => `<tr><td>${fT(x.created_at)}</td><td>${esc([x.first_name, x.last_name].filter(Boolean).join(' ') || '—')}</td><td>${x.type === 'rejected' ? `<span style="color:var(--red)">${esc(x.reason)}</span>` : x.type === 'redeem' ? 'Reward redeemed' : `Stamp ${x.stamps_after} · ${esc(x.receipt_no || '')} · ${money(x.amount_cents, CFG.currency)}`}</td></tr>`).join('') || '<tr><td colspan="3" class="mute">Nothing yet today.</td></tr>'}</tbody></table>`;
  } catch {}
}
boot();
