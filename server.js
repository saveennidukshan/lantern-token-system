import 'dotenv/config';
import express from 'express';
import helmet from 'helmet';
import QRCode from 'qrcode';
import Database from 'better-sqlite3';
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import fs from 'node:fs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const app = express();
const PORT = Number(process.env.PORT) || 3000;
const IS_AZURE_APP_SERVICE = Boolean(process.env.WEBSITE_SITE_NAME || process.env.WEBSITE_INSTANCE_ID);
const HOST = process.env.HOST || (IS_AZURE_APP_SERVICE ? '0.0.0.0' : '127.0.0.1');
const DEFAULT_DATA_DIR = IS_AZURE_APP_SERVICE ? '/home/data' : path.join(__dirname, 'data');
const DATA_DIR = path.resolve(process.env.DATA_DIR || DEFAULT_DATA_DIR);
const DB_PATH = path.join(DATA_DIR, 'lantern.sqlite');
const AZURE_STORAGE_PERSISTENCE_ENABLED = String(process.env.WEBSITES_ENABLE_APP_SERVICE_STORAGE || '').toLowerCase() === 'true';
const WHATSAPP_DEFAULT_COUNTRY_CODE = String(process.env.WHATSAPP_DEFAULT_COUNTRY_CODE || '94').replace(/\D/g, '');
// Set this to a public URL the customer's phone can reach. Voucher issuance is
// disabled until this is configured so a localhost link is never sent by mistake.
const PUBLIC_BASE_URL = String(process.env.PUBLIC_BASE_URL || '').trim().replace(/\/+$/, '');
const ADMIN_USERNAME = String(process.env.ADMIN_USERNAME || '').trim();
const ADMIN_PASSWORD = String(process.env.ADMIN_PASSWORD || '');
const ADMIN_SESSION_SECONDS = 8 * 60 * 60;
const ADMIN_SESSION_COOKIE = 'lantern_admin_session';

if (!ADMIN_USERNAME || ADMIN_USERNAME.length < 3 || !ADMIN_PASSWORD || ADMIN_PASSWORD.length < 12 || ADMIN_PASSWORD.startsWith('CHANGE_ME_')) {
  console.error('Admin login is not configured. Set ADMIN_USERNAME and a private ADMIN_PASSWORD of at least 12 characters in your .env file (replace the example placeholder).');
  process.exit(1);
}

// Azure Linux custom containers do not persist the container's writable layer.
// Refuse to start when the App Service persistent /home share is not enabled.
if (IS_AZURE_APP_SERVICE && !AZURE_STORAGE_PERSISTENCE_ENABLED) {
  console.error('Persistent storage is not enabled. Set WEBSITES_ENABLE_APP_SERVICE_STORAGE=true and DATA_DIR=/home/data in App Service settings before starting Lantern Desk.');
  process.exit(1);
}
if (IS_AZURE_APP_SERVICE && DATA_DIR !== '/home' && !DATA_DIR.startsWith('/home/')) {
  console.error(`Unsafe Azure data path: ${DATA_DIR}. Set DATA_DIR=/home/data so orders are written to App Service persistent storage.`);
  process.exit(1);
}

fs.mkdirSync(DATA_DIR, { recursive: true });
try {
  const storageProbe = path.join(DATA_DIR, `.lantern-write-test-${process.pid}`);
  fs.writeFileSync(storageProbe, 'ok', { flag: 'wx' });
  fs.unlinkSync(storageProbe);
} catch (error) {
  console.error(`The configured data directory is not writable: ${DATA_DIR}`, error);
  process.exit(1);
}

// SQLite remains the permanent source of truth. Azure App Service's /home
// storage is shared persistent storage, so use rollback-journal mode there
// (WAL relies on shared-memory coordination). Run only ONE App Service instance.
const db = new Database(DB_PATH);
db.pragma(`journal_mode = ${IS_AZURE_APP_SERVICE ? 'DELETE' : 'WAL'}`);
db.pragma('synchronous = FULL');
db.pragma('foreign_keys = ON');
db.pragma('busy_timeout = 10000');

