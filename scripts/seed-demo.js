// Realistic sample data: customers, visit history, rewards, messages and campaigns, spread over ~4 months.
// Every row is flagged is_demo (customers) or "[Demo]" (campaigns) so Admin can remove it in one click.
import bcrypt from 'bcryptjs';
import { one, q, randomToken, sha256, tx } from '../lib/core.js';

export async function seedDemo() {
  if (await one('select 1 from customers where is_demo limit 1')) return 'Demo data already present — skipped.';
  let s = 7; const r = () => { s |= 0; s = (s + 0x6d2b79f5) | 0; let t = Math.imul(s ^ (s >>> 15), 1 | s); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  const pick = (a) => a[Math.floor(r() * a.length)];
  const F = ['Emma','Lucas','Chloé','Hugo','Inès','Léo','Sofia','Noah','Camille','Adam','Yasmine','Louis','Mila','Arthur','Lina','Jules','Zoé','Gabriel','Sarah','Raphaël','Nora','Tom','Alice','Malo','Jade','Ethan','Léa','Nathan','Maya','Sacha','Rose','Paul','Anna','Victor','Elise','Samuel','Clara','Théo','Julia','Oscar','Amira','Liam','Manon','Kenzo','Eva','Mathis','Louise','Rayan','Lou','Axel','Iris','Hana','Marius','Ambre','Timéo','Romy','Naël','Agathe','Elio','Capucine'];
  const L = ['Martin','Bernard','Dubois','Leroy','Moreau','Laurent','Simon','Michel','Garcia','Roux','Fournier','Girard','Bonnet','Dupont','Lambert','Fontaine','Rousseau','Vincent','Muller','Lefèvre','Faure','Andre','Mercier','Blanc','Guerin','Boyer','Garnier','Chevalier','François','Legrand'];
  const PL = ['Salmon nigiri', 'Tuna nigiri', 'Yellowtail nigiri', 'Ebi nigiri', 'California maki', 'Inari'];
  const DAY = 864e5, HOUR = 36e5, T = Date.now();
  const staff = [];
  for (const [name, email, role] of [['Yuki Tanaka', 'yuki.demo@takumi.example', 'staff'], ['Kenji Mori', 'kenji.demo@takumi.example', 'manager']]) {
    staff.push((await one(`insert into staff (name,email,password_hash,role) values ($1,$2,$3,$4) on conflict (email) do update set name=excluded.name returning id`,
      [name, email, await bcrypt.hash('takumi-demo-2026', 10), role])).id);
  }
  const { rows: [rules] } = await q('select * from loyalty_rules where id=1');
  const links = [];
  let receipt = 48000;
  await tx(async (c) => {
    for (let i = 0; i < F.length; i++) {
      const created = new Date(T - Math.floor(r() * 125 + 3) * DAY - Math.floor(r() * 8) * HOUR);
      const cons = { email: r() < .8, sms: r() < .3, marketing: r() < .72 };
      const fav = pick(['salmon', 'tuna', 'yellowtail', 'ebi', 'tamago']);
      const cu = (await c.query(`insert into customers (first_name,last_name,phone,email,favourite_plate,is_demo,created_at) values ($1,$2,$3,$4,$5,true,$6) returning id`,
        [F[i], pick(L), '+3361' + String(1000000 + i * 7919).slice(-7), `${F[i].normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase()}.${i}@example.com`, fav, created])).rows[0];
      const secret = randomToken(24);
      const card = (await c.query(`insert into loyalty_cards (customer_id, card_number, link_secret_hash) values ($1,$2,$3) returning id`,
        [cu.id, 'TK-D' + String(i).padStart(2, '0') + 'X' + 'ABCDEFGHJK'[i % 10] + 'Q', sha256(secret)])).rows[0];
      if (i < 3) links.push(`${F[i]}: /c/${secret}`);
      for (const k of ['terms', 'email', 'sms', 'marketing'])
        await c.query(`insert into consent_records (customer_id,kind,granted,source,created_at) values ($1,$2,$3,'registration',$4)`, [cu.id, k, k === 'terms' || cons[k], created]);
      const note = (ts, auto, title, body, kind = 'service') => c.query(`insert into notifications (customer_id,channel,automation,kind,title,body,status,clicked_at,created_at)
        values ($1,'inbox',$2,$3,$4,$5,'delivered',$6,$7), ($1,'email',$2,$3,$4,$5,$8,$9,$7)`,
        [cu.id, auto, kind, title, body, r() < .7 ? ts : null, ts, cons.email ? 'delivered' : 'suppressed', cons.email && r() < .2 ? ts : null]);
      await note(created, 'A', 'Welcome to Takumi Sushi', `Welcome to Takumi Sushi! Your sushi loyalty journey starts now. Scan your card on every visit and unlock ${rules.reward_plates} free sushi plates!`);
      // visit history
      const f = r(); let n = f < .12 ? 0 : f < .32 ? 1 + Math.floor(r() * 2) : f < .82 ? 3 + Math.floor(r() * 6) : 9 + Math.floor(r() * 8);
      if (i === 0) n = 4; if (i === 1) n = 5;
      const gap = i < 2 ? 8 : 6 + r() * 16;
      let t = created.getTime() + Math.floor(r() * 4 + 1) * DAY;
      let stamps = 0, total = 0, spend = 0, first = null, last = null, rewardId = null, unlocked = 0, redeemed = 0, cycle = 1;
      if (i < 2) t = T - (n * 8 + (i === 0 ? 1 : -5)) * DAY;
      for (let v = 0; v < n; v++) {
        const day = new Date(t); day.setHours(12 + Math.floor(r() * 9), Math.floor(r() * 60), 0, 0);
        const ts = day.getTime(); if (ts > T - 3 * HOUR) break;
        if (rewardId) {
          const plates = Array.from({ length: rules.reward_plates }, () => pick(PL));
          await c.query(`update rewards set status='redeemed', redeemed_at=$2, redeemed_plates=$3, seen=true where id=$1`, [rewardId, new Date(ts), plates]);
          await c.query(`insert into transactions (card_id,type,staff_id,plates,stamps_after,source,created_at) values ($1,'redeem',$2,$3,0,'qr',$4)`, [card.id, pick(staff), plates, new Date(ts)]);
          rewardId = null; stamps = 0; redeemed++; cycle++; last = ts; t += gap * DAY * (.6 + r() * .8); continue;
        }
        const amt = Math.round((18 + r() * 52) * 2) * 50;
        stamps++; total++; spend += amt; first ??= ts; last = ts;
        await c.query(`insert into transactions (card_id,type,staff_id,receipt_no,amount_cents,order_type,stamps_after,source,created_at) values ($1,'stamp',$2,$3,$4,$5,$6,'qr',$7)`,
          [card.id, pick(staff), 'R' + receipt++, amt, r() < .8 ? 'dine-in' : 'takeaway', stamps, new Date(ts)]);
        if (total === 1) await note(new Date(ts + 6e4), 'B', 'First visit validated', `Your first sushi visit is validated! You're one step closer to enjoying ${rules.reward_plates} free plates.`);
        if (stamps === 3) await note(new Date(ts + 6e4), 'C', "You're halfway there!", `Just ${rules.visits_required - 3} more visits to unlock your ${rules.reward_plates} free sushi plates.`);
        if (stamps >= rules.visits_required) {
          rewardId = (await c.query(`insert into rewards (card_id,plates,unlocked_at,expires_at,seen) values ($1,$2,$3,$4,true) returning id`,
            [card.id, rules.reward_plates, new Date(ts), new Date(ts + rules.reward_validity_days * DAY)])).rows[0].id;
          unlocked++;
          await note(new Date(ts + 6e4), 'E', `${rules.reward_plates} free plates unlocked`, `Congratulations! You've unlocked ${rules.reward_plates} FREE sushi plates. Your next sushi experience is on us!`);
        }
        t += gap * DAY * (.6 + r() * .8);
      }
      await c.query(`update loyalty_cards set stamps=$2,total_visits=$3,spend_cents=$4,first_visit_at=$5,last_visit_at=$6,reward_status=$7,current_reward_id=$8,
        rewards_unlocked=$9,rewards_redeemed=$10,cycle=$11, last_inactive_msg_at=$12 where id=$1`,
        [card.id, stamps, total, spend, first && new Date(first), last && new Date(last), rewardId ? 'unlocked' : 'none', rewardId, unlocked, redeemed, cycle, last && T - last > 20 * DAY ? new Date(last + 14 * DAY) : null]);
      if (last && T - last > 20 * DAY) await note(new Date(last + 14 * DAY), 'D', 'We miss you', 'We miss you! Your favorite sushi is waiting for you. Come back and continue your loyalty journey.', 'marketing');
    }
    // conversion attribution for seeded messages
    await c.query(`update notifications n set converted_tx = (select t.id from transactions t join loyalty_cards k on k.id=t.card_id
      where k.customer_id=n.customer_id and t.type in ('stamp','redeem') and t.created_at > n.created_at and t.created_at < n.created_at + interval '7 days' order by t.created_at limit 1)
      where n.channel in ('email') and n.status='delivered'`);
    await c.query(`insert into campaigns (name,segment,channels,title_tpl,body_tpl,scheduled_at,status,sent_at,created_at) values
      ('[Demo] Omakase preview night','vip','{inbox,push,email}','Omakase preview, {first}','Eight pieces, one counter, Thursday at 8pm. Reply to book your seat.', now() - interval '26 days','sent', now() - interval '26 days', now() - interval '28 days'),
      ('[Demo] New year sake pairing','active','{inbox,push,email}','Sake pairing for the new year','Reserve the 31 Dec pairing dinner — members get first pick of seats.', now() + interval '3 days','scheduled', null, now())`);
  });
  return `Seeded ${F.length} demo customers. Demo staff: yuki.demo@takumi.example (staff) and kenji.demo@takumi.example (manager), password takumi-demo-2026.\nSample card links:\n  ${links.join('\n  ')}`;
}
