// Стоп-кран: пока включён, бот сам ничего не шлёт ученикам. Ответы на их нажатия и команды работают.
import { dueUsers, loadCohorts } from './posts.js';

export async function isHeld(db) {
  const r = await db.first(`SELECT value FROM settings WHERE key = 'auto_hold'`);
  return !!r && r.value === '1';
}
export async function setHold(db, on) {
  await db.run(`INSERT INTO settings (key, value) VALUES ('auto_hold', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`, [on ? '1' : '0']);
}

// сколько сообщений уйдёт сразу, если снять стоп сейчас
export async function overdue(db, now) {
  await loadCohorts(db);
  const posts = await db.all(`SELECT * FROM posts WHERE status = 'active' AND ((kind = 'date' AND run_at <= ?) OR kind = 'drip')`, [now]);
  let n = 0; const people = new Set();
  for (const p of posts) for (const u of await dueUsers(db, p, now, 100000)) { n++; people.add(u.tg_id); }
  const bc = await db.first(`SELECT value FROM settings WHERE key = 'pay:broadcast'`);
  return { n, people: people.size, offer: bc ? bc.value : null };
}

export async function holdCommand(ctx, cmd, arg) {
  if (cmd === 'autostop') {
    await setHold(ctx.db, true);
    return '⏸ Бот сам ничего не отправляет: ни посты по дням и датам, ни предложения оплаты, ни ссылки в кампус.\n\nОтветы на кнопки и команды работают. Снять: /autostart';
  }
  if (!(await isHeld(ctx.db))) return 'Автоматические отправки уже включены.';
  if (arg !== 'yes') {
    const o = await overdue(ctx.db, ctx.now);
    return `Если включить сейчас, сразу уйдёт не меньше ${o.n} сообщений постов (людей: ${o.people}) — всё, что накопилось за время стопа.` +
      (o.offer ? '\nПлюс предложения оплаты и ссылки в кампус, если подошёл их срок.' : '') +
      '\n\nСначала проверь посты и даты. Включить всё-таки: /autostart yes';
  }
  await setHold(ctx.db, false);
  return '▶️ Автоматические отправки снова включены.';
}
