'use strict';

require('dotenv').config();

const path = require('path');
const crypto = require('crypto');
const express = require('express');
const mysql = require('mysql2/promise');
const cors = require('cors');
const helmet = require('helmet');
const morgan = require('morgan');

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------
const NODE_ENV = process.env.NODE_ENV || 'development';
const PORT = Number(process.env.PORT) || 5000;
const CURRENCY_CODE = (process.env.CURRENCY_CODE || 'KES').trim().toUpperCase();
const PUBLIC_DIR = path.join(__dirname, 'public');
const CONFIGURED_APP_BASE_URL = (process.env.APP_BASE_URL || '').trim().replace(/\/+$/, '');

const ALLOWED_ORIGINS = (process.env.CORS_ORIGINS || '')
  .split(',')
  .map((o) => o.trim())
  .filter(Boolean);

const VALID_STATUSES = new Set(['received', 'diagnosing', 'repairing', 'ready', 'collected']);
const VALID_PRIORITIES = new Set(['low', 'normal', 'high', 'urgent']);
const VALID_DEVICE_TYPES = new Set([
  'phone',
  'laptop',
  'tablet',
  'vehicle',
  'console',
  'appliance',
  'other',
]);

const STATUS_LABELS = {
  received: 'Received',
  diagnosing: 'Diagnosing',
  repairing: 'Repairing',
  ready: 'Ready for Pickup',
  collected: 'Collected',
};

const STATUS_TIMESTAMP_COL = {
  received: 'received_at',
  diagnosing: 'diagnosing_at',
  repairing: 'repairing_at',
  ready: 'ready_at',
  collected: 'collected_at',
};

const JOB_SORT_COLUMNS = {
  board:
    "is_past_estimate DESC, FIELD(priority, 'urgent', 'high', 'normal', 'low'), received_at ASC, id ASC",
  newest: 'received_at DESC, id DESC',
  oldest: 'received_at ASC, id ASC',
  priority:
    "FIELD(priority, 'urgent', 'high', 'normal', 'low'), is_past_estimate DESC, received_at ASC",
  due: 'is_past_estimate DESC, estimated_completion IS NULL ASC, estimated_completion ASC, id ASC',
  cost: 'total_cost DESC, id DESC',
  ticket: 'ticket_code ASC',
};

// ---------------------------------------------------------------------------
// Database Connection Pool
// ---------------------------------------------------------------------------
const pool = mysql.createPool({
  host: process.env.DB_HOST || '127.0.0.1',
  port: Number(process.env.DB_PORT) || 3306,
  user: process.env.DB_USER || 'root',
  password: process.env.DB_PASSWORD || '',
  database: process.env.DB_NAME || 'fixdesk_db',
  waitForConnections: true,
  connectionLimit: Number(process.env.DB_POOL_LIMIT) || 10,
  queueLimit: 0,
});

// ---------------------------------------------------------------------------
// Error, Validation & Formatting Helpers
// ---------------------------------------------------------------------------
class HttpError extends Error {
  constructor(statusCode, message, details = null) {
    super(message);
    this.name = 'HttpError';
    this.statusCode = Number.isInteger(statusCode) ? statusCode : 500;
    this.details = details;
  }
}

function getActor(req) {
  const header = req.get('X-Actor');
  const cleaned = typeof header === 'string' ? header.trim().slice(0, 100) : '';
  return cleaned || 'staff.desk';
}

function parsePositiveInt(raw, label = 'ID') {
  const str = String(raw ?? '').trim();
  if (!/^\d+$/.test(str)) {
    throw new HttpError(400, `Invalid ${label}: must be a positive integer.`);
  }
  const value = Number(str);
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new HttpError(400, `Invalid ${label}: out of range.`);
  }
  return value;
}

function cleanRequiredString(raw, label, maxLen) {
  if (typeof raw !== 'string') {
    throw new HttpError(400, `${label} is required.`);
  }
  const cleaned = raw.trim();
  if (!cleaned) {
    throw new HttpError(400, `${label} cannot be empty.`);
  }
  if (cleaned.length > maxLen) {
    throw new HttpError(400, `${label} must be ${maxLen} characters or fewer.`);
  }
  return cleaned;
}

function cleanOptionalString(raw, label, maxLen) {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'string') {
    throw new HttpError(400, `${label} must be a string.`);
  }
  const cleaned = raw.trim();
  if (!cleaned) return null;
  if (cleaned.length > maxLen) {
    throw new HttpError(400, `${label} must be ${maxLen} characters or fewer.`);
  }
  return cleaned;
}

function cleanEmail(raw) {
  const email = cleanOptionalString(raw, 'Customer email', 160);
  if (!email) return null;
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw new HttpError(400, 'Please provide a valid email address.');
  }
  return email;
}

function cleanMoney(raw, label = 'Amount', defaultVal = 0) {
  if (raw === undefined || raw === null || raw === '') return defaultVal;
  const num = Number(raw);
  if (!Number.isFinite(num) || num < 0 || num > 99999999.99) {
    throw new HttpError(400, `${label} must be a number between 0 and 99,999,999.99.`);
  }
  return Number(num.toFixed(2));
}

function pad2(n) {
  return String(n).padStart(2, '0');
}

