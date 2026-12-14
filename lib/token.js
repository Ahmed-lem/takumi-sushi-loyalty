// Rotating QR codes for the live card, and a signed static code for Wallet passes.
// Live: TK1.<card>.<30-second window>.<HMAC>  — accepted for ~90 s, so screenshots stop working.
// Wallet: TKW.<card>.<HMAC>                   — static (Wallet barcodes can't rotate); receipt, cooldown
//                                                and daily limits still apply, and staff see the source.
import crypto from 'node:crypto';
import { one, safeEqual, secret } from './core.js';

const WIN = 30_000;
const mac = (...parts) => crypto.createHmac('sha256', secret('QR_SECRET')).update(parts.join('|')).digest('base64url').slice(0, 16);

export function issueToken(card, t = Date.now()) {
  const w = Math.floor(t / WIN);
  return { token: `TK1.${card.card_number}.${w}.${mac(card.card_number, w, card.token_salt)}`, expiresIn: WIN - (t % WIN) };
}
export const walletCode = (card) => `TKW.${card.card_number}.${mac(card.card_number, 'wallet', card.token_salt)}`;

export async function verifyToken(raw) {
  const s = String(raw || '').trim();
  let m = /^TK1\.(TK-[A-Z0-9]{6})\.(\d{1,12})\.([A-Za-z0-9_-]{16})$/.exec(s);
  if (m) {
    const card = await one('select id, card_number, token_salt from loyalty_cards where card_number=$1', [m[1]]);
    if (!card) return { error: 'Card not found.' };
    if (!safeEqual(mac(card.card_number, m[2], card.token_salt), m[3])) return { error: 'Invalid code — signature check failed.', cardId: card.id };
    const age = Math.floor(Date.now() / WIN) - Number(m[2]);
    if (age > 3 || age < -1) return { error: `Expired code (${Math.max(1, Math.round((age * WIN) / 60000))} min old). Ask the customer to open their live card — screenshots are rejected.`, cardId: card.id };
    return { cardId: card.id, source: 'qr' };
  }
  m = /^TKW\.(TK-[A-Z0-9]{6})\.([A-Za-z0-9_-]{16})$/.exec(s);
  if (m) {
    const card = await one('select id, card_number, token_salt from loyalty_cards where card_number=$1', [m[1]]);
    if (!card || !safeEqual(mac(card.card_number, 'wallet', card.token_salt), m[2])) return { error: 'Invalid Wallet code.' };
    return { cardId: card.id, source: 'wallet' };
  }
  return { error: 'This is not a Takumi Sushi card code.' };
}
