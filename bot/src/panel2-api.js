// Новая панель (/admin2): правки копятся в черновике (бот их не видит) и применяются кнопкой «Опубликовать».
// Черновик и последняя публикация лежат в settings под ключами v2:*. Права админа проверяет panel-api.js до вызова.
import { contentCopy } from './content-copy.js';
import { isHeld } from './hold.js';
import { isPayPaused } from './pay.js';
import { FLOW_STEPS } from './users.js';
import { loadMsgs, msgInfo } from './msgs.js';
import { snapPost } from './posts.js';
import { toMarkup, fromMarkup, lockReason } from './fmt2.js';

const ENTRY = ['hello', ...FLOW_STEPS, 'schedCourse', 'schedMat'];
const COLS = ['title', 'text', 'entities', 'day', 'send_time', 'delay_min', 'status'];
const J = (s, d) => { try { return s ? JSON.parse(s) : d; } catch { return d; } };
const same = (a, b) => (a ?? null) === (b ?? null);
const fail = (error, status = 400) => ({ status, body: { error } });
const ok = (body = { ok: true }) => ({ status: 200, body });

async function getSetting(db, key, d) { const r = await db.first(`SELECT value FROM settings WHERE key = ?`, [key]); return r ? J(r.value, d) : d; }
async function putSetting(db, key, value) { await db.run(`INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`, [key, JSON.stringify(value)]); }
const loadDraft = (db) => getSetting(db, 'v2:draft', { posts: {}, msgs: {} });
async function saveDraft(db, d) {
  if (!Object.keys(d.posts).length && !Object.keys(d.msgs).length) return db.run(`DELETE FROM settings WHERE key = 'v2:draft'`);
  return putSetting(db, 'v2:draft', d);
}

async function msgNow(ctx, key) {
  const raw = await ctx.db.first(`SELECT value FROM settings WHERE key = ?`, ['msg:' + key]);
  const o = (await loadMsgs(ctx))[key];
  const i = msgInfo(key) || {};
  return { raw: raw ? raw.value : null, text: o ? o.text : (i.def || ''), entities: (o && o.entities) || [], media: o && o.media, title: i.title || key };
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
    entry.push({ key, title: m.title, text: m.text, md: toMarkup(m.text, m.entities), lock: lockReason(m.text, m.entities), post: (ctx._msgx && ctx._msgx[key] && ctx._msgx[key].post) || null });
  }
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
    changes.push({ id: +id, name: `#${id} ${name}`, rows, stale });
  }
  for (const [key, c] of Object.entries(draft.msgs)) {
    const m = await msgNow(ctx, key);
    changes.push({ key, name: m.title, rows: [['Текст', c.before, c.md]], stale: m.raw !== c.base });
  }
  return { ...copy, edit, entry, draft: { posts: Object.fromEntries(Object.entries(draft.posts).map(([id, c]) => [id, { ...c.set, md: toMarkup(c.set.text ?? c.base.text, J(c.set.entities ?? c.base.entities, [])) }])), msgs: Object.fromEntries(Object.entries(draft.msgs).map(([k, c]) => [k, c.md])) },
    changes, canRevert: !!(await ctx.db.first(`SELECT 1 AS x FROM settings WHERE key = 'v2:last'`)), held: await isHeld(ctx.db), payPaused: await isPayPaused(ctx.db) };
}

async function draftPost(ctx, body) {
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
  const set = Object.fromEntries(COLS.filter((c) => !same(next[c], base[c])).map((c) => [c, next[c]]));
  if (Object.keys(set).length) draft.posts[id] = { set, base };
  else delete draft.posts[id];
  await saveDraft(ctx.db, draft);
  return ok();
}