function formatLocalMysqlDateTime(dateObj) {
  return (
    `${dateObj.getFullYear()}-${pad2(dateObj.getMonth() + 1)}-${pad2(dateObj.getDate())} ` +
    `${pad2(dateObj.getHours())}:${pad2(dateObj.getMinutes())}:${pad2(dateObj.getSeconds())}`
  );
}

// Accepts "YYYY-MM-DD" (mapped to 18:00:00 local) or ISO datetime string
function parseOptionalDateTime(raw, label = 'Estimated completion') {
  if (raw === undefined || raw === null || raw === '') return null;
  const str = String(raw).trim();
  const dateOnly = str.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (dateOnly) {
    const [y, m, d] = [Number(dateOnly[1]), Number(dateOnly[2]), Number(dateOnly[3])];
    const probe = new Date(y, m - 1, d, 18, 0, 0);
    if (probe.getFullYear() !== y || probe.getMonth() !== m - 1 || probe.getDate() !== d) {
      throw new HttpError(400, `${label} is not a valid calendar date.`);
    }
    return `${str} 18:00:00`;
  }
  const parsed = new Date(str);
  if (Number.isNaN(parsed.getTime())) {
    throw new HttpError(400, `${label} must be a valid date or datetime.`);
  }
  return formatLocalMysqlDateTime(parsed);
}

