// Новая панель (/admin2): правки копятся в черновике (бот их не видит) и применяются кнопкой «Опубликовать».
// Черновик и последняя публикация лежат в settings под ключами v2:*. Права админа проверяет panel-api.js до вызова.
import { contentCopy } from './content-copy.js';
import { isHeld } from './hold.js';
import { isPayPaused } from './pay.js';
import { FLOW_STEPS, previewStep } from './users.js';
import { loadMsgs, msgInfo, buttonKeys, APP_BTNS, refreshAppMenu } from './msgs.js';
import { snapPost, sendPost, loadDocs } from './posts.js';
import { startContentEdit } from './admin.js';
import { cleanButtons } from './panel-api.js';
import { toMarkup, fromMarkup, lockReason } from './fmt2.js';

const ENTRY = ['hello', ...FLOW_STEPS, 'schedCourse', 'schedMat'];
const COLS = ['title', 'text', 'entities', 'day', 'send_time', 'delay_min', 'status', 'buttons', 'once'];
const J = (s, d) => { try { return s ? JSON.parse(s) : d; } catch { return d; } };
const same = (a, b) => (a ?? null) === (b ?? null);
const fail = (error, status = 400) => ({ status, body: { error } });
const ok = (body = { ok: true }) => ({ status: 200, body });

async function getSetting(db, key, d) { const r = await db.first(`SELECT value FROM settings WHERE key = ?`, [key]); return r ? J(r.value, d) : d; }
async function putSetting(db, key, value) { await db.run(`INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`, [key, JSON.stringify(value)]); }
const loadDraft = async (db) => ({ links: {}, ...(await getSetting(db, 'v2:draft', { posts: {}, msgs: {} })) });
async function saveDraft(db, d) {
  if (![d.posts, d.msgs, d.links].some((x) => Object.keys(x).length)) return db.run(`DELETE FROM settings WHERE key = 'v2:draft'`);
  return putSetting(db, 'v2:draft', d);
}

// ---------- кнопки ----------
const stable = (v) => (Array.isArray(v) ? '[' + v.map(stable).join(',') + ']' : v && typeof v === 'object' ? '{' + Object.keys(v).sort().map((k) => JSON.stringify(k) + ':' + stable(v[k])).join(',') + '}' : JSON.stringify(v));
const kindOf = (b) => stable({ ...b, text: undefined });
const NEW_KINDS = ['url', 'go', 'doc', 'pay', 'lead'];
// Уже стоящие кнопки (файл, видео, развилка и т.п.) переносим как есть, меняется только надпись.
// Новыми можно добавить только пост, ссылку, документ, оплату и заявку.
async function buildRows(ctx, input, old, selfId) {
  if (!Array.isArray(input) || input.length > 10) return { error: 'Рядов кнопок не больше 10' };
  const known = new Map(old.flat().map((b) => [kindOf(b), b]));
  const rows = [];
  for (const row of input) {
    if (!Array.isArray(row) || row.length > 4) return { error: 'В одном ряду не больше 4 кнопок' };
    const out = [];
    for (const b of row) {
      const text = String((b && b.text) || '').trim().slice(0, 60);
      if (!text) return { error: 'У кнопки нет текста' };
      const was = known.get(kindOf(b));
      if (was) { out.push({ ...was, text }); continue; }
      const keys = Object.keys(b).filter((k) => k !== 'text');
      // пост ещё не написан: черновик под него создаст makeStubs, когда всё остальное проверено
      if (keys.length === 1 && b.go === 'new') { out.push({ text, go: 'new' }); continue; }
      if (keys.length !== 1 || !NEW_KINDS.includes(keys[0])) return { error: `Выберите, что делает кнопка «${text}»` };
      const r = await cleanButtons(ctx, [[{ ...b, text }]], selfId);
      if (r.error) return { error: r.error };
      out.push(...(r.rows[0] || []));
    }
    if (out.length) rows.push(out);
  }
  return { rows };
}
// пустой черновик под каждую кнопку «напишу потом»; людям он не уходит, пока его не включат
async function makeStubs(ctx, rows, user) {
  const created = [];
  for (const row of rows) for (const b of row) {
    if (b.go !== 'new') continue;
    await ctx.db.run(`INSERT INTO posts (title, kind, status, text, entities, media, created_by, created_at) VALUES (?, 'node', 'draft', '', '[]', '[]', ?, ?)`, [b.text, user.id, ctx.now]);
    b.go = (await ctx.db.first(`SELECT MAX(id) AS id FROM posts`)).id;
    created.push({ id: b.go, text: b.text });
  }
  return created;
}
const DOC_NAMES = { policy: 'политика', consent: 'согласие', offer: 'оферта' };
function describe(rows) {
  const what = (b) => (b.go ? `пост #${b.go}` : b.pay ? 'оплата' : b.lead ? 'заявка' : b.fb ? 'отзыв' : b.app ? 'мини-приложение' : b.video ? 'видеоурок' : b.file ? 'файл' : b.doc ? DOC_NAMES[b.doc] || 'документ' : b.url);
  return rows.map((r) => r.map((b) => `«${b.text}» → ${what(b)}`).join('   |   ')).join('\n') || '—';
}
const rawSetting = async (db, key) => { const r = await db.first(`SELECT value FROM settings WHERE key = ?`, [key]); return r ? r.value : null; };

