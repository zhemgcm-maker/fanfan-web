/* =========================================================================
 *  今天吃啥 · 智能体 —— 后端应用（只组装 Express app，不监听端口）
 *  ─────────────────────────────────────────────
 *  这个文件负责「构建」Express 应用，怎么运行由入口文件决定：
 *    · server.js     —— 本地 / 云服务器：import app 后 app.listen()
 *    · serverless.js —— 云函数（阿里云 FC / 腾讯云 SCF）：serverless-http 包一层
 *
 *  数据库二选一（自动判断）：
 *    · 配了 DATABASE_URL  → 用 Postgres（云函数必须用这个——云函数磁盘是临时的，SQLite 存不住）
 *    · 没配               → 用本地 SQLite（仅本地开发用，node:sqlite 会按需动态加载）
 * ========================================================================= */
import 'dotenv/config';
import express from 'express';
import jwt from 'jsonwebtoken';
import bcrypt from 'bcryptjs';
import { randomUUID, timingSafeEqual } from 'node:crypto';
import pg from 'pg';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import dns from 'node:dns';

// 强制 DNS 优先解析 IPv4：阿里云函数计算环境常没有 IPv6 路由，
// Supabase 会返回 IPv6 地址导致 ENETUNREACH，这里让它优先走 IPv4。
dns.setDefaultResultOrder('ipv4first');

const { Pool } = pg;

const JWT_SECRET = process.env.JWT_SECRET || 'dev-secret-change-me';
const DEEPSEEK_BASE = (process.env.DEEPSEEK_BASE || 'https://api.deepseek.com/v1').replace(/\/+$/, '');
const DEEPSEEK_KEY = process.env.DEEPSEEK_API_KEY || '';
const AMAP_BASE = 'https://restapi.amap.com/v3';
const AMAP_KEY = process.env.AMAP_API_KEY || '';
const DATABASE_URL = process.env.DATABASE_URL || '';

/* ------------------------------ 数据库 ------------------------------ */
// 建表语句对 SQLite 和 Postgres 都成立（BIGINT 在 SQLite 里会被当作 INTEGER 亲和类型）
const SCHEMA = `
  CREATE TABLE IF NOT EXISTS users (
    id            TEXT PRIMARY KEY,
    username      TEXT UNIQUE NOT NULL,
    password_hash TEXT NOT NULL,
    created_at    BIGINT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS profiles (
    user_id TEXT PRIMARY KEY,
    data    TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS settings (
    user_id TEXT PRIMARY KEY,
    data    TEXT NOT NULL
  );
  /* 用户提交的菜单（发现美食 › 拍照上传菜单）：我们审核后跑识别脚本入库。
   * created_at 存毫秒时间戳（和 users.created_at 一个风格），这样 SQLite / Postgres 通用，
   * 而且"今天提交了几家"的时间边界在 JS 里按北京时间算好再传进来，不依赖数据库时区。 */
  CREATE TABLE IF NOT EXISTS menu_submissions (
    id          TEXT PRIMARY KEY,
    user_id     TEXT NOT NULL,
    shop_name   TEXT NOT NULL,
    where_text  TEXT,
    note        TEXT,
    images      TEXT NOT NULL DEFAULT '[]',
    status      TEXT NOT NULL DEFAULT 'pending',
    review_note TEXT,
    created_at  BIGINT NOT NULL,
    reviewed_at BIGINT,
    reviewed_by TEXT
  );
  CREATE INDEX IF NOT EXISTS menu_submissions_day_idx ON menu_submissions (user_id, created_at);
  CREATE INDEX IF NOT EXISTS menu_submissions_status_idx ON menu_submissions (status, created_at);
`;

// 只允许访问这几张表，避免表名拼进 SQL 时被注入
function assertTable(name){
  if(name !== 'profiles' && name !== 'settings' && name !== 'menu_submissions') throw new Error('非法表名');
  return name;
}

