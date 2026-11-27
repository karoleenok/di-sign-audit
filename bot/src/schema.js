// Схема базы. Обычный SQLite: работает и в Cloudflare D1, и на любом российском сервере.
// Новые изменения добавляем В КОНЕЦ списка MIGRATIONS (старые не трогаем).
export const MIGRATIONS = [
  // 1: основа
  [
    `CREATE TABLE IF NOT EXISTS users (
      tg_id INTEGER PRIMARY KEY,
      first_name TEXT, username TEXT,
      level TEXT,            -- start | pro | NULL
      level_raw TEXT,        -- start | free | pro (как в тесте)
      zone TEXT,             -- B P V S C I T top | NULL
      source TEXT,           -- метка из ссылки
      status TEXT NOT NULL DEFAULT 'new',   -- new | active | stopped | blocked
      consent_pd_at INTEGER, consent_ads_at INTEGER,
      joined_at INTEGER,     -- когда пошла лента (после согласия на рассылку)
      paid_at INTEGER,
      created_at INTEGER NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS consents (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      tg_id INTEGER NOT NULL, kind TEXT NOT NULL, granted INTEGER NOT NULL,
      version TEXT, at INTEGER NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS admins (
      tg_id INTEGER PRIMARY KEY, name TEXT, added_at INTEGER NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS posts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT,
      kind TEXT NOT NULL,                  -- drip | date | gift
      audience TEXT NOT NULL DEFAULT 'all',-- all | start | pro
      zone TEXT,                           -- NULL = для всех зон; для gift обязательно
      day INTEGER,                         -- drip: через сколько дней от входа (0 = сразу)
      send_time TEXT NOT NULL DEFAULT '11:00',  -- drip: время по Москве
      run_at INTEGER,                      -- date: когда отправить (unix)
      catchup INTEGER NOT NULL DEFAULT 0,  -- догонять тех, для кого время уже прошло
      status TEXT NOT NULL DEFAULT 'draft',-- draft | active | paused | archived
      text TEXT, entities TEXT, media TEXT, buttons TEXT,
      created_by INTEGER, created_at INTEGER NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS deliveries (
      post_id INTEGER NOT NULL, tg_id INTEGER NOT NULL,
      sent_at INTEGER NOT NULL, ok INTEGER NOT NULL DEFAULT 1,
      PRIMARY KEY (post_id, tg_id)
    )`,
    `CREATE TABLE IF NOT EXISTS clicks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      post_id INTEGER, tg_id INTEGER, btn TEXT, at INTEGER NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS states (
      tg_id INTEGER PRIMARY KEY, state TEXT, data TEXT, updated_at INTEGER
    )`,
    `CREATE TABLE IF NOT EXISTS draft_parts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      admin_id INTEGER NOT NULL, message_id INTEGER NOT NULL,
      group_id TEXT, text TEXT, entities TEXT, media_type TEXT, file_id TEXT
    )`,
    `CREATE TABLE IF NOT EXISTS draft_groups (
      admin_id INTEGER NOT NULL, group_id TEXT NOT NULL,
      PRIMARY KEY (admin_id, group_id)
    )`,
    `CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY, value TEXT
    )`,
    `CREATE INDEX IF NOT EXISTS idx_users_status ON users(status)`,
    `CREATE INDEX IF NOT EXISTS idx_posts_kind ON posts(kind, status)`,
  ],
  // v2: порядок постов внутри одного дня и времени (меняется в панели перетаскиванием)
  [
    `ALTER TABLE posts ADD COLUMN pos INTEGER NOT NULL DEFAULT 0`,
  ],
  // v3: служебные сообщения бота (согласия, вопросы), которые убираются, когда уже не нужны
  [
    `ALTER TABLE users ADD COLUMN tech TEXT`,
  ],
  // v4: когда отправлять пост ленты — в день и время / по таймеру после входа / после другого поста;
  //     тестовые прогоны ленты для админа (1 день = 1 минута)
  [
    `ALTER TABLE posts ADD COLUMN mode TEXT NOT NULL DEFAULT 'day'`,
    `ALTER TABLE posts ADD COLUMN delay_min INTEGER`,
    `ALTER TABLE posts ADD COLUMN after_id INTEGER`,
    `CREATE TABLE IF NOT EXISTS test_runs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      admin_id INTEGER NOT NULL, level TEXT, started_at INTEGER NOT NULL, scale INTEGER NOT NULL DEFAULT 1440,
      status TEXT NOT NULL DEFAULT 'active'
    )`,
    `CREATE TABLE IF NOT EXISTS test_sent (
      run_id INTEGER NOT NULL, post_id INTEGER NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (run_id, post_id)
    )`,
  ],
  // v5: конструктор сценариев — посты-ответы (kind = 'node', уходят по кнопке «открыть пост»),
  //     «кнопки-выбор»: после нажатия под постом остаётся только выбранная
  [
    `ALTER TABLE posts ADD COLUMN once INTEGER NOT NULL DEFAULT 0`,
  ],
  // v6: вход в бота — выбор из аудита (мини-курс или материалы), имя и контакт, отзыв о кабинете;
  //     посты по треку (всем / мини-курс / материалы); kind = 'fb' — бонус за отзыв
  [
    `ALTER TABLE users ADD COLUMN track TEXT`,
    `ALTER TABLE users ADD COLUMN contact_name TEXT`,
    `ALTER TABLE users ADD COLUMN phone TEXT`,
    `ALTER TABLE users ADD COLUMN email TEXT`,
    `ALTER TABLE users ADD COLUMN contact_at INTEGER`,
    `ALTER TABLE users ADD COLUMN fb_like TEXT`,
    `ALTER TABLE users ADD COLUMN fb_improve TEXT`,
    `ALTER TABLE users ADD COLUMN fb_at INTEGER`,
    `ALTER TABLE users ADD COLUMN fb_skip INTEGER`,
    `ALTER TABLE users ADD COLUMN test_offered INTEGER`,
    `ALTER TABLE users ADD COLUMN sched_at INTEGER`,
    `ALTER TABLE posts ADD COLUMN track TEXT NOT NULL DEFAULT 'all'`,
  ],
  [
    `CREATE TABLE IF NOT EXISTS leads (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      tg_id INTEGER NOT NULL, source TEXT, created_at INTEGER NOT NULL
    )`,
  ],
  // v8: заявка считается принятой, когда человек оставил имя и способ связи (done = 1)
  [
    `ALTER TABLE leads ADD COLUMN done INTEGER NOT NULL DEFAULT 1`,
  ],
  // v: развилка по треку (мини-курс / материалы)
  [`ALTER TABLE posts ADD COLUMN fork TEXT`],
  // история текста постов: прежние версии, чтобы можно было вернуть
  [
    `CREATE TABLE IF NOT EXISTS post_versions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      post_id INTEGER NOT NULL, text TEXT, entities TEXT, media TEXT,
      by_id INTEGER, by_name TEXT, at INTEGER NOT NULL
    )`,
    `CREATE INDEX IF NOT EXISTS post_versions_post ON post_versions (post_id, id)`,
  ],
  // откат на шаг назад; посты из бота (/new) — во «входящих», пока их не поставили в путь
  [
    `CREATE TABLE IF NOT EXISTS undo_log (id INTEGER PRIMARY KEY AUTOINCREMENT, snap TEXT NOT NULL, label TEXT, by_id INTEGER, by_name TEXT, at INTEGER NOT NULL)`,
    `ALTER TABLE posts ADD COLUMN inbox INTEGER NOT NULL DEFAULT 0`,
  ],
  // кому шаг входа: all — всем, new — только тем, кто пришёл без аудита
  [`ALTER TABLE posts ADD COLUMN who TEXT`],
  // v7: вкладка «Задачи» в панели — общие отметки «сделано» (список задач лежит в panel.html, тут только отметки)
  [
    `CREATE TABLE IF NOT EXISTS team_tasks (
      task_id TEXT NOT NULL, owner TEXT NOT NULL,
      done_at INTEGER NOT NULL, done_by INTEGER,
      PRIMARY KEY (task_id, owner)
    )`,
  ],
  // v8: «через N после … в конкретное время суток» для постов по таймеру и «после поста»
  [`ALTER TABLE posts ADD COLUMN at_time TEXT`],
  // v9: у постов «в день ленты» пауза после входа (delay_min) теперь значит что-то только у дня 0; старые хвосты от прошлых режимов обнуляем
  [`UPDATE posts SET delay_min = 0 WHERE kind = 'drip' AND (mode IS NULL OR mode = 'day')`],
  // v10: когда человек выбрал трек (прошёл аудит или нажал в боте): уроки мини-курса и материалов считаются от этого момента, а не от первого входа из соцсетей
  [`ALTER TABLE users ADD COLUMN track_at INTEGER`],
  // v11: журнал действий человека (повторный аудит, смена трека), чтобы путь ученика было видно целиком
  [
    `CREATE TABLE IF NOT EXISTS user_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      tg_id INTEGER NOT NULL, kind TEXT NOT NULL, data TEXT, at INTEGER NOT NULL
    )`,
    `CREATE INDEX IF NOT EXISTS idx_user_events_tg ON user_events(tg_id, at)`,
  ],
  // v12: видеоурок из YouTube (кнопка поста «video»): где человек остановился
  [
    `CREATE TABLE IF NOT EXISTS watch_progress (
      tg_id INTEGER NOT NULL, post_id INTEGER NOT NULL, btn TEXT NOT NULL,
      sec INTEGER NOT NULL DEFAULT 0, max_sec INTEGER NOT NULL DEFAULT 0, dur INTEGER NOT NULL DEFAULT 0,
      at INTEGER NOT NULL, PRIMARY KEY (tg_id, post_id, btn)
    )`,
  ],
  // оплата обучения через ЮKassa (тарифы, оплата целиком или в 2 части)
  [
    `CREATE TABLE IF NOT EXISTS payments (
      id TEXT PRIMARY KEY, tg_id INTEGER NOT NULL, tariff TEXT NOT NULL,
      part TEXT NOT NULL,                 -- full | 1 | 2
      amount INTEGER NOT NULL, url TEXT,
      status TEXT NOT NULL DEFAULT 'pending', -- pending | succeeded | canceled
      created_at INTEGER NOT NULL, paid_at INTEGER
    )`,
    `CREATE INDEX IF NOT EXISTS idx_pay_status ON payments(status, created_at)`,
    `ALTER TABLE users ADD COLUMN tariff TEXT`,
    `ALTER TABLE users ADD COLUMN pay_total INTEGER`,
    `ALTER TABLE users ADD COLUMN pay_plan TEXT`,
    `ALTER TABLE users ADD COLUMN paid1_at INTEGER`,
    `ALTER TABLE users ADD COLUMN paid_full_at INTEGER`,
    `ALTER TABLE users ADD COLUMN pay_flags TEXT`,
  ],
  // очередь записей об оплатах во внешнюю таблицу (если таблица не ответила, запись не теряется)
  [
    `CREATE TABLE IF NOT EXISTS pay_outbox (
      id INTEGER PRIMARY KEY AUTOINCREMENT, payload TEXT NOT NULL,
      tries INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, sent_at INTEGER
    )`,
  ],
  // стоп-кран автоматических отправок: включается один раз на работающей базе (есть ученики), на пустой — нет. Снять: /autostart
  [`INSERT OR IGNORE INTO settings (key, value) SELECT 'auto_hold', '1' WHERE EXISTS (SELECT 1 FROM users)`],
  // разовая уборка 28.11 по просьбе админа: дубли и устаревшие посты в архив, шаг отзыва выключен (бонус убрали).
  // Совпадать должны и номер, и время создания: на другой базе ничего не изменится. Вернуть: панель → архив.
  [
    `UPDATE posts SET status = 'archived' WHERE (id = 9 AND created_at = 1793478943) OR (id = 12 AND created_at = 1793488904) OR (id = 37 AND created_at = 1795009716) OR (id = 39 AND created_at = 1795009810) OR (id = 41 AND created_at = 1795009990) OR (id = 42 AND created_at = 1795010047) OR (id = 46 AND created_at = 1795018186) OR (id = 47 AND created_at = 1795018362) OR (id = 48 AND created_at = 1795022004)`,
    `UPDATE settings SET value = json_insert(value, '$[#]', 'fbOffer') WHERE key = 'flow:off' AND value NOT LIKE '%"fbOffer"%' AND EXISTS (SELECT 1 FROM posts WHERE id = 9 AND created_at = 1793478943)`,
  ],
];

// Обновить базу при первом запуске после выкладки новой версии (один раз на процесс)
let checked = false;
export async function ensureSchema(db) {
  if (checked) return;
  await migrate(db);
  checked = true;
}

export async function migrate(db) {
  await db.run(`CREATE TABLE IF NOT EXISTS schema_version (v INTEGER NOT NULL)`);
  const row = await db.first(`SELECT MAX(v) AS v FROM schema_version`);
  let cur = row && row.v ? row.v : 0;
  for (let i = cur; i < MIGRATIONS.length; i++) {
    for (const sql of MIGRATIONS[i]) await db.run(sql);
    await db.run(`INSERT INTO schema_version (v) VALUES (?)`, [i + 1]);
    cur = i + 1;
  }
  return cur;
}