async function msgNow(ctx, key) {
  const raw = await ctx.db.first(`SELECT value FROM settings WHERE key = ?`, ['msg:' + key]);
  const o = (await loadMsgs(ctx))[key];
  const i = msgInfo(key) || {};
  return { raw: raw ? raw.value : null, text: o ? o.text : (i.def || ''), entities: (o && o.entities) || [], media: o && o.media, title: i.title || key };
}

// кнопки, которые бот ставит на шаге сам: «проигрываем» шаг без поста и своих кнопок и ничего не отправляем
// Вместо надписи подставляем метку с ключом: так знаем, какую именно надпись менять
const MARK = /\u0001(\w+)\u0002/;
async function builtinRows(ctx, key) {
  const all = await loadMsgs(ctx);
  const got = [];
  const marks = Object.fromEntries(buttonKeys().map((b) => [b.key, { text: `\u0001${b.key}\u0002`, entities: [] }]));
  const fake = { ...ctx, userName: 'Имя', _msgs: { ...all, ...marks }, _msgx: { ...(ctx._msgx || {}), [key]: {} },
    tg: { call: async (m, p) => { const kb = p && p.reply_markup && p.reply_markup.inline_keyboard; if (kb) got.push(...kb); return { message_id: 0 }; } } };
  try { await previewStep(fake, 0, key, { first_name: 'Имя', username: 'ник', track: 'course' }); } catch { return []; }
  return got.map((row) => row.map((b) => {
    const m = MARK.exec(b.text);
    return m ? { k: m[1], tail: b.text.slice(m.index + m[0].length) } : { text: b.text };
  }));
}

