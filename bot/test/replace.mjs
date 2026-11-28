// /new → «заменить пост, который уже стоит»
import assert from 'node:assert/strict';
import { nodeSqliteAdapter } from '../src/db-node.js';
import { migrate } from '../src/schema.js';
import { onAdminCommand, onAdminMessage, onAdminCallback } from '../src/admin.js';
import { mainPosts } from '../src/replace.js';
import { dueUsers } from '../src/posts.js';

const db = await nodeSqliteAdapter(':memory:'); await migrate(db);
const NOW = 1_800_000_000, A = 7;
const out = [];
const ctx = { db, now: NOW, env: { ADMIN_IDS: String(A) }, publicUrl: 'https://x.test', tg: { call: async (method, p) => { out.push({ method, ...p }); return { message_id: out.length }; } } };
const post = (id, kind, track, status, extra = {}) => {
  const o = { id, kind, track, status, text: 'старый ' + id, entities: '[]', media: '[]', day: 1, send_time: '11:00', created_at: 100 + id, ...extra };
  const c = Object.keys(o);
  return db.run(`INSERT INTO posts (${c.join(',')}) VALUES (${c.map(() => '?').join(',')})`, c.map((k) => o[k]));
};
await post(1, 'drip', 'course', 'active', { title: 'Дизайнеры', buttons: JSON.stringify([[{ text: 'Дальше', go: 2 }]]), once: 1, pos: 3 });
await post(2, 'node', 'all', 'active', { text: 'ответ, {имя}' });
await post(3, 'drip', 'all', 'active', { mode: 'after', after_id: 1, delay_min: 5 });
await post(4, 'node', 'all', 'draft');                         // свежий черновик из /new: никуда не стоит
await post(5, 'node', 'all', 'draft');                         // вместо служебного сообщения
await post(6, 'node', 'all', 'active', { fork: 'track' });     // развилка
await post(8, 'drip', 'mat', 'archived');
await db.run(`INSERT INTO settings (key, value) VALUES ('msgx:linksMsg', ?)`, [JSON.stringify({ post: 5, links: [[{ text: 'К уроку', go: 1 }]] })]);
await db.run(`INSERT INTO settings (key, value) VALUES ('flow:order', ?)`, [JSON.stringify(['consentPd', 'post:6'])]);
await db.run(`INSERT INTO users (tg_id, status, track, consent_ads_at, joined_at, created_at) VALUES (100, 'active', 'course', 1, ?, 0), (101, 'active', 'course', 1, ?, 0)`, [NOW - 5 * 86400, NOW - 5 * 86400]);
await db.run(`INSERT INTO deliveries (post_id, tg_id, sent_at, ok) VALUES (1, 100, 1, 1)`);
await db.run(`INSERT INTO undo_log (snap, at) VALUES ('{}', 1)`);

const ids = (g) => g.map((p) => p.id);
const m = await mainPosts(ctx);
assert.deepEqual(ids(m.groups.course), [1]);
assert.deepEqual(ids(m.groups.all), [3]);
assert.deepEqual(ids(m.groups.entry), [5]);
assert.deepEqual(ids(m.groups.answer), [2]);
assert.ok(!Object.values(m.groups).flat().some((p) => [4, 6, 8].includes(p.id)), 'черновик, развилка и архив не предлагаются');

const cq = (data) => onAdminCallback(ctx, { id: 'c', from: { id: A, first_name: 'К' }, data, message: { message_id: 1, chat: { id: A } } });
const last = () => out.at(-1);
const buttons = () => last().reply_markup.inline_keyboard.flat().map((b) => b.callback_data);
await onAdminCommand(ctx, { from: { id: A } }, 'new', '');
await onAdminMessage(ctx, { from: { id: A }, message_id: 1, text: 'новый текст', entities: [{ type: 'bold', offset: 0, length: 5 }] });
await cq('w:done');
assert.equal(buttons()[0], 'w:rep', 'замена предложена первой');
await cq('w:rep');
assert.ok(buttons().includes('w:rep:g:course'));
await cq('w:rep:back');
assert.ok(buttons().includes('w:kind:drip'), 'можно вернуться к новому посту');
const labels = () => last().reply_markup.inline_keyboard.flat().map((b) => b.text);
await cq('w:rep:g:answer');
assert.match(labels()[0], /«Дальше» — ответ/, 'у ответа видно, какая кнопка на него ведёт');
await cq('w:rep:g:entry');
assert.match(labels()[0], /^📝 «.+» — старый 5/, 'у служебного видно, вместо чего он стоит');
await cq('w:rep:g:course');
assert.ok(buttons().includes('w:rep:p:1'));
await cq('w:rep:p:4');
assert.ok(buttons().includes('w:rep:g:course'), 'пост вне списка заменить нельзя');
await cq('w:rep:p:1');
assert.match(last().text, /Заменит #1 «Дизайнеры»/);
assert.match(last().text, /кнопка «К уроку» под сообщением/);
assert.match(last().text, /после него идут: #3/);
assert.match(last().text, /получили старую версию: 1/);
assert.equal((await db.first(`SELECT text FROM posts WHERE id = 1`)).text, 'старый 1', 'до подтверждения ничего не меняется');

const before = await db.first(`SELECT * FROM posts WHERE id = 1`);
await cq('w:rep:ok:1');
const now = await db.first(`SELECT * FROM posts WHERE id = 1`);
assert.equal(now.text, 'новый текст');
assert.match(now.entities, /bold/);
for (const k of ['title', 'kind', 'track', 'status', 'day', 'send_time', 'buttons', 'once', 'pos', 'created_at', 'mode']) assert.equal(now[k], before[k], k);
const arch = await db.first(`SELECT * FROM posts WHERE id > 8`);
assert.equal(arch.status, 'archived'); assert.equal(arch.text, 'старый 1'); assert.equal(arch.buttons, before.buttons);
assert.match(arch.title, /^Дизайнеры · до замены \d\d\.\d\d$/);
assert.deepEqual((await dueUsers(db, { ...now, catchup: 1 }, NOW, 10)).map((u) => u.tg_id), [101], 'кто получил старый — повторно не получит');
assert.equal((await db.first(`SELECT COUNT(*) AS n FROM undo_log`)).n, 0);
assert.equal((await db.first(`SELECT COUNT(*) AS n FROM post_versions WHERE post_id = 1`)).n, 1);
const n = (await db.first(`SELECT COUNT(*) AS n FROM posts`)).n;
await cq('w:rep:ok:1');
assert.equal((await db.first(`SELECT COUNT(*) AS n FROM posts`)).n, n, 'повторное нажатие ничего не делает');

// предупреждение о потерянной подстановке
await onAdminCommand(ctx, { from: { id: A } }, 'new', '');
await onAdminMessage(ctx, { from: { id: A }, message_id: 2, text: 'без имени' });
await cq('w:done'); await cq('w:rep:p:2');
assert.match(last().text, /подстановки \{имя\}/);
console.log('✓ замена поста: связи на месте, старая версия в архиве');
process.exit(0);