db.exec(`
  CREATE TABLE IF NOT EXISTS orders (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    submission_id TEXT NOT NULL UNIQUE,
    owner_name TEXT NOT NULL,
    owner_email TEXT NOT NULL DEFAULT '',
    owner_mobile TEXT NOT NULL,
    owner_mobile_normalized TEXT,
    voucher_token TEXT NOT NULL UNIQUE,
    payment_status TEXT NOT NULL DEFAULT 'PAID' CHECK (payment_status = 'PAID'),
    delivery_status TEXT NOT NULL DEFAULT 'PENDING' CHECK (delivery_status IN ('PENDING', 'DELIVERED')),
    created_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
    delivered_at TEXT
  );

  CREATE INDEX IF NOT EXISTS idx_orders_created_at ON orders(created_at DESC);
  CREATE INDEX IF NOT EXISTS idx_orders_delivery_status ON orders(delivery_status);

  CREATE TABLE IF NOT EXISTS admin_sessions (
    token_hash TEXT PRIMARY KEY,
    username TEXT NOT NULL,
    expires_at INTEGER NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
  );
`);

// Add WhatsApp columns safely for databases created by earlier app versions.
const orderColumns = new Set(db.pragma('table_info(orders)').map((column) => column.name));
if (!orderColumns.has('owner_mobile_normalized')) {
  db.exec('ALTER TABLE orders ADD COLUMN owner_mobile_normalized TEXT');
}
const whatsappMigrations = [
  ['whatsapp_phone', 'TEXT'],
  ['whatsapp_consent', 'INTEGER NOT NULL DEFAULT 0'],
  ['whatsapp_consent_at', 'TEXT'],
  ['whatsapp_status', "TEXT NOT NULL DEFAULT 'NOT_REQUESTED'"],
  ['whatsapp_message_id', 'TEXT'],
  ['whatsapp_error', 'TEXT'],
  ['whatsapp_attempted_at', 'TEXT'],
  ['whatsapp_sent_at', 'TEXT']
];
for (const [column, definition] of whatsappMigrations) {
  if (!orderColumns.has(column)) {
    db.exec(`ALTER TABLE orders ADD COLUMN ${column} ${definition}`);
  }
}

// WhatsApp is handled with a user-confirmed wa.me link, not a server API.
// Keep legacy consent columns for database compatibility, but new vouchers
// always prepare a Click to Chat link and do not claim API consent.
db.prepare("UPDATE orders SET whatsapp_status = 'LINK_READY' WHERE whatsapp_phone IS NOT NULL AND whatsapp_phone <> ''").run();

app.set('trust proxy', 1);
app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, 'views'));
app.disable('x-powered-by');
app.use(helmet({
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      scriptSrc: ["'self'"],
      styleSrc: ["'self'", "'unsafe-inline'"],
      imgSrc: ["'self'", 'data:', 'blob:'],
      mediaSrc: ["'self'", 'blob:'],
      workerSrc: ["'self'", 'blob:'],
      connectSrc: ["'self'"],
      objectSrc: ["'none'"],
      upgradeInsecureRequests: null
    }
  }
}));
app.use(express.urlencoded({ extended: false, limit: '20kb' }));
app.use(express.static(path.join(__dirname, 'public')));

// Platform health check. It confirms that the process can read the live DB.
// It does not expose order data, credentials, or filesystem paths.
app.get('/healthz', (req, res) => {
  try {
    db.prepare('SELECT 1').get();
    return res.status(200).json({ status: 'ok' });
  } catch {
    return res.status(503).json({ status: 'unavailable' });
  }
});

// Serve the scanner library locally so the scanner also works without a CDN.
app.get('/vendor/html5-qrcode.min.js', (req, res, next) => {
  res.sendFile(path.join(__dirname, 'node_modules', 'html5-qrcode', 'html5-qrcode.min.js'), (err) => {
    if (err) next(err);
  });
});