async function state(ctx) {
  const copy = await contentCopy(ctx.db, ctx.now);
  const draft = await loadDraft(ctx.db);
  const byId = new Map(copy.posts.map((p) => [p.id, p]));
  const edit = {};
  for (const p of copy.posts) {
    const ents = J(p.entities, []);
    edit[p.id] = { md: toMarkup(p.text || '', ents), lock: p.fork ? 'Это развилка по веткам: текст меняется в старой панели.' : lockReason(p.text || '', ents) };
  }
  const entry = [];
  for (const key of ENTRY) {
    const m = await msgNow(ctx, key);
    entry.push({ key, links: J(await rawSetting(ctx.db, 'msgx:' + key), {}).links || [], title: m.title, text: m.text, md: toMarkup(m.text, m.entities), lock: lockReason(m.text, m.entities), post: (ctx._msgx && ctx._msgx[key] && ctx._msgx[key].post) || null, builtin: await builtinRows(ctx, key) });
  }
  const buttons = [];
  for (const b of buttonKeys()) buttons.push({ ...b, text: (await msgNow(ctx, b.key)).text });
  const changes = [];
  const STATUS = { active: 'включён', paused: 'пауза', draft: 'черновик', archived: 'архив' };
  for (const [id, c] of Object.entries(draft.posts)) {
    const p = byId.get(+id);
    const name = p ? (p.title || (p.text || '').split('\n')[0] || '#' + id).slice(0, 60) : '#' + id;
    const rows = [];
    if ('title' in c.set) rows.push(['Название', c.base.title || '—', c.set.title || '—']);
    if ('text' in c.set || 'entities' in c.set) rows.push(['Текст', toMarkup(c.base.text, J(c.base.entities, [])), toMarkup(c.set.text ?? c.base.text, J(c.set.entities ?? c.base.entities, []))]);
    const when = (x) => x.day === 0 ? `день входа, +${x.delay_min || 0} мин` : `день ${x.day}, ${x.send_time}`;
    if (['day', 'send_time', 'delay_min'].some((k) => k in c.set)) rows.push(['Когда', when(c.base), when({ ...c.base, ...c.set })]);
    if ('status' in c.set) rows.push(['Состояние', STATUS[c.base.status] || c.base.status, STATUS[c.set.status] || c.set.status]);
    const stale = !p || Object.keys(c.set).some((k) => !same(p[k], c.base[k]));
    if ('buttons' in c.set) rows.push(['Кнопки', describe(J(c.base.buttons, [])), describe(J(c.set.buttons, []))]);
    if ('once' in c.set) rows.push(['После нажатия', c.base.once ? 'остаётся только выбранная' : 'кнопки остаются', c.set.once ? 'остаётся только выбранная' : 'кнопки остаются']);
    changes.push({ id: +id, name: `#${id} ${name}`, rows, stale });
  }
  for (const key of new Set([...Object.keys(draft.msgs), ...Object.keys(draft.links)])) {
    const m = await msgNow(ctx, key), t = draft.msgs[key], l = draft.links[key];
    const rows = [];
    if (t) rows.push([t.label ? 'Надпись на кнопке' : 'Текст', t.before, t.md]);
    if (l) rows.push(['Кнопки под сообщением', describe(J(l.base, {}).links || []), describe(l.rows)]);
    const stale = (!!t && m.raw !== t.base) || (!!l && (await rawSetting(ctx.db, 'msgx:' + key)) !== l.base);
    changes.push({ key, name: m.title, rows, stale });
  }
  const docs = (await ctx.db.all(`SELECT key FROM settings WHERE key IN ('doc:policy', 'doc:consent', 'doc:offer') AND value NOT IN ('', '""')`)).map((r) => r.key.slice(4));
  return { ...copy, edit, entry, buttons, draft: { posts: Object.fromEntries(Object.entries(draft.posts).map(([id, c]) => [id, { ...c.set, md: toMarkup(c.set.text ?? c.base.text, J(c.set.entities ?? c.base.entities, [])) }])), msgs: Object.fromEntries(Object.entries(draft.msgs).map(([k, c]) => [k, c.md])), links: Object.fromEntries(Object.entries(draft.links).map(([k, c]) => [k, c.rows])) },
    docs,
    changes, canRevert: !!(await ctx.db.first(`SELECT 1 AS x FROM settings WHERE key = 'v2:last'`)), held: await isHeld(ctx.db), payPaused: await isPayPaused(ctx.db) };
}

