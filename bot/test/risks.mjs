// Два риска: повторная отправка и кнопка на неготовый пост. Фейковый Telegram, база в памяти.
import assert from 'node:assert/strict';
import { nodeSqliteAdapter } from '../src/db-node.js';
import { migrate, MIGRATIONS } from '../src/schema.js';
import { makeCtx, handleUpdate, tick } from '../src/core.js';
import { isHeld } from '../src/hold.js';
import { payTick } from '../src/pay.js';

const calls = []; let delay = 0, die = null, msgId = 1;
const fetchFn = async (url, init) => {
  const method = url.split('/').pop(), body = JSON.parse(init.body);
  if (die && method === 'sendMessage' && body.chat_id === die) throw new Error('процесс перезапустили');
  if (delay && method.startsWith('send')) await new Promise((r) => setTimeout(r, delay));
  calls.push({ method, body });
  return { json: async () => ({ ok: true, result: { message_id: ++msgId } }) };
};
const db = await nodeSqliteAdapter(':memory:'); await migrate(db);
const env = { DELAY_FACTOR: '0', BOT_TOKEN: '1:x', ADMIN_IDS: '100' };
const NOW = 1_800_000_000;
const C = () => makeCtx({ db, env, fetchFn, publicUrl: 'https://bot.test', now: NOW });
const user = (id) => db.run(`INSERT INTO users (tg_id, first_name, status, track, track_at, joined_at, consent_pd_at, consent_ads_at, created_at) VALUES (?, 'u', 'active', 'course', ?, ?, ?, ?, ?)`, [id, NOW - 100, NOW - 100, NOW - 100, NOW - 100, NOW - 100]);
const post = async (o) => {
  const p = { kind: 'drip', status: 'active', text: 'x', day: 0, send_time: '00:00', track: 'all', buttons: null, once: 0, created_at: NOW - 1000, ...o };
  const k = Object.keys(p);
  await db.run(`INSERT INTO posts (${k.join(',')}) VALUES (${k.map(() => '?').join(',')})`, k.map((x) => p[x]));
  return (await db.first(`SELECT last_insert_rowid() AS id`)).id;
};
const sends = (chat, text) => calls.filter((c) => c.body.chat_id === chat && c.method.startsWith('send') && (!text || c.body.text === text)).length;
const fails = [];
const check = async (name, fn) => { try { await fn(); console.log('✓', name); } catch (e) { fails.push(name); console.log('✗', name, '—', e.message.split('\n')[0]); } };

for (const id of [1, 2, 3]) await user(id);
await post({ text: 'урок' });
await check('два запуска расписания внахлёст не дублируют пост', async () => {
  delay = 20; await Promise.all([tick(C(), 600), tick(C(), 600)]); delay = 0;
  for (const id of [1, 2, 3]) assert.equal(sends(id, 'урок'), 1, `ученику ${id} пришло ${sends(id, 'урок')}`);
});
await check('после сбоя посреди рассылки уже получившие не получают повторно', async () => {
  const pid = await post({ text: 'второй' });
  // запоминаем, что лежит в базе в момент отправки третьему
  let saved = -1; const real = fetchFn;
  const spy = async (url, init) => { const b = JSON.parse(init.body); if (b.chat_id === 3 && b.text === 'второй') saved = (await db.first(`SELECT COUNT(*) AS n FROM deliveries WHERE post_id = ?`, [pid])).n; return real(url, init); };
  await tick(makeCtx({ db, env, fetchFn: spy, publicUrl: 'https://bot.test', now: NOW }), 600);
  assert.equal(saved, 2, `к третьей отправке записано ${saved} из 2`);
});

