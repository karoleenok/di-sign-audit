// API панели админа (Telegram Mini App).
// Вход: панель присылает initData от Telegram, мы проверяем подпись токеном бота
// (так подделать вход нельзя) и что человек — админ.
import { contentCopy } from './content-copy.js';
import { isHeld } from './hold.js';
import { isPayPaused } from './pay.js';
import { postDelivery, personLog } from './delivery.js';
import { cleanVideo } from './video.js';
import { isAdmin, startContentEdit } from './admin.js';
import { lastBackup } from './backup.js';
import { AUD, LEVELS } from './texts.js';
import { sendPost, audienceCount, loadDocs, DOCS, TRACKS, cleanFile, snapPost, loadCohorts } from './posts.js';
import { mdToEntities, entitiesToMd } from './fmt.js';
import { runPreview, runFullPath, startFastRun, stopRuns, stepRuns, activeRun } from './testrun.js';
import { onStart, docVars, consentView, backfillFb, loadFlow, normFlow, FLOW_OPTIONAL } from './users.js';
import { MSK, DAY } from './time.js';
import { exportXlsx, sheetRows, LEAD_HEAD, REVIEW_HEAD, PAY_HEAD } from './export.js';
import { techSet, addTech, removeTech } from './tech.js';
import { upcoming } from './upcoming.js';
import { payPanelState, payPanelSave, payPanelCheck } from './paycfg.js';
import { ITEMS as GAME_ITEMS, loadCfg, saveCfgAndMenu, viewFor as gameView } from './appcfg.js';
import { saveMsgExtra, saveBtnExtra, setMsgOff, linksOf } from './msgs.js';
import { listMsgs, saveMsg, resetMsg, btn, say, setMsgMedia, canMedia, msgInfo, loadMsgs } from './msgs.js';