app.use((req, res, next) => {
  res.locals.currentPath = req.path;
  res.locals.formatDate = (value) => value ? new Date(`${value.replace(' ', 'T')}Z`).toLocaleString() : '—';
  const session = getAdminSessionFromRequest(req);
  req.adminUser = session?.username || null;
  res.locals.adminUser = req.adminUser;
  next();
});

const getStats = () => db.prepare(`
  SELECT
    COUNT(*) AS total,
    SUM(CASE WHEN delivery_status = 'PENDING' THEN 1 ELSE 0 END) AS pending,
    SUM(CASE WHEN delivery_status = 'DELIVERED' THEN 1 ELSE 0 END) AS delivered
  FROM orders
`).get();

const findOrderById = db.prepare('SELECT * FROM orders WHERE id = ?');
const findOrderByToken = db.prepare('SELECT * FROM orders WHERE voucher_token = ?');

function makeVoucherToken() {
  return randomBytes(32).toString('hex');
}

function normalizeWhatsAppNumber(value) {
  if (typeof value !== 'string' || !WHATSAPP_DEFAULT_COUNTRY_CODE) return null;
  const raw = value.trim();
  const explicitInternational = raw.startsWith('+') || raw.startsWith('00');
  let digits = raw.replace(/\D/g, '');
  if (raw.startsWith('00')) digits = digits.slice(2);

  if (explicitInternational || digits.startsWith(WHATSAPP_DEFAULT_COUNTRY_CODE)) {
    // Ignore an accidentally retained national trunk zero after the country code,
    // e.g. +94 077... and +94 77... should resolve to the same number.
    const nationalPart = digits.slice(WHATSAPP_DEFAULT_COUNTRY_CODE.length);
    if (digits.startsWith(WHATSAPP_DEFAULT_COUNTRY_CODE) && nationalPart.startsWith('0')) {
      digits = `${WHATSAPP_DEFAULT_COUNTRY_CODE}${nationalPart.slice(1)}`;
    }
  } else if (digits.startsWith('0')) {
    digits = `${WHATSAPP_DEFAULT_COUNTRY_CODE}${digits.slice(1)}`;
  } else {
    digits = `${WHATSAPP_DEFAULT_COUNTRY_CODE}${digits}`;
  }

  return /^\d{8,15}$/.test(digits) ? digits : null;
}

// Backfill canonical phone numbers and preserve legacy duplicate records.
// For a duplicate legacy number, only its oldest record keeps the indexed
// canonical value; new registrations are still blocked by that value.
const legacyOrders = db.prepare('SELECT id, owner_mobile, owner_mobile_normalized FROM orders ORDER BY id ASC').all();
const seenLegacyPhones = new Set();
const updateLegacyPhone = db.prepare('UPDATE orders SET owner_mobile_normalized = ? WHERE id = ?');
for (const row of legacyOrders) {
  const normalized = row.owner_mobile_normalized || normalizeWhatsAppNumber(row.owner_mobile);
  if (!normalized) continue;
  if (!seenLegacyPhones.has(normalized)) {
    seenLegacyPhones.add(normalized);
    if (row.owner_mobile_normalized !== normalized) updateLegacyPhone.run(normalized, row.id);
  } else if (row.owner_mobile_normalized) {
    updateLegacyPhone.run(null, row.id);
  }
}
db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_orders_owner_mobile_normalized_unique
  ON orders(owner_mobile_normalized) WHERE owner_mobile_normalized IS NOT NULL`);

function getCookie(req, cookieName) {
  const cookies = String(req.headers.cookie || '').split(';');
  for (const part of cookies) {
    const separator = part.indexOf('=');
    if (separator < 0) continue;
    const name = part.slice(0, separator).trim();
    if (name === cookieName) {
      try { return decodeURIComponent(part.slice(separator + 1).trim()); } catch { return null; }
    }
  }
  return null;
}

function getAdminSessionFromRequest(req) {
  const token = getCookie(req, ADMIN_SESSION_COOKIE);
  if (!token || !/^[a-f0-9]{96}$/i.test(token)) return null;
  const tokenHash = createHash('sha256').update(token).digest('hex');
  const session = db.prepare('SELECT username, expires_at FROM admin_sessions WHERE token_hash = ?').get(tokenHash);
  if (!session || session.expires_at <= Math.floor(Date.now() / 1000) || session.username !== ADMIN_USERNAME) {
    if (session) db.prepare('DELETE FROM admin_sessions WHERE token_hash = ?').run(tokenHash);
    return null;
  }
  return session;
}

function setAdminCookie(req, res, token) {
  const cookieParts = [
    `${ADMIN_SESSION_COOKIE}=${encodeURIComponent(token)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${ADMIN_SESSION_SECONDS}`
  ];
  if (req.secure) cookieParts.push('Secure');
  res.setHeader('Set-Cookie', cookieParts.join('; '));
}

function clearAdminCookie(req, res) {
  const cookieParts = [`${ADMIN_SESSION_COOKIE}=`, 'Path=/', 'HttpOnly', 'SameSite=Lax', 'Max-Age=0'];
  if (req.secure) cookieParts.push('Secure');
  res.setHeader('Set-Cookie', cookieParts.join('; '));
}

function constantTimeStringEqual(left, right) {
  const leftHash = createHash('sha256').update(String(left)).digest();
  const rightHash = createHash('sha256').update(String(right)).digest();
  return timingSafeEqual(leftHash, rightHash);
}

function safeNextPath(value) {
  if (typeof value !== 'string' || !value.startsWith('/') || value.startsWith('//') || value.includes('\\')) return '/';
  if (value.startsWith('/login')) return '/';
  return value;
}

function getAppBaseUrl(req) {
  if (PUBLIC_BASE_URL) return PUBLIC_BASE_URL;
  return `${req.protocol}://${req.get('host')}`;
}

