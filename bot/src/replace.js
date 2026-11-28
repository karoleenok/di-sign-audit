// «/new → заменить пост, который уже стоит».
// Новое содержимое встаёт в тот же пост (номер не меняется), поэтому все связи остаются сами:
// кнопки на него и из него (в том числе в уже отправленных сообщениях), место в ленте, замены служебных
// сообщений, шаги входа, «после этого поста», отметки об отправке. Прежняя версия остаётся копией в архиве.
import { sendPost, postLabel, postWhen, loadDocs, snapPost } from './posts.js';
import { msgInfo } from './msgs.js';

const kb = (rows) => ({ inline_keyboard: rows });
const say = (ctx, id, text, extra = {}) => ctx.tg.call('sendMessage', { chat_id: id, text, link_preview_options: { is_disabled: true }, ...extra });
const J = (s, d) => { try { return s ? JSON.parse(s) : d; } catch { return d; } };

export const GROUPS = [
  ['entry', '🚪 Вход и служебные'],
  ['course', '📅 Мини-курс'],
  ['mat', '📅 Материалы'],
  ['all', '📅 Обе ветки'],
  ['date', '🗓 На дату'],
  ['answer', '🔘 Ответы на кнопки'],
  ['other', '🎁 Другое'],
];

const msgName = (key) => (msgInfo(key) || {}).title || key;
const short = (p) => postLabel(p).slice(0, 30);

// что ведёт на посты: id -> список строк
async function usage(ctx) {
  const posts = await ctx.db.all(`SELECT * FROM posts WHERE status != 'archived' ORDER BY day, send_time, pos, id`);
  const settings = await ctx.db.all(`SELECT key, value FROM settings WHERE key LIKE 'msgx:%' OR key = 'flow:order'`);
  const entry = new Map(), answers = new Map();
  const add = (map, pid, line) => { if (!map.has(pid)) map.set(pid, []); map.get(pid).push(line); };
  for (const s of settings) {
    if (s.key === 'flow:order') {
      for (const k of J(s.value, [])) { const m = /^post:(\d+)$/.exec(k); if (m) add(entry, +m[1], 'это шаг входа'); }
      continue;
    }
    const key = s.key.slice(5), x = J(s.value, {});
    if (x.post) add(entry, Number(x.post), `стоит вместо сообщения «${msgName(key)}»`);
    for (const b of (x.links || []).flat()) if (b.go) add(answers, Number(b.go), `кнопка «${b.text}» под сообщением «${msgName(key)}»`);
  }
  for (const p of posts) {
    for (const b of J(p.buttons, []).flat()) if (b.go) add(answers, Number(b.go), `кнопка «${b.text}» в #${p.id} ${short(p)}`);
  }
  return { posts, entry, answers };
}

// «основные» — те, что где-то стоят. Свежие черновики из /new, на которые никто не ведёт, сюда не попадают.
export async function mainPosts(ctx) {
  const u = await usage(ctx);
  const out = Object.fromEntries(GROUPS.map(([k]) => [k, []]));
  for (const p of u.posts) {
    if (p.fork) continue; // у развилки нет своего текста: меняются посты веток
    const on = p.status === 'active' || p.status === 'paused';
    let g = null;
    if (u.entry.has(p.id)) g = 'entry';
    else if (p.kind === 'drip' && on) g = ['course', 'mat'].includes(p.track) ? p.track : 'all';
    else if (p.kind === 'date' && on) g = 'date';
    else if (u.answers.has(p.id)) g = 'answer';
    else if (on && (p.kind === 'gift' || p.kind === 'fb')) g = 'other';
    if (g) out[g].push(p);
  }
  return { groups: out, ...u };
}