async function draftMsg(ctx, body) {
  const key = String(body.key || '');
  if (!ENTRY.includes(key)) return fail('Этот текст здесь не меняется');
  const m = await msgNow(ctx, key);
  const lock = lockReason(m.text, m.entities);
  if (lock) return fail(lock);
  const md = String(body.md ?? '');
  if (!md.trim()) return fail('Сообщение не может быть пустым');
  if (fromMarkup(md, m.text, m.entities).text.length > 4000) return fail('Слишком длинно для Telegram');
  const draft = await loadDraft(ctx.db);
  const prev = draft.msgs[key];
  const before = prev ? prev.before : toMarkup(m.text, m.entities);
  if (md === before) delete draft.msgs[key];
  else draft.msgs[key] = { md, before, base: prev ? prev.base : m.raw };
  await saveDraft(ctx.db, draft);
  return ok();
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
  const n = Object.keys(draft.posts).length + Object.keys(draft.msgs).length;
  if (!n) return fail('Нечего публиковать');
  const msgs = {};
  for (const [key, c] of Object.entries(draft.msgs)) {
    const m = await msgNow(ctx, key);
    const f = fromMarkup(c.md, m.text, m.entities);
    msgs[key] = { base: c.base, next: JSON.stringify({ text: f.text, entities: f.entities, ...(m.media ? { media: m.media } : {}) }) };
  }
  for (const [id, c] of Object.entries(draft.posts)) if ('text' in c.set || 'entities' in c.set) await snapPost(ctx, +id, user.id, user.first_name);
  const r = atomic(raw, () => {
    const stale = [];
    for (const [id, c] of Object.entries(draft.posts)) { const p = postRow(raw, +id); if (!p || Object.keys(c.set).some((k) => !same(p[k], c.base[k]))) stale.push('#' + id); }
    for (const [key, c] of Object.entries(msgs)) if (val(raw, 'msg:' + key) !== c.base) stale.push((msgInfo(key) || {}).title || key);
    if (stale.length) return { abort: true, stale };
    const last = { at: ctx.now, posts: {}, msgs: {} };
    for (const [id, c] of Object.entries(draft.posts)) {
      writePost(raw, +id, c.set);
      last.posts[id] = { before: Object.fromEntries(Object.keys(c.set).map((k) => [k, c.base[k]])), after: c.set };
    }
    for (const [key, c] of Object.entries(msgs)) { put(raw, 'msg:' + key, c.next); last.msgs[key] = { before: c.base, after: c.next }; }
    put(raw, 'v2:last', JSON.stringify(last));
    put(raw, 'v2:draft', null);
    raw.prepare(`DELETE FROM undo_log`).run(); // иначе «Отменить» в старой панели вернёт снимок без этих правок
    return {};
  });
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
      || Object.entries(last.msgs).some(([key, c]) => val(raw, 'msg:' + key) !== c.after);
    if (changed) return { abort: true };
    for (const [id, c] of Object.entries(last.posts)) writePost(raw, +id, c.before);
    for (const [key, c] of Object.entries(last.msgs)) put(raw, 'msg:' + key, c.before);
    put(raw, 'v2:last', null);
    raw.prepare(`DELETE FROM undo_log`).run();
    return {};
  });
  if (r.none) return fail('Возвращать нечего');
  if (r.abort) return fail('После публикации эти посты уже меняли. Вернуть автоматически нельзя.', 409);
  return ok();
}

export async function panel2(ctx, method, path, body, user) {
  if (path === '/v2' && method === 'GET') return ok(await state(ctx));
  if (method !== 'POST') return fail('Не найдено', 404);
  if (path === '/v2/draft') return body.key !== undefined ? draftMsg(ctx, body) : draftPost(ctx, body);
  if (path === '/v2/discard') {
    const d = await loadDraft(ctx.db);
    if (body.all) { d.posts = {}; d.msgs = {}; } else if (body.key !== undefined) delete d.msgs[body.key]; else delete d.posts[body.id];
    await saveDraft(ctx.db, d);
    return ok();
  }
  if (path === '/v2/publish') return publish(ctx, user);
  if (path === '/v2/revert') return revert(ctx);
  return fail('Не найдено', 404);
}