function hasShareablePublicBaseUrl() {
  if (!PUBLIC_BASE_URL) return false;
  try {
    const parsed = new URL(PUBLIC_BASE_URL);
    return ['http:', 'https:'].includes(parsed.protocol) && !['localhost', '127.0.0.1', '::1'].includes(parsed.hostname);
  } catch {
    return false;
  }
}

function makeVoucherUrl(req, token) {
  return new URL(`/v/${token}`, `${getAppBaseUrl(req)}/`).toString();
}

function makeWhatsAppMessage(order, voucherUrl) {
  const reference = `LNT-${String(order.id).padStart(6, '0')}`;
  return [
    `Hello ${order.owner_name}, your lantern voucher is ready.`,
    `Voucher reference: ${reference}`,
    'Open this link to view your QR voucher and show it at the lantern collection desk:',
    voucherUrl,
    'Please keep this link safe. This voucher can be redeemed only once.'
  ].join('\n\n');
}

function makeWhatsAppChatUrl(order, voucherUrl) {
  if (!order.whatsapp_phone) return null;
  const message = makeWhatsAppMessage(order, voucherUrl);
  return `https://wa.me/${order.whatsapp_phone}?text=${encodeURIComponent(message)}`;
}

function normalizeVoucherCode(value) {
  if (typeof value !== 'string') return null;
  let candidate = value.trim();

  const prefixMatch = candidate.match(/^LANTERN-VOUCHER:([a-f0-9]{64})$/i);
  if (prefixMatch) candidate = prefixMatch[1];

  // Voucher QR codes now contain a URL such as https://desk.example/v/<token>.
  // Accept that URL in the in-app scanner as well as older prefixed/raw tokens.
  if (/^https?:\/\//i.test(candidate)) {
    try {
      const parsed = new URL(candidate);
      const routeMatch = parsed.pathname.match(/^\/v\/([a-f0-9]{64})\/?$/i);
      if (routeMatch) candidate = routeMatch[1];
    } catch {
      return null;
    }
  }

  return /^[a-f0-9]{64}$/i.test(candidate) ? candidate.toLowerCase() : null;
}

function renderVerify(res, { order = null, error = null, code = '' } = {}) {
  return res.status(error ? 400 : 200).render('verify', {
    title: 'Verify & deliver',
    order,
    error,
    code
  });
}

const loginAttempts = new Map();
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const LOGIN_MAX_ATTEMPTS = 10;

function getLoginAttemptState(ip) {
  const now = Date.now();
  const current = loginAttempts.get(ip);
  if (!current || now - current.windowStartedAt > LOGIN_WINDOW_MS) {
    const fresh = { count: 0, windowStartedAt: now };
    loginAttempts.set(ip, fresh);
    return fresh;
  }
  return current;
}

app.get('/login', (req, res) => {
  if (req.adminUser) return res.redirect(safeNextPath(req.query.next));
  res.setHeader('Cache-Control', 'no-store');
  res.render('login', {
    title: 'Admin sign in',
    error: null,
    username: '',
    next: safeNextPath(req.query.next)
  });
});

app.post('/login', (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const username = String(req.body.username || '').trim();
  const password = String(req.body.password || '');
  const nextPath = safeNextPath(req.body.next);
  const attempt = getLoginAttemptState(req.ip || req.socket.remoteAddress || 'unknown');

  if (attempt.count >= LOGIN_MAX_ATTEMPTS) {
    return res.status(429).render('login', {
      title: 'Admin sign in', error: 'Too many sign-in attempts. Please wait 15 minutes and try again.', username, next: nextPath
    });
  }

  const usernameMatches = constantTimeStringEqual(username, ADMIN_USERNAME);
  const passwordMatches = constantTimeStringEqual(password, ADMIN_PASSWORD);
  if (!usernameMatches || !passwordMatches) {
    attempt.count += 1;
    return res.status(401).render('login', {
      title: 'Admin sign in', error: 'The username or password is incorrect.', username, next: nextPath
    });
  }

  loginAttempts.delete(req.ip || req.socket.remoteAddress || 'unknown');
  db.prepare('DELETE FROM admin_sessions WHERE expires_at <= ?').run(Math.floor(Date.now() / 1000));
  const token = randomBytes(48).toString('hex');
  const tokenHash = createHash('sha256').update(token).digest('hex');
  const expiresAt = Math.floor(Date.now() / 1000) + ADMIN_SESSION_SECONDS;
  db.prepare('INSERT INTO admin_sessions (token_hash, username, expires_at) VALUES (?, ?, ?)')
    .run(tokenHash, ADMIN_USERNAME, expiresAt);
  setAdminCookie(req, res, token);
  return res.redirect(nextPath);
});

// All staff routes are private. Only the login page and customer voucher URL
// are public; CSS/JS assets and the scanner library were served above.
app.use((req, res, next) => {
  const publicCustomerVoucher = req.method === 'GET' && /^\/v\/[a-f0-9]{64}\/?$/i.test(req.path);
  if (req.adminUser || publicCustomerVoucher) {
    res.setHeader('Cache-Control', 'no-store');
    return next();
  }
  if (req.method === 'GET' && req.accepts('html')) {
    return res.redirect(`/login?next=${encodeURIComponent(req.originalUrl)}`);
  }
  return res.status(401).send('Administrator sign-in required.');
});

app.post('/logout', (req, res) => {
  const token = getCookie(req, ADMIN_SESSION_COOKIE);
  if (token && /^[a-f0-9]{96}$/i.test(token)) {
    const tokenHash = createHash('sha256').update(token).digest('hex');
    db.prepare('DELETE FROM admin_sessions WHERE token_hash = ?').run(tokenHash);
  }
  clearAdminCookie(req, res);
  res.redirect('/login');
});

app.get('/', (req, res) => {
  const stats = getStats();
  const recentOrders = db.prepare('SELECT * FROM orders ORDER BY id DESC LIMIT 6').all();
  res.render('dashboard', {
    title: 'Lantern Desk',
    stats: {
      total: stats.total || 0,
      pending: stats.pending || 0,
      delivered: stats.delivered || 0
    },
    recentOrders
  });
});

app.get('/register', (req, res) => {
  res.render('register', {
    title: 'Issue a QR voucher',
    submissionId: randomUUID(),
    errors: [],
    values: {},
    publicUrlConfigured: hasShareablePublicBaseUrl()
  });
});

