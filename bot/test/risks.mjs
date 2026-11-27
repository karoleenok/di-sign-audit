// Два риска: повторная отправка и кнопка на неготовый пост. Фейковый Telegram, база в памяти.
import assert from 'node:assert/strict';
import { nodeSqliteAdapter } from '../src/db-node.js';
import { migrate } from '../src/schema.js';
import { makeCtx, handleUpdate, tick } from '../src/core.js';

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
console.log(fails.length ? `Не прошло: ${fails.length}` : 'Все проверки прошли');
process.exit(fails.length ? 1 : 0);