async function draftPost(ctx, body, user) {
  const id = Number(body.id);
  const p = await ctx.db.first(`SELECT * FROM posts WHERE id = ?`, [id]);
  if (!p) return fail('Пост не найден', 404);
  if (p.status === 'archived') return fail('Пост в архиве: сначала верните его в старой панели');
  const draft = await loadDraft(ctx.db);
  const prev = draft.posts[id];
  const base = prev ? prev.base : Object.fromEntries(COLS.map((c) => [c, p[c] ?? null]));
  const next = { ...base, ...(prev ? prev.set : {}) };
  if (body.title !== undefined) next.title = String(body.title).trim().slice(0, 80) || null;
  if (body.md !== undefined) {
    const lock = p.fork ? 'Это развилка по веткам' : lockReason(base.text || '', J(base.entities, []));
    if (lock) return fail(lock);
    if (String(body.md) !== toMarkup(base.text, J(base.entities, []))) {
      const f = fromMarkup(body.md, base.text || '', J(base.entities, []));
      const limit = J(p.media, []).length ? 1024 : 4096;
      if (f.text.length > 4096) return fail('Текст длиннее 4096 знаков — Telegram не примет');
      next.text = f.text; next.entities = JSON.stringify(f.entities);
      if (limit === 1024 && f.text.length > 1024 && (base.text || '').length <= 1024) return fail(`С картинкой Telegram разрешает 1024 знака, сейчас ${f.text.length}`);
    } else { next.text = base.text; next.entities = base.entities; }
  }
  if (body.day !== undefined || body.time !== undefined || body.delay !== undefined) {
    if (p.kind !== 'drip' || (p.mode || 'day') !== 'day') return fail('Время этого поста меняется в старой панели');
    const day = body.day === undefined ? next.day : Number(body.day);
    if (!Number.isInteger(day) || day < 0 || day > 365) return fail('День — целое число от 0 до 365');
    next.day = day;
    if (day === 0) {
      const d = body.delay === undefined ? (next.delay_min || 0) : Number(body.delay);
      if (!Number.isInteger(d) || d < 0 || d > 3 * 1440) return fail('Пауза — от 0 минут до 3 дней');
      next.delay_min = d;
    } else {
      const m = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(String(body.time || next.send_time || ''));
      if (!m) return fail('Время в формате 11:00');
      next.send_time = m[1].padStart(2, '0') + ':' + m[2];
      if (day !== base.day) next.delay_min = base.day === 0 ? 0 : base.delay_min;
    }
  }
  if (body.status !== undefined && body.status !== next.status) {
    if (!['active', 'paused'].includes(body.status) && body.status !== base.status) return fail('Здесь можно только включить или поставить на паузу');
    next.status = body.status;
  }
  if (next.status === 'active' && base.status !== 'active') {
    if (p.kind === 'date' && !p.run_at) return fail('Сначала задайте дату в старой панели');
    if (!p.fork && !(next.text || '').trim() && !J(p.media, []).length) return fail('Пустой пост включить нельзя');
  }
  let created = [];
  if (body.rows !== undefined) {
    const old = J(base.buttons, []);
    if (p.fork) { if (stable(body.rows) !== stable(old)) return fail('Это развилка по веткам: кнопки меняются в старой панели'); }
    else {
      const r = await buildRows(ctx, body.rows, [...old, ...J(next.buttons, [])], id);
      if (r.error) return fail(r.error);
      created = await makeStubs(ctx, r.rows, user);
      next.buttons = stable(r.rows) === stable(old) ? base.buttons : r.rows.length ? JSON.stringify(r.rows) : null;
    }
  }
  if (body.once !== undefined) next.once = !!body.once === !!base.once ? base.once : body.once ? 1 : 0;
  const set = Object.fromEntries(COLS.filter((c) => !same(next[c], base[c])).map((c) => [c, next[c]]));
  if (Object.keys(set).length) draft.posts[id] = { set, base };
  else delete draft.posts[id];
  await saveDraft(ctx.db, draft);
  return ok({ ok: true, created });
}

async function draftMsg(ctx, body, user) {
  const key = String(body.key || '');
  if (!ENTRY.includes(key)) return fail('Этот текст здесь не меняется');
  const m = await msgNow(ctx, key);
  const draft = await loadDraft(ctx.db);
  if (body.md !== undefined) {
    const lock = lockReason(m.text, m.entities);
    if (lock) return fail(lock);
    const md = String(body.md);
    if (!md.trim()) return fail('Сообщение не может быть пустым');
    if (fromMarkup(md, m.text, m.entities).text.length > 4000) return fail('Слишком длинно для Telegram');
    const prev = draft.msgs[key];
    const before = prev ? prev.before : toMarkup(m.text, m.entities);
    if (md === before) delete draft.msgs[key];
    else draft.msgs[key] = { md, before, base: prev ? prev.base : m.raw };
  }
  let created = [];
  if (body.rows !== undefined) {
    const prev = draft.links[key];
    const base = prev ? prev.base : await rawSetting(ctx.db, 'msgx:' + key);
    const old = J(base, {}).links || [];
    const r = await buildRows(ctx, body.rows, [...old, ...(prev ? prev.rows : [])], 0);
    if (r.error) return fail(r.error);
    created = await makeStubs(ctx, r.rows, user);
    if (stable(r.rows) === stable(old)) delete draft.links[key];
    else draft.links[key] = { rows: r.rows, base };
  }
  await saveDraft(ctx.db, draft);
  return ok({ ok: true, created });
}