app.post('/register', async (req, res, next) => {
  try {
    const submissionId = String(req.body.submissionId || '').trim();
    const ownerName = String(req.body.ownerName || '').trim();
    const ownerEmail = String(req.body.ownerEmail || '').trim().toLowerCase();
    const ownerMobile = String(req.body.ownerMobile || '').trim();
    const normalizedPhone = normalizeWhatsAppNumber(ownerMobile);

    const errors = [];
    if (!/^[0-9a-f-]{36}$/i.test(submissionId)) errors.push('Please refresh the page and try again.');
    if (ownerName.length < 2 || ownerName.length > 100) errors.push('Enter a name between 2 and 100 characters.');
    if (ownerEmail && (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(ownerEmail) || ownerEmail.length > 150)) errors.push('Enter a valid email address, or leave it blank.');
    if (!normalizedPhone) errors.push('Enter a valid mobile number. For local numbers, the country code from .env is applied automatically.');
    if (!hasShareablePublicBaseUrl()) errors.push('WhatsApp voucher links are required. Set PUBLIC_BASE_URL in .env to a customer-accessible public URL (preferably HTTPS), then restart the app.');

    const values = { ownerName, ownerEmail, ownerMobile };
    if (errors.length) {
      return res.status(400).render('register', {
        title: 'Issue a QR voucher', submissionId: submissionId || randomUUID(), errors, values,
        publicUrlConfigured: hasShareablePublicBaseUrl()
      });
    }

    // Save the paid order before opening WhatsApp. A prepared chat link is
    // created for every registration; the staff member still taps Send.
    let order = db.prepare('SELECT * FROM orders WHERE submission_id = ?').get(submissionId);
    let created = false;
    if (!order) {
      const duplicatePhone = db.prepare('SELECT id FROM orders WHERE owner_mobile_normalized = ? LIMIT 1').get(normalizedPhone);
      if (duplicatePhone) {
        return res.status(409).render('register', {
          title: 'Issue a QR voucher', submissionId, errors: [`This mobile number is already registered (voucher #${duplicatePhone.id}). Each customer must have a unique mobile number.`], values,
          publicUrlConfigured: hasShareablePublicBaseUrl()
        });
      }

      const token = makeVoucherToken();
      const insert = db.prepare(`
        INSERT INTO orders (
          submission_id, owner_name, owner_email, owner_mobile, owner_mobile_normalized, voucher_token,
          whatsapp_phone, whatsapp_consent, whatsapp_consent_at, whatsapp_status
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 0, NULL, 'LINK_READY')
        ON CONFLICT(submission_id) DO NOTHING
      `);
      const transaction = db.transaction(() => {
        const result = insert.run(
          submissionId, ownerName, ownerEmail, ownerMobile, normalizedPhone, token, normalizedPhone
        );
        return { order: db.prepare('SELECT * FROM orders WHERE submission_id = ?').get(submissionId), created: result.changes === 1 };
      });
      const saved = transaction();
      order = saved.order;
      created = saved.created;
    }

    if (created) {
      db.prepare(`UPDATE orders SET whatsapp_status = 'LINK_READY', whatsapp_error = NULL WHERE id = ?`).run(order.id);
      order = findOrderById.get(order.id);
    }

    return res.redirect(`/orders/${order.id}/voucher`);
  } catch (error) {
    next(error);
  }
});

app.get('/orders', (req, res) => {
  const filter = ['PENDING', 'DELIVERED'].includes(req.query.status) ? req.query.status : 'ALL';
  const search = String(req.query.q || '').trim().slice(0, 100);
  let sql = 'SELECT * FROM orders WHERE 1 = 1';
  const params = [];

  if (filter !== 'ALL') {
    sql += ' AND delivery_status = ?';
    params.push(filter);
  }
  if (search) {
    sql += ' AND (owner_name LIKE ? OR owner_email LIKE ? OR owner_mobile LIKE ? OR owner_mobile_normalized LIKE ? OR CAST(id AS TEXT) LIKE ?)';
    const term = `%${search}%`;
    params.push(term, term, term, term, term);
  }
  sql += ' ORDER BY id DESC LIMIT 500';

  res.render('orders', {
    title: 'Voucher records',
    orders: db.prepare(sql).all(...params),
    filter,
    search
  });
});

