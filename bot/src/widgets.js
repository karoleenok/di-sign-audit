// Тестовые виджеты (Bot API 10.4). Только для админов: команда /wtest.
// Ученикам не отправляются, ветку, маршрут и оплату не меняют.
import { isAdmin } from './admin.js';
import { TARIFFS, priceNow, seatsLeft } from './pay.js';
import { withPay } from './paycfg.js';

const BASE = `<style>
body{margin:0}
.w{background:#fffbf7;color:#2c0d02;padding:16px 16px calc(20px + env(safe-area-inset-bottom,0px)) 20px;font-size:15px;line-height:1.35}
.k{font-size:12px;margin-bottom:12px}
h3{margin:0 0 12px;font-size:17px;color:#2c0d02}
button{box-sizing:border-box;width:100%;min-height:44px;margin:0;padding:8px;border:0;border-radius:12px;font:inherit;background:#ffd3ec;color:#2c0d02}
.row{display:flex;gap:4px;margin-bottom:12px}
.row button{flex:1;padding:8px 2px;font-size:14px}
.on,.main{background:#2c0d02;color:#fffbf7}
.box{background:#e3f0fc;border-radius:12px;padding:12px;margin-bottom:12px;min-height:60px;white-space:pre-line}
.line{background:none;color:#b82e85;border:1.5px solid #b82e85;margin-top:8px}
.msg{font-size:12px;min-height:16px;margin-top:8px}
[hidden]{display:none}
</style>`;

// общий кусок: состояние от бота, отправка нажатия, понятная ошибка
const LIB = `const T=window.TelegramWidget,$=i=>document.getElementById(i);
function state(){try{return JSON.parse(T.chatData)||{}}catch(e){return{}}}
let busy=0;
function send(d){if(busy)return;busy=1;$('m').textContent='секунду…';
T.request(d).then(a=>{$('m').textContent=a&&a.result||''},()=>{$('m').textContent='не получилось, нажми ещё раз'}).then(()=>{busy=0})}`;

const wrap = (body, script) => `${BASE}<div class="w">${body}<div class="msg" id="m" aria-live="polite"></div></div><script>${LIB}
${script}
T.onEvent('chatDataChanged',draw);draw();T.ready()</script>`;

export const WIDGETS = {
  route: {
    caption: 'Тест: мой маршрут. Если виджета не видно, обновите Telegram.',
    html: wrap(
      `<div class="k">тест, пример · мой маршрут · мини-курс</div><h3 id="h"></h3><div class="row" id="r"></div><div class="box" id="b"></div><button class="main" id="n"></button>`,
      `const L=[['знакомство с курсом','сразу'],['какие бывают дизайнеры','на следующий день в 11:00'],['карты: баухаус и сканди','через 2 дня в 13:00'],['видеоурок по figma','через 4 дня в 10:00']];
let sel=-1,last;
function draw(){const g=state().g||1;if(g!==last){sel=-1;last=g}
$('h').textContent='получено '+g+' из 4';$('r').textContent='';
L.forEach((x,i)=>{const e=document.createElement('button');e.textContent=i+1;e.setAttribute('aria-label','урок '+(i+1));
if(i<g)e.className='on';if(i===sel)e.style.outline='2px solid #b82e85';e.onclick=()=>{sel=i;draw()};$('r').appendChild(e)});
const i=sel<0?Math.min(g,3):sel;
$('b').textContent=(i<g?'уже у тебя: ':i===g?'дальше: ':'позже: ')+L[i][0]+(i<g?'':'\\n'+L[i][1]);
$('n').textContent=g<4?'тест: прислать следующий':'тест: начать заново'}
$('n').onclick=()=>send(state().g<4?'next':'reset');`),
  },
  track: {
    caption: 'Тест: выбор ветки. Настоящая ветка не меняется.',
    html: wrap(
      `<div class="k">тест · ветка не меняется</div><h3 id="h"></h3><div class="row" id="r"><button id="course">мини-курс</button><button id="mat">материалы</button></div><div class="box" id="b"></div><button class="main" id="go"></button><button class="line" id="no">назад</button>`,
      `const D={course:['мини-курс','какие бывают дизайнеры\\nкарты: баухаус и сканди\\nвидеоурок по figma'],mat:['материалы','шрифты и сочетания\\nчек-лист перед сдачей\\nбиблиотека мастер-промтов']};
let tab='course',ask=0;
function draw(){const p=state().p;if(p){tab=p;ask=0}
$('h').textContent=p?'выбрано: '+D[p][0]:ask?'точно '+D[tab][0]+'?':'что тебе ближе?';
$('r').hidden=!!(p||ask);$('b').textContent=D[tab][1];
['course','mat'].forEach(k=>{$(k).className=k===tab?'on':'';$(k).setAttribute('aria-pressed',k===tab)});
$('go').hidden=!!p;$('go').textContent=ask?'да, выбираю':'выбрать: '+D[tab][0];
$('no').hidden=!(p||ask);$('no').textContent=p?'изменить выбор':'назад'}
['course','mat'].forEach(k=>$(k).onclick=()=>{tab=k;draw()});
$('go').onclick=()=>{if(ask)send(tab);else{ask=1;draw()}};
$('no').onclick=()=>{if(state().p)send('reset');else{ask=0;draw()}};`),
  },
  tariff: {
    caption: 'Тест: тарифы. Оплата из виджета не проводится.',
    html: wrap(
      `<div class="k">тест · деньги не списываются</div><h3>выбери формат</h3><div class="row"><button id="prof">с профессором</button><button id="rector">с ректором</button></div><div class="box" id="b"></div><button class="main" id="go">хочу этот</button><button class="line" id="up">обновить цену и места</button>`,
      `const A={prof:'группа, ответы в чате, созвоны в конце каждой главы',rector:'персональное ведение проекта, личные созвоны'};
let tab='prof';
const f=n=>String(n).replace(/\\B(?=(\\d{3})+$)/g,' ');
function draw(){const x=state()[tab]||[0,0];
['prof','rector'].forEach(k=>{$(k).className=k===tab?'on':'';$(k).setAttribute('aria-pressed',k===tab)});
$('b').textContent=f(x[0])+' ₽\\n'+(x[1]?'свободно мест: '+x[1]:'мест нет')+'\\n'+A[tab]}
['prof','rector'].forEach(k=>$(k).onclick=()=>{tab=k;$('m').textContent='';draw()});
$('go').onclick=()=>send(tab);
$('up').onclick=()=>send('update');`),
  },
};

async function tariffState(ctx) {
  const c = await withPay(ctx);
  const out = {};
  for (const t of ['prof', 'rector']) out[t] = [priceNow(t, c.now, c.env), await seatsLeft(c, t)];
  return out;
}
const START = { route: async () => ({ g: 1 }), track: async () => ({}), tariff: tariffState };

// что может прислать каждый виджет: всё остальное отклоняем
const ACTIONS = {
  route: { next: (s) => ({ state: { g: Math.min(4, (s.g || 1) + 1) }, text: '' }), reset: () => ({ state: { g: 1 }, text: '' }) },
  track: {
    course: () => ({ state: { p: 'course' }, text: 'это тест: ветка не поменялась' }),
    mat: () => ({ state: { p: 'mat' }, text: 'это тест: ветка не поменялась' }),
    reset: () => ({ state: {}, text: '' }),
  },
  tariff: {
    prof: (s) => ({ state: s, text: `это тест: «${TARIFFS.prof.title}», оплата не открывается` }),
    rector: (s) => ({ state: s, text: `это тест: «${TARIFFS.rector.title}», оплата не открывается` }),
    update: async (s, ctx) => ({ state: await tariffState(ctx), text: 'обновили' }),
  },
};

const key = (chat, mid) => `wtest:${chat}:${mid}`;
const save = (db, k, v) => db.run(`INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`, [k, JSON.stringify(v)]);

// /wtest [route|track|tariff] — без аргумента присылает все три
export async function sendTestWidgets(ctx, chatId, arg) {
  const kinds = Object.hasOwn(WIDGETS, arg) ? [arg] : Object.keys(WIDGETS);
  for (const k of kinds) {
    const s = await START[k](ctx);
    try {
      const m = await ctx.tg.call('sendWidget', { chat_id: chatId, html: WIDGETS[k].html, caption: WIDGETS[k].caption, chat_data: JSON.stringify(s), allow_queries: true });
      await save(ctx.db, key(chatId, m.message_id), { k, s });
    } catch (e) {
      await ctx.tg.call('sendMessage', { chat_id: chatId, text: `Виджет «${k}» не отправился: ${e.message}` });
    }
  }
}

export async function onWidgetQuery(ctx, q) {
  const reply = (text) => ctx.tg.call('answerWidgetQuery', { widget_query_id: q.id, data: JSON.stringify({ result: text }) });
  // кто нажал — только из апдейта Telegram, не из данных виджета
  const chatId = q.chat && q.chat.id;
  if (!q.from || chatId !== q.from.id || !(await isAdmin(ctx, q.from.id))) return reply('пока недоступно');
  const k = key(chatId, q.message_id);
  const row = await ctx.db.first(`SELECT value FROM settings WHERE key = ?`, [k]);
  if (!row) return reply('виджет устарел, пришли /wtest');
  const w = JSON.parse(row.value);
  const act = Object.hasOwn(ACTIONS, w.k) && Object.hasOwn(ACTIONS[w.k], q.data) ? ACTIONS[w.k][q.data] : null;
  if (!act) return reply('не понял нажатие');
  const r = await act(w.s, ctx);
  await save(ctx.db, k, { k: w.k, s: r.state });
  await reply(r.text);
  try {
    await ctx.tg.call('editMessageWidgetData', { chat_id: chatId, message_id: q.message_id, chat_data: JSON.stringify(r.state) });
  } catch (e) {
    if (!/not modified/i.test(e.message)) throw e;
  }
}