// новые надписи на кнопках бота: действие кнопки не меняется, меняется только то, что на ней написано
async function draftNames(ctx, names) {
  const known = new Set(buttonKeys().map((b) => b.key));
  const list = Object.entries(names && typeof names === 'object' ? names : {});
  const draft = await loadDraft(ctx.db);
  for (const [key, value] of list) {
    if (!known.has(key)) return fail('Такой кнопки нет');
    const text = String(value ?? '').replace(/\s+/g, ' ').trim();
    const m = await msgNow(ctx, key);
    if (!text) return fail(`Напишите надпись: ${m.title}`);
    if (text.length > 64) return fail(`Надпись длиннее 64 знаков: ${m.title}`);
    const prev = draft.msgs[key];
    const before = prev ? prev.before : m.text;
    if (text === before) delete draft.msgs[key];
    else draft.msgs[key] = { md: text, before, base: prev ? prev.base : m.raw, label: true };
  }
  await saveDraft(ctx.db, draft);
  return ok({ ok: true, created: [] });
}

// всё применяется одним разом: либо все правки, либо ни одной
function atomic(raw, fn) {
  raw.exec('BEGIN IMMEDIATE');
  try { const r = fn(); raw.exec(r && r.abort ? 'ROLLBACK' : 'COMMIT'); return r; } catch (e) { raw.exec('ROLLBACK'); throw e; }
}
const val = (raw, key) => { const r = raw.prepare(`SELECT value FROM settings WHERE key = ?`).get(key); return r ? r.value : null; };
const put = (raw, key, value) => (value === null ? raw.prepare(`DELETE FROM settings WHERE key = ?`).run(key)
  : raw.prepare(`INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run(key, value));
function writePost(raw, id, set) {
  const cols = Object.keys(set).filter((c) => COLS.includes(c));
  raw.prepare(`UPDATE posts SET ${cols.map((c) => c + ' = ?').join(', ')}, inbox = 0 WHERE id = ?`).run(...cols.map((c) => set[c]), id);
}
const postRow = (raw, id) => raw.prepare(`SELECT * FROM posts WHERE id = ?`).get(id);

async function publish(ctx, user) {
  const raw = ctx.db._raw;
  if (!raw) return fail('Публикация здесь недоступна');
  const draft = await loadDraft(ctx.db);
  const n = Object.keys(draft.posts).length + new Set([...Object.keys(draft.msgs), ...Object.keys(draft.links)]).size;
  if (!n) return fail('Нечего публиковать');
  const msgs = {};
  for (const [key, c] of Object.entries(draft.msgs)) {
    const m = await msgNow(ctx, key);
    // надпись кнопки — обычная строка, разметку в ней не разбираем
    const f = c.label ? { text: c.md, entities: [] } : fromMarkup(c.md, m.text, m.entities);
    msgs[key] = { base: c.base, next: JSON.stringify({ text: f.text, entities: f.entities, ...(m.media ? { media: m.media } : {}) }) };
  }
  for (const [id, c] of Object.entries(draft.posts)) if ('text' in c.set || 'entities' in c.set) await snapPost(ctx, +id, user.id, user.first_name);
  const r = atomic(raw, () => {
    const stale = [];
    for (const [id, c] of Object.entries(draft.posts)) { const p = postRow(raw, +id); if (!p || Object.keys(c.set).some((k) => !same(p[k], c.base[k]))) stale.push('#' + id); }
    for (const [key, c] of Object.entries(msgs)) if (val(raw, 'msg:' + key) !== c.base) stale.push((msgInfo(key) || {}).title || key);
    for (const [key, c] of Object.entries(draft.links)) if (val(raw, 'msgx:' + key) !== c.base) stale.push((msgInfo(key) || {}).title || key);
    if (stale.length) return { abort: true, stale: [...new Set(stale)] };
    const last = { at: ctx.now, posts: {}, msgs: {}, links: {} };
    for (const [id, c] of Object.entries(draft.posts)) {
      writePost(raw, +id, c.set);
      last.posts[id] = { before: Object.fromEntries(Object.keys(c.set).map((k) => [k, c.base[k]])), after: c.set };
    }
    for (const [key, c] of Object.entries(msgs)) { put(raw, 'msg:' + key, c.next); last.msgs[key] = { before: c.base, after: c.next }; }
    for (const [key, c] of Object.entries(draft.links)) {
      // пауза, замена постом и прочее в этой записи остаются, меняются только кнопки
      const next = JSON.stringify({ ...J(c.base, {}), links: c.rows });
      put(raw, 'msgx:' + key, next);
      last.links[key] = { before: c.base, after: next };
    }
    put(raw, 'v2:last', JSON.stringify(last));
    put(raw, 'v2:draft', null);
    raw.prepare(`DELETE FROM undo_log`).run(); // иначе «Отменить» в старой панели вернёт снимок без этих правок
    return {};
  });
  if (!r.stale && APP_BTNS.some((k) => msgs[k])) refreshAppMenu(ctx);
  if (r.stale) return fail(`Пока вы правили, это изменили в другом месте: ${r.stale.join(', ')}. Ничего не опубликовано. Уберите эти правки из черновика и сделайте заново.`, 409);
  return ok({ ok: true, published: n });
}

async function revert(ctx) {
  const raw = ctx.db._raw;
  if (!raw) return fail('Здесь недоступно');
  const r = atomic(raw, () => {
    const last = J(val(raw, 'v2:last'), null);
    if (!last) return { abort: true, none: true };
    const changed = Object.entries(last.posts).some(([id, c]) => { const p = postRow(raw, +id); return !p || Object.keys(c.after).some((k) => !same(p[k], c.after[k])); })
      || Object.entries(last.msgs).some(([key, c]) => val(raw, 'msg:' + key) !== c.after)
      || Object.entries(last.links || {}).some(([key, c]) => val(raw, 'msgx:' + key) !== c.after);
    if (changed) return { abort: true };
    for (const [id, c] of Object.entries(last.posts)) writePost(raw, +id, c.before);
    for (const [key, c] of Object.entries(last.msgs)) put(raw, 'msg:' + key, c.before);
    for (const [key, c] of Object.entries(last.links || {})) put(raw, 'msgx:' + key, c.before);
    put(raw, 'v2:last', null);
    raw.prepare(`DELETE FROM undo_log`).run();
    return { menu: APP_BTNS.some((k) => last.msgs[k]) };
  });
  if (r.none) return fail('Возвращать нечего');
  if (r.abort) return fail('После публикации эти посты уже меняли. Вернуть автоматически нельзя.', 409);
  if (r.menu) refreshAppMenu(ctx);
  return ok();
}

// «Изменить в боте»: присылаем админу пост как есть и ждём от него новую версию (так сохраняются премиум-эмодзи)
async function rewrite(ctx, body, user) {
  const p = await ctx.db.first(`SELECT * FROM posts WHERE id = ?`, [Number(body.id)]);
  if (!p) return fail('Пост не найден', 404);
  if (p.status === 'archived') return fail('Пост в архиве: сначала верните его в старой панели');
  if (p.fork) return fail('Это развилка по веткам: она меняется в старой панели');
  try {
    if ((p.text || '').trim() || J(p.media, []).length) await sendPost(ctx.tg, user.id, p, { uid: user.id, publicUrl: ctx.publicUrl, docs: await loadDocs(ctx) });
    await startContentEdit(ctx, user.id, p.id, { keep: true });
  } catch (e) { return fail('Не получилось написать в бот. Откройте чат с ботом и попробуйте ещё раз.'); }
  return ok();
}

export async function panel2(ctx, method, path, body, user) {
  if (path === '/v2' && method === 'GET') return ok(await state(ctx));
  if (method !== 'POST') return fail('Не найдено', 404);
  if (path === '/v2/draft' && body.names !== undefined) return draftNames(ctx, body.names);
  if (path === '/v2/draft') return body.key !== undefined ? draftMsg(ctx, body, user) : draftPost(ctx, body, user);
  if (path === '/v2/discard') {
    const d = await loadDraft(ctx.db);
    if (body.all) { d.posts = {}; d.msgs = {}; d.links = {}; } else if (body.key !== undefined) { delete d.msgs[body.key]; delete d.links[body.key]; } else delete d.posts[body.id];
    await saveDraft(ctx.db, d);
    return ok();
  }
  if (path === '/v2/rewrite') return rewrite(ctx, body, user);
  if (path === '/v2/publish') return publish(ctx, user);
  if (path === '/v2/revert') return revert(ctx);
  return fail('Не найдено', 404);
}