// 统一封装成一套异步方法，接口层不关心底层是 SQLite 还是 Postgres
let db;
if(DATABASE_URL){
  // 解析连接串，把 host 强制解析成 IPv4——阿里云函数计算环境常连不上 IPv6（ENETUNREACH）
  const u = new URL(DATABASE_URL);
  let connectHost = u.hostname;
  try{
    const { address } = await dns.promises.lookup(u.hostname, { family: 4 });
    connectHost = address;
    console.log('🛰  已把 ' + u.hostname + ' 解析为 IPv4：' + address);
  }catch(e){ /* 解析不到 IPv4 就退回用原 hostname */ }

  const pool = new Pool({
    host: connectHost,
    port: Number(u.port) || 5432,
    user: decodeURIComponent(u.username),
    password: decodeURIComponent(u.password),
    database: decodeURIComponent(u.pathname.replace(/^\//, '')),
    ssl: { rejectUnauthorized: false }
  });
  try{
    await pool.query(SCHEMA);
  }catch(e){
    console.error('❌ 连不上 Postgres（检查 DATABASE_URL）：' + e.message);
    throw e;
  }
  db = {
    kind: 'postgres',
    async findByUsername(u){ const r = await pool.query('SELECT * FROM users WHERE username = $1', [u]); return r.rows[0] || null; },
    async createUser(id, username, hash, at){ await pool.query('INSERT INTO users (id, username, password_hash, created_at) VALUES ($1,$2,$3,$4)', [id, username, hash, at]); },
    async getJson(userId, name){ const r = await pool.query('SELECT data FROM ' + assertTable(name) + ' WHERE user_id = $1', [userId]); return r.rows[0] ? JSON.parse(r.rows[0].data) : null; },
    async putJson(userId, name, data){ await pool.query('INSERT INTO ' + assertTable(name) + ' (user_id, data) VALUES ($1,$2) ON CONFLICT (user_id) DO UPDATE SET data = EXCLUDED.data', [userId, JSON.stringify(data)]); },
    /* 菜单提交：只动 menu_submissions 这一张表 */
    async countSubmissionsBetween(userId, from, to){
      const r = await pool.query('SELECT COUNT(*)::int AS n FROM menu_submissions WHERE user_id = $1 AND created_at >= $2 AND created_at < $3', [userId, from, to]);
      return Number(r.rows[0] ? r.rows[0].n : 0);
    },
    async insertSubmission(row){
      // ON CONFLICT 命中说明这个 id 已经存过（前端重试/用户连点），直接算成功，不重复存
      const r = await pool.query(
        'INSERT INTO menu_submissions (id, user_id, shop_name, where_text, note, images, status, created_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT (id) DO NOTHING RETURNING id',
        [row.id, row.userId, row.shop, row.whereText, row.note, row.images, 'pending', row.createdAt]);
      return r.rows.length > 0;
    },
    async listSubmissions(userId, limit){
      const r = await pool.query('SELECT id, shop_name, status, review_note, created_at FROM menu_submissions WHERE user_id = $1 ORDER BY created_at DESC LIMIT $2', [userId, limit]);
      return r.rows;
    },
    /* 给"审核"用的（管理员接口）：按状态取一批、按 id 标记审核结果 */
    async listByStatus(status, limit){
      const r = await pool.query('SELECT id, user_id, shop_name, where_text, note, images, status, review_note, created_at FROM menu_submissions WHERE status = $1 ORDER BY created_at ASC LIMIT $2', [status, limit]);
      return r.rows;
    },
    async markSubmissions(ids, status, at, note){
      const r = await pool.query('UPDATE menu_submissions SET status = $2, reviewed_at = $3, review_note = $4 WHERE id = ANY($1::text[])', [ids, status, at, note]);
      return r.rowCount || 0;
    }
  };
  console.log('🗄  数据库：Postgres（DATABASE_URL）');
}else{
  // 按需动态加载 node:sqlite，这样纯 Postgres 部署（如云函数，Node 版本可能较旧）不会因缺这个内置模块而启动失败
  const { DatabaseSync } = await import('node:sqlite');
  const sdb = new DatabaseSync(process.env.DB_PATH || 'data.db');
  sdb.exec(SCHEMA);
  db = {
    kind: 'sqlite',
    async findByUsername(u){ return sdb.prepare('SELECT * FROM users WHERE username = ?').get(u) || null; },
    async createUser(id, username, hash, at){ sdb.prepare('INSERT INTO users (id, username, password_hash, created_at) VALUES (?, ?, ?, ?)').run(id, username, hash, at); },
    async getJson(userId, name){ const r = sdb.prepare('SELECT data FROM ' + assertTable(name) + ' WHERE user_id = ?').get(userId); return r ? JSON.parse(r.data) : null; },
    async putJson(userId, name, data){ sdb.prepare('INSERT OR REPLACE INTO ' + assertTable(name) + ' (user_id, data) VALUES (?, ?)').run(userId, JSON.stringify(data)); },
    async countSubmissionsBetween(userId, from, to){
      const r = sdb.prepare('SELECT COUNT(*) AS n FROM menu_submissions WHERE user_id = ? AND created_at >= ? AND created_at < ?').get(userId, from, to);
      return Number(r ? r.n : 0);
    },
    async insertSubmission(row){
      // INSERT OR IGNORE：id 重复时 changes=0，说明早就存过了
      const r = sdb.prepare(
        'INSERT OR IGNORE INTO menu_submissions (id, user_id, shop_name, where_text, note, images, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
        .run(row.id, row.userId, row.shop, row.whereText, row.note, row.images, 'pending', row.createdAt);
      return Number(r.changes || 0) > 0;
    },
    async listSubmissions(userId, limit){
      return sdb.prepare('SELECT id, shop_name, status, review_note, created_at FROM menu_submissions WHERE user_id = ? ORDER BY created_at DESC LIMIT ?').all(userId, limit);
    },
    async listByStatus(status, limit){
      return sdb.prepare('SELECT id, user_id, shop_name, where_text, note, images, status, review_note, created_at FROM menu_submissions WHERE status = ? ORDER BY created_at ASC LIMIT ?').all(status, limit);
    },
    async markSubmissions(ids, status, at, note){
      const q = sdb.prepare('UPDATE menu_submissions SET status = ?, reviewed_at = ?, review_note = ? WHERE id = ?');
      let n = 0;
      for(const id of ids){ const r = q.run(status, at, note, id); n += Number(r.changes || 0); }
      return n;
    }
  };
  console.log('🗄  数据库：本地 SQLite（data.db）');
}

if(!DEEPSEEK_KEY) console.log('⚠️  还没配置 DEEPSEEK_API_KEY，登录后的“大模型润色”会不可用');
if(!AMAP_KEY) console.log('⚠️  还没配置 AMAP_API_KEY，联网搜店（高德）会不可用，只能退回 OpenStreetMap');

/* ------------------------------ 认证中间件 ------------------------------ */
// 校验请求头里的 Authorization: Bearer <token>，通过后把用户信息挂到 req.user
function auth(req, res, next){
  const h = req.headers.authorization || '';
  const token = h.startsWith('Bearer ') ? h.slice(7) : '';
  if(!token) return res.status(401).json({ error: '未登录' });
  try{
    req.user = jwt.verify(token, JWT_SECRET);   // { id, username }
    next();
  }catch(e){
    return res.status(401).json({ error: '登录已过期，请重新登录' });
  }
}

const app = express();
/* 上限从 2mb 提到 8mb：用户提交菜单时前端会把菜单照片压到每张 ≤300KB、最多 5 张再发，
 * base64 之后整包约 2MB —— 正好贴着原来 2mb 的边（实测 2.2MB 就 413）。
 * 其余接口的包都很小，提上限不影响它们。 */
app.use(express.json({ limit: '8mb' }));

// CORS：前端可能是本地文件(file://)或另一个域名，需要放开跨域。
// 我们用的是 Bearer token（不是 cookie），所以 Allow-Origin 用 * 就够。
app.use((req, res, next) => {
  res.set('Access-Control-Allow-Origin', '*');
  res.set('Access-Control-Allow-Methods', 'GET,POST,PUT,DELETE,OPTIONS');
  res.set('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  if(req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});

/* ------------------------------ 健康检查 ------------------------------ */
app.get('/api/health', (req, res) => {
  res.json({ ok: true, name: '今天吃啥·后端', db: db.kind, time: Date.now() });
});

/* ------------------------------ 静态前端（可选） ------------------------------ */
// 让后端同时托管 index.html + config.js，这样一个实例就能跑完整应用（前端 API_BASE 留空=同源）。
// 查找顺序：上一级目录（本地开发，index.html 在 backend 的上一级）→ 当前目录（云函数扁平上传时和代码放在一起）。
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FRONTEND_ROOTS = [path.join(__dirname, '..'), __dirname];
function findFrontend(file){
  for(const r of FRONTEND_ROOTS){
    const f = path.join(r, file);
    if(fs.existsSync(f)) return f;
  }
  return null;
}
app.get('/', (req, res) => {
  const f = findFrontend('index.html');
  if(f) res.sendFile(f);
  else res.status(404).send('没找到 index.html：本地开发时它应在 backend 的上一级；云函数部署时把 index.html 和代码放一起上传');
});
app.get('/config.js', (req, res) => {
  const f = findFrontend('config.js');
  if(f) res.sendFile(f);
  else res.status(404).send('没找到 config.js');
});

/* ------------------------------ 注册 / 登录 ------------------------------ */
app.post('/api/register', async (req, res) => {
  const username = String(req.body.username || '').trim();
  const password = String(req.body.password || '');
  if(username.length < 2 || username.length > 20) return res.status(400).json({ error: '用户名需 2-20 个字符' });
  if(password.length < 4) return res.status(400).json({ error: '密码至少 4 位' });

  if(await db.findByUsername(username)) return res.status(409).json({ error: '该用户名已被注册' });

  const id = randomUUID();                                  // 唯一 ID：服务端生成
  const hash = await bcrypt.hash(password, 10);             // 密码加盐哈希，绝不存明文
  await db.createUser(id, username, hash, Date.now());

  const token = jwt.sign({ id, username }, JWT_SECRET, { expiresIn: '7d' });
  res.json({ token, user: { id, username } });
});

app.post('/api/login', async (req, res) => {
  const username = String(req.body.username || '').trim();
  const password = String(req.body.password || '');
  const user = await db.findByUsername(username);
  if(!user || !(await bcrypt.compare(password, user.password_hash)))
    return res.status(401).json({ error: '用户名或密码错误' });

  const token = jwt.sign({ id: user.id, username: user.username }, JWT_SECRET, { expiresIn: '7d' });
  res.json({ token, user: { id: user.id, username: user.username } });
});

// 当前登录用户信息（顺便用来校验 token 是否还有效）
app.get('/api/me', auth, (req, res) => {
  res.json({ id: req.user.id, username: req.user.username });
});

/* ------------------------------ 用户数据同步 ------------------------------ */
// profile = 口味档案（忌口/偏好/历史/屏蔽记录/城市…），settings = 联网与模型设置
app.get('/api/profile', auth, async (req, res) => {
  res.json({ profile: await db.getJson(req.user.id, 'profiles') });
});
app.put('/api/profile', auth, async (req, res) => {
  await db.putJson(req.user.id, 'profiles', req.body.profile || {});
  res.json({ ok: true });
});

app.get('/api/settings', auth, async (req, res) => {
  res.json({ settings: await db.getJson(req.user.id, 'settings') });
});
app.put('/api/settings', auth, async (req, res) => {
  await db.putJson(req.user.id, 'settings', req.body.settings || {});
  res.json({ ok: true });
});

/* ------------------------------ 用户提交菜单 ------------------------------
 * 前端「发现美食 › 拍照上传菜单」把菜单照片（已压到每张 ≤300KB、最多 5 张）连店名一起发上来；
 * 我们审核后用 开发脚本/import-menu.mjs → ingest-menu.mjs → build-data.mjs 入库。
 *
 * 三条规矩：
 *   ① 必须登录 —— 能署名、能防刷，出问题也找得到人
 *   ② 一人一天最多 5 家（真正的闸门在这；前端那个只是"早点告诉用户"）
 *   ③ id 幂等 —— 前端断网会重发，同一个 id 不能存两条
 */
// 都可以用环境变量调，不用改代码（在函数计算的"环境变量"里加就行）
const SUBMIT_DAILY_MAX = Number(process.env.SUBMIT_DAILY_MAX) || 5;        // 一人一天最多提交几家
const SUBMIT_PER_MINUTE = Number(process.env.SUBMIT_PER_MINUTE) || 2;      // 每分钟最多几次（防连点/防脚本）
const SUBMIT_MAX_IMAGES = Number(process.env.SUBMIT_MAX_IMAGES) || 5;      // 一次最多几张图
const SUBMIT_MAX_IMAGE_CHARS = Number(process.env.SUBMIT_MAX_IMAGE_CHARS) || 1500000;   // 单张 base64 字符数上限（约 1.1MB 原图）

/* "今天是哪一天"按北京时间算——服务器（函数计算）是 UTC，直接用本地时间会错一天。
 * 中国没有夏令时，所以固定 +8 小时是安全的。
 * 返回 [今天 00:00 的时间戳, 明天 00:00 的时间戳)，拿去跟 created_at 比。 */
function cnDayRange(now){
  const CN = 8 * 3600 * 1000;
  const t = (now === undefined ? Date.now() : now) + CN;
  const start = Math.floor(t / 86400000) * 86400000;
  return [start - CN, start - CN + 86400000];
}

// 每分钟限速：内存里按 user_id 记时间戳。只作用于当前实例，当"防连点"够用了；
// 真正管数的是下面那条"一天 5 家"（走数据库，跨实例精确）。
const submitHits = new Map();
function submitTooFast(userId){
  const now = Date.now();
  const arr = (submitHits.get(userId) || []).filter(t => now - t < 60000);
  arr.push(now);
  submitHits.set(userId, arr);
  if(submitHits.size > 5000) submitHits.clear();      // 防内存无限涨
  return arr.length > SUBMIT_PER_MINUTE;
}

// 自检：部署完先打这个（不用登录），确认表建好了、参数对不对
app.get('/api/submit/health', (req, res) => {
  res.json({
    ok: true, db: db.kind, dailyMax: SUBMIT_DAILY_MAX,
    perMinute: SUBMIT_PER_MINUTE, maxImages: SUBMIT_MAX_IMAGES, time: Date.now()
  });
});

app.post('/api/submit', auth, async (req, res) => {
  try{
    const b = req.body || {};
    const shop = String(b.shop || '').trim();
    const images = Array.isArray(b.images) ? b.images : [];

    if(!shop) return res.status(400).json({ error: '店名不能为空' });
    if(shop.length > 60) return res.status(400).json({ error: '店名太长' });
    if(images.length > SUBMIT_MAX_IMAGES) return res.status(400).json({ error: '一次最多 ' + SUBMIT_MAX_IMAGES + ' 张图' });
    for(const m of images){
      if(!m || !m.data) return res.status(400).json({ error: '有图片没传全' });
      if(String(m.data).length > SUBMIT_MAX_IMAGE_CHARS) return res.status(413).json({ error: '有图片太大，请重新拍一张' });
    }
    // 限速放在校验之后：手滑打错店名不该被限速
    if(submitTooFast(req.user.id)) return res.status(429).json({ error: '提交太快了，缓一缓再来' });

    const [from, to] = cnDayRange();
    const today0 = await db.countSubmissionsBetween(req.user.id, from, to);
    if(today0 >= SUBMIT_DAILY_MAX){
      return res.status(429).json({
        error: '今天已经提交 ' + SUBMIT_DAILY_MAX + ' 家了，明天再来吧',
        today: today0, left: 0
      });
    }

    const id = String(b.id || '').slice(0, 40) || randomUUID();
    const inserted = await db.insertSubmission({
      id, userId: req.user.id, shop,
      whereText: String(b.where || '').slice(0, 120),
      note: String(b.note || '').slice(0, 300),
      images: JSON.stringify(images),
      createdAt: Number(b.at) || Date.now()
    });
    const today = today0 + (inserted ? 1 : 0);
    res.json({ ok: true, id, today, left: Math.max(0, SUBMIT_DAILY_MAX - today) });
  }catch(e){
    console.error('❌ /api/submit 失败：' + e.message);
    res.status(500).json({ error: '服务器出错了，稍后再试' });
  }
});

// 查自己提过什么（前端暂时没用到，留着以后做"审核结果通知"）
app.get('/api/submit/mine', auth, async (req, res) => {
  try{
    const items = await db.listSubmissions(req.user.id, 50);
    const [from, to] = cnDayRange();
    const today = await db.countSubmissionsBetween(req.user.id, from, to);
    res.json({ items, today, left: Math.max(0, SUBMIT_DAILY_MAX - today) });
  }catch(e){
    console.error('❌ /api/submit/mine 失败：' + e.message);
    res.status(500).json({ error: '服务器出错了，稍后再试' });
  }
});

/* --------------------- 审核用：把待审核的提交导出来（管理员） ---------------------
 * 设一个环境变量 SUBMIT_ADMIN_KEY（随便一串长随机字符），然后：
 *
 *   看有多少条（不含图片，很快）：
 *     https://<你的后端地址>/api/submit/pending?key=那串密钥&list=1
 *
 *   下载待审核的提交（含图片，浏览器会直接存成文件）：
 *     https://<你的后端地址>/api/submit/pending?key=那串密钥
 *   → 存下来的文件直接喂给：node 开发脚本/解析提交包.mjs 那个文件
 *
 *   审完标记（收录 / 不收录）：
 *     POST /api/submit/review  {"key":"那串密钥","ids":["id1","id2"],"status":"accepted","note":"已入库"}
 *
 * 安全上做了三件事：
 *   ① 没设 SUBMIT_ADMIN_KEY 就整个关掉（不会留个默认密码）
 *   ② 密钥错的时候返回 404，而不是 401——别让人知道这里有个接口
 *   ③ 密钥用固定时间比较，避免通过响应时间猜
 */
const ADMIN_KEY = process.env.SUBMIT_ADMIN_KEY || '';
const EXPORT_MAX_BYTES = 6 * 1024 * 1024;      // 一次导出最多 6MB（函数计算响应的安全线）

function adminKeyOk(given){
  if(!ADMIN_KEY) return false;
  const a = Buffer.from(String(given || ''));
  const b = Buffer.from(ADMIN_KEY);
  if(a.length !== b.length) return false;
  try{ return timingSafeEqual(a, b); }catch(e){ return false; }
}
function adminGuard(req, res){
  if(!ADMIN_KEY){
    res.status(503).json({ error: '还没配 SUBMIT_ADMIN_KEY：去函数计算「函数配置 → 环境变量」加一个随机字符串' });
    return false;
  }
  if(!adminKeyOk(req.query.key || (req.body && req.body.key))){
    res.status(404).json({ error: 'Not Found' });     // 装作没这个接口
    return false;
  }
  return true;
}

app.get('/api/submit/pending', async (req, res) => {
  if(!adminGuard(req, res)) return;
  try{
    const limit = Math.min(50, Math.max(1, Number(req.query.limit) || 10));
    const rows = await db.listByStatus('pending', limit);

    // list=1：只列个清单（不带图片），在浏览器里一眼看完
    if(String(req.query.list || '') === '1'){
      return res.json({
        count: rows.length,
        items: rows.map(r => ({
          id: r.id, shop: r.shop_name, where: r.where_text, note: r.note,
          images: (() => { try{ return JSON.parse(r.images || '[]').length; }catch(e){ return 0; } })(),
          at: r.created_at
        }))
      });
    }

    /* 完整导出：**和前端「导出」按钮生成的文件同一种格式**，
     * 所以能直接喂给 开发脚本/解析提交包.mjs */
    const out = [];
    let bytes = 0, truncated = false;
    for(const r of rows){
      let imgs = [];
      try{ imgs = JSON.parse(r.images || '[]'); }catch(e){ imgs = []; }
      const one = { id: r.id, at: r.created_at, shop: r.shop_name,
                    where: r.where_text || '', note: r.note || '', images: imgs };
      const size = JSON.stringify(one).length;
      if(bytes + size > EXPORT_MAX_BYTES){ truncated = true; break; }   // 太大了就这批先导这些
      out.push(one);
      bytes += size;
    }
    const payload = { v: 1, exportedAt: new Date().toISOString(),
                      count: out.length, truncated, submissions: out };
    /* 文件名要用两种写法：filename 必须是 ASCII（HTTP 头不允许中文，否则直接 500），
     * 中文名放在 filename* 里（RFC 5987），现代浏览器认它。 */
    const day = new Date().toISOString().slice(0, 10);
    res.set('Content-Type', 'application/json; charset=utf-8');
    res.set('Content-Disposition',
      'attachment; filename="fanfan-pending-' + day + '.json"; filename*=UTF-8\'\'' +
      encodeURIComponent('饭饭-待审核-' + day + '.json'));
    res.send(JSON.stringify(payload));
  }catch(e){
    console.error('❌ /api/submit/pending 失败：' + e.message);
    res.status(500).json({ error: '服务器出错了' });
  }
});

app.post('/api/submit/review', async (req, res) => {
  if(!adminGuard(req, res)) return;
  try{
    const b = req.body || {};
    const status = (b.status === 'accepted' || b.status === 'rejected') ? b.status : '';
    if(!status) return res.status(400).json({ error: "status 只能是 accepted 或 rejected" });
    const ids = (Array.isArray(b.ids) ? b.ids : []).map(String).filter(Boolean).slice(0, 200);
    if(!ids.length) return res.status(400).json({ error: 'ids 不能为空' });
    const n = await db.markSubmissions(ids, status, Date.now(), String(b.note || '').slice(0, 200));
    res.json({ ok: true, updated: n, status });
  }catch(e){
    console.error('❌ /api/submit/review 失败：' + e.message);
    res.status(500).json({ error: '服务器出错了' });
  }
});

/* ------------------------------ 大模型代理 ------------------------------ */
// 前端把 messages 发过来，由后端用服务器 .env 里的 DeepSeek Key 转发。
// 这样 DeepSeek Key 就只存在于服务器，不会暴露在前端源码里。
app.post('/api/llm', auth, async (req, res) => {
  if(!DEEPSEEK_KEY) return res.status(500).json({ error: '服务器还没配置 DEEPSEEK_API_KEY（见 backend/.env）' });

  const { model, messages, temperature, max_tokens, tools, tool_choice } = req.body;
  const t0 = Date.now();
  let upstream;
  try{
    upstream = await fetch(DEEPSEEK_BASE + '/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + DEEPSEEK_KEY },
      body: JSON.stringify({
        model: model || 'deepseek-chat',
        temperature: (temperature === undefined ? 0.7 : temperature),
        max_tokens: max_tokens || 4096,
        messages,
        ...(Array.isArray(tools) && tools.length ? { tools, tool_choice: tool_choice || 'auto' } : {})
      })
    });
  }catch(e){
    return res.status(502).json({ error: '连不上 DeepSeek：' + e.message });
  }

  const raw = await upstream.text();
  if(!upstream.ok){
    const hint = upstream.status === 401 ? '（服务器 Key 无效）'
      : upstream.status === 402 ? '（余额不足）'
      : upstream.status === 429 ? '（请求太频繁）' : '';
    return res.status(502).json({ error: '大模型返回 HTTP ' + upstream.status + hint });
  }

  let j;
  try{ j = JSON.parse(raw); }catch(e){ return res.status(502).json({ error: '大模型返回了无法解析的内容' }); }

  const msg = (j.choices && j.choices[0] && j.choices[0].message) || {};
  res.json({
    text: String(msg.content || '').trim(),
    reasoning: String(msg.reasoning_content || '').trim(),
    tool_calls: msg.tool_calls || [],
    model: j.model || model,
    ms: Date.now() - t0,
    usage: j.usage ? { prompt: j.usage.prompt_tokens, completion: j.usage.completion_tokens } : null
  });
});

/* ------------------------------ 高德地图代理 ------------------------------ */
// 前端把 path（如 /place/around、/geocode）和 params 发过来，由后端补上服务器的 Key 转发。
// 注意：这个接口故意不要求登录——游客试用也要能搜店。
// 代价是任何知道地址的人都能用它刷你的高德免费额度；介意的话给下面加一行 auth 即可（但那样游客就搜不到店了）。
app.post('/api/amap', async (req, res) => {
  if(!AMAP_KEY) return res.status(500).json({ error: '服务器还没配置 AMAP_API_KEY（见 backend/.env）' });
  const { path, params } = req.body;
  if(!path || !/^\/[A-Za-z0-9/_-]+$/.test(path)) return res.status(400).json({ error: 'path 参数不合法' });

  const qs = new URLSearchParams({ key: AMAP_KEY, ...(params || {}) }).toString();
  let upstream;
  try{
    upstream = await fetch(AMAP_BASE + path + '?' + qs);
  }catch(e){
    return res.status(502).json({ error: '连不上高德：' + e.message });
  }
  const raw = await upstream.text();
  if(!upstream.ok) return res.status(502).json({ error: '高德返回 HTTP ' + upstream.status });

  let j;
  try{ j = JSON.parse(raw); }catch(e){ return res.status(502).json({ error: '高德返回了无法解析的内容' }); }
  // 把高德的原始 JSON 原样返回（含 status / infocode / pois / geocodes），前端照旧做状态判断和缓存
  res.json(j);
});

export default app;