app.get('/orders/:id/voucher', async (req, res, next) => {
  try {
    const orderId = Number(req.params.id);
    if (!Number.isSafeInteger(orderId) || orderId <= 0) {
      return res.status(404).render('not-found', { title: 'Voucher not found' });
    }
    const order = findOrderById.get(orderId);
    if (!order) return res.status(404).render('not-found', { title: 'Voucher not found' });

    const voucherUrl = makeVoucherUrl(req, order.voucher_token);
    const qrDataUrl = await QRCode.toDataURL(voucherUrl, {
      errorCorrectionLevel: 'H',
      margin: 2,
      width: 420,
      color: { dark: '#14211b', light: '#ffffff' }
    });

    res.render('voucher', { title: 'QR voucher', order, qrDataUrl, voucherUrl, whatsappUrl: makeWhatsAppChatUrl(order, voucherUrl) });
  } catch (error) {
    next(error);
  }
});

app.get('/orders/:id/qr.png', async (req, res, next) => {
  try {
    const orderId = Number(req.params.id);
    if (!Number.isSafeInteger(orderId) || orderId <= 0) {
      return res.status(404).send('Voucher not found');
    }
    const order = findOrderById.get(orderId);
    if (!order) return res.status(404).send('Voucher not found');
    const voucherUrl = makeVoucherUrl(req, order.voucher_token);
    const png = await QRCode.toBuffer(voucherUrl, {
      type: 'png', errorCorrectionLevel: 'H', margin: 2, width: 900,
      color: { dark: '#14211b', light: '#ffffff' }
    });
    res.setHeader('Content-Type', 'image/png');
    res.setHeader('Content-Disposition', `attachment; filename="lantern-voucher-${order.id}.png"`);
    res.send(png);
  } catch (error) {
    next(error);
  }
});

// Customer-facing page opened from the WhatsApp voucher URL.
app.get('/v/:token', async (req, res, next) => {
  try {
    const token = normalizeVoucherCode(req.params.token);
    if (!token) return res.status(404).render('public-not-found', { title: 'Voucher not found' });

    const order = findOrderByToken.get(token);
    if (!order) return res.status(404).render('public-not-found', { title: 'Voucher not found' });

    const voucherUrl = makeVoucherUrl(req, token);
    const qrDataUrl = order.delivery_status === 'PENDING'
      ? await QRCode.toDataURL(voucherUrl, {
          errorCorrectionLevel: 'H', margin: 2, width: 420,
          color: { dark: '#14211b', light: '#ffffff' }
        })
      : null;

    return res.render('customer-voucher', {
      title: 'Your lantern voucher',
      order,
      qrDataUrl,
      reference: `LNT-${String(order.id).padStart(6, '0')}`
    });
  } catch (error) {
    next(error);
  }
});

app.get('/verify', (req, res) => {
  const code = String(req.query.code || '');
  if (!code) return renderVerify(res);

  const token = normalizeVoucherCode(code);
  if (!token) return renderVerify(res, { code, error: 'That QR code is not in a valid format. Scan it again or enter the code manually.' });

  const order = findOrderByToken.get(token);
  if (!order) return renderVerify(res, { code, error: 'Voucher not found. Check that this QR code was issued by this Lantern Desk.' });
  return renderVerify(res, { order, code });
});

app.post('/verify', (req, res) => {
  const code = String(req.body.code || '');
  const token = normalizeVoucherCode(code);
  if (!token) return renderVerify(res, { code, error: 'Invalid QR code. Please scan a valid lantern voucher.' });

  const order = findOrderByToken.get(token);
  if (!order) return renderVerify(res, { code, error: 'Voucher not found. It may not have been issued by this system.' });
  return renderVerify(res, { order, code });
});