function csvEscape(value) {
  if (value === null || value === undefined) return '';
  let str = value instanceof Date ? formatLocalMysqlDateTime(value) : String(value);
  // Neutralize Excel / Google Sheets CSV formula injection
  if (/^[=+\-@\t\r]/.test(str)) {
    str = `'${str}`;
  }
  if (/[",\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

function getBaseUrl(req) {
  if (CONFIGURED_APP_BASE_URL) return CONFIGURED_APP_BASE_URL;
  return `${req.protocol}://${req.get('host')}`;
}

function maskCustomerName(name) {
  const parts = String(name || '')
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  if (parts.length === 0) return 'Customer';
  if (parts.length === 1) return parts[0];
  return `${parts[0]} ${parts[parts.length - 1][0].toUpperCase()}.`;
}

function formatJobRow(row, baseUrl) {
  return {
    id: Number(row.id),
    ticket_code: row.ticket_code,
    customer_name: row.customer_name,
    customer_phone: row.customer_phone,
    customer_email: row.customer_email,
    device_type: row.device_type,
    item_model: row.item_model,
    serial_or_plate: row.serial_or_plate,
    reported_issue: row.reported_issue,
    diagnosis_notes: row.diagnosis_notes,
    public_notes: row.public_notes,
    internal_notes: row.internal_notes,
    status: row.status,
    status_label: STATUS_LABELS[row.status] || row.status,
    status_step: Number(row.status_step || 1),
    priority: row.priority,
    technician_name: row.technician_name,
    parts_cost: Number(row.parts_cost),
    labor_cost: Number(row.labor_cost),
    total_cost: Number(row.total_cost),
    currency: CURRENCY_CODE,
    part_count: Number(row.part_count || 0),
    estimated_completion: row.estimated_completion,
    hours_in_shop: Number(row.hours_in_shop || 0),
    is_past_estimate: Boolean(row.is_past_estimate),
    received_at: row.received_at,
    diagnosing_at: row.diagnosing_at,
    repairing_at: row.repairing_at,
    ready_at: row.ready_at,
    collected_at: row.collected_at,
    track_url: `${baseUrl}/track.html?code=${encodeURIComponent(row.ticket_code)}`,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

// Strict allowlist for public customer lookup (omits phone, email & internal notes)
function formatPublicJobPayload(row, publicHistory, publicParts) {
  return {
    ticket_code: row.ticket_code,
    customer_display_name: maskCustomerName(row.customer_name),
    device_type: row.device_type,
    item_model: row.item_model,
    reported_issue: row.reported_issue,
    status: row.status,
    status_label: STATUS_LABELS[row.status] || row.status,
    status_step: Number(row.status_step || 1),
    is_ready_for_pickup: row.status === 'ready',
    is_collected: row.status === 'collected',
    public_notes: row.public_notes,
    currency: CURRENCY_CODE,
    parts_cost: Number(row.parts_cost),
    labor_cost: Number(row.labor_cost),
    total_cost: Number(row.total_cost),
    estimated_completion: row.estimated_completion,
    received_at: row.received_at,
    diagnosing_at: row.diagnosing_at,
    repairing_at: row.repairing_at,
    ready_at: row.ready_at,
    collected_at: row.collected_at,
    updated_at: row.updated_at,
    parts_summary: publicParts.map((p) => ({
      part_name: p.part_name,
      quantity: Number(p.quantity),
      line_total: Number(p.line_total),
    })),
    timeline: publicHistory.map((h) => ({
      from_status: h.from_status,
      to_status: h.to_status,
      status_label: STATUS_LABELS[h.to_status] || h.to_status,
      note: h.note,
      created_at: h.created_at,
    })),
  };
}

function buildJobFilters(query) {
  const conditions = [];
  const params = [];

  const statusParam = typeof query.status === 'string' ? query.status.trim().toLowerCase() : '';
  if (statusParam === 'active') {
    conditions.push("status IN ('received', 'diagnosing', 'repairing', 'ready')");
  } else if (statusParam && statusParam !== 'all') {
    if (!VALID_STATUSES.has(statusParam)) {
      throw new HttpError(
        400,
        'Invalid status filter. Use: all, active, received, diagnosing, repairing, ready, or collected.'
      );
    }
    conditions.push('status = ?');
    params.push(statusParam);
  }

  const deviceParam =
    typeof query.device_type === 'string' ? query.device_type.trim().toLowerCase() : '';
  if (deviceParam && deviceParam !== 'all') {
    if (!VALID_DEVICE_TYPES.has(deviceParam)) {
      throw new HttpError(400, 'Invalid device_type filter.');
    }
    conditions.push('device_type = ?');
    params.push(deviceParam);
  }

  const priorityParam =
    typeof query.priority === 'string' ? query.priority.trim().toLowerCase() : '';
  if (priorityParam && priorityParam !== 'all') {
    if (!VALID_PRIORITIES.has(priorityParam)) {
      throw new HttpError(400, 'Invalid priority filter. Use: low, normal, high, or urgent.');
    }
    conditions.push('priority = ?');
    params.push(priorityParam);
  }

  const techParam = typeof query.technician === 'string' ? query.technician.trim() : '';
  if (techParam && techParam !== 'all') {
    if (techParam === '__unassigned__') {
      conditions.push('technician_name IS NULL');
    } else {
      conditions.push('technician_name = ?');
      params.push(techParam);
    }
  }

  if (query.past_estimate === 'true' || query.past_estimate === '1') {
    conditions.push('is_past_estimate = 1');
  }

  const search = typeof query.q === 'string' ? query.q.trim() : '';
  if (search) {
    const like = `%${search}%`;
    conditions.push(
      '(ticket_code LIKE ? OR customer_name LIKE ? OR customer_phone LIKE ? OR item_model LIKE ? OR serial_or_plate LIKE ? OR reported_issue LIKE ? OR technician_name LIKE ?)'
    );
    params.push(like, like, like, like, like, like, like);
  }

  return {
    whereSql: conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '',
    params,
  };
}

async function recalculatePartsCost(conn, jobCardId) {
  const [[sumRow]] = await conn.execute(
    'SELECT COALESCE(SUM(line_total), 0.00) AS total FROM job_parts WHERE job_card_id = ?',
    [jobCardId]
  );
  const newPartsCost = Number(Number(sumRow.total).toFixed(2));
  await conn.execute('UPDATE job_cards SET parts_cost = ? WHERE id = ?', [newPartsCost, jobCardId]);
  return newPartsCost;
}

// ---------------------------------------------------------------------------
// Lightweight In-Memory Rate Limiter (zero extra deps, protects public lookup)
// ---------------------------------------------------------------------------
const publicHits = new Map();
const RATE_WINDOW_MS = 60 * 1000;
const RATE_MAX_REQ = 60;

const cleanupTimer = setInterval(() => {
  const now = Date.now();
  for (const [ip, entry] of publicHits.entries()) {
    if (now - entry.windowStart >= RATE_WINDOW_MS) publicHits.delete(ip);
  }
}, RATE_WINDOW_MS);
cleanupTimer.unref();

function publicRateLimit(req, _res, next) {
  const ip = req.ip || req.socket.remoteAddress || 'unknown';
  const now = Date.now();
  const entry = publicHits.get(ip);
  if (!entry || now - entry.windowStart >= RATE_WINDOW_MS) {
    publicHits.set(ip, { windowStart: now, count: 1 });
    return next();
  }
  entry.count += 1;
  if (entry.count > RATE_MAX_REQ) {
    return next(new HttpError(429, 'Too many lookup requests. Please wait a minute and retry.'));
  }
  return next();
}

// ---------------------------------------------------------------------------
// Express App & Middleware
// ---------------------------------------------------------------------------
const app = express();
app.disable('x-powered-by');

app.use(
  helmet({
    crossOriginResourcePolicy: { policy: 'cross-origin' },
    contentSecurityPolicy: NODE_ENV === 'production' ? undefined : false,
  })
);

app.use(
  cors({
    origin(origin, callback) {
      if (!origin) return callback(null, true);
      if (ALLOWED_ORIGINS.length === 0 || ALLOWED_ORIGINS.includes(origin)) {
        return callback(null, true);
      }
      return callback(new HttpError(403, `CORS blocked origin: ${origin}`));
    },
    methods: ['GET', 'POST', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'X-Actor'],
  })
);

app.use(morgan(NODE_ENV === 'production' ? 'combined' : 'dev'));
app.use(express.json({ limit: '1mb' }));
app.use(express.urlencoded({ extended: false }));

// ---------------------------------------------------------------------------
// API Routes
// ---------------------------------------------------------------------------
const api = express.Router();

api.get('/health', async (_req, res) => {
  await pool.query('SELECT 1 AS ok');
  res.json({
    status: 'ok',
    service: 'FixDesk Repair Job Card API',
    database: 'connected',
    currency: CURRENCY_CODE,
    timestamp: new Date().toISOString(),
  });
});

// --- Public Customer Ticket Lookup (SaaS Flex) ---
api.get('/public/track/:ticketCode', publicRateLimit, async (req, res) => {
  const code = cleanRequiredString(req.params.ticketCode, 'Ticket code', 24).toUpperCase();
  if (!/^[A-Z0-9-]+$/.test(code)) {
    throw new HttpError(400, 'Ticket codes contain only letters, numbers, and hyphens.');
  }

  const [rows] = await pool.query(
    'SELECT * FROM v_job_cards_board WHERE UPPER(ticket_code) = ? LIMIT 1',
    [code]
  );
  if (rows.length === 0) {
    throw new HttpError(404, `No repair ticket found for "${code}". Please double-check your code.`);
  }

  const job = rows[0];
  const [publicHistory] = await pool.query(
    `SELECT from_status, to_status, note, created_at
       FROM job_status_history
      WHERE job_card_id = ? AND is_public = 1
      ORDER BY created_at ASC, id ASC`,
    [job.id]
  );
  const [publicParts] = await pool.query(
    `SELECT part_name, quantity, line_total
       FROM job_parts
      WHERE job_card_id = ?
      ORDER BY id ASC`,
    [job.id]
  );

  res.json({ ticket: formatPublicJobPayload(job, publicHistory, publicParts) });
});

// --- Staff Job Cards (static paths MUST stay above /jobs/:id) ---
api.get('/jobs/stats', async (_req, res) => {
  const [[summary]] = await pool.query('SELECT * FROM v_job_board_summary');
  const [byDevice] = await pool.query(
    `SELECT device_type,
            COUNT(*) AS count,
            COALESCE(SUM(total_cost), 0.00) AS revenue
       FROM job_cards
      GROUP BY device_type
      ORDER BY count DESC`
  );
  const [technicians] = await pool.query(
    `SELECT DISTINCT technician_name
       FROM job_cards
      WHERE technician_name IS NOT NULL AND technician_name <> ''
      ORDER BY technician_name ASC`
  );

  res.json({
    currency: CURRENCY_CODE,
    stats: {
      total_jobs: Number(summary.total_jobs),
      active_jobs: Number(summary.active_jobs),
      received_count: Number(summary.received_count),
      diagnosing_count: Number(summary.diagnosing_count),
      repairing_count: Number(summary.repairing_count),
      ready_count: Number(summary.ready_count),
      collected_count: Number(summary.collected_count),
      urgent_open_count: Number(summary.urgent_open_count),
      past_estimate_count: Number(summary.past_estimate_count),
      total_parts_revenue: Number(summary.total_parts_revenue),
      total_labor_revenue: Number(summary.total_labor_revenue),
      total_revenue: Number(summary.total_revenue),
      ready_to_collect_value: Number(summary.ready_to_collect_value),
      avg_turnaround_hours:
        summary.avg_turnaround_hours !== null ? Number(summary.avg_turnaround_hours) : null,
    },
    by_device: byDevice.map((d) => ({
      device_type: d.device_type,
      count: Number(d.count),
      revenue: Number(d.revenue),
    })),
    technicians: technicians.map((t) => t.technician_name),
  });
});

api.get('/jobs/export', async (req, res) => {
  const { whereSql, params } = buildJobFilters(req.query);
  const sortKey = typeof req.query.sort === 'string' ? req.query.sort.toLowerCase() : 'board';
  const orderSql = JOB_SORT_COLUMNS[sortKey] || JOB_SORT_COLUMNS.board;

  const [rows] = await pool.query(
    `SELECT * FROM v_job_cards_board ${whereSql} ORDER BY ${orderSql}`,
    params
  );

  const headers = [
    'Ticket Code',
    'Status',
    'Priority',
    'Device Type',
    'Item Model',
    'Serial / Plate',
    'Customer Name',
    'Customer Phone',
    'Technician',
    'Reported Issue',
    `Parts Cost (${CURRENCY_CODE})`,
    `Labor Cost (${CURRENCY_CODE})`,
    `Total Cost (${CURRENCY_CODE})`,
    'Received At',
    'Estimated Completion',
    'Ready At',
    'Collected At',
  ];

  const lines = [headers.join(',')];
  for (const r of rows) {
    lines.push(
      [
        r.ticket_code,
        STATUS_LABELS[r.status] || r.status,
        r.priority,
        r.device_type,
        r.item_model,
        r.serial_or_plate,
        r.customer_name,
        r.customer_phone,
        r.technician_name,
        r.reported_issue,
        r.parts_cost,
        r.labor_cost,
        r.total_cost,
        r.received_at,
        r.estimated_completion,
        r.ready_at,
        r.collected_at,
      ]
        .map(csvEscape)
        .join(',')
    );
  }

  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename="fixdesk-job-cards.csv"');
  res.send(lines.join('\r\n'));
});

api.get('/jobs/ticket/:ticketCode', async (req, res) => {
  const code = cleanRequiredString(req.params.ticketCode, 'Ticket code', 24).toUpperCase();
  const [rows] = await pool.query(
    'SELECT * FROM v_job_cards_board WHERE UPPER(ticket_code) = ? LIMIT 1',
    [code]
  );
  if (rows.length === 0) {
    throw new HttpError(404, `Job card "${code}" not found.`);
  }
  const job = rows[0];
  const [parts] = await pool.query(
    'SELECT * FROM job_parts WHERE job_card_id = ? ORDER BY id ASC',
    [job.id]
  );
  const [history] = await pool.query(
    'SELECT * FROM job_status_history WHERE job_card_id = ? ORDER BY created_at DESC, id DESC',
    [job.id]
  );

  res.json({
    job: formatJobRow(job, getBaseUrl(req)),
    parts: parts.map((p) => ({
      ...p,
      id: Number(p.id),
      job_card_id: Number(p.job_card_id),
      quantity: Number(p.quantity),
      unit_cost: Number(p.unit_cost),
      line_total: Number(p.line_total),
    })),
    history: history.map((h) => ({ ...h, id: Number(h.id), is_public: Boolean(h.is_public) })),
  });
});

api.get('/jobs', async (req, res) => {
  const { whereSql, params } = buildJobFilters(req.query);
  const sortKey = typeof req.query.sort === 'string' ? req.query.sort.toLowerCase() : 'board';
  const orderSql = JOB_SORT_COLUMNS[sortKey] || JOB_SORT_COLUMNS.board;

  const limitRaw = req.query.limit !== undefined ? Number(req.query.limit) : 150;
  const offsetRaw = req.query.offset !== undefined ? Number(req.query.offset) : 0;
  const limit = Number.isInteger(limitRaw) && limitRaw > 0 ? Math.min(limitRaw, 300) : 150;
  const offset = Number.isInteger(offsetRaw) && offsetRaw >= 0 ? offsetRaw : 0;

  const [[countRow]] = await pool.query(
    `SELECT COUNT(*) AS total FROM v_job_cards_board ${whereSql}`,
    params
  );
  const [rows] = await pool.query(
    `SELECT * FROM v_job_cards_board ${whereSql} ORDER BY ${orderSql} LIMIT ? OFFSET ?`,
    [...params, limit, offset]
  );

  const baseUrl = getBaseUrl(req);
  res.json({
    currency: CURRENCY_CODE,
    total: Number(countRow.total),
    limit,
    offset,
    jobs: rows.map((r) => formatJobRow(r, baseUrl)),
  });
});

api.get('/jobs/:id', async (req, res) => {
  const jobId = parsePositiveInt(req.params.id, 'job card ID');
  const [rows] = await pool.query('SELECT * FROM v_job_cards_board WHERE id = ? LIMIT 1', [jobId]);
  if (rows.length === 0) {
    throw new HttpError(404, 'Job card not found.');
  }

  const [parts] = await pool.query(
    'SELECT * FROM job_parts WHERE job_card_id = ? ORDER BY id ASC',
    [jobId]
  );
  const [history] = await pool.query(
    'SELECT * FROM job_status_history WHERE job_card_id = ? ORDER BY created_at DESC, id DESC',
    [jobId]
  );

  res.json({
    job: formatJobRow(rows[0], getBaseUrl(req)),
    parts: parts.map((p) => ({
      ...p,
      id: Number(p.id),
      job_card_id: Number(p.job_card_id),
      quantity: Number(p.quantity),
      unit_cost: Number(p.unit_cost),
      line_total: Number(p.line_total),
    })),
    history: history.map((h) => ({ ...h, id: Number(h.id), is_public: Boolean(h.is_public) })),
  });
});

api.post('/jobs', async (req, res) => {
  const body = req.body ?? {};
  const actor = getActor(req);

  const customerName = cleanRequiredString(body.customer_name, 'Customer name', 120);
  const customerPhone = cleanOptionalString(body.customer_phone, 'Customer phone', 40);
  const customerEmail = cleanEmail(body.customer_email);
  const itemModel = cleanRequiredString(body.item_model, 'Item model', 150);
  const serialOrPlate = cleanOptionalString(body.serial_or_plate, 'Serial / plate', 80);
  const reportedIssue = cleanRequiredString(body.reported_issue, 'Reported issue', 4000);
  const diagnosisNotes = cleanOptionalString(body.diagnosis_notes, 'Diagnosis notes', 4000);
  const publicNotes =
    cleanOptionalString(body.public_notes, 'Public notes', 4000) ||
    'Device checked in safely and queued for technician inspection.';
  const internalNotes = cleanOptionalString(body.internal_notes, 'Internal notes', 4000);
  const technicianName = cleanOptionalString(body.technician_name, 'Technician name', 100);
  const estimatedCompletion = parseOptionalDateTime(
    body.estimated_completion,
    'Estimated completion'
  );

  const deviceType = (body.device_type || 'phone').toString().trim().toLowerCase();
  if (!VALID_DEVICE_TYPES.has(deviceType)) {
    throw new HttpError(400, 'Invalid device_type.');
  }

  const priority = (body.priority || 'normal').toString().trim().toLowerCase();
  if (!VALID_PRIORITIES.has(priority)) {
    throw new HttpError(400, 'Priority must be: low, normal, high, or urgent.');
  }

  const partsCost = cleanMoney(body.parts_cost, 'Parts cost', 0);
  const laborCost = cleanMoney(body.labor_cost, 'Labor cost', 0);

  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();

    const tempCode = `TMP-${crypto.randomBytes(6).toString('hex').toUpperCase()}`;
    const [result] = await conn.execute(
      `INSERT INTO job_cards
        (ticket_code, customer_name, customer_phone, customer_email, device_type, item_model,
         serial_or_plate, reported_issue, diagnosis_notes, public_notes, internal_notes,
         status, priority, technician_name, parts_cost, labor_cost, estimated_completion, received_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'received', ?, ?, ?, ?, ?, NOW())`,
      [
        tempCode,
        customerName,
        customerPhone,
        customerEmail,
        deviceType,
        itemModel,
        serialOrPlate,
        reportedIssue,
        diagnosisNotes,
        publicNotes,
        internalNotes,
        priority,
        technicianName,
        partsCost,
        laborCost,
        estimatedCompletion,
      ]
    );

    const newId = Number(result.insertId);
    const candidate = `FXD-${new Date().getFullYear()}-${String(newId).padStart(4, '0')}`;
    const [dup] = await conn.execute(
      'SELECT id FROM job_cards WHERE ticket_code = ? AND id <> ? LIMIT 1',
      [candidate, newId]
    );
    const ticketCode =
      dup.length === 0
        ? candidate
        : `${candidate}-${crypto.randomBytes(2).toString('hex').toUpperCase()}`;

    await conn.execute('UPDATE job_cards SET ticket_code = ? WHERE id = ?', [ticketCode, newId]);

    await conn.execute(
      `INSERT INTO job_status_history (job_card_id, from_status, to_status, note, is_public, changed_by)
       VALUES (?, NULL, 'received', ?, 1, ?)`,
      [newId, publicNotes.slice(0, 500), actor]
    );

    await conn.commit();

    const [rows] = await pool.query('SELECT * FROM v_job_cards_board WHERE id = ? LIMIT 1', [newId]);
    res.status(201).json({ job: formatJobRow(rows[0], getBaseUrl(req)) });
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }
});

api.patch('/jobs/:id', async (req, res) => {
  const jobId = parsePositiveInt(req.params.id, 'job card ID');
  const body = req.body ?? {};

  if (body.status !== undefined) {
    throw new HttpError(400, 'Use PATCH /api/jobs/:id/status to change repair stage.');
  }

  const updates = [];
  const params = [];

  if (body.customer_name !== undefined) {
    updates.push('customer_name = ?');
    params.push(cleanRequiredString(body.customer_name, 'Customer name', 120));
  }
  if (body.customer_phone !== undefined) {
    updates.push('customer_phone = ?');
    params.push(cleanOptionalString(body.customer_phone, 'Customer phone', 40));
  }
  if (body.customer_email !== undefined) {
    updates.push('customer_email = ?');
    params.push(cleanEmail(body.customer_email));
  }
  if (body.device_type !== undefined) {
    const dt = String(body.device_type).trim().toLowerCase();
    if (!VALID_DEVICE_TYPES.has(dt)) {
      throw new HttpError(400, 'Invalid device_type.');
    }
    updates.push('device_type = ?');
    params.push(dt);
  }
  if (body.item_model !== undefined) {
    updates.push('item_model = ?');
    params.push(cleanRequiredString(body.item_model, 'Item model', 150));
  }
  if (body.serial_or_plate !== undefined) {
    updates.push('serial_or_plate = ?');
    params.push(cleanOptionalString(body.serial_or_plate, 'Serial / plate', 80));
  }
  if (body.reported_issue !== undefined) {
    updates.push('reported_issue = ?');
    params.push(cleanRequiredString(body.reported_issue, 'Reported issue', 4000));
  }
  if (body.diagnosis_notes !== undefined) {
    updates.push('diagnosis_notes = ?');
    params.push(cleanOptionalString(body.diagnosis_notes, 'Diagnosis notes', 4000));
  }
  if (body.public_notes !== undefined) {
    updates.push('public_notes = ?');
    params.push(cleanOptionalString(body.public_notes, 'Public notes', 4000));
  }
  if (body.internal_notes !== undefined) {
    updates.push('internal_notes = ?');
    params.push(cleanOptionalString(body.internal_notes, 'Internal notes', 4000));
  }
  if (body.priority !== undefined) {
    const prio = String(body.priority).trim().toLowerCase();
    if (!VALID_PRIORITIES.has(prio)) {
      throw new HttpError(400, 'Priority must be: low, normal, high, or urgent.');
    }
    updates.push('priority = ?');
    params.push(prio);
  }
  if (body.technician_name !== undefined) {
    updates.push('technician_name = ?');
    params.push(cleanOptionalString(body.technician_name, 'Technician name', 100));
  }
  if (body.parts_cost !== undefined) {
    updates.push('parts_cost = ?');
    params.push(cleanMoney(body.parts_cost, 'Parts cost', 0));
  }
  if (body.labor_cost !== undefined) {
    updates.push('labor_cost = ?');
    params.push(cleanMoney(body.labor_cost, 'Labor cost', 0));
  }
  if (body.estimated_completion !== undefined) {
    updates.push('estimated_completion = ?');
    params.push(parseOptionalDateTime(body.estimated_completion, 'Estimated completion'));
  }

  if (updates.length === 0) {
    throw new HttpError(400, 'No updatable fields were provided.');
  }

  const [existing] = await pool.execute('SELECT id FROM job_cards WHERE id = ? LIMIT 1', [jobId]);
  if (existing.length === 0) {
    throw new HttpError(404, 'Job card not found.');
  }

  await pool.execute(`UPDATE job_cards SET ${updates.join(', ')} WHERE id = ?`, [...params, jobId]);
  const [fresh] = await pool.query('SELECT * FROM v_job_cards_board WHERE id = ? LIMIT 1', [jobId]);
  res.json({ job: formatJobRow(fresh[0], getBaseUrl(req)) });
});

// Kanban Stage Transition (logs history + updates stage timestamps via MySQL NOW())
api.patch('/jobs/:id/status', async (req, res) => {
  const jobId = parsePositiveInt(req.params.id, 'job card ID');
  const body = req.body ?? {};
  const actor = getActor(req);

  const nextStatus = String(body.status || '').trim().toLowerCase();
  if (!VALID_STATUSES.has(nextStatus)) {
    throw new HttpError(
      400,
      'Invalid status. Use: received, diagnosing, repairing, ready, or collected.'
    );
  }
  const note = cleanOptionalString(body.note, 'Status note', 500);
  const isPublic = body.is_public === undefined ? 1 : body.is_public ? 1 : 0;

  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();

    const [rows] = await conn.execute(
      'SELECT id, status, public_notes FROM job_cards WHERE id = ? FOR UPDATE',
      [jobId]
    );
    if (rows.length === 0) {
      throw new HttpError(404, 'Job card not found.');
    }

    const prevStatus = rows[0].status;
    if (prevStatus === nextStatus && !note) {
      await conn.commit();
      const [same] = await pool.query('SELECT * FROM v_job_cards_board WHERE id = ? LIMIT 1', [
        jobId,
      ]);
      return res.json({ job: formatJobRow(same[0], getBaseUrl(req)) });
    }

    const tsCol = STATUS_TIMESTAMP_COL[nextStatus];
    const extraClauses = [];
    const params = [nextStatus];

    if (nextStatus === 'collected') {
      extraClauses.push('collected_at = GREATEST(received_at, NOW())');
    } else {
      if (nextStatus !== 'received') {
        extraClauses.push(`${tsCol} = COALESCE(${tsCol}, NOW())`);
      }
      if (prevStatus === 'collected') {
        extraClauses.push('collected_at = NULL');
      }
    }

    if (note && isPublic === 1) {
      extraClauses.push('public_notes = ?');
      params.push(note);
    }

    params.push(jobId);
    const setSql = ['status = ?', ...extraClauses].join(', ');
    await conn.execute(`UPDATE job_cards SET ${setSql} WHERE id = ?`, params);

    const historyNote = note || `Moved from ${STATUS_LABELS[prevStatus]} to ${STATUS_LABELS[nextStatus]}.`;
    await conn.execute(
      `INSERT INTO job_status_history (job_card_id, from_status, to_status, note, is_public, changed_by)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [jobId, prevStatus, nextStatus, historyNote, isPublic, actor]
    );

    await conn.commit();

    const [fresh] = await pool.query('SELECT * FROM v_job_cards_board WHERE id = ? LIMIT 1', [
      jobId,
    ]);
    res.json({ job: formatJobRow(fresh[0], getBaseUrl(req)) });
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }
});

// Add Note / Customer Update without changing stage
api.post('/jobs/:id/notes', async (req, res) => {
  const jobId = parsePositiveInt(req.params.id, 'job card ID');
  const body = req.body ?? {};
  const actor = getActor(req);

  const note = cleanRequiredString(body.note, 'Note', 500);
  const isPublic = body.is_public === undefined ? 0 : body.is_public ? 1 : 0;

  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const [rows] = await conn.execute('SELECT id, status FROM job_cards WHERE id = ? FOR UPDATE', [
      jobId,
    ]);
    if (rows.length === 0) {
      throw new HttpError(404, 'Job card not found.');
    }

    const [insertRes] = await conn.execute(
      `INSERT INTO job_status_history (job_card_id, from_status, to_status, note, is_public, changed_by)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [jobId, rows[0].status, rows[0].status, note, isPublic, actor]
    );

    if (isPublic === 1) {
      await conn.execute('UPDATE job_cards SET public_notes = ? WHERE id = ?', [note, jobId]);
    }

    await conn.commit();
    res.status(201).json({
      entry: {
        id: Number(insertRes.insertId),
        job_card_id: jobId,
        status: rows[0].status,
        note,
        is_public: Boolean(isPublic),
        changed_by: actor,
      },
    });
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }
});

// Itemized Parts (auto-recalculates job_cards.parts_cost)
api.post('/jobs/:id/parts', async (req, res) => {
  const jobId = parsePositiveInt(req.params.id, 'job card ID');
  const body = req.body ?? {};

  const partName = cleanRequiredString(body.part_name, 'Part name', 140);
  const partSku = cleanOptionalString(body.part_sku, 'Part SKU', 60);
  const quantity = parsePositiveInt(body.quantity ?? 1, 'quantity');
  const unitCost = cleanMoney(body.unit_cost, 'Unit cost');
  if (body.unit_cost === undefined || body.unit_cost === null || body.unit_cost === '') {
    throw new HttpError(400, 'Unit cost is required.');
  }

  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const [exists] = await conn.execute('SELECT id FROM job_cards WHERE id = ? FOR UPDATE', [
      jobId,
    ]);
    if (exists.length === 0) {
      throw new HttpError(404, 'Job card not found.');
    }

    const [insertRes] = await conn.execute(
      'INSERT INTO job_parts (job_card_id, part_name, part_sku, quantity, unit_cost) VALUES (?, ?, ?, ?, ?)',
      [jobId, partName, partSku, quantity, unitCost]
    );
    const partsCost = await recalculatePartsCost(conn, jobId);
    await conn.commit();

    const [[part]] = await pool.query('SELECT * FROM job_parts WHERE id = ? LIMIT 1', [
      insertRes.insertId,
    ]);
    const [fresh] = await pool.query('SELECT * FROM v_job_cards_board WHERE id = ? LIMIT 1', [
      jobId,
    ]);

    res.status(201).json({
      part: {
        ...part,
        id: Number(part.id),
        job_card_id: Number(part.job_card_id),
        quantity: Number(part.quantity),
        unit_cost: Number(part.unit_cost),
        line_total: Number(part.line_total),
      },
      recalculated_parts_cost: partsCost,
      job: formatJobRow(fresh[0], getBaseUrl(req)),
    });
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }
});

api.delete('/jobs/:id/parts/:partId', async (req, res) => {
  const jobId = parsePositiveInt(req.params.id, 'job card ID');
  const partId = parsePositiveInt(req.params.partId, 'part ID');

  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const [exists] = await conn.execute('SELECT id FROM job_cards WHERE id = ? FOR UPDATE', [
      jobId,
    ]);
    if (exists.length === 0) {
      throw new HttpError(404, 'Job card not found.');
    }

    const [delRes] = await conn.execute(
      'DELETE FROM job_parts WHERE id = ? AND job_card_id = ?',
      [partId, jobId]
    );
    if (delRes.affectedRows === 0) {
      throw new HttpError(404, 'Part line item not found on this job card.');
    }

    const partsCost = await recalculatePartsCost(conn, jobId);
    await conn.commit();

    const [fresh] = await pool.query('SELECT * FROM v_job_cards_board WHERE id = ? LIMIT 1', [
      jobId,
    ]);
    res.json({
      deleted: true,
      part_id: partId,
      recalculated_parts_cost: partsCost,
      job: formatJobRow(fresh[0], getBaseUrl(req)),
    });
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }
});

api.delete('/jobs/:id', async (req, res) => {
  const jobId = parsePositiveInt(req.params.id, 'job card ID');
  const [rows] = await pool.execute('SELECT id, ticket_code FROM job_cards WHERE id = ? LIMIT 1', [
    jobId,
  ]);
  if (rows.length === 0) {
    throw new HttpError(404, 'Job card not found.');
  }
  await pool.execute('DELETE FROM job_cards WHERE id = ?', [jobId]);
  res.json({ deleted: true, id: jobId, ticket_code: rows[0].ticket_code });
});

app.use('/api', api);

// Unknown /api route -> clean JSON 404 (no Express 5 bare '*' syntax)
app.use('/api', (req, _res, next) => {
  next(new HttpError(404, `API endpoint not found: ${req.method} ${req.originalUrl}`));
});

// ---------------------------------------------------------------------------
// Static Frontend Serving
// ---------------------------------------------------------------------------
app.use(express.static(PUBLIC_DIR));

// Pretty SaaS public lookup URLs: /track and /track/FXD-2026-0001
app.get('/track', (_req, res) => {
  res.sendFile(path.join(PUBLIC_DIR, 'track.html'));
});
app.get('/track/:ticketCode', (_req, res) => {
  res.sendFile(path.join(PUBLIC_DIR, 'track.html'));
});

app.use((req, res) => {
  res.status(404).send(`Not found: ${req.originalUrl}`);
});

// ---------------------------------------------------------------------------
// Centralized Error Handler (Express 5 forwards async errors automatically)
// ---------------------------------------------------------------------------
app.use((err, _req, res, _next) => {
  if (err instanceof HttpError) {
    return res.status(err.statusCode).json({
      error: err.message,
      ...(err.details ? { details: err.details } : {}),
    });
  }

  if (err && err.type === 'entity.parse.failed') {
    return res.status(400).json({ error: 'Malformed JSON in request body.' });
  }

  if (err && err.code) {
    if (err.code === 'ER_DUP_ENTRY') {
      return res.status(409).json({ error: 'Duplicate ticket code already exists.' });
    }
    if (err.code === 'ER_CHECK_CONSTRAINT_VIOLATED') {
      return res.status(400).json({
        error: 'Database constraint violation: check costs and dates.',
      });
    }
    if (err.code === 'ER_DATA_TOO_LONG') {
      return res.status(400).json({ error: 'One of the submitted fields exceeds maximum length.' });
    }
  }

  console.error('[FixDesk Error]', err);
  return res.status(500).json({
    error: NODE_ENV === 'production' ? 'Internal server error.' : err.message || 'Internal server error.',
  });
});

// ---------------------------------------------------------------------------
// Startup & Graceful Shutdown
// ---------------------------------------------------------------------------
let server;

async function startServer() {
  try {
    await pool.query('SELECT 1');
    console.log('MySQL connected (%s)', process.env.DB_NAME || 'fixdesk_db');
    server = app.listen(PORT, () => {
      console.log(`FixDesk API running at http://localhost:${PORT}`);
      console.log(`   Health check:  http://localhost:${PORT}/api/health`);
      console.log(`   Public lookup: http://localhost:${PORT}/api/public/track/FXD-2026-0002`);
    });
  } catch (err) {
    console.error('Failed to connect to MySQL:', err.message);
    process.exit(1);
  }
}

async function shutdown(signal) {
  console.log(`\nReceived ${signal}, shutting down gracefully...`);
  if (server) {
    server.close(async () => {
      await pool.end();
      process.exit(0);
    });
  } else {
    await pool.end();
    process.exit(0);
  }
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

startServer();