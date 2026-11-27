// Разметка новой панели: сохраняет всё оформление, что есть в постах, включая премиум-эмодзи.
//   **жирный**  __курсив__  ~~зачёркнутый~~  ||спойлер||  [слово](https://ссылка)
//   <цитата>…</цитата>  <цитата+>…</цитата+> (сворачиваемая)
//   {😀 1} — премиум-эмодзи номер 1: можно переставить или удалить, новый добавить нельзя.
// Позиции Telegram считает в UTF-16, как длина строки в JS.

const PAIRS = { bold: ['**', '**'], italic: ['__', '__'], strikethrough: ['~~', '~~'], spoiler: ['||', '||'], blockquote: ['<цитата>', '</цитата>'], expandable_blockquote: ['<цитата+>', '</цитата+>'] };
const AUTO = ['url', 'mention', 'hashtag', 'email', 'phone_number', 'bot_command']; // Telegram найдёт их сам
const KEPT = [...Object.keys(PAIRS), 'text_link', 'custom_emoji'];
const emojiList = (entities) => entities.filter((e) => e.type === 'custom_emoji').sort((a, b) => a.offset - b.offset);

export function toMarkup(text, entities) {
  const t = String(text || '');
  const list = (entities || []).filter((e) => KEPT.includes(e.type));
  const emoji = emojiList(list);
  const marks = list.filter((e) => e.type !== 'custom_emoji').map((e) => ({
    a: e.offset, b: e.offset + e.length, open: e.type === 'text_link' ? '[' : PAIRS[e.type][0], close: e.type === 'text_link' ? '](' + e.url + ')' : PAIRS[e.type][1],
  }));
  marks.sort((x, y) => x.a - y.a || y.b - x.b);
  let out = '';
  for (let i = 0; i <= t.length;) {
    for (let k = marks.length - 1; k >= 0; k--) if (marks[k].b === i) out += marks[k].close; // сначала закрываем внутренние
    for (const m of marks) if (m.a === i) out += m.open;
    if (i === t.length) break;
    const n = emoji.findIndex((e) => e.offset === i);
    if (n >= 0) { out += `{${t.slice(i, i + emoji[n].length)} ${n + 1}}`; i += emoji[n].length; } else { out += t[i]; i++; }
  }
  return out;
}

// base — оформление исходного текста: оттуда берутся премиум-эмодзи по номерам
export function fromMarkup(src, baseText = '', base = []) {
  const s = String(src || '').replace(/\r\n?/g, '\n');
  const emoji = emojiList(base);
  let out = '';
  const ents = [];
  const open = {};
  const walk = (str) => {
    let i = 0;
    while (i < str.length) {
      const rest = str.slice(i);
      const em = /^\{[^{}\n]{1,16} (\d{1,3})\}/.exec(rest);
      if (em && emoji[+em[1] - 1]) {
        const e = emoji[+em[1] - 1];
        const chars = baseText.slice(e.offset, e.offset + e.length);
        ents.push({ type: 'custom_emoji', offset: out.length, length: chars.length, custom_emoji_id: e.custom_emoji_id });
        out += chars; i += em[0].length; continue;
      }
      const link = /^\[((?:[^[\]]|\{[^{}]*\})+)\]\((https?:\/\/[^\s)]+|t\.me\/[^\s)]+|tg:\/\/[^\s)]+)\)/i.exec(rest);
      if (link) {
        const off = out.length;
        walk(link[1]);
        ents.push({ type: 'text_link', offset: off, length: out.length - off, url: /^t\.me\//i.test(link[2]) ? 'https://' + link[2] : link[2] });
        i += link[0].length; continue;
      }
      let used = false;
      for (const [type, [a, b]] of Object.entries(PAIRS)) {
        if (open[type] !== undefined && rest.startsWith(b)) {
          if (out.length > open[type]) ents.push({ type, offset: open[type], length: out.length - open[type] });
          delete open[type]; i += b.length; used = true; break;
        }
        // открываем, только если дальше есть закрывающая метка
        if (open[type] === undefined && rest.startsWith(a) && s.indexOf(b, s.indexOf(rest) + a.length) >= 0) { open[type] = out.length; i += a.length; used = true; break; }
      }
      if (used) continue;
      out += str[i]; i++;
    }
  };
  walk(s);
  ents.sort((x, y) => x.offset - y.offset || y.length - x.length);
  return { text: out, entities: ents };
}

const norm = (list) => JSON.stringify(list.filter((e) => KEPT.includes(e.type)).map((e) => [e.type, e.offset, e.length, e.url || '', e.custom_emoji_id || '']).sort());

// причина, по которой текст здесь править нельзя, или '' — проверяем, что туда и обратно получается то же самое
export function lockReason(text, entities) {
  const list = entities || [];
  const back = fromMarkup(toMarkup(text, list), String(text || ''), list);
  const unknown = list.some((e) => !KEPT.includes(e.type) && !AUTO.includes(e.type));
  if (unknown || back.text !== String(text || '') || norm(back.entities) !== norm(list)) return 'В тексте оформление, которое эта панель не сохранит. Меняется в старой панели или через бота.';
  return '';
}