const enc = new TextEncoder();
async function hmac(key, data) {
  const k = await crypto.subtle.importKey('raw', typeof key === 'string' ? enc.encode(key) : key, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return new Uint8Array(await crypto.subtle.sign('HMAC', k, enc.encode(data)));
}
const hex = (b) => [...b].map((x) => x.toString(16).padStart(2, '0')).join('');

// Проверка подписи Telegram: https://core.telegram.org/bots/webapps#validating-data-received-via-the-mini-app
export async function checkInitData(initData, botToken, now, maxAge = 86400) {
  if (!initData || !botToken) return null;
  const p = new URLSearchParams(initData);
  const hash = p.get('hash');
  if (!hash) return null;
  p.delete('hash');
  const dcs = [...p.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([k, v]) => `${k}=${v}`).join('\n');
  const secret = await hmac('WebAppData', botToken);
  const calc = hex(await hmac(secret, dcs));
  if (calc.length !== hash.length) return null;
  let diff = 0;
  for (let i = 0; i < calc.length; i++) diff |= calc.charCodeAt(i) ^ hash.charCodeAt(i);
  if (diff) return null;
  const at = Number(p.get('auth_date') || 0);
  if (!at || now - at > maxAge) return null;
  try { return JSON.parse(p.get('user') || 'null'); } catch { return null; }
}

const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' } });
const j = (s, d) => { try { return s ? JSON.parse(s) : d; } catch { return d; } };
const TIME = /^([01]?\d|2[0-3]):([0-5]\d)$/;
const TASK_OWNERS = ['Каролина', 'Диана', 'Артём'];
const TASK_ID = /^[a-z]{2,6}-\d{4}$/;
const pad = (t) => { const m = TIME.exec(t || ''); return m ? `${m[1].padStart(2, '0')}:${m[2]}` : null; };

function postOut(p, sent, clicks) {
  const media = j(p.media, []);
  const f = entitiesToMd(p.text || '', j(p.entities, []));
  return {
    id: p.id, kind: p.kind, fork: p.fork || null, who: p.who === 'new' ? 'new' : 'all', inbox: !!p.inbox, status: p.status, title: p.title || '', text: (p.text || '').slice(0, 400),
    md: f.md, rich: f.rich, once: !!p.once, files: media, track: p.track || 'all',
    day: p.day, time: p.send_time, mode: p.mode || 'day', delay: p.delay_min || 0, after: p.after_id || null, at: p.at_time || null, run_at: p.run_at, audience: p.audience, catchup: !!p.catchup, pos: p.pos || 0,
    media: media.map((m) => m.type), buttons: j(p.buttons, []).flat().map((b) => b.text), rows: j(p.buttons, []),
    emoji: j(p.entities, []).some((e) => e.type === 'custom_emoji'), sent: sent || 0, clicks: clicks || 0,
  };
}

// админ по подписи Telegram (для загрузки больших файлов отдельным запросом)
export async function panelAdmin(ctx, request) {
  const user = await checkInitData(request.headers.get('x-init-data') || '', ctx.env.BOT_TOKEN, ctx.now);
  return user && (await isAdmin(ctx, user.id)) ? user : null;
}
export async function handlePanelApi(ctx, request, url) {
  const init = request.headers.get('x-init-data') || '';
  const user = await checkInitData(init, ctx.env.BOT_TOKEN, ctx.now);
  if (!user) return json({ error: 'Открой панель из бота: /admin' }, 401);
  if (!(await isAdmin(ctx, user.id))) return json({ error: 'Панель только для админов' }, 403);
  ctx.userName = user.first_name;
  await loadCohorts(ctx.db);
  const path = url.pathname.replace(/^\/api\/panel/, '');

  // новая панель, пока только чтение: посты и тексты по белому списку (без учеников, оплат и ключей)
  if (path === '/v2' && request.method === 'GET') return json({ ...(await contentCopy(ctx.db, ctx.now)), held: await isHeld(ctx.db), payPaused: await isPayPaused(ctx.db) });

  // файл для поста: загрузить в Telegram и вернуть file_id (пост сохраняется отдельно)
  if (path === '/upload' && request.method === 'POST') {
    let file;
    try { file = (await request.formData()).get('file'); } catch { file = null; }
    const r = await uploadFile(ctx, user, file, true);
    return json(r, r.error ? 400 : 200);
  }
  // превью картинки поста по file_id (только для админов — проверка выше)
  if (path === '/file') {
    const fid = url.searchParams.get('id') || '';
    if (!/^[\w-]{10,200}$/.test(fid)) return json({ error: 'Неверный файл' }, 400);
    try {
      const r = await ctx.tg.download(fid);
      // Telegram отдаёт файлы как application/octet-stream, а превью в панели — только фото: webview такой blob не рисует, поэтому ставим image/jpeg
      const ct = (r.headers.get('content-type') || '').toLowerCase();
      return new Response(r.body, { headers: { 'content-type': /^image\//.test(ct) ? ct : 'image/jpeg', 'cache-control': 'private, max-age=600' } });
    } catch (e) { return json({ error: 'Не получилось загрузить превью' }, 400); }
  }

  // картинка к служебному сообщению: загрузить (multipart) / показать превью
  let mm = /^\/msg\/([A-Za-z_]+)\/media$/.exec(path);
  if (mm && request.method === 'POST') {
    const key = mm[1];
    if (!canMedia(key)) return json({ error: 'К этому сообщению картинку не прикрепить' }, 400);
    let file;
    try { file = (await request.formData()).get('file'); } catch { file = null; }
    if (!file || typeof file === 'string') return json({ error: 'Файл не пришёл' }, 400);
    const type = (file.type || '').toLowerCase();
    const kind = type === 'image/gif' ? 'animation' : type.startsWith('image/') ? 'photo' : type.startsWith('video/') ? 'video' : null;
    if (!kind) return json({ error: 'Нужна картинка (jpg, png, webp, gif) или видео mp4' }, 400);
    const max = kind === 'photo' ? 10 : 50;
    if (file.size > max * 1024 * 1024) return json({ error: `Файл больше ${max} МБ — Telegram такой не примет` }, 400);
    // Telegram хранит файлы сам: отправляем его тебе в бот, берём file_id и это служебное сообщение сразу убираем
    const form = new FormData();
    form.append('chat_id', String(user.id));
    form.append('disable_notification', 'true');
    form.append(kind, file, file.name || 'file');
    let res;
    try { res = await ctx.tg.upload({ photo: 'sendPhoto', video: 'sendVideo', animation: 'sendAnimation' }[kind], form); }
    catch (e) { return json({ error: 'Telegram не принял файл: ' + e.message }, 400); }
    const fid = kind === 'photo' ? res.photo && res.photo[res.photo.length - 1].file_id : (res[kind] || res.document || res.video || {}).file_id;
    if (!fid) return json({ error: 'Telegram не вернул файл' }, 400);
    await ctx.tg.call('deleteMessage', { chat_id: user.id, message_id: res.message_id }).catch(() => {});
    await setMsgMedia(ctx, key, { type: kind, file_id: fid });
    return json({ ok: true, msgs: await listMsgs(ctx) });
  }
  mm = /^\/msg\/([A-Za-z_]+)\/img$/.exec(path);
  if (mm) {
    const o = (await loadMsgs(ctx))[mm[1]];
    if (!o || !o.media) return json({ error: 'Картинки нет' }, 404);
    try {
      const r = await ctx.tg.download(o.media.file_id);
      return new Response(r.body, { headers: { 'content-type': r.headers.get('content-type') || 'image/jpeg', 'cache-control': 'private, max-age=300' } });
    } catch (e) { return json({ error: 'Не получилось загрузить превью' }, 400); }
  }

  const body = request.method === 'POST' ? await request.json().catch(() => ({})) : {};
  // откат на шаг назад: перед каждой правкой запоминаем посты и тексты
  if (path === '/undo' && request.method === 'POST') return json(await undoLast(ctx));
  const undoable = request.method === 'POST' && UNDO_RX.test(path);
  const snap = undoable ? await takeSnap(ctx) : null;
  const res = await panelRest(ctx, request, url, user, path, body);
  if (undoable && res.status < 400) await pushUndo(ctx, snap, await undoLabel(ctx, path, body), user);
  return res;
}

// какие запросы можно отменить (меняют посты, тексты, порядок, документы)
const UNDO_RX = /^\/(swap|permute|bulk|post\/new|post\/\d+|post\/\d+\/(move|copy|restore)|msg\/[A-Za-z_]+|flow|cohort|slot|docs|reorder|path\/scaffold)$/;
const SNAP_KEYS = `key LIKE 'msg:%' OR key LIKE 'msgx:%' OR key LIKE 'flow:%' OR key LIKE 'doc:%' OR key LIKE 'cohort:%'`;
async function takeSnap(ctx) {
  return JSON.stringify({ posts: await ctx.db.all(`SELECT * FROM posts`), settings: await ctx.db.all(`SELECT key, value FROM settings WHERE ${SNAP_KEYS}`) });
}
async function undoLabel(ctx, path, body) {
  let m = /^\/post\/(\d+)/.exec(path);
  const nm = async (id) => { const p = await ctx.db.first(`SELECT title, text FROM posts WHERE id = ?`, [id]); return p ? (p.title || (p.text || '').split('\n')[0] || '#' + id).slice(0, 40) : '#' + id; };
  if (path === '/post/new') return body.fork ? 'новая развилка' : 'новый пост';
  if (m && /\/move$/.test(path)) return 'перенос «' + await nm(+m[1]) + '»';
  if (m && /\/copy$/.test(path)) return 'копия «' + await nm(+m[1]) + '»';
  if (m && /\/restore$/.test(path)) return 'возврат версии «' + await nm(+m[1]) + '»';
  if (m) return (body.status === 'archived' ? 'в архив «' : body.status ? 'статус «' : body.rows ? 'кнопки «' : 'правка «') + await nm(+m[1]) + '»';
  m = /^\/msg\/([A-Za-z_]+)$/.exec(path);
  if (m) { const i = msgInfo(m[1]); return 'текст «' + (i ? i.title : m[1]).slice(0, 40) + '»'; }
  if (path === '/swap' || path === '/permute') return 'порядок постов';
  if (path === '/bulk') return ({ active: 'включить', paused: 'на паузу', archived: 'в архив', copy: 'дублировать' }[body.action] || 'действие') + ': постов ' + ((body.ids || []).length);
  return path === '/path/scaffold' ? 'новый путь из соцсетей' : path === '/flow' ? 'порядок шагов входа' : path === '/docs' ? 'документы' : path === '/cohort' ? 'дата старта потока' : path === '/slot' ? 'порядок и паузы постов дня' : 'перенос поста';
}
async function pushUndo(ctx, snap, label, user) {
  await ctx.db.run(`INSERT INTO undo_log (snap, label, by_id, by_name, at) VALUES (?, ?, ?, ?, ?)`, [snap, label, user.id, user.first_name || '', ctx.now]);
  await ctx.db.run(`DELETE FROM undo_log WHERE id NOT IN (SELECT id FROM undo_log ORDER BY id DESC LIMIT 30)`);
}
export async function lastUndo(ctx) {
  const r = await ctx.db.first(`SELECT label, by_name, at FROM undo_log ORDER BY id DESC LIMIT 1`);
  return r ? { label: r.label, by: r.by_name, at: r.at } : null;
}
async function undoLast(ctx) {
  const r = await ctx.db.first(`SELECT * FROM undo_log ORDER BY id DESC LIMIT 1`);
  if (!r) return { error: 'Отменять нечего' };
  const s = JSON.parse(r.snap);
  const cols = s.posts.length ? Object.keys(s.posts[0]) : null;
  await ctx.db.run(`DELETE FROM posts`);
  for (const p of s.posts) await ctx.db.run(`INSERT INTO posts (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`, cols.map((c) => p[c]));
  await ctx.db.run(`DELETE FROM settings WHERE ${SNAP_KEYS}`);
  for (const x of s.settings) await ctx.db.run(`INSERT INTO settings (key, value) VALUES (?, ?)`, [x.key, x.value]);
  ctx._msgs = null; ctx._msgx = null;
  await ctx.db.run(`DELETE FROM undo_log WHERE id = ?`, [r.id]);
  return { ok: true, undone: r.label, next: await lastUndo(ctx) };
}

async function panelRest(ctx, request, url, user, path, body) {
  let mm;

  if (path === '/state') {
    const posts = await ctx.db.all(`SELECT * FROM posts WHERE status != 'archived' ORDER BY day, send_time, pos, id`);
    const sent = Object.fromEntries((await ctx.db.all(`SELECT post_id, COUNT(*) AS n FROM deliveries GROUP BY post_id`)).map((r) => [r.post_id, r.n]));
    const clicks = Object.fromEntries((await ctx.db.all(`SELECT post_id, COUNT(*) AS n FROM clicks GROUP BY post_id`)).map((r) => [r.post_id, r.n]));
    const tset0 = await techSet(ctx);
    const allU = await ctx.db.all(`SELECT tg_id, username, status, fb_at FROM users`);
    const real = allU.filter((u) => !tset0.has(u));
    const people = { n: real.length, active: real.filter((u) => u.status === 'active').length };
    const leadIds = new Set((await ctx.db.all(`SELECT DISTINCT tg_id FROM leads`)).map((r) => r.tg_id));
    return json({
      me: { id: user.id, name: user.first_name },
      audiences: AUD, levels: LEVELS,
      posts: posts.map((p) => postOut(p, sent[p.id], clicks[p.id])),
      msgs: await listMsgs(ctx),
      docs: await loadDocs(ctx), docNames: DOCS, tracks: TRACKS, flow: await loadFlow(ctx), cohort: await loadCohorts(ctx.db), flowOptional: FLOW_OPTIONAL,
      backup: await lastBackup(ctx),
      undo: await lastUndo(ctx),
      leadCount: real.filter((u) => leadIds.has(u.tg_id) || u.fb_at).length,
      fbCount: real.filter((u) => u.fb_at).length,
      people: { all: people.n || 0, active: people.active || 0 },
      run: await activeRun(ctx.db, user.id),
    });
  }

  // поменять два поста местами: время и способ остаются на своих местах, меняются сами посты
  // перестановка нескольких постов ленты за раз (перетаскивание в «Пройти путь»): посты меняются «слотами», как в /swap
  if (path === '/permute' && request.method === 'POST') {
    const toIds = (a) => (Array.isArray(a) ? a : []).map((x) => parseInt(x, 10));
    const from = toIds(body.from), order = toIds(body.order);
    if (from.length < 2 || from.length > 200 || from.length !== order.length || new Set(from).size !== from.length || !order.every((id) => from.includes(id))) return json({ error: 'Неверный порядок' }, 400);
    const rows = {};
    for (const id of from) {
      const r = await ctx.db.first(`SELECT * FROM posts WHERE id = ?`, [id]);
      if (!r) return json({ error: 'Пост не найден' }, 404);
      if (r.kind !== 'drip') return json({ error: 'Местами меняются только посты ленты' }, 400);
      rows[id] = r;
    }
    const moved = from.filter((id, i) => order[i] !== id);
    if (!moved.length) return json({ ok: true, n: 0 });
    for (const id of moved) if (rows[id].after_id && moved.includes(rows[id].after_id)) return json({ error: 'Эти посты идут цепочкой (один после другого). Измени время у одного из них.' }, 400);
    const cols = ['mode', 'day', 'send_time', 'delay_min', 'at_time', 'after_id', 'pos'];
    const set = (id, src) => ctx.db.run(`UPDATE posts SET ${cols.map((c) => c + ' = ?').join(', ')} WHERE id = ?`, [...cols.map((c) => src[c]), id]);
    for (let i = 0; i < from.length; i++) if (order[i] !== from[i]) await set(order[i], rows[from[i]]);
    // не даём получиться кругу «после»: если он вышел, возвращаем всё как было
    for (const id of moved) {
      let cur = await ctx.db.first(`SELECT id, mode, after_id FROM posts WHERE id = ?`, [id]);
      for (let i = 0; cur && cur.mode === 'after' && cur.after_id && i < 60; i++) {
        if (cur.after_id === id) { for (const m of moved) await set(m, rows[m]); return json({ error: 'Получился бы круг из «после поста». Измени время вручную.' }, 400); }
        cur = await ctx.db.first(`SELECT id, mode, after_id FROM posts WHERE id = ?`, [cur.after_id]);
      }
    }
    return json({ ok: true, n: moved.length });
  }
  if (path === '/swap' && request.method === 'POST') {
    const A = await ctx.db.first(`SELECT * FROM posts WHERE id = ?`, [parseInt(body.a, 10)]);
    const B = await ctx.db.first(`SELECT * FROM posts WHERE id = ?`, [parseInt(body.b, 10)]);
    if (!A || !B || A.id === B.id) return json({ error: 'Посты не найдены' }, 404);
    if (A.kind !== 'drip' || B.kind !== 'drip') return json({ error: 'Местами меняются только посты ленты' }, 400);
    if (A.after_id === B.id || B.after_id === A.id) return json({ error: 'Эти посты идут цепочкой (один после другого). Измени время у одного из них вручную' }, 400);
    const cols = ['mode', 'day', 'send_time', 'delay_min', 'at_time', 'after_id'];
    const set = (id, from) => ctx.db.run(`UPDATE posts SET ${cols.map((c) => c + ' = ?').join(', ')} WHERE id = ?`, [...cols.map((c) => from[c]), id]);
    await set(A.id, B); await set(B.id, A);
    // не даём получиться кругу «после»: если он вышел, возвращаем как было
    for (const id of [A.id, B.id]) {
      let cur = await ctx.db.first(`SELECT id, mode, after_id FROM posts WHERE id = ?`, [id]);
      for (let i = 0; cur && cur.mode === 'after' && cur.after_id && i < 60; i++) {
        if (cur.after_id === id) { await set(A.id, A); await set(B.id, B); return json({ error: 'Получился бы круг из «после поста». Измени время вручную' }, 400); }
        cur = await ctx.db.first(`SELECT id, mode, after_id FROM posts WHERE id = ?`, [cur.after_id]);
      }
    }
    return json({ ok: true });
  }

  // несколько постов сразу: включить, на паузу, в архив, дублировать — одним шагом отката
  if (path === '/bulk' && request.method === 'POST') {
    const ids = (Array.isArray(body.ids) ? body.ids : []).map((x) => parseInt(x, 10)).filter(Boolean).slice(0, 100);
    if (!ids.length) return json({ error: 'Ничего не выбрано' }, 400);
    const act = body.action;
    let done = 0, skipped = 0;
    for (const id of ids) {
      const p = await ctx.db.first(`SELECT * FROM posts WHERE id = ?`, [id]);
      if (!p) { skipped++; continue; }
      if (act === 'active' || act === 'paused' || act === 'archived') {
        if (act === 'active' && !p.fork && !(p.text || '').trim() && !j(p.media, []).length) { skipped++; continue; }
        if (act === 'active' && p.kind === 'date' && !p.run_at) { skipped++; continue; }
        await ctx.db.run(`UPDATE posts SET status = ?, inbox = 0 WHERE id = ?`, [act, id]); done++;
      } else if (act === 'copy') {
        await ctx.db.run(
          `INSERT INTO posts (title, kind, audience, track, day, send_time, run_at, catchup, status, text, entities, media, buttons, created_by, created_at, mode, delay_min, after_id, once, fork)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'draft', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [(p.title ? p.title + ' (копия)' : null), p.kind, p.audience || 'all', p.track || 'all', p.day, p.send_time || '11:00', p.run_at, p.catchup || 0, p.text, p.entities, p.media, p.buttons, user.id, ctx.now, p.mode || 'day', p.delay_min || 0, p.after_id, p.once || 0, p.fork || null]);
        done++;
      } else return json({ error: 'Неизвестное действие' }, 400);
    }
    return json({ ok: true, done, skipped });
  }

  // архив: убранные посты, их можно вернуть
  if (path === '/archive') {
    const rows = await ctx.db.all(`SELECT * FROM posts WHERE status = 'archived' ORDER BY id DESC`);
    const sent = Object.fromEntries((await ctx.db.all(`SELECT post_id, COUNT(*) AS n FROM deliveries GROUP BY post_id`)).map((r) => [r.post_id, r.n]));
    return json({ posts: rows.map((p) => postOut(p, sent[p.id], 0)) });
  }

  // правка одного поста: день, время, кому, статус, название, дата, догонять
  let m = /^\/post\/(\d+)$/.exec(path);
  if (m && request.method === 'POST') {
    const id = +m[1];
    const p = await ctx.db.first(`SELECT * FROM posts WHERE id = ?`, [id]);
    if (!p) return json({ error: 'Пост не найден' }, 404);
    const set = [], val = [];
    const put = (col, v) => { set.push(`${col} = ?`); val.push(v); };
    if (body.mode !== undefined && p.kind === 'drip') {
      if (!['day', 'timer', 'after'].includes(body.mode)) return json({ error: 'Неизвестный способ отправки' }, 400);
      put('mode', body.mode);
      put('at_time', body.mode !== 'day' && body.at ? pad(body.at) : null);
      if (body.mode !== 'day') {
        const dm = parseInt(body.delay_min, 10);
        if (!(dm >= 0 && dm <= 365 * 1440)) return json({ error: 'Время — от 0 минут до 365 дней' }, 400);
        put('delay_min', dm);
      } else {
        // в режиме «в день ленты» пауза нужна только дню 0; при переходе из другого режима старую паузу не тащим
        const dm = body.delay_min !== undefined ? parseInt(body.delay_min, 10) : (p.mode === 'day' || !p.mode ? (p.delay_min || 0) : 0);
        if (!(dm >= 0 && dm <= 3 * 1440)) return json({ error: 'Пауза — от 0 минут до 3 дней' }, 400);
        put('delay_min', dm);
      }
      if (body.mode === 'after') {
        const aid = parseInt(body.after_id, 10);
        if (!aid || aid === p.id) return json({ error: 'Выбери пост, после которого отправлять' }, 400);
        // не даём сделать круг: A после B, B после A
        let cur = await ctx.db.first(`SELECT id, kind, mode, after_id FROM posts WHERE id = ?`, [aid]);
        if (!cur || !['drip', 'node', 'gift'].includes(cur.kind)) return json({ error: 'Такого поста нет' }, 400);
        for (let i = 0; cur && cur.mode === 'after' && i < 50; i++) {
          if (cur.after_id === p.id) return json({ error: 'Получится круг: тот пост уже идёт после этого' }, 400);
          cur = await ctx.db.first(`SELECT id, kind, mode, after_id FROM posts WHERE id = ?`, [cur.after_id]);
        }
        put('after_id', aid);
      }
    }
    if (body.day !== undefined && p.kind === 'drip') { const d = parseInt(body.day, 10); if (!(d >= 0 && d <= 365)) return json({ error: 'День — от 0 до 365' }, 400); put('day', d); }
    if (body.time !== undefined) { const t = pad(body.time); if (!t) return json({ error: 'Время в формате 11:00' }, 400); put('send_time', t); }
    if (body.audience !== undefined) { if (!AUD[body.audience]) return json({ error: 'Неизвестная аудитория' }, 400); put('audience', body.audience); }
    if (body.status !== undefined) {
      if (!['active', 'paused', 'draft', 'archived'].includes(body.status)) return json({ error: 'Неизвестный статус' }, 400);
      if (body.status === 'active' && p.kind === 'date' && !(body.run_at || p.run_at)) return json({ error: 'Сначала задай дату' }, 400);
      put('status', body.status);
    }
    if (body.title !== undefined) put('title', String(body.title).slice(0, 80) || null);
    if (body.rows !== undefined) {
      const r = await cleanButtons(ctx, body.rows, id);
      if (r.error) return json({ error: r.error }, 400);
      put('buttons', r.rows.length ? JSON.stringify(r.rows) : null);
    }
    if (body.inbox !== undefined) put('inbox', body.inbox ? 1 : 0); // убрать пост из дня: он ждёт среди «новых из бота»
    else if (p.inbox) put('inbox', 0); // любое действие с постом в панели — он больше не «новый из бота»
    if (body.once !== undefined) put('once', body.once ? 1 : 0);
    if (body.who !== undefined) put('who', body.who === 'new' ? 'new' : null);
    if (body.track !== undefined) { if (!TRACKS[body.track]) return json({ error: 'Неизвестный трек' }, 400); put('track', body.track); }
    if (body.md !== undefined) {
      const f = mdToEntities(body.md);
      if (f.text.length > 4096) return json({ error: 'Текст длиннее 4096 знаков — Telegram не примет' }, 400);
      put('text', f.text); put('entities', JSON.stringify(f.entities));
    }
    if (body.files !== undefined) {
      const r = cleanFiles(body.files);
      if (r.error) return json({ error: r.error }, 400);
      put('media', JSON.stringify(r.files));
    }
    if (body.catchup !== undefined) put('catchup', body.catchup ? 1 : 0);
    if (body.run_at !== undefined && p.kind === 'date') { const t = Number(body.run_at); if (!(t > 0)) return json({ error: 'Неверная дата' }, 400); put('run_at', t); }
    if (set.length) {
      if (set.some((x) => /^(text|entities|media) =/.test(x))) await snapPost(ctx, id, user.id, user.first_name);
      await ctx.db.run(`UPDATE posts SET ${set.join(', ')} WHERE id = ?`, [...val, id]);
    }
    let np = await ctx.db.first(`SELECT * FROM posts WHERE id = ?`, [id]);
    if (np.status === 'active' && !np.fork && !(np.text || '').trim() && !j(np.media, []).length) {
      await ctx.db.run(`UPDATE posts SET status = 'draft' WHERE id = ?`, [id]);
      return json({ error: 'Пустой пост нельзя включить — добавь текст или картинку. Остальное сохранено, пост в черновиках.' }, 400);
    }
    return json({ ok: true, post: postOut(np), reach: await audienceCount(ctx.db, np) });
  }

  // бонус за отзыв — тем, кто оставил отзыв раньше (сегодня или все прежние)
  if (path === '/fb/backfill' && request.method === 'POST') {
    const since = body.since === 'all' ? 0 : Math.floor((ctx.now + MSK) / DAY) * DAY - MSK;
    const r = await backfillFb(ctx, since, !!body.dry);
    return json({ ok: true, ...r });
  }

  // CRM отзывов: контакты, время, суть, статус бонуса
  if (path === '/reviews') {
    const rows = await ctx.db.all(`SELECT tg_id, first_name, username, contact_name, phone, email, level, track, status, fb_like, fb_improve, fb_at FROM users WHERE fb_at IS NOT NULL ORDER BY fb_at DESC LIMIT 300`);
    const dl = await ctx.db.all(`SELECT d.tg_id, d.post_id, d.sent_at, p.title, p.status AS pstatus FROM deliveries d JOIN posts p ON p.id = d.post_id WHERE p.kind = 'fb' AND d.ok = 1`);
    const active = await ctx.db.all(`SELECT id, title FROM posts WHERE kind = 'fb' AND status = 'active'`);
    const by = {};
    for (const d of dl) (by[d.tg_id] = by[d.tg_id] || []).push({ post_id: d.post_id, sent_at: d.sent_at });
    const leads = await ctx.db.all(`SELECT l.id, l.tg_id, l.source, l.created_at, l.done, u.first_name, u.username, u.contact_name, u.phone, u.email, u.track FROM leads l LEFT JOIN users u ON u.tg_id = l.tg_id ORDER BY l.id DESC LIMIT 200`);
    return json({
      leads,
      active: active.length,
      reviews: rows.map((u) => {
        const sent = by[u.tg_id] || [];
        const left = active.filter((a) => !sent.some((x) => x.post_id === a.id)).length;
        return { ...u, bonus: { sent: sent.length, last_at: sent.reduce((m, x) => Math.max(m, x.sent_at), 0) || null, pending: left } };
      }),
    });
  }
  // технические аккаунты: список, добавить, убрать
  if (path === '/tech') {
    if (request.method === 'POST') {
      try {
        if (body.add) await addTech(ctx.db, body.add);
        if (body.remove) await removeTech(ctx.db, String(body.remove));
        if (body.person) {
          const u = await ctx.db.first(`SELECT tg_id, username FROM users WHERE tg_id = ?`, [Number(body.person)]);
          if (!u) return json({ error: 'Человека нет' }, 404);
          if (body.on === false) { await removeTech(ctx.db, 'id:' + u.tg_id); if (u.username) await removeTech(ctx.db, 'u:' + u.username.toLowerCase()); }
          else await addTech(ctx.db, String(u.tg_id));
        }
      } catch (e) { return json({ error: e.message }, 400); }
    }
    const t = await techSet(ctx);
    const us = await ctx.db.all(`SELECT tg_id, first_name, contact_name, username FROM users`);
    const nm = (x) => { const u = us.find((q) => (x.id && q.tg_id === x.id) || (x.name && q.username && q.username.toLowerCase() === x.name)); return u ? (u.contact_name || u.first_name || '') : ''; };
    return json({ list: t.list.map((x) => ({ key: x.id ? 'id:' + x.id : 'u:' + x.name, label: x.id ? 'ID ' + x.id : '@' + x.name, who: nm(x) })), admins: t.admins.map((id) => ({ id, who: (us.find((q) => q.tg_id === id) || {}).first_name || '' })) });
  }
  // предпросмотр той же таблицы прямо в панели
  if (path === '/export/rows') {
    const r = await sheetRows(ctx);
    return json({ leadHead: LEAD_HEAD, reviewHead: REVIEW_HEAD, payHead: PAY_HEAD, leads: r.leads, reviews: r.reviews, pays: r.pays });
  }
  // таблица заявок и отзывов: бот присылает файл .xlsx тому, кто нажал кнопку
  if (path === '/export/send' && request.method === 'POST') {
    const x = await exportXlsx(ctx);
    const d = new Date(ctx.now * 1000 + 3 * 3600e3), p2 = (n) => String(n).padStart(2, '0');
    const stamp = `${d.getUTCFullYear()}-${p2(d.getUTCMonth() + 1)}-${p2(d.getUTCDate())}`;
    const fd = new FormData();
    fd.append('chat_id', String(user.id));
    fd.append('caption', `таблица на ${stamp}: заявок ${x.leads}, отзывов ${x.reviews}, оплат ${x.pays}. внутри телефоны и почты, храни только у себя`);
    fd.append('document', new Blob([x.file], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }), `di-sign-crm-${stamp}.xlsx`);
    try { await ctx.tg.upload('sendDocument', fd); } catch (e) { return json({ error: 'Telegram не принял файл: ' + String(e.message || e).slice(0, 120) }, 400); }
    return json({ ok: true, leads: x.leads, reviews: x.reviews, pays: x.pays });
  }
  // CRM: все люди одним списком — этап, контакты, заявка, отзыв, бонус
  if (path === '/crm') {
    const us = await ctx.db.all(`SELECT tg_id, first_name, username, contact_name, phone, email, level, zone, track, status, source, fb_like, fb_improve, fb_at, fb_skip, consent_pd_at, consent_ads_at, contact_at, created_at, joined_at, sched_at FROM users ORDER BY created_at DESC LIMIT 500`);
    const ld = await ctx.db.all(`SELECT tg_id, MAX(created_at) AS at, MAX(done) AS done FROM leads GROUP BY tg_id`);
    const cl = await ctx.db.all(`SELECT tg_id, COUNT(*) AS n FROM clicks GROUP BY tg_id`);
    const dl = await ctx.db.all(`SELECT d.tg_id, COUNT(*) AS n FROM deliveries d JOIN posts p ON p.id = d.post_id WHERE p.kind = 'fb' AND d.ok = 1 GROUP BY d.tg_id`);
    const active = (await ctx.db.all(`SELECT id FROM posts WHERE kind = 'fb' AND status = 'active'`)).length;
    const L = Object.fromEntries(ld.map((x) => [x.tg_id, x])), C = Object.fromEntries(cl.map((x) => [x.tg_id, x.n])), D = Object.fromEntries(dl.map((x) => [x.tg_id, x.n]));
    const stageOf = (u) => {
      if (u.status === 'blocked') return ['blocked', 'заблокировал бота'];
      if (u.status === 'stopped') return ['stopped', 'отписался от рассылки'];
      if (u.sched_at) return ['feed', 'в ленте'];
      if (!u.consent_pd_at) return ['entry', 'не дал согласие на данные'];
      if (!u.consent_ads_at) return ['entry', 'не ответил про рассылку'];
      if (!u.contact_name) return ['entry', 'ждём имя'];
      if (!u.contact_at) return ['entry', 'ждём контакт'];
      if (!u.track) return ['entry', 'выбирает мини-курс или материалы'];
      return ['entry', 'дописывает вход'];
    };
    const tset = await techSet(ctx);
    const people = us.map((u) => {
      const [stage, stageText] = stageOf(u);
      const sent = D[u.tg_id] || 0;
      return { tg_id: u.tg_id, name: u.contact_name || u.first_name || '', username: u.username, phone: u.phone, email: u.email, level: u.level, zone: u.zone, track: u.track, source: u.source, stage, stageText,
        tech: tset.has(u), created_at: u.created_at, done: !!u.sched_at, lead: L[u.tg_id] ? { at: L[u.tg_id].at, done: !!L[u.tg_id].done } : null, clicks: C[u.tg_id] || 0,
        review: u.fb_at ? { at: u.fb_at, like: u.fb_like, improve: u.fb_improve, bonusSent: sent, bonusPending: Math.max(0, active - sent) } : null, fbSkip: !!u.fb_skip };
    });
    return json({ people, activeBonus: active });
  }
  // отправить бонус одному человеку
  if (path === '/fb/send' && request.method === 'POST') {
    const id = Number(body.tg_id);
    const u = id && (await ctx.db.first(`SELECT status FROM users WHERE tg_id = ?`, [id]));
    if (!u) return json({ error: 'Человека нет' }, 404);
    if (u.status === 'blocked') return json({ error: 'Человек заблокировал бота — написать ему нельзя' }, 400);
    const r = await backfillFb(ctx, 0, false, id);
    if (!r.posts) return json({ error: 'Нет включённых постов «бонус за отзыв»: включи пост (статус «активен»)' }, 400);
    if (r.failed) return json({ error: 'Telegram не принял сообщение — возможно, человек заблокировал бота' }, 400);
    return json({ ok: true, ...r });
  }

  // перенос поста в любой раздел: лента, дата, подарок, бонус за отзыв, пост для шага
  m = /^\/post\/(\d+)\/move$/.exec(path);
  if (m && request.method === 'POST') {
    const p = await ctx.db.first(`SELECT * FROM posts WHERE id = ?`, [+m[1]]);
    if (!p) return json({ error: 'Поста нет' }, 404);
    const to = body.to;
    if (!['drip', 'date', 'gift', 'node', 'fb'].includes(to)) return json({ error: 'Непонятно, куда переносить' }, 400);
    if (to === p.kind && to !== 'drip') return json({ ok: true });
    // включённый пост при переносе встаёт на паузу: ничего не должно уйти случайно
    const keep = (p.kind === 'drip' && to === 'node') || (p.kind === 'node' && to === 'drip');
    const st = keep ? p.status : (p.status === 'active' ? 'paused' : p.status);
    if (to === 'drip') {
      const day = body.day === undefined ? (p.kind === 'node' ? 1 : 0) : parseInt(body.day, 10);
      if (!(day >= 0 && day <= 365)) return json({ error: 'День — от 0 до 365' }, 400);
      await ctx.db.run(`UPDATE posts SET kind = 'drip', day = ?, send_time = ?, run_at = NULL, mode = 'day', after_id = NULL, delay_min = 0, at_time = NULL, status = ? WHERE id = ?`, [day, day === 0 ? '00:00' : '11:00', st, p.id]);
      return json({ ok: true });
    }
    if (to === 'date') {
      await ctx.db.run(`UPDATE posts SET kind = 'date', day = NULL, run_at = NULL, mode = 'day', after_id = NULL, delay_min = 0, at_time = NULL, status = ? WHERE id = ?`, [st, p.id]);
      return json({ ok: true, needDate: true });
    }
    await ctx.db.run(`UPDATE posts SET kind = ?, day = NULL, run_at = NULL, mode = 'day', after_id = NULL, delay_min = 0, at_time = NULL, status = ? WHERE id = ?`, [to, st, p.id]);
    return json({ ok: true });
  }

  // копия существующего поста в другой раздел (текст, оформление, премиум-эмодзи, файлы и кнопки сохраняются; оригинал не трогаем)
  m = /^\/post\/(\d+)\/copy$/.exec(path);
  if (m && request.method === 'POST') {
    const fork = body.fork === 'track';
    const kind = fork ? 'node' : body.kind;
    if (!['drip', 'date', 'gift', 'node', 'fb'].includes(kind)) return json({ error: 'Выбери раздел' }, 400);
    const src = await ctx.db.first(`SELECT * FROM posts WHERE id = ?`, [+m[1]]);
    if (!src) return json({ error: 'Поста нет' }, 404);
    await ctx.db.run(
      `INSERT INTO posts (title, kind, audience, track, day, send_time, run_at, catchup, status, text, entities, media, buttons, created_by, created_at, mode, delay_min, after_id, once)
       VALUES (?, ?, ?, ?, ?, '11:00', NULL, 0, 'draft', ?, ?, ?, ?, ?, ?, 'day', 0, NULL, ?)`,
      [src.title || null, kind, src.audience || 'all', (TRACKS[body.track] ? body.track : src.track || 'all'), kind === 'drip' ? 1 : null, src.text, src.entities, src.media, src.buttons, user.id, ctx.now, src.once ? 1 : 0]);
    const row = await ctx.db.first(`SELECT * FROM posts WHERE created_by = ? ORDER BY id DESC LIMIT 1`, [user.id]);
    return json({ ok: true, post: postOut(row) });
  }

  // новый пост прямо из панели
  if (path === '/post/new' && request.method === 'POST') {
    const fork = body.fork === 'track';
    const kind = fork ? 'node' : body.kind;
    if (!['drip', 'date', 'gift', 'node', 'fb'].includes(kind)) return json({ error: 'Выбери, когда уходит пост' }, 400);
    const f = mdToEntities(body.md || '');
    const files = cleanFiles(body.files || []);
    if (files.error) return json({ error: files.error }, 400);
    if (f.text.length > 4096) return json({ error: 'Текст длиннее 4096 знаков — Telegram не примет' }, 400);
    const status = ['active', 'draft', 'paused'].includes(body.status) ? body.status : 'draft';
    // пустой можно сохранить только черновиком (например, пост-ответ, созданный из кнопки)
    if (!fork && !f.text.trim() && !files.files.length && status !== 'draft') return json({ error: 'Добавь текст или картинку' }, 400);
    if (status === 'active' && kind === 'date' && !(Number(body.run_at) > 0)) return json({ error: 'Сначала задай дату' }, 400);
    const audience = AUD[body.audience] ? body.audience : 'all';
    const day = Math.max(0, Math.min(365, parseInt(body.day, 10) || 0));
    const time = pad(body.time) || '11:00';
    const mode = ['day', 'timer', 'after'].includes(body.mode) ? body.mode : 'day';
    await ctx.db.run(
      `INSERT INTO posts (title, kind, audience, day, send_time, run_at, catchup, status, text, entities, media, buttons, created_by, created_at, mode, delay_min, after_id, once)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?)`,
      [String(body.title || '').slice(0, 80) || null, kind, audience, kind === 'drip' ? day : null, day === 0 && kind === 'drip' && mode === 'day' ? '00:00' : time,
        kind === 'date' ? (Number(body.run_at) || null) : null, body.catchup ? 1 : 0, status, f.text, JSON.stringify(f.entities), JSON.stringify(files.files),
        user.id, ctx.now, kind === 'drip' ? mode : 'day', Math.max(0, parseInt(body.delay_min, 10) || 0), parseInt(body.after_id, 10) || null, body.once ? 1 : 0]);
    const row = await ctx.db.first(`SELECT * FROM posts WHERE created_by = ? ORDER BY id DESC LIMIT 1`, [user.id]);
    if (kind === 'drip' && mode !== 'day' && body.at && pad(body.at)) await ctx.db.run(`UPDATE posts SET at_time = ? WHERE id = ?`, [pad(body.at), row.id]);
    if (fork) await ctx.db.run(`UPDATE posts SET fork = 'track', status = 'active' WHERE id = ?`, [row.id]);
    if (TRACKS[body.track] && body.track !== 'all') await ctx.db.run(`UPDATE posts SET track = ? WHERE id = ?`, [body.track, row.id]);
    if (body.who === 'new' && kind === 'node' && !fork) await ctx.db.run(`UPDATE posts SET who = 'new' WHERE id = ?`, [row.id]);
    if (body.rows) {
      const r = await cleanButtons(ctx, body.rows, row.id);
      if (r.error) { await ctx.db.run(`UPDATE posts SET status = 'draft' WHERE id = ?`, [row.id]); return json({ error: r.error, post: postOut(row) }, 400); }
      if (r.rows.length) await ctx.db.run(`UPDATE posts SET buttons = ? WHERE id = ?`, [JSON.stringify(r.rows), row.id]);
    }
    const np = await ctx.db.first(`SELECT * FROM posts WHERE id = ?`, [row.id]);
    return json({ ok: true, post: postOut(np), reach: await audienceCount(ctx.db, np) });
  }

  // люди: контакты, выбор из аудита, отзывы о кабинете (последние 200)
  m = /^\/post\/(\d+)\/delivery$/.exec(path);
  if (m && request.method === 'GET') {
    const r = await postDelivery(ctx, +m[1]);
    return r ? json(r) : json({ error: 'Пост не найден' }, 404);
  }
  m = /^\/person\/(\d+)\/log$/.exec(path);
  if (m && request.method === 'GET') {
    const r = await personLog(ctx, +m[1]);
    return r ? json(r) : json({ error: 'Человек не найден' }, 404);
  }

  if (path === '/people') {
    const rows = await ctx.db.all(`SELECT tg_id, first_name, username, contact_name, phone, email, level, zone, track, status, fb_like, fb_improve, fb_at, created_at, sched_at FROM users ORDER BY COALESCE(fb_at, 0) DESC, created_at DESC LIMIT 200`);
    const n = await ctx.db.first(`SELECT COUNT(*) AS all_n, SUM(CASE WHEN sched_at IS NOT NULL THEN 1 ELSE 0 END) AS done, SUM(CASE WHEN track = 'course' THEN 1 ELSE 0 END) AS course, SUM(CASE WHEN track = 'mat' THEN 1 ELSE 0 END) AS mat, SUM(CASE WHEN fb_at IS NOT NULL THEN 1 ELSE 0 END) AS fb FROM users`);
    return json({ people: rows, totals: n });
  }

  // дата старта потока для каждого трека: кто вошёл раньше, ждёт эту дату
  if (path === '/cohort' && request.method === 'POST') {
    const ok = (v) => v === '' || v === null || /^\d{4}-\d{2}-\d{2}$/.test(String(v));
    if (!ok(body.course) || !ok(body.mat)) return json({ error: 'Дата нужна в виде 2026-11-06' }, 400);
    const put = (k, v) => ctx.db.run(`INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`, [k, JSON.stringify(v || '')]);
    await put('cohort:course', body.course); await put('cohort:mat', body.mat);
    return json({ ok: true, cohort: await loadCohorts(ctx.db) });
  }

  // порядок постов одного дня и паузы между ними: первый — в своё время, остальные — через N минут после предыдущего
  if (path === '/slot' && request.method === 'POST') {
    const ids = (Array.isArray(body.ids) ? body.ids : []).map((x) => parseInt(x, 10));
    const day = parseInt(body.day, 10);
    if (!ids.length || ids.length > 30 || new Set(ids).size !== ids.length || ids.some((x) => !(x > 0))) return json({ error: 'Непонятно, какие посты' }, 400);
    if (!(day >= 0 && day <= 365)) return json({ error: 'День — от 0 до 365' }, 400);
    const rows = await ctx.db.all(`SELECT id, kind FROM posts WHERE id IN (${ids.map(() => '?').join(',')})`, ids);
    if (rows.length !== ids.length || rows.some((r) => r.kind !== 'drip')) return json({ error: 'Посты ленты не найдены' }, 404);
    const gaps = ids.map((_, i) => (i === 0 ? 0 : Math.max(0, parseInt((body.gaps || [])[i], 10) || 0)));
    if (gaps.some((g) => g > 3 * 1440)) return json({ error: 'Пауза — не больше 3 дней' }, 400);
    const t0 = day > 0 ? pad(body.time) : '00:00';
    if (!t0) return json({ error: 'Время в формате 11:00' }, 400);
    const base = parseInt(t0.slice(0, 2), 10) * 60 + parseInt(t0.slice(3), 10);
    let off = 0;
    for (let i = 0; i < ids.length; i++) {
      off += gaps[i];
      if (day > 0 && base + off > 1439) return json({ error: 'Посты не помещаются в один день: после ' + t0 + ' остаётся слишком мало времени. Уменьши паузы или поставь первый раньше' }, 400);
      const m = base + off, hhmm = String(Math.floor(m / 60)).padStart(2, '0') + ':' + String(m % 60).padStart(2, '0');
      await ctx.db.run(`UPDATE posts SET mode = 'day', day = ?, send_time = ?, delay_min = ?, after_id = NULL, at_time = NULL, run_at = NULL, pos = ? WHERE id = ?`, [day, day > 0 ? hhmm : '00:00', day === 0 ? off : 0, i + 1, ids[i]]);
    }
    return json({ ok: true });
  }

  // порядок и включение шагов входа
  if (path === '/flow' && request.method === 'POST') {
    const f = normFlow(body.order, body.off);
    const put = (k, v) => ctx.db.run(`INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`, [k, JSON.stringify(v)]);
    await put('flow:order', f.order);
    await put('flow:off', f.off);
    return json({ ok: true, flow: f });
  }

  // заготовка нового пути из соцсетей: развилка → экскурсия → меню (аудит / тарифы / отзыв); тексты потом правятся в панели
  if (path === '/path/scaffold' && request.method === 'POST') {
    const kab = ctx.env.KABINET_URL || 'https://karoleenok.github.io/di-sign-audit/kabinet/';
    const test = ctx.env.TEST_URL || '';
    const mk = async (title, md, rows) => {
      const f = mdToEntities(md);
      await ctx.db.run(
        `INSERT INTO posts (title, kind, audience, track, status, text, entities, media, buttons, created_by, created_at, mode, delay_min, once)
         VALUES (?, 'node', 'all', 'all', 'active', ?, ?, '[]', NULL, ?, ?, 'day', 0, 0)`,
        [title, f.text, JSON.stringify(f.entities), user.id, ctx.now]);
      const row = await ctx.db.first(`SELECT * FROM posts WHERE created_by = ? ORDER BY id DESC LIMIT 1`, [user.id]);
      return row;
    };
    const setRows = (id, rows) => ctx.db.run(`UPDATE posts SET buttons = ? WHERE id = ?`, [JSON.stringify(rows.filter((r) => r.length)), id]);
    const allP = (await ctx.db.all(`SELECT id, title, text FROM posts WHERE status != 'archived' ORDER BY id DESC`)).filter((x) => !/^🧭/.test(x.title || ''));
    const tariffs = allP.find((x) => /тариф/i.test(x.title || '')) || allP.find((x) => /тариф/i.test(x.text || ''));
    // кнопки приветствия (например «на экскурсию» и «тарифы») переезжают на развилку: до согласия их нажимать нельзя
    const hello = await linksOf(ctx, 'hello');
    const fork = await mk('🧭 Соцсети · развилка', 'а теперь выбирай, с чего начнём\n\nэкскурсия по прототипу — покажу, как устроено наше обучение и кабинет\nаудит — 3 минуты, и ты получишь личный план и подарок');
    const tour = await mk('🧭 Соцсети · экскурсия', 'вот прототип кабинета Di Sign University\n\nпосмотри, как всё устроено, а потом вернись сюда — покажу, что делать дальше');
    const menu = await mk('🧭 Соцсети · что дальше', 'ну как тебе?\n\nвыбирай, что дальше:\n\nаудит — получишь конкретный план по развитию и крутые бонусы\nтарифы — посмотри, какие бывают форматы\nотзыв — ответь на 2 вопроса и получи плюшку');
    let tourUrl = kab;
    const tariffTarget0 = (hello.flat().find((b) => /тариф/i.test(b.text || '') && b.go) || {}).go || (tariffs ? tariffs.id : null);
    let forkRows = hello.map((row) => row.map((b) => {
      if (/экскурс/i.test(b.text || '')) { if (b.url) tourUrl = b.url; return { text: b.text, go: tour.id }; }
      return b;
    }));
    if (!forkRows.flat().length) forkRows = [[{ text: '🧭 Экскурсия по прототипу', go: tour.id }], tariffTarget0 ? [{ text: '💳 Тарифы', go: tariffTarget0 }] : []];
    if (test && !forkRows.flat().some((b) => b.url === test)) forkRows.push([{ text: '📝 Пройти аудит', url: test }]);
    const tariffTarget = (hello.flat().find((b) => /тариф/i.test(b.text || '') && b.go) || {}).go || (tariffs ? tariffs.id : null);
    await setRows(fork.id, forkRows);
    await setRows(tour.id, [[{ text: '🔗 Открыть кабинет', url: tourUrl }], [{ text: 'Посмотрел(а) →', go: menu.id }]]);
    await setRows(menu.id, [test ? [{ text: '📝 Пройти аудит и забрать бонусы', url: test }] : [], tariffTarget ? [{ text: '💳 Посмотреть тарифы', go: tariffTarget }] : [], [{ text: '💬 Оставить отзыв и получить плюшку', fb: true }]]);
    await ctx.db.run(`UPDATE posts SET who = 'new' WHERE id = ?`, [fork.id]);
    let applied = false, movedHello = 0;
    if (body.apply) {
      // порядок и выключатели входа остаются как у тебя; добавляется только развилка после согласий
      const cur = await loadFlow(ctx);
      const o = cur.order.filter((k) => !/^post:/.test(k) || !cur.off.includes(k));
      const at = o.indexOf('consentAds') >= 0 ? o.indexOf('consentAds') + 1 : Math.min(2, o.length);
      o.splice(at, 0, 'post:' + fork.id);
      const f = normFlow(o, cur.off);
      const put = (k, v) => ctx.db.run(`INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`, [k, JSON.stringify(v)]);
      await put('flow:order', f.order); await put('flow:off', f.off);
      applied = true;
      if (hello.flat().length) { await saveMsgExtra(ctx, 'hello', { links: [] }); movedHello = hello.flat().length; }
    }
    return json({ ok: true, applied, movedHello, ids: { fork: fork.id, tour: tour.id, menu: menu.id }, tariffs: tariffTarget, noTest: !test });
  }

  // ссылки на документы (политика, согласие, оферта) и данные владельца
  // что уйдёт в ближайшие 7 дней
  if (path === '/upcoming') return json(await upcoming(ctx, ctx.now, 7));

  // игра-прогрев: когда открыть и закрыть, показывать ли всем
  if (path === '/game') {
    const view = async () => {
      const cfg = await loadCfg(ctx);
      const n = async (t) => (await ctx.db.first(`SELECT COUNT(*) AS n FROM users WHERE track = ? AND status != 'blocked'`, [t])).n;
      const lm = await ctx.db.first(`SELECT value FROM settings WHERE key = 'game_menu'`);
      let menu = null; try { menu = lm ? JSON.parse(lm.value) : null; } catch { menu = null; }
      return { cfg: gameView(cfg, ctx.now, true), items: GAME_ITEMS, ready: { course: await n('course'), mat: await n('mat') }, menu, pubUrl: !!ctx.publicUrl };
    };
    if (request.method === 'POST') {
      const r = await saveCfgAndMenu(ctx, body);
      if (r.error) return json({ error: r.error }, 400);
      return json({ ok: true, ...(await view()) });
    }
    return json(await view());
  }

  // оплата: ключи ЮKassa и сроки (секреты назад не отдаём; в журнал отката этот путь не входит)
  if (path === '/pay' && request.method === 'GET') return json(await payPanelState(ctx));
  if (path === '/pay' && request.method === 'POST') { const r = await payPanelSave(ctx, body); return json(r, r.error ? 400 : 200); }
  if (path === '/pay/check' && request.method === 'POST') { const r = await payPanelCheck(ctx); return json(r, r.error ? 400 : 200); }

  if (path === '/docs' && request.method === 'POST') {
    for (const k of ['policy', 'consent', 'offer', 'owner']) {
      if (body[k] === undefined) continue;
      let v = String(body[k] || '').trim().slice(0, 400);
      if (k !== 'owner' && v) {
        if (/^t\.me\//i.test(v)) v = 'https://' + v;
        if (!/^https?:\/\/\S+$/i.test(v)) return json({ error: `Ссылка «${DOCS[k]}» должна начинаться с https://` }, 400);
      }
      if (v) await ctx.db.run(`INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`, ['doc:' + k, v]);
      else await ctx.db.run(`DELETE FROM settings WHERE key = ?`, ['doc:' + k]);
    }
    ctx._docs = null;
    return json({ ok: true, docs: await loadDocs(ctx) });
  }

  // перетаскивание: новый день, время и порядок сразу для нескольких постов
  if (path === '/reorder' && request.method === 'POST') {
    const items = Array.isArray(body.items) ? body.items.slice(0, 200) : [];
    for (const it of items) {
      const d = parseInt(it.day, 10), t = pad(it.time), pos = parseInt(it.pos, 10) || 0;
      if (!(d >= 0 && d <= 365) || !t) return json({ error: 'Неверный день или время' }, 400);
    }
    for (const it of items) {
      // перетаскивание = «в этот день»: пост по таймеру или «после поста» становится постом «в день и время»
      await ctx.db.run(`UPDATE posts SET day = ?, send_time = ?, pos = ?, mode = 'day' WHERE id = ? AND kind = 'drip'`, [parseInt(it.day, 10), pad(it.time), parseInt(it.pos, 10) || 0, +it.id]);
    }
    return json({ ok: true, n: items.length });
  }

  // задачи команды: общие отметки «сделано» (доступ только админам — проверка в начале)
  if (path === '/tasks' && request.method === 'GET') {
    const rows = await ctx.db.all(`SELECT task_id, owner, done_at FROM team_tasks`);
    return json({ done: rows });
  }
  if (path === '/tasks/toggle' && request.method === 'POST') {
    const id = String(body.task_id || ''), owner = String(body.owner || '');
    if (!TASK_ID.test(id) || !TASK_OWNERS.includes(owner)) return json({ error: 'Неверная задача' }, 400);
    if (body.done) {
      await ctx.db.run(`INSERT INTO team_tasks (task_id, owner, done_at, done_by) VALUES (?, ?, ?, ?)
        ON CONFLICT(task_id, owner) DO UPDATE SET done_at = excluded.done_at, done_by = excluded.done_by`, [id, owner, ctx.now, user.id]);
    } else {
      await ctx.db.run(`DELETE FROM team_tasks WHERE task_id = ? AND owner = ?`, [id, owner]);
    }
    return json({ ok: true });
  }

  // проверка ленты на себе
  if (path === '/run/preview' && request.method === 'POST') {
    const level = ['start', 'pro'].includes(body.level) ? body.level : 'all';
    const job = (body.full ? runFullPath(ctx, user.id, level, body.fromAudit !== false) : runPreview(ctx, user.id, level)).catch((e) => console.log('preview', e && e.stack));
    if (ctx.waitUntil) ctx.waitUntil(job); else await job;
    return json({ ok: true });
  }
  if (path === '/run/fast' && request.method === 'POST') {
    const level = ['start', 'pro'].includes(body.level) ? body.level : 'all';
    await startFastRun(ctx, user.id, level);
    const job = stepRuns(ctx, 12).catch((e) => console.log('run', e && e.stack));
    if (ctx.waitUntil) ctx.waitUntil(job); else await job;
    return json({ ok: true, run: await activeRun(ctx.db, user.id) });
  }
  // пройти путь ученика заново: анкета админа сбрасывается, бот ведёт по входу как нового человека
  if (path === '/run/onboarding' && request.method === 'POST') {
    const id = user.id;
    for (const t of ['users', 'consents', 'states']) await ctx.db.run(`DELETE FROM ${t} WHERE tg_id = ?`, [id]);
    await ctx.db.run(`DELETE FROM deliveries WHERE tg_id = ? AND post_id IN (SELECT id FROM posts WHERE kind IN ('gift', 'fb', 'node'))`, [id]);
    await ctx.db.run(`DELETE FROM settings WHERE key = ? OR key LIKE ?`, ['nogift:' + id, 'start:' + id + ':%']);
    await ctx.tg.call('sendMessage', { chat_id: id, text: '🧪 Проходим путь ученика заново' + (body.fromTest ? ' — как будто ты пришла из теста.' : ' — как будто ты пришла без теста.') + ' Твоя анкета сброшена, ответь на вопросы бота.', disable_notification: true }).catch(() => {});
    const job = onStart(ctx, { from: { id, first_name: user.first_name, username: user.username }, message_id: 0 }, body.fromTest ? 'audit_P_' + (body.level === 'pro' ? 'pro' : 'start') + (body.track === 'course' ? '_course' : body.track === 'mat' ? '_month' : '') : '').catch((e) => console.log('onboarding', e && e.stack));
    if (ctx.waitUntil) ctx.waitUntil(job); else await job;
    return json({ ok: true });
  }
  if (path === '/run/stop' && request.method === 'POST') {
    await stopRuns(ctx, user.id);
    await ctx.tg.call('sendMessage', { chat_id: user.id, text: '⏹ Ускоренный тест остановлен' }).catch(() => {});
    return json({ ok: true });
  }

  m = /^\/post\/(\d+)\/versions$/.exec(path);
  if (m && request.method === 'GET') {
    const rows = await ctx.db.all(`SELECT id, text, entities, media, by_name, at FROM post_versions WHERE post_id = ? ORDER BY id DESC`, [+m[1]]);
    return json({ versions: rows.map((r) => ({ id: r.id, at: r.at, by: r.by_name || '', md: entitiesToMd(r.text || '', j(r.entities, [])).md, files: j(r.media, []).length })) });
  }
  m = /^\/post\/(\d+)\/restore$/.exec(path);
  if (m && request.method === 'POST') {
    const v = await ctx.db.first(`SELECT * FROM post_versions WHERE id = ? AND post_id = ?`, [parseInt(body.version, 10) || 0, +m[1]]);
    if (!v) return json({ error: 'Такой версии нет' }, 404);
    await snapPost(ctx, +m[1], user.id, user.first_name);
    await ctx.db.run(`UPDATE posts SET text = ?, entities = ?, media = ? WHERE id = ?`, [v.text, v.entities, v.media, +m[1]]);
    const np = await ctx.db.first(`SELECT * FROM posts WHERE id = ?`, [+m[1]]);
    return json({ ok: true, post: postOut(np) });
  }

  m = /^\/post\/(\d+)\/rewrite$/.exec(path);
  if (m && request.method === 'POST') {
    const p = await ctx.db.first(`SELECT id FROM posts WHERE id = ?`, [+m[1]]);
    if (!p) return json({ error: 'Пост не найден' }, 404);
    try { await startContentEdit(ctx, user.id, p.id); } catch (e) { return json({ error: 'Не получилось написать в бот: ' + e.message }, 400); }
    return json({ ok: true });
  }

  m = /^\/post\/(\d+)\/preview$/.exec(path);
  if (m && request.method === 'POST') {
    const p = await ctx.db.first(`SELECT * FROM posts WHERE id = ?`, [+m[1]]);
    if (!p) return json({ error: 'Пост не найден' }, 404);
    try {
      const r = await sendPost(ctx.tg, user.id, p, { uid: user.id, publicUrl: ctx.publicUrl, arrow: await btn(ctx, 'buttonsArrow'), docs: await loadDocs(ctx) });
      return json({ ok: true, warn: r.warn });
    } catch (e) { return json({ error: 'Telegram не принял пост: ' + e.message }, 400); }
  }

  m = /^\/msg\/([A-Za-z_]+)$/.exec(path);
  if (m && request.method === 'POST') {
    try {
      if (body.reset) await resetMsg(ctx, m[1]);
      else if (body.removeMedia) await setMsgMedia(ctx, m[1], null);
      else if (body.off !== undefined) await setMsgOff(ctx, m[1], !!body.off);
      else if (body.hide !== undefined || (body.post !== undefined && msgInfo(m[1]) && msgInfo(m[1]).button)) {
        await saveBtnExtra(ctx, m[1], { hide: body.hide, post: body.post });
        if (body.text !== undefined) { const t = String(body.text || ''); if (!t.trim()) return json({ error: 'Пустой текст' }, 400); await saveMsg(ctx, m[1], t, []); }
      }
      else {
        // пауза перед сообщением и свои кнопки-ссылки
        if (body.delay !== undefined || body.links !== undefined || body.post !== undefined) await saveMsgExtra(ctx, m[1], { delay: body.delay, links: body.links, post: body.post });
        if (body.text === undefined) return json({ ok: true, msgs: await listMsgs(ctx) });
        const t = String(body.text || '');
        if (!t.trim()) return json({ error: 'Пустой текст' }, 400);
        if (t.length > 4000) return json({ error: 'Слишком длинно для Telegram' }, 400);
        if (body.text === undefined) return json({ error: 'Нет текста' }, 400);
        await saveMsg(ctx, m[1], t, []);
      }
      return json({ ok: true, msgs: await listMsgs(ctx) });
    } catch (e) { return json({ error: e.message }, 400); }
  }

  m = /^\/msg\/([A-Za-z_]+)\/preview$/.exec(path);
  if (m && request.method === 'POST') {
    if (m[1] === 'consentPd') { const v = await consentView(ctx); await say(ctx, user.id, 'consentPd', v.vars, v.extra); }
    else await say(ctx, user.id, m[1], { уровень: LEVELS.start, ...(await docVars(ctx)) });
    return json({ ok: true });
  }

  return json({ error: 'Нет такого действия' }, 404);
}

// Кнопки под постом: до 10 рядов, до 4 в ряд, текст до 60 знаков.
//   {text, url} ссылка https:// · {text, go} другой пост бота · {text, doc} документ · {text, pay} оплата тарифа
export async function cleanButtons(ctx, rowsIn, selfId) {
  if (!Array.isArray(rowsIn) || rowsIn.length > 10) return { error: 'Слишком много рядов (до 10)' };
  const rows = [];
  for (const row of rowsIn) {
    if (!Array.isArray(row)) return { error: 'Неверные кнопки' };
    const r = [];
    for (const b of row) {
      if (!b) continue;
      const text = String(b.text || '').trim().slice(0, 60);
      let link = String(b.url || '').trim();
      const go = parseInt(b.go, 10) || null;
      if (!text && !link && !go && !b.doc && !b.pay && !b.file && !b.lead && !b.fb && !b.app && !b.video) continue;
      if (!text) return { error: 'У кнопки нет текста' };
      if (go) {
        if (go === selfId) return { error: `Кнопка «${text}» ведёт на этот же пост` };
        const t = await ctx.db.first(`SELECT id FROM posts WHERE id = ? AND status != 'archived'`, [go]);
        if (!t) return { error: `Пост для кнопки «${text}» не найден` };
        r.push(b.branch === 'course' || b.branch === 'mat' ? { text, go, branch: b.branch } : { text, go }); continue;
      }
      if (b.file) { const f = cleanFile(b.file); if (!f) return { error: `У кнопки «${text}» не выбран файл` }; r.push(f.type === 'link' ? { text, url: f.url, file: f } : { text, file: f }); continue; }
      if (b.doc) { if (!DOCS[b.doc]) return { error: 'Неизвестный документ' }; r.push({ text, doc: b.doc }); continue; }
      if (b.lead) { r.push({ text, lead: true }); continue; }
      if (b.fb) { r.push({ text, fb: true }); continue; }
      if (b.app) { r.push({ text, app: true }); continue; }
      if (b.video) { const v = cleanVideo(b.video); if (v.error) return { error: `Кнопка «${text}»: ${v.error}` }; r.push({ text, video: v.video }); continue; }
      if (b.pay) { const pay = ['all', 'prof', 'rector'].includes(b.pay) ? b.pay : ({ curator: 'prof', mentor: 'rector' }[b.pay] || 'all'); r.push({ text, pay }); continue; }
      if (/^t\.me\//i.test(link)) link = 'https://' + link;
      if (!/^https?:\/\/\S+$/i.test(link)) return { error: `Ссылка у кнопки «${text}» должна начинаться с https://` };
      r.push({ text, url: link });
    }
    if (r.length > 4) return { error: 'В одном ряду не больше 4 кнопок' };
    if (r.length) rows.push(r);
  }
  return { rows };
}

const FILE_TYPES = ['photo', 'video', 'document', 'animation'];
function cleanFiles(list) {
  if (!Array.isArray(list)) return { error: 'Неверные вложения' };
  if (list.length > 10) return { error: 'Не больше 10 вложений' };
  const files = [];
  for (const f of list) {
    if (!f || !FILE_TYPES.includes(f.type) || !/^[\w-]{10,200}$/.test(String(f.file_id || ''))) return { error: 'Неверное вложение' };
    files.push({ type: f.type, file_id: String(f.file_id) });
  }
  // в альбоме Telegram не даёт смешивать файлы с фото и видео
  if (files.length > 1 && files.some((f) => f.type === 'document') && files.some((f) => f.type !== 'document')) return { error: 'В одном посте нельзя смешивать файлы с картинками и видео' };
  return { files };
}

// Загрузка файла: отправляем админу в бот, берём file_id и это сообщение сразу убираем
async function uploadFile(ctx, user, file, allowDocs) {
  if (!file || typeof file === 'string') return { error: 'Файл не пришёл' };
  const type = (file.type || '').toLowerCase();
  let kind = type === 'image/gif' ? 'animation' : /^image\/(jpeg|png|webp)$/.test(type) ? 'photo' : type.startsWith('video/') ? 'video' : null;
  if (!kind && allowDocs) kind = 'document';
  if (!kind) return { error: 'Нужна картинка (jpg, png, webp, gif) или видео mp4' };
  const max = kind === 'photo' ? 10 : 50;
  if (file.size > max * 1024 * 1024) return { error: `Файл больше ${max} МБ — Telegram такой не примет` };
  const form = new FormData();
  form.append('chat_id', String(user.id));
  form.append('disable_notification', 'true');
  form.append(kind, file, file.name || 'file');
  let res;
  try { res = await ctx.tg.upload({ photo: 'sendPhoto', video: 'sendVideo', animation: 'sendAnimation', document: 'sendDocument' }[kind], form); }
  catch (e) { return { error: 'Telegram не принял файл: ' + e.message }; }
  const fid = kind === 'photo' ? res.photo && res.photo[res.photo.length - 1].file_id : (res[kind] || res.document || res.video || res.animation || {}).file_id;
  if (!fid) return { error: 'Telegram не вернул файл' };
  await ctx.tg.call('deleteMessage', { chat_id: user.id, message_id: res.message_id }).catch(() => {});
  return { ok: true, file: { type: kind, file_id: fid, name: file.name || '' } };
}