const mark = { active: '✅', paused: '⏸', draft: '📝' };
// на кнопке сначала место поста: служебное сообщение, надпись ведущей кнопки или день и время
function label(p, g, m) {
  const place = ((g === 'entry' ? m.entry : g === 'answer' ? m.answers : new Map()).get(p.id) || [])[0];
  const quoted = place && /«[^»]*»/.exec(g === 'entry' ? place.replace('стоит вместо сообщения ', '') : place);
  // «Полезные ссылки (команда /links…)» → «Полезные ссылки»: на узкой кнопке важно не обрезать название
  const name = quoted && quoted[0].slice(1, -1).replace(/\s*\(.*$/, '');
  const where = quoted ? `«${name.length > 24 ? name.slice(0, 23) + '…' : name}»` : p.kind === 'drip' || p.kind === 'date' ? postWhen(p).replace(' · ', ' ') : '#' + p.id;
  return `${mark[p.status] || ''} ${where} — ${postLabel(p)}`.slice(0, 64);
}

async function showGroups(ctx, id) {
  const { groups } = await mainPosts(ctx);
  const rows = GROUPS.filter(([k]) => groups[k].length).map(([k, t]) => [{ text: `${t} · ${groups[k].length}`, callback_data: 'w:rep:g:' + k }]);
  rows.push([{ text: '← Это новый пост', callback_data: 'w:rep:back' }, { text: 'Отмена', callback_data: 'w:cancel' }]);
  return say(ctx, id, rows.length > 1 ? 'Что заменить? Выбери, где стоит пост.' : 'Заменять пока нечего: ни один пост нигде не стоит.', { reply_markup: kb(rows) });
}

async function showGroup(ctx, id, g) {
  const m = await mainPosts(ctx);
  const list = m.groups[g] || [];
  if (!list.length) return showGroups(ctx, id);
  const rows = list.slice(0, 90).map((p) => [{ text: label(p, g, m), callback_data: 'w:rep:p:' + p.id }]);
  rows.push([{ text: '← Назад', callback_data: 'w:rep' }, { text: 'Отмена', callback_data: 'w:cancel' }]);
  return say(ctx, id, `${GROUPS.find(([k]) => k === g)[1]}\n✅ включён · ⏸ пауза · 📝 черновик`, { reply_markup: kb(rows) });
}

const vars = (t) => [...new Set(String(t || '').match(/\{[а-яёa-z_]+\}/gi) || [])];

async function target(ctx, pid) {
  const m = await mainPosts(ctx);
  const p = Object.values(m.groups).flat().find((x) => x.id === pid);
  return p ? { p, m } : null;
}

async function showConfirm(ctx, id, pid, draft) {
  const t = await target(ctx, pid);
  if (!t) return showGroups(ctx, id);
  const { p, m } = t;
  const next = { ...p, id: 0, text: draft.text, entities: draft.entities, media: draft.media };
  try {
    const r = await sendPost(ctx.tg, id, next, { docs: await loadDocs(ctx) });
    if (r.warn) await say(ctx, id, '⚠️ ' + r.warn);
  } catch (e) {
    return say(ctx, id, `⚠️ Telegram не принял новый пост: ${e.message}\nСтарый не тронут. Начни заново: /new`);
  }

  const buttons = J(p.buttons, []).flat();
  const links = [...(m.entry.get(p.id) || []), ...(m.answers.get(p.id) || [])];
  const after = m.posts.filter((x) => x.mode === 'after' && x.after_id === p.id);
  if (after.length) links.push('после него идут: ' + after.map((x) => '#' + x.id).join(', '));
  const warn = [];
  const lost = vars(p.text).filter((v) => !vars(draft.text).includes(v));
  if (lost.length) warn.push(`В старом тексте были подстановки ${lost.join(' ')}, в новом их нет.`);
  const d = await ctx.db.first(`SELECT value FROM settings WHERE key = 'v2:draft'`);
  if (J(d && d.value, {}).posts?.[p.id]) warn.push('У этого поста есть неопубликованная правка в новой панели. Проверь её перед «Опубликовать».');
  const sent = await ctx.db.first(`SELECT COUNT(*) AS n FROM deliveries WHERE post_id = ? AND ok = 1`, [p.id]);

  const lines = [
    'Так будет выглядеть новый пост ☝️',
    '',
    `Заменит #${p.id} «${p.title || short(p)}»`,
    `Когда: ${postWhen(p)}`,
    `Состояние останется: ${{ active: 'включён', paused: 'на паузе', draft: 'черновик' }[p.status]}`,
    buttons.length ? `Кнопки останутся прежние: ${buttons.map((b) => '«' + b.text + '»').join(', ')}` : 'Кнопок не было и не будет',
    links.length ? 'Связи останутся:\n' + links.slice(0, 12).map((x) => '• ' + x).join('\n') + (links.length > 12 ? `\n• и ещё ${links.length - 12}` : '') : '',
    sent.n ? `Уже получили старую версию: ${sent.n}. Новую им повторно не отправлю.` : '',
    'Старая версия уйдёт копией в архив.',
    ...warn.map((w) => '⚠️ ' + w),
  ].filter((x, i) => i === 1 || x);
  return say(ctx, id, lines.join('\n').slice(0, 4000), {
    reply_markup: kb([
      [{ text: '🔁 Заменить', callback_data: 'w:rep:ok:' + p.id }],
      [{ text: '← Выбрать другой', callback_data: 'w:rep' }, { text: 'Отмена', callback_data: 'w:cancel' }],
    ]),
  });
}

// сама замена: сначала копия старого в архив, потом новое содержимое в тот же пост
export async function replacePost(ctx, pid, draft, by) {
  const old = await ctx.db.first(`SELECT * FROM posts WHERE id = ? AND status != 'archived'`, [pid]);
  if (!old) return null;
  const day = new Date((ctx.now + 3 * 3600) * 1000).toISOString();
  const name = old.title || (old.text || '').split('\n')[0].trim() || '#' + pid;
  const copy = { ...old, status: 'archived', inbox: 0, title: `${name.slice(0, 55)} · до замены ${day.slice(8, 10)}.${day.slice(5, 7)}` };
  delete copy.id;
  const cols = Object.keys(copy);
  await ctx.db.run(`INSERT INTO posts (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`, cols.map((c) => copy[c]));
  const row = await ctx.db.first(`SELECT MAX(id) AS id FROM posts`);
  await snapPost(ctx, pid, by && by.id, by && by.first_name);
  await ctx.db.run(`UPDATE posts SET text = ?, entities = ?, media = ?, inbox = 0 WHERE id = ?`, [draft.text, draft.entities, draft.media, pid]);
  await ctx.db.run(`DELETE FROM undo_log`); // иначе «Отменить» в старой панели вернёт старый текст и сотрёт копию из архива
  return { archived: row.id };
}

// кнопки w:rep… ; draft — собранное в /new содержимое
export async function onReplaceCallback(ctx, cq, draft, { done, back }) {
  const id = cq.from.id;
  const data = cq.data;
  if (data === 'w:rep') return showGroups(ctx, id);
  if (data === 'w:rep:back') return back();
  if (data.startsWith('w:rep:g:')) return showGroup(ctx, id, data.slice(8));
  const m = /^w:rep:(p|ok):(\d+)$/.exec(data);
  if (!m) return null;
  const pid = +m[2];
  if (m[1] === 'p') return showConfirm(ctx, id, pid, draft);
  if (!(await target(ctx, pid))) return showGroups(ctx, id);
  const r = await replacePost(ctx, pid, draft, cq.from);
  if (!r) return showGroups(ctx, id);
  return done(pid, `Заменено ✅ Старая версия в архиве: #${r.archived}`);
}
