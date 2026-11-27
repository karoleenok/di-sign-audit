// Выгрузка контента для переноса в новую панель: только посты и тексты.
// Берём по списку разрешённого. Учеников, отправок, оплат, ключей и номеров админов здесь нет.
const KEYS = `key LIKE 'msg:%' OR key LIKE 'msgx:%' OR key LIKE 'flow:%' OR key LIKE 'cohort:%' OR key IN ('doc:policy', 'doc:consent', 'doc:offer')`;
const COLS = ['id', 'title', 'kind', 'audience', 'track', 'zone', 'day', 'send_time', 'run_at', 'catchup', 'status', 'text', 'entities', 'media', 'buttons', 'pos', 'mode', 'delay_min', 'at_time', 'after_id', 'once', 'fork', 'who', 'inbox', 'created_at'];

export async function contentCopy(db, now) {
  const posts = await db.all(`SELECT ${COLS.join(', ')} FROM posts ORDER BY id`);
  const settings = await db.all(`SELECT key, value FROM settings WHERE ${KEYS} ORDER BY key`);
  return { format: 'taksiki-content-1', at: now, posts, settings };
}

export async function sendContentCopy(ctx, chatId) {
  const data = await contentCopy(ctx.db, ctx.now);
  const day = new Date((ctx.now + 3 * 3600) * 1000).toISOString().slice(0, 10);
  const fd = new FormData();
  fd.append('chat_id', String(chatId));
  fd.append('caption', `посты и тексты за ${day}: ${data.posts.length} постов. учеников и оплат внутри нет. внутри могут быть ссылки на файлы, не пересылай посторонним`);
  fd.append('document', new Blob([JSON.stringify(data, null, 1)], { type: 'application/json' }), `content-${day}.json`);
  await ctx.tg.upload('sendDocument', fd);
}