app.post('/orders/:id/deliver', (req, res, next) => {
  try {
    const orderId = Number(req.params.id);
    if (!Number.isSafeInteger(orderId) || orderId <= 0) {
      return res.status(400).render('not-found', { title: 'Invalid voucher' });
    }

    // Atomic conditional update: only one request can change PENDING to
    // DELIVERED. Repeated scans/clicks cannot deliver the same voucher twice.
    const markDelivered = db.transaction((id) => {
      const current = findOrderById.get(id);
      if (!current) return { outcome: 'NOT_FOUND', order: null };
      if (current.delivery_status === 'DELIVERED') return { outcome: 'ALREADY_DELIVERED', order: current };

      const result = db.prepare(`
        UPDATE orders
        SET delivery_status = 'DELIVERED', delivered_at = datetime('now', 'localtime')
        WHERE id = ? AND delivery_status = 'PENDING'
      `).run(id);

      const updated = findOrderById.get(id);
      return { outcome: result.changes === 1 ? 'DELIVERED' : 'ALREADY_DELIVERED', order: updated };
    });

    const result = markDelivered(orderId);
    if (result.outcome === 'NOT_FOUND') return res.status(404).render('not-found', { title: 'Voucher not found' });
    return res.status(result.outcome === 'DELIVERED' ? 200 : 409).render('delivery-result', {
      title: result.outcome === 'DELIVERED' ? 'Lantern delivered' : 'Already delivered',
      outcome: result.outcome,
      order: result.order
    });
  } catch (error) {
    next(error);
  }
});

app.get('/backup/database', async (req, res, next) => {
  const backupPath = path.join(DATA_DIR, `.lantern-backup-${randomUUID()}.sqlite`);
  try {
    await db.backup(backupPath);
    res.download(backupPath, 'lantern.sqlite', (error) => {
      fs.rm(backupPath, { force: true }, () => {});
      if (error && !res.headersSent) next(error);
    });
  } catch (error) {
    fs.rm(backupPath, { force: true }, () => {});
    next(error);
  }
});

app.get('/backup/export.json', (req, res) => {
  const records = db.prepare('SELECT * FROM orders ORDER BY id ASC').all();
  const backup = {
    app: 'Lantern QR Attendance',
    formatVersion: 1,
    exportedAt: new Date().toISOString(),
    recordCount: records.length,
    orders: records
  };
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="lantern-backup-${new Date().toISOString().slice(0, 10)}.json"`);
  res.send(JSON.stringify(backup, null, 2));
});

app.get('/backup', (req, res) => {
  const stats = getStats();
  res.render('backup', {
    title: 'Backup & data safety',
    total: stats.total || 0,
    storageLabel: IS_AZURE_APP_SERVICE ? '/home/data/lantern.sqlite' : path.relative(__dirname, DB_PATH).replaceAll('\\', '/')
  });
});

app.use((req, res) => {
  res.status(404).render('not-found', { title: 'Page not found' });
});

app.use((error, req, res, next) => {
  console.error(error);
  if (res.headersSent) return next(error);
  res.status(500).render('error', {
    title: 'Something went wrong',
    message: 'The request could not be completed. Your saved order records in SQLite have not been intentionally removed.'
  });
});

app.listen(PORT, HOST, () => {
  console.log(`Lantern Desk is listening on ${HOST}:${PORT}`);
  console.log(`Admin login: configured for username '${ADMIN_USERNAME}'`);
  console.log(`Database file: ${DB_PATH}`);
  if (IS_AZURE_APP_SERVICE) {
    console.log('Azure App Service persistent storage is enabled. Keep this app at one instance when using SQLite.');
    console.log('SQLite journal mode: DELETE (Azure /home storage).');
  } else {
    console.log('SQLite data is stored in the configured local data directory.');
  }
});

let isShuttingDown = false;
function shutdown(signal) {
  if (isShuttingDown) return;
  isShuttingDown = true;
  console.log(`${signal} received; closing SQLite cleanly.`);
  try {
    if (!IS_AZURE_APP_SERVICE) db.pragma('wal_checkpoint(TRUNCATE)');
    db.close();
  } catch (error) {
    console.error('Error while closing the database:', error);
    process.exitCode = 1;
  } finally {
    process.exit();
  }
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