const draft = await post({ kind: 'node', status: 'draft', text: 'ответ' });
const q = await post({ kind: 'node', text: 'вопрос', once: 1, buttons: JSON.stringify([[{ text: 'Да', go: draft }]]) });
const press = (from, id) => handleUpdate(C(), { callback_query: { id, from: { id: from, first_name: 'u' }, data: `go:${q}:0-0`, message: { message_id: 5, chat: { id: from } } } });
await check('кнопка на черновик: ученик получает объяснение, кнопка остаётся, админ предупреждён', async () => {
  calls.length = 0; await press(1, 'a');
  const ans = calls.find((c) => c.method === 'answerCallbackQuery');
  assert.ok(ans && ans.body.text, 'ученику ничего не сказали');
  assert.ok(!calls.some((c) => c.method === 'editMessageReplyMarkup'), 'кнопку заменили на ✓');
  assert.equal(sends(1, 'ответ'), 0);
  assert.equal(sends(100), 1, 'админу не написали');
  await press(2, 'b'); assert.equal(sends(100), 1, 'админу написали повторно в тот же день');
});
await check('после включения ответа та же кнопка работает', async () => {
  await db.run(`UPDATE posts SET status = 'active' WHERE id = ?`, [draft]);
  await db.run(`DELETE FROM settings WHERE key LIKE 'go:%'`);
  calls.length = 0; await press(1, 'c');
  assert.equal(sends(1, 'ответ'), 1);
  assert.ok(calls.some((c) => c.method === 'editMessageReplyMarkup'));
});
await check('/copy отдаёт посты и тексты без учеников, оплат и ключей; ученику не отдаёт', async () => {
  await db.run(`UPDATE users SET phone = '+70000000001', contact_name = 'Секретное Имя' WHERE tg_id = 1`);
  await db.run(`UPDATE posts SET created_by = 100`);
  for (const [k, v] of [['msg:hello', '{"text":"привет"}'], ['pay:cfg', 'SECRETKEY'], ['doc:owner', 'ВЛАДЕЛЕЦ'], ['payintent:1', 'x']]) await db.run(`INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)`, [k, v]);
  const files = [];
  const copy = async (from) => {
    const c = C(); c.tg.upload = async (method, form) => { files.push({ chat: form.get('chat_id'), body: await form.get('document').text() }); return {}; };
    await handleUpdate(c, { message: { message_id: 9, chat: { id: from, type: 'private' }, from: { id: from, first_name: 'u' }, text: '/copy' } });
  };
  await copy(1); assert.equal(files.length, 0, 'ученику отдали файл');
  await copy(100); assert.equal(files.length, 1, 'админу файл не пришёл'); assert.equal(files[0].chat, '100');
  const b = files[0].body;
  for (const bad of ['+70000000001', 'Секретное', 'SECRETKEY', 'ВЛАДЕЛЕЦ', 'payintent', 'tg_id', 'created_by']) assert.ok(!b.includes(bad), 'в файле есть ' + bad);
  const j = JSON.parse(b);
  assert.ok(j.posts.length >= 3 && j.settings.some((x) => x.key === 'msg:hello'));
});
await check('стоп-кран: на работающей базе включается сам, на пустой — нет', async () => {
  const mk = async (withUser) => {
    const d = await nodeSqliteAdapter(':memory:'); await migrate(d);
    await d.run(`DELETE FROM schema_version WHERE v > ?`, [MIGRATIONS.findIndex((m) => String(m).includes('auto_hold'))]); await d.run(`DELETE FROM settings WHERE key = 'auto_hold'`);
    if (withUser) await d.run(`INSERT INTO users (tg_id, created_at) VALUES (1, 1)`);
    await migrate(d); return isHeld(d);
  };
  assert.equal(await mk(true), true); assert.equal(await mk(false), false);
});
await check('стоп-кран: ни постов, ни предложений оплаты; снять можно только с подтверждением', async () => {
  const say = async (text) => handleUpdate(C(), { message: { message_id: 9, chat: { id: 100, type: 'private' }, from: { id: 100, first_name: 'a' }, text } });
  await say('/autostop');
  await post({ text: 'не должен уйти' });
  await post({ kind: 'date', text: 'и этот', run_at: NOW - 5 });
  await db.run(`UPDATE users SET sched_at = ? `, [NOW - 200000]);
  await db.run(`INSERT OR REPLACE INTO settings (key, value) VALUES ('pay:broadcast', 'done')`);
  const penv = { ...env, YK_SHOP_ID: '1', YK_SECRET: 's' };
  const P = () => makeCtx({ db, env: penv, fetchFn, publicUrl: 'https://bot.test', now: NOW });
  calls.length = 0; await tick(C(), 600); await payTick(P());
  assert.deepEqual(calls.filter((c) => [1, 2, 3].includes(c.body.chat_id)), [], 'ученикам что-то ушло');
  calls.length = 0; await say('/autostart');
  assert.ok(await isHeld(db), 'снялся без подтверждения');
  assert.match(calls.at(-1).body.text, /не меньше [1-9]/);
  await say('/autostart yes'); assert.equal(await isHeld(db), false);
  calls.length = 0; await tick(C(), 600); assert.ok(sends(1, 'не должен уйти') === 1);
});
await check('оферта на оплате: та же ссылка, что в документах бота, во всех трёх местах', async () => {
  const pay = await import('../src/pay.js');
  const NEW = 'https://docs.example.com/oferta/';
  await db.run(`INSERT OR REPLACE INTO settings (key, value) VALUES ('doc:offer', ?)`, [NEW]);
  const P = () => makeCtx({ db, env: { ...env, YK_SHOP_ID: '1', YK_SECRET: 's' }, fetchFn, publicUrl: 'https://bot.test', now: NOW });
  const q = (data) => ({ id: 'c', data, from: { id: 1 }, message: { message_id: 5, chat: { id: 1, type: 'private' } } });
  calls.length = 0; await pay.onPayCallback(P(), q('pay:t:prof'));
  let all = JSON.stringify(calls.map((c) => c.body));
  assert.ok(all.includes(`"url":"${NEW}"`), 'на экране тарифа нет новой ссылки');
  assert.ok(!all.includes('/oferta"') && !all.includes('web_app'), 'осталась старая кнопка');
  calls.length = 0; await pay.onPayCallback(P(), q('pay:o'));
  all = JSON.stringify(calls.map((c) => c.body));
  assert.ok(all.includes('Оферта: ' + NEW) && !all.includes('33'), 'старая кнопка прислала старый текст');
  assert.equal(await pay.externalOffer(P()), NEW);
  for (const bad of ['https://bot.test/oferta', 'http://docs.example.com/o', '']) {
    await db.run(`INSERT OR REPLACE INTO settings (key, value) VALUES ('doc:offer', ?)`, [bad]);
    assert.equal(await pay.externalOffer(P()), '', 'не должно перенаправлять: ' + bad);
  }
  await db.run(`DELETE FROM settings WHERE key = 'doc:offer'`);
});
await check('пауза оплат: ни одним путём не создаётся платёж, открытие пишет спросившим', async () => {
  const pay = await import('../src/pay.js');
  const penv = { ...env, YK_SHOP_ID: '1', YK_SECRET: 's' };
  const yk = [];
  const spy = async (url, o) => { if (String(url).includes('yookassa')) { yk.push(url); return new Response(JSON.stringify({ id: 'p' + yk.length, status: 'pending', confirmation: { confirmation_url: 'https://y/x' } })); } return fetchFn(url, o); };
  const realFetch = globalThis.fetch; globalThis.fetch = spy;
  const P = () => makeCtx({ db, env: penv, fetchFn: spy, publicUrl: 'https://bot.test', now: NOW });
  const say = (id, text) => handleUpdate(P(), { message: { message_id: 9, chat: { id, type: 'private' }, from: { id, first_name: 'a' }, text } });
  const press = (id, data) => handleUpdate(P(), { callback_query: { id: 'c', data, from: { id }, message: { message_id: 5, chat: { id, type: 'private' } } } });
  await db.run(`INSERT OR IGNORE INTO users (tg_id, created_at) VALUES (2, 1)`);
  await db.run(`UPDATE users SET sched_at = 1, phone = '+70000000000', email = 'a@b.ru', status = 'active' WHERE tg_id = 2`);
  await say(100, '/paystop');
  const paused = () => calls.filter((c) => c.body.chat_id === 2 && /переносим старт/.test(c.body.text || '')).length;
  for (const step of [() => say(2, '/pay'), () => press(2, 'pay:t:prof'), () => press(2, 'pay:f:prof'), () => press(2, 'pay:back'), () => press(2, 'pp:prof'), () => press(2, 'pp:all'), () => say(2, '/start pay_prof')]) {
    calls.length = 0; await step();
    assert.ok(paused() >= 1, 'нет сообщения о паузе');
    assert.ok(!/pay:f:|pay:t:/.test(JSON.stringify(calls.map((c) => c.body))), 'остались кнопки тарифов');
  }
  await db.run(`INSERT OR REPLACE INTO settings (key, value) VALUES ('payintent:2', ?)`, [JSON.stringify({ t: 'prof', at: NOW })]);
  await pay.payContinue(P(), 2);
  assert.equal(yk.length, 0, 'создан платёж во время паузы');
  calls.length = 0; await say(100, '/payoffer go');
  assert.match(calls.at(-1).body.text, /на паузе/);
  calls.length = 0; await say(100, '/paystart');
  assert.match(calls.at(-1).body.text, /спрашивали: 1/);
  assert.ok(await pay.isPayPaused(db), 'открылась без выбора');
  calls.length = 0; await say(100, '/paystart tell');
  assert.equal(await pay.isPayPaused(db), false);
  assert.ok(JSON.stringify(calls.filter((c) => c.body.chat_id === 2).map((c) => c.body)).includes('pay:t:'), 'спросившему не пришло предложение');
  await press(2, 'pay:f:prof'); assert.equal(yk.length, 1, 'после открытия оплата не работает');
  globalThis.fetch = realFetch;
});
await check('новая панель: чужим закрыта, учеников и ключей не отдаёт, ничего не пишет', async () => {
  const { handlePanelApi } = await import('../src/panel-api.js');
  const crypto = await import('node:crypto');
  const init = (uid) => {
    const p = new URLSearchParams({ auth_date: String(NOW), user: JSON.stringify({ id: uid, first_name: 'a' }) });
    const key = crypto.createHmac('sha256', 'WebAppData').update(env.BOT_TOKEN).digest();
    p.set('hash', crypto.createHmac('sha256', key).update([...p].map(([k, v]) => `${k}=${v}`).sort().join('\n')).digest('hex'));
    return p.toString();
  };
  const get = (h) => { const url = new URL('https://bot.test/api/panel/v2'); return handlePanelApi(C(), new Request(url, { headers: h }), url); };
  assert.equal((await get({})).status, 401);
  assert.equal((await get({ 'x-init-data': init(2) })).status, 403);
  await db.run(`INSERT OR REPLACE INTO settings (key, value) VALUES ('paycfg', '{"secret":"СЕКРЕТ"}')`);
  await db.run(`UPDATE users SET phone = '+79998887766' WHERE tg_id = 2`);
  const before = (await db.first(`SELECT total_changes() AS n`)).n;
  const r = await get({ 'x-init-data': init(100) });
  assert.equal(r.status, 200);
  const body = await r.text();
  assert.ok(!body.includes('СЕКРЕТ') && !body.includes('79998887766') && !body.includes('paycfg'));
  assert.ok(Array.isArray(JSON.parse(body).posts));
  assert.equal((await db.first(`SELECT total_changes() AS n`)).n, before, 'панель что-то записала в базу');
});
console.log(fails.length ? `Не прошло: ${fails.length}` : 'Все проверки прошли');
process.exit(fails.length ? 1 : 0);
