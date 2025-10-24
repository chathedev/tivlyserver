'use strict';

const path = require('path');
const dotenv = require('dotenv');

dotenv.config({ path: path.join(__dirname, '.env') });

const crypto = require('crypto');
const net = require('net');
const express = require('express');
const cors = require('cors');
const jwt = require('jsonwebtoken');
const Stripe = require('stripe');
const { OAuth2Client } = require('google-auth-library');
const { mkdir, readFile, writeFile, unlink, readdir } = require('fs/promises');
const nodemailer = require('nodemailer');
const matcherRouter = require('./routes/matcher');

const {
  PORT = 8080,
  JWT_SECRET,
  CLIENT_BASE_URL,
  CORS_ALLOWED_ORIGINS,
  GOOGLE_CLIENT_ID,
  GOOGLE_CLIENT_SECRET,
  STRIPE_SECRET_KEY,
  STRIPE_WEBHOOK_SECRET,
  STRIPE_PRICE_STANDARD,
  STRIPE_PRICE_PLUS,
  STRIPE_PRICE_PRO,
  STRIPE_PRICE_MAX,
  MAIL_HOST,
  MAIL_PORT,
  MAIL_SECURE,
  MAIL_USER,
  MAIL_PASS,
  MAIL_FROM,
  CORS_ALLOWED_HOSTS,
  UNLIMITED_INVITE_SECRET,
} = process.env;

const USERS_DIR = path.join(__dirname, 'users');
const AGENDAS_DIR = path.join(__dirname, 'agendas');
const UNLIMITED_INVITES_DIR = path.join(__dirname, 'invites', 'unlimited');
const GOOGLE_REDIRECT_URI = 'https://api.tivly.se/google/callback';
const TOKEN_TTL = '7d';
const STATE_TTL_MS = 5 * 60 * 1000;

if (!JWT_SECRET) {
  console.error('Missing JWT_SECRET environment variable.');
  process.exit(1);
}

const oauth2Client =
  GOOGLE_CLIENT_ID && GOOGLE_CLIENT_SECRET
    ? new OAuth2Client(GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, GOOGLE_REDIRECT_URI)
    : null;

const stripe =
  STRIPE_SECRET_KEY && STRIPE_SECRET_KEY !== 'replace-with-stripe-secret'
    ? new Stripe(STRIPE_SECRET_KEY, { apiVersion: '2024-06-20' })
    : null;

const MAIL_SECURE_BOOL = String(MAIL_SECURE ?? 'false').trim().toLowerCase() === 'true';
const MAIL_PORT_NUM = MAIL_PORT ? Number(MAIL_PORT) : 587;
const MAIL_FROM_ADDRESS = MAIL_FROM || MAIL_USER || 'Tivly <noreply@tivly.se>';
const MAX_PROTOCOL_ATTACHMENT_BYTES = 15 * 1024 * 1024;

const isNonEmptyString = (value) => typeof value === 'string' && value.trim().length > 0;
const isValidEmail = (value) => isNonEmptyString(value) && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value.trim());
const cleanEmailList = (value) =>
  (Array.isArray(value) ? value : value ? [value] : []).map((email) => email.trim()).filter(isValidEmail);
const decodeBase64 = (input) => {
  if (!isNonEmptyString(input)) return null;
  try {
    return Buffer.from(input, 'base64');
  } catch (error) {
    console.warn(`[mail] Failed to decode base64 payload: ${error.message}`);
    return null;
  }
};

// Debug mail config
console.log('[mail] 🔧 SMTP Configuration:', {
  host: MAIL_HOST,
  port: MAIL_PORT_NUM,
  secure: MAIL_SECURE_BOOL,
  user: MAIL_USER,
  pass: MAIL_PASS ? `${MAIL_PASS.substring(0, 4)}...${MAIL_PASS.substring(MAIL_PASS.length - 4)}` : 'NOT SET'
});

const mailTransport =
  MAIL_HOST && MAIL_USER && MAIL_PASS
    ? nodemailer.createTransport({
        host: MAIL_HOST,
        port: MAIL_PORT_NUM,
        secure: MAIL_SECURE_BOOL,
        auth: { user: MAIL_USER, pass: MAIL_PASS },
        connectionTimeout: 10000, // 10 seconds
        greetingTimeout: 10000,
        socketTimeout: 15000, // 15 seconds
        pool: true, // Use connection pooling
        maxConnections: 5,
        maxMessages: 100,
        tls: {
          rejectUnauthorized: true,
          minVersion: 'TLSv1.2'
        },
        // Force IPv4 to avoid IPv6 connection issues
        dnsOptions: {
          family: 4
        }
      })
    : null;

const PLAN_PRICE_MAP = {
  standard: STRIPE_PRICE_STANDARD || null,
  plus: STRIPE_PRICE_PLUS || null,
};

const PLAN_MEETING_LIMIT = {
  free: 1,
  standard: 25,
  plus: 75,
  unlimited: null,
};

const SUPPORTED_PAYMENT_METHOD_TYPES = ['card'];

const PRICE_TO_PLAN = new Map(
  Object.entries(PLAN_PRICE_MAP)
    .filter(([, priceId]) => typeof priceId === 'string' && priceId.trim().length > 0)
    .map(([plan, priceId]) => [priceId.trim(), plan]),
);

const getPlanMeetingLimit = (plan) => PLAN_MEETING_LIMIT[plan] ?? PLAN_MEETING_LIMIT.free;

const normalizeMeetingArray = (meetings) => (Array.isArray(meetings) ? meetings : []);

const resolveMeetingTimestamp = (entry) => {
  if (!entry) return 0;
  const timestamp = entry.updatedAt || entry.createdAt;
  if (!timestamp) return 0;
  const value = new Date(timestamp).getTime();
  return Number.isFinite(value) ? value : 0;
};

const sortMeetingsByRecency = (meetings) =>
  [...normalizeMeetingArray(meetings)].sort((a, b) => resolveMeetingTimestamp(b) - resolveMeetingTimestamp(a));

const normalizeMeetingUsage = (user) => {
  if (!user) return user;
  const limit = getPlanMeetingLimit(user.plan || 'free');
  const sortedMeetings = sortMeetingsByRecency(user.meetings);
  const hasFiniteLimit = Number.isFinite(limit) && limit >= 0;
  const cappedMeetings = hasFiniteLimit ? sortedMeetings.slice(0, limit) : sortedMeetings;
  user.meetings = cappedMeetings;
  const computedCount = cappedMeetings.length;
  user.meetingCount = hasFiniteLimit ? Math.min(computedCount, limit) : computedCount;
  return user;
};

const getMeetingUsage = (user) => {
  const limit = getPlanMeetingLimit(user?.plan || 'free');
  const normalizedLimit = Number.isFinite(limit) && limit >= 0 ? limit : null;
  const count = Number.isFinite(user?.meetingCount) && user.meetingCount >= 0 ? user.meetingCount : 0;
  const effectiveLimit = normalizedLimit ?? Infinity;
  const normalizedCount = Math.min(count, effectiveLimit);
  return {
    meetingCount: normalizedCount,
    meetingLimit: normalizedLimit,
    meetingSlotsRemaining: normalizedLimit === null ? null : Math.max(normalizedLimit - normalizedCount, 0),
  };
};

const capUserUsage = (user) => {
  if (!user) return user;
  normalizeMeetingUsage(user);
  return user;
};

const parseList = (value) =>
  String(value || '')
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean);

const toLower = (value) => (typeof value === 'string' ? value.toLowerCase() : value);

const allowedOriginStrings = Array.from(
  new Set([
    ...parseList(CLIENT_BASE_URL),
    ...parseList(CORS_ALLOWED_ORIGINS),
    'https://app.tivly.se',
    'https://www.harnosandshf.se',
    'https://harnosandshf.se',
  ].map(toLower)),
);

const allowedHostSuffixes = Array.from(
  new Set([
    ...parseList(CORS_ALLOWED_HOSTS),
    ...allowedOriginStrings
      .map((entry) => {
        try {
          return toLower(new URL(entry).hostname);
        } catch {
          return null;
        }
      })
      .filter(Boolean)
      .map((host) => host.split('.').slice(-2).join('.')),
    'tivly.se',
  ]
    .map(toLower)
    .filter(Boolean)),
);

const corsOriginAllowed = (origin) => {
  if (!origin || (!allowedOriginStrings.length && !allowedHostSuffixes.length)) {
    return true;
  }
  const normalizedOrigin = toLower(origin);
  if (allowedOriginStrings.includes(normalizedOrigin)) {
    return true;
  }
  try {
    const url = new URL(origin);
    const host = toLower(url.hostname);
    return allowedHostSuffixes.some((suffix) => host === suffix || host.endsWith(`.${suffix}`));
  } catch {
    // fall through to rejection
  }
  return false;
};

const corsOrigin = (origin, callback) => {
  if (corsOriginAllowed(origin)) {
    callback(null, true);
    return;
  }
  callback(new Error(`Origin ${origin} is not allowed by CORS`));
};

const corsOptions = {
  origin: corsOrigin,
  credentials: true,
  methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization', 'Accept'],
  optionsSuccessStatus: 204,
};

// Email verification code generation and sending REMOVED - Google login only

const ensureMailTransport = () => {
  if (!mailTransport) {
    const error = new Error('Mail transport is not configured.');
    error.code = 'mail_not_configured';
    throw error;
  }
};

const handleSendProtocolEmail = async (req, res) => {
  ensureMailTransport();
  const { recipients, subject, message, documentBlob, fileName } = req.body || {};

  const cleanedRecipients = cleanEmailList(recipients);
  if (!cleanedRecipients.length) {
    res.status(400).json({
      error: 'invalid_recipients',
      message: 'Provide at least one valid recipient email address.',
    });
    return;
  }

  if (!isNonEmptyString(subject)) {
    res.status(400).json({ error: 'invalid_subject', message: 'Subject is required.' });
    return;
  }

  if (!isNonEmptyString(message)) {
    res.status(400).json({ error: 'invalid_message', message: 'Message body is required.' });
    return;
  }

  const attachment = decodeBase64(documentBlob);
  if (!attachment?.length) {
    res.status(400).json({ error: 'invalid_document', message: 'Document blob must be valid base64 data.' });
    return;
  }

  if (attachment.length > MAX_PROTOCOL_ATTACHMENT_BYTES) {
    res.status(413).json({
      error: 'attachment_too_large',
      message: 'Document exceeds the 15MB attachment limit.',
    });
    return;
  }

  try {
    const info = await mailTransport.sendMail({
      from: MAIL_FROM_ADDRESS,
      to: cleanedRecipients.join(', '),
      replyTo: MAIL_FROM_ADDRESS,
      subject: subject.trim(),
      text: message.trim(),
      html: message.trim(),
      attachments: [
        {
          filename: isNonEmptyString(fileName) ? fileName.trim() : 'meeting-protocol.pdf',
          content: attachment,
        },
      ],
    });

    console.info('[mail] protocol email sent', {
      recipients: cleanedRecipients,
      messageId: info?.messageId || null,
    });

    res.json({
      ok: true,
      messageId: info?.messageId || null,
      accepted: info?.accepted || [],
      rejected: info?.rejected || [],
    });
  } catch (error) {
    console.error('[mail] protocol email send failed', { error: error?.message || error });
    if (error?.code === 'EAUTH' || /auth/i.test(error?.message || '')) {
      res.status(502).json({
        error: 'mail_auth_failed',
        message: 'Email delivery is temporarily unavailable. Please verify SMTP credentials.',
      });
      return;
    }

    res.status(502).json({
      error: 'mail_send_failed',
      message: 'Unable to send email right now. Please try again later.',
    });
  }
};

const app = express();

// Enhanced CORS middleware - ensures headers are always set
app.use((req, res, next) => {
  const originHeader = req.headers.origin;
  const allowed = originHeader && corsOriginAllowed(originHeader);
  
  if (allowed) {
    res.header('Access-Control-Allow-Origin', originHeader);
    res.header('Access-Control-Allow-Credentials', 'true');
    res.header('Vary', 'Origin');
    const requestHeaders = req.headers['access-control-request-headers'];
    const requestMethod = req.headers['access-control-request-method'];
    res.header(
      'Access-Control-Allow-Headers',
      requestHeaders || 'Authorization, Content-Type, Accept',
    );
    res.header(
      'Access-Control-Allow-Methods',
      requestMethod || 'GET,POST,PUT,PATCH,DELETE,OPTIONS',
    );
  }
  
  // Handle preflight OPTIONS requests
  if (req.method === 'OPTIONS') {
    if (originHeader && !allowed) {
      res.status(403).end();
      return;
    }
    res.status(204).end();
    return;
  }
  
  next();
});

// Apply cors middleware as well for comprehensive coverage
app.use(cors(corsOptions));
const jsonParser = express.json({ limit: '20mb' });
const rawParser = express.raw({ type: 'application/json' });
app.use((req, res, next) =>
  req.originalUrl === '/stripe/webhook' ? rawParser(req, res, next) : jsonParser(req, res, next),
);

const pendingStates = new Map();

const asyncRoute = (handler) => (req, res, next) => Promise.resolve(handler(req, res, next)).catch(next);

const sanitizeEmail = (value) => {
  if (typeof value !== 'string') return null;
  const email = value.trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return null;
  return email;
};

const dedupeStrings = (values = []) => Array.from(new Set(values.filter(Boolean)));

const normalizeIpValue = (raw) => {
  if (!raw) return null;
  let value = Array.isArray(raw) ? raw[0] : raw;
  if (typeof value !== 'string') value = String(value || '');
  value = value.trim();
  if (!value) return null;
  if (value.includes(',')) value = value.split(',')[0].trim();
  if (/for=/i.test(value)) {
    const match = value.match(/for=\"?([^;\"\s]+)\"?/i);
    if (match) value = match[1];
  }
  if (value.startsWith('[') && value.endsWith(']')) value = value.slice(1, -1);
  if (value.startsWith('::ffff:')) value = value.slice(7);
  return net.isIP(value) ? value : null;
};

const FORWARDED_IP_HEADERS = [
  'cf-connecting-ip',        // Cloudflare - check first
  'x-client-ip',             // Custom header from frontend
  'x-real-ip',               // Nginx proxy
  'x-forwarded-for',         // Standard proxy header
  'true-client-ip',          // Akamai
  'fastly-client-ip',        // Fastly CDN
  'forwarded',               // RFC 7239
  'x-cluster-client-ip',     // GCP
];

const extractClientIp = (req) => {
  for (const header of FORWARDED_IP_HEADERS) {
    const value = req.headers?.[header];
    const ip = header === 'forwarded' ? normalizeIpValue(value) : normalizeIpValue(value);
    if (ip) return ip;
  }
  if (req.ip) {
    const ip = normalizeIpValue(req.ip);
    if (ip) return ip;
  }
  const socketIp =
    req.connection?.remoteAddress || req.socket?.remoteAddress || req.connection?.socket?.remoteAddress;
  return normalizeIpValue(socketIp);
};

const listUserFiles = async () => {
  try {
    await ensureUsersDir();
    const entries = await readdir(USERS_DIR);
    return entries.filter((entry) => entry.endsWith('.json'));
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
};

const findUserByIp = async (ip, excludeEmail) => {
  const normalized = normalizeIpValue(ip);
  if (!normalized) return null;
  const files = await listUserFiles();
  for (const name of files) {
    try {
      const raw = await readFile(path.join(USERS_DIR, name), 'utf8');
      const data = JSON.parse(raw);
      const email = sanitizeEmail(data.email);
      if (excludeEmail && email === excludeEmail) continue;
      const ips = dedupeStrings(
        [
          ...(Array.isArray(data.ipAddresses) ? data.ipAddresses : []),
          data.primaryIp,
          data.lastIp,
        ].map(normalizeIpValue),
      );
      if (ips.includes(normalized)) return email || name.replace(/\.json$/i, '');
    } catch (error) {
      console.error('[ip-check] Failed to inspect user file', name, error);
    }
  }
  return null;
};

const findUserByDevice = async (deviceId, excludeEmail) => {
  const normalized = sanitizeDeviceId(deviceId);
  if (!normalized) return null;
  const files = await listUserFiles();
  for (const name of files) {
    try {
      const raw = await readFile(path.join(USERS_DIR, name), 'utf8');
      const data = JSON.parse(raw);
      const email = sanitizeEmail(data.email);
      if (excludeEmail && email === excludeEmail) continue;
      const devices = normalizeDeviceList([
        ...(Array.isArray(data.deviceIds) ? data.deviceIds : []),
        data.primaryDevice,
        data.lastDevice,
      ]);
      if (devices.includes(normalized)) return email || name.replace(/\.json$/i, '');
    } catch (error) {
      console.error('[device-check] Failed to inspect user file', name, error);
    }
  }
  return null;
};

const findUserByBrowser = async (browserId, excludeEmail) => {
  const normalized = sanitizeBrowserId(browserId);
  if (!normalized) return null;
  const files = await listUserFiles();
  for (const name of files) {
    try {
      const raw = await readFile(path.join(USERS_DIR, name), 'utf8');
      const data = JSON.parse(raw);
      const email = sanitizeEmail(data.email);
      if (excludeEmail && email === excludeEmail) continue;
      const plan = normalizePlan(data.plan) || 'free';
      const browsers = normalizeBrowserList([
        ...(Array.isArray(data.browserIds) ? data.browserIds : []),
        data.primaryBrowserId,
        data.lastBrowserId,
      ]);
      if (browsers.includes(normalized))
        return { email: email || name.replace(/\.json$/i, ''), plan };
    } catch (error) {
      console.error('[browser-check] Failed to inspect user file', name, error);
    }
  }
  return null;
};

const MAX_TRACKED_IPS = 10;

const registerUserIp = (user, ip) => {
  const normalized = normalizeIpValue(ip);
  if (!normalized || !user) return false;
  if (!Array.isArray(user.ipAddresses)) user.ipAddresses = [];
  const before = user.ipAddresses.slice();
  if (!user.ipAddresses.includes(normalized)) user.ipAddresses.unshift(normalized);
  user.ipAddresses = dedupeStrings(user.ipAddresses).slice(0, MAX_TRACKED_IPS);
  if (!user.primaryIp) user.primaryIp = normalized;
  user.lastIp = normalized;
  const changed =
    user.ipAddresses.length !== before.length ||
    user.ipAddresses.some((value, index) => before[index] !== value) ||
    user.primaryIp === normalized ||
    user.lastIp === normalized;
  return changed;
};


const sanitizeDeviceId = (value) => {
  if (!value) return null;
  let deviceId = Array.isArray(value) ? value[0] : value;
  if (typeof deviceId !== 'string') deviceId = String(deviceId || '');
  deviceId = deviceId.trim();
  if (!deviceId) return null;
  if (deviceId.length > 256) deviceId = deviceId.slice(0, 256);
  return deviceId;
};

const extractDeviceId = (req) =>
  sanitizeDeviceId(req.headers['x-device-id'] || req.body?.deviceId || req.query?.deviceId);

const DEVICE_TRACK_LIMIT = 20;

const normalizeDeviceList = (devices) =>
  dedupeStrings((Array.isArray(devices) ? devices : []).map(sanitizeDeviceId).filter(Boolean)).slice(
    0,
    DEVICE_TRACK_LIMIT,
  );

const registerUserDevice = (user, deviceId) => {
  const normalized = sanitizeDeviceId(deviceId);
  if (!normalized || !user) return false;
  if (!Array.isArray(user.deviceIds)) user.deviceIds = [];
  const before = user.deviceIds.slice();
  if (!user.deviceIds.includes(normalized)) user.deviceIds.unshift(normalized);
  user.deviceIds = normalizeDeviceList(user.deviceIds);
  if (!user.primaryDevice) user.primaryDevice = normalized;
  user.lastDevice = normalized;
  return (
    before.length !== user.deviceIds.length ||
    user.deviceIds.some((value, index) => before[index] !== value) ||
    user.primaryDevice === normalized ||
    user.lastDevice === normalized
  );
};

const sanitizeBrowserId = (value) => {
  if (!value) return null;
  let browserId = Array.isArray(value) ? value[0] : value;
  if (typeof browserId !== 'string') browserId = String(browserId || '');
  browserId = browserId.trim();
  if (!browserId) return null;
  if (browserId.length > 256) browserId = browserId.slice(0, 256);
  return browserId;
};

const extractBrowserId = (req) =>
  sanitizeBrowserId(req.headers['x-browser-id'] || req.body?.browserId || req.query?.browserId);

const BROWSER_TRACK_LIMIT = 20;

const normalizeBrowserList = (values) =>
  dedupeStrings((Array.isArray(values) ? values : []).map(sanitizeBrowserId).filter(Boolean)).slice(
    0,
    BROWSER_TRACK_LIMIT,
  );

const registerUserBrowser = (user, browserId) => {
  const normalized = sanitizeBrowserId(browserId);
  if (!normalized || !user) return false;
  if (!Array.isArray(user.browserIds)) user.browserIds = [];
  const before = user.browserIds.slice();
  if (!user.browserIds.includes(normalized)) user.browserIds.unshift(normalized);
  user.browserIds = normalizeBrowserList(user.browserIds);
  if (!user.primaryBrowserId) user.primaryBrowserId = normalized;
  user.lastBrowserId = normalized;
  return (
    before.length !== user.browserIds.length ||
    user.browserIds.some((value, index) => before[index] !== value) ||
    user.primaryBrowserId === normalized ||
    user.lastBrowserId === normalized
  );
};

const allowedRedirect = (value) => {
  if (!value || typeof value !== 'string') return null;
  try {
    const target = new URL(value);
    if (CLIENT_BASE_URL) {
      const allowed = new URL(CLIENT_BASE_URL);
      if (target.origin !== allowed.origin) return null;
    }
    return target.toString();
  } catch {
    return null;
  }
};

const userFilePath = (email) => path.join(USERS_DIR, `${email.replace(/[^a-z0-9@._-]/g, '_')}.json`);

const ensureUsersDir = () => mkdir(USERS_DIR, { recursive: true });

const applyUserDefaults = (user) => {
  if (!user) return null;
  if (!user.plan) user.plan = 'free';
  if (user.plan === 'test') user.plan = 'free';
  if (user.plan === 'pro') user.plan = 'standard';
  if (user.plan === 'max') user.plan = 'plus';
  if (typeof user.plan === 'string') {
    const loweredPlan = user.plan.toLowerCase();
    if (['unlimited', 'lifetime', 'infinite', 'invite', 'invited'].includes(loweredPlan)) {
      user.plan = 'unlimited';
    }
  }
  user.meetingCount = Number.isInteger(user.meetingCount) ? user.meetingCount : Number(user.meetingCount || 0);
  if (!Number.isInteger(user.meetingCount)) user.meetingCount = 0;
  user.paymentStatus = user.paymentStatus || 'unpaid';
  user.googleId = user.googleId || null;
  user.lastLoginAt = user.lastLoginAt || null;
  // Google users are always verified
  user.isVerified = true;
  if (!Array.isArray(user.folders)) user.folders = [];
  
  // Ensure __Trash folder exists for all users
  const hasTrashFolder = user.folders.some(folder => folder.name === '__Trash');
  if (!hasTrashFolder) {
    user.folders.push({
      id: crypto.randomUUID(),
      name: '__Trash',
      color: null,
      icon: '🗑️',
      sortOrder: 999,
      metadata: { systemFolder: true },
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
  }
  
  if (!Array.isArray(user.meetings)) user.meetings = [];
  const ipList = Array.isArray(user.ipAddresses) ? user.ipAddresses.map(normalizeIpValue) : [];
  user.ipAddresses = dedupeStrings(ipList).filter(Boolean).slice(0, MAX_TRACKED_IPS);
  const lastIp = normalizeIpValue(user.lastIp);
  if (lastIp && !user.ipAddresses.includes(lastIp)) user.ipAddresses.unshift(lastIp);
  user.ipAddresses = dedupeStrings(user.ipAddresses).filter(Boolean).slice(0, MAX_TRACKED_IPS);
  const primaryIp = normalizeIpValue(user.primaryIp);
  user.primaryIp = primaryIp || user.ipAddresses[0] || null;
  user.lastIp = lastIp || user.ipAddresses[0] || null;
  const deviceList = normalizeDeviceList(user.deviceIds);
  const lastDevice = sanitizeDeviceId(user.lastDevice);
  if (lastDevice && !deviceList.includes(lastDevice)) deviceList.unshift(lastDevice);
  user.deviceIds = normalizeDeviceList(deviceList);
  user.primaryDevice = sanitizeDeviceId(user.primaryDevice) || user.deviceIds[0] || null;
  user.lastDevice = lastDevice || user.deviceIds[0] || null;
  const browserList = normalizeBrowserList(user.browserIds);
  const lastBrowser = sanitizeBrowserId(user.lastBrowserId);
  if (lastBrowser && !browserList.includes(lastBrowser)) browserList.unshift(lastBrowser);
  user.browserIds = normalizeBrowserList(browserList);
  user.primaryBrowserId = sanitizeBrowserId(user.primaryBrowserId) || user.browserIds[0] || null;
  user.lastBrowserId = lastBrowser || user.browserIds[0] || null;
  if (!user.stripe) {
    user.stripe = {
      customerId: null,
      subscriptionId: null,
      priceId: null,
      lastEventId: null,
      lastSyncAt: null,
      cancelAtPeriodEnd: false,
    };
  } else {
    user.stripe.customerId = user.stripe.customerId || null;
    user.stripe.subscriptionId = user.stripe.subscriptionId || null;
    user.stripe.priceId = user.stripe.priceId || null;
    user.stripe.lastEventId = user.stripe.lastEventId || null;
    user.stripe.lastSyncAt = user.stripe.lastSyncAt || null;
    user.stripe.cancelAtPeriodEnd = Boolean(user.stripe.cancelAtPeriodEnd);
  }
  if (user.unlimitedInvite && typeof user.unlimitedInvite === 'object') {
    user.unlimitedInvite = {
      tokenHash: typeof user.unlimitedInvite.tokenHash === 'string' ? user.unlimitedInvite.tokenHash : null,
      issuedBy: typeof user.unlimitedInvite.issuedBy === 'string' ? user.unlimitedInvite.issuedBy : null,
      note: typeof user.unlimitedInvite.note === 'string' ? user.unlimitedInvite.note : null,
      redeemedAt: typeof user.unlimitedInvite.redeemedAt === 'string' ? user.unlimitedInvite.redeemedAt : null,
    };
  } else {
    user.unlimitedInvite = null;
  }
  return capUserUsage(user);
};

const baseUser = (email) =>
  applyUserDefaults({
    email,
    passwordHash: null,
    plan: 'free',
    meetingCount: 0,
    paymentStatus: 'unpaid',
    googleId: null,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    lastLoginAt: null,
    isVerified: true, // Google users are always verified
    primaryIp: null,
    lastIp: null,
    ipAddresses: [],
    primaryDevice: null,
    lastDevice: null,
    deviceIds: [],
    primaryBrowserId: null,
    lastBrowserId: null,
    browserIds: [],
    folders: [],
    meetings: [],
    unlimitedInvite: null,
    stripe: {
      customerId: null,
      subscriptionId: null,
      priceId: null,
      lastEventId: null,
      lastSyncAt: null,
      cancelAtPeriodEnd: false,
    },
  });

const loadUser = async (email) => {
  try {
    const raw = await readFile(userFilePath(email), 'utf8');
    return applyUserDefaults(JSON.parse(raw));
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
};

const persistUser = async (user) => {
  applyUserDefaults(user);
  await ensureUsersDir();
  if (!user.createdAt) user.createdAt = new Date().toISOString();
  user.updatedAt = new Date().toISOString();
  await writeFile(userFilePath(user.email), JSON.stringify(user, null, 2));
  return user;
};

const presentUser = (user) => {
  const {
    passwordHash,
    ...safe
  } = user;
  return safe;
};

const issueToken = (user) => jwt.sign({ email: user.email }, JWT_SECRET, { expiresIn: TOKEN_TTL });

const sendAuthResponse = (res, user) => res.json({ token: issueToken(user), user: presentUser(user) });

const pruneStates = () => {
  const now = Date.now();
  for (const [key, entry] of pendingStates.entries()) {
    if (now - entry.createdAt > STATE_TTL_MS) pendingStates.delete(key);
  }
};

const normalizePlan = (value) => {
  if (value === undefined || value === null) return null;
  const raw = value.toString().trim();
  if (!raw) return null;
  const lowered = raw.toLowerCase();
  if (['free', 'test', 'starter', 'basic'].includes(lowered)) return 'free';
  if (['standard', 'pro', 'standard_plan', 'standard-plan'].includes(lowered)) return 'standard';
  if (['plus', 'max', 'plus_plan', 'plus-plan'].includes(lowered)) return 'plus';
  const priceMatched = PRICE_TO_PLAN.get(raw) || PRICE_TO_PLAN.get(lowered);
  if (priceMatched) return priceMatched;
  return null;
};

const priceForPlan = (plan) => PLAN_PRICE_MAP[plan] || null;

const ensureStripeCustomer = async (user) => {
  if (!stripe) throw new Error('Stripe is not configured.');
  if (user.stripe?.customerId) return user;
  const customer = await stripe.customers.create({
    email: user.email,
    metadata: { email: user.email },
  });
  user.stripe = {
    ...user.stripe,
    customerId: customer.id,
    subscriptionId: user.stripe?.subscriptionId || null,
    priceId: user.stripe?.priceId || null,
  };
  await persistUser(user);
  return user;
};

const fetchStripeCustomerEmail = async (customerId) => {
  if (!stripe || !customerId) return null;
  try {
    const customer =
      typeof customerId === 'string' ? await stripe.customers.retrieve(customerId) : customerId;
    return sanitizeEmail(customer?.email);
  } catch (error) {
    console.warn(`[stripe] Unable to fetch customer ${customerId}: ${error.message}`);
    return null;
  }
};

const mapPriceToPlan = (priceId) => {
  if (!priceId) return null;
  const trimmed = String(priceId).trim();
  return (
    PRICE_TO_PLAN.get(trimmed) ||
    PRICE_TO_PLAN.get(trimmed.toLowerCase()) ||
    normalizePlan(trimmed)
  );
};

const shouldSyncSubscription = (user) => {
  if (!stripe) return false;
  const subscriptionId = user?.stripe?.subscriptionId;
  if (!subscriptionId) return false;
  const status = (user?.paymentStatus || '').toLowerCase();
  const needsStatus =
    !status || ['incomplete', 'incomplete_expired', 'past_due', 'unpaid'].includes(status);
  if (needsStatus) return true;
  const lastSyncAt = user?.stripe?.lastSyncAt ? Date.parse(user.stripe.lastSyncAt) : 0;
  const MAX_AGE_MS = 6 * 60 * 60 * 1000; // 6 hours
  return !lastSyncAt || Date.now() - lastSyncAt > MAX_AGE_MS;
};

const syncStripeSubscription = async (user) => {
  if (!shouldSyncSubscription(user)) return user;
  try {
    const subscription = await stripe.subscriptions.retrieve(user.stripe.subscriptionId, {
      expand: ['items.data.price'],
    });
    const price = subscription.items?.data?.[0]?.price || null;
    const plan =
      normalizePlan(subscription.metadata?.plan) ||
      normalizePlan(price?.metadata?.plan) ||
      mapPriceToPlan(price?.id);
    const paymentStatus = subscription.status || user.paymentStatus;
    if (!user.stripe) user.stripe = {};
    user.stripe.customerId = subscription.customer || user.stripe.customerId || null;
    user.stripe.priceId = price?.id || user.stripe.priceId || null;
    user.stripe.subscriptionId = subscription.id || user.stripe.subscriptionId || null;
    user.stripe.lastSyncAt = new Date().toISOString();

    if (paymentStatus && paymentStatus !== 'incomplete') {
      user.plan = plan || user.plan;
    }
    if (paymentStatus) user.paymentStatus = paymentStatus;

    capUserUsage(user);
    await persistUser(user);
  } catch (error) {
    console.error('[stripe] subscription sync failed', error);
    if (error?.code === 'resource_missing' || error?.statusCode === 404) {
      if (user.stripe) {
        user.stripe.subscriptionId = null;
        user.stripe.priceId = null;
        user.stripe.lastSyncAt = new Date().toISOString();
      }
      await persistUser(user);
    }
  }
  return user;
};

const cancelStripeSubscription = async (user, { atPeriodEnd = true } = {}) => {
  if (!stripe || !user?.stripe?.subscriptionId) return null;
  try {
    let subscription;
    if (atPeriodEnd) {
      subscription = await stripe.subscriptions.update(user.stripe.subscriptionId, {
        cancel_at_period_end: true,
        billing_cycle_anchor: 'unchanged',
      });
    } else {
      subscription = await stripe.subscriptions.cancel(user.stripe.subscriptionId);
    }

    if (!user.stripe) user.stripe = {};
    user.stripe.subscriptionId = subscription.id || user.stripe.subscriptionId || null;
    user.stripe.priceId =
      subscription.items?.data?.[0]?.price?.id || user.stripe.priceId || null;
    user.stripe.lastSyncAt = new Date().toISOString();
    user.stripe.cancelAtPeriodEnd = Boolean(subscription.cancel_at_period_end);
    user.paymentStatus = subscription.status || user.paymentStatus;

    if (!atPeriodEnd) {
      user.plan = 'free';
      user.stripe.subscriptionId = null;
      user.stripe.priceId = null;
      user.stripe.cancelAtPeriodEnd = false;
    }

    capUserUsage(user);
    await persistUser(user);
    return subscription;
  } catch (error) {
    console.error('[stripe] subscription cancellation failed', error);
    if (error?.type === 'StripeInvalidRequestError' && error?.raw?.message?.includes('incomplete_expired')) {
      if (!user.stripe) user.stripe = {};
      user.stripe.subscriptionId = null;
      user.stripe.priceId = null;
      user.stripe.cancelAtPeriodEnd = false;
      user.paymentStatus = 'canceled';
      user.plan = 'free';
      capUserUsage(user);
      await persistUser(user);
      return null;
    }
    throw error;
  }
};

const terminateAccountData = async (user) => {
  const outcome = {
    subscriptionCancelled: false,
    customerDeleted: false,
    dataDeleted: false,
    errors: [],
  };

  if (stripe && user?.stripe?.subscriptionId) {
    try {
      await cancelStripeSubscription(user, { atPeriodEnd: false });
      outcome.subscriptionCancelled = true;
    } catch (error) {
      outcome.errors.push({ step: 'cancel_subscription', message: error?.message });
    }
  }

  if (stripe && user?.stripe?.customerId) {
    try {
      await stripe.customers.del(user.stripe.customerId);
      outcome.customerDeleted = true;
    } catch (error) {
      console.error('[account] failed to delete customer', error);
      outcome.errors.push({ step: 'delete_customer', message: error?.message });
    }
  }

  const filePath = userFilePath(user.email);
  try {
    await unlink(filePath);
    outcome.dataDeleted = true;
  } catch (error) {
    if (error.code !== 'ENOENT') {
      console.error('[account] failed to delete user file', error);
      outcome.errors.push({ step: 'delete_file', message: error?.message });
    } else {
      outcome.dataDeleted = true;
    }
  }

  return outcome;
};

const markPaidPlan = async ({
  email,
  plan,
  customerId,
  subscriptionId,
  priceId,
  paymentStatus,
  eventId,
  cancelAtPeriodEnd = false,
}) => {
  const normalizedEmail = sanitizeEmail(email);
  if (!normalizedEmail) return null;
  let user = (await loadUser(normalizedEmail)) || baseUser(normalizedEmail);
  if (eventId && user.stripe?.lastEventId === eventId) return user;
  const normalizedPlan =
    normalizePlan(plan) || mapPriceToPlan(priceId) || user.plan || 'free';
  const normalizedPaymentStatus = paymentStatus || 'paid';
  if (normalizedPaymentStatus !== 'incomplete') {
    user.plan = normalizedPlan;
  }
  user.paymentStatus = normalizedPaymentStatus;
  user.stripe = {
    ...user.stripe,
    customerId: customerId || user.stripe?.customerId || null,
    subscriptionId: subscriptionId ?? user.stripe?.subscriptionId ?? null,
    priceId: priceId ?? user.stripe?.priceId ?? null,
    lastEventId: eventId || user.stripe?.lastEventId || null,
    cancelAtPeriodEnd: Boolean(cancelAtPeriodEnd),
  };
  user.lastPaymentAt = new Date().toISOString();
  capUserUsage(user);
  await persistUser(user);
  return user;
};

const isUuid = (value) =>
  typeof value === 'string' &&
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);

const ensureId = (value) => {
  if (isUuid(value)) return value;
  return crypto.randomUUID();
};

const cleanNullableString = (value) => {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length ? trimmed : null;
};

const normalizeIsoDate = (value) => {
  const stringValue = cleanNullableString(value);
  if (!stringValue) return null;
  const date = new Date(stringValue);
  const timestamp = date.getTime();
  if (!Number.isFinite(timestamp)) return null;
  return new Date(timestamp).toISOString();
};

const UNLIMITED_INVITE_TOKEN_BYTES = 32;

const toBase64Url = (buffer) =>
  buffer
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '');

const generateUnlimitedInviteToken = () => toBase64Url(crypto.randomBytes(UNLIMITED_INVITE_TOKEN_BYTES));

const normalizeInviteToken = (value) => {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (!/^[A-Za-z0-9_-]{16,128}$/.test(trimmed)) return null;
  return trimmed;
};

const hashInviteToken = (token) => {
  const normalized = normalizeInviteToken(token);
  if (!normalized) return null;
  return crypto.createHash('sha256').update(normalized).digest('hex');
};

const ensureUnlimitedInviteDir = () => mkdir(UNLIMITED_INVITES_DIR, { recursive: true });

const unlimitedInviteFilePath = (token) => {
  const normalized = normalizeInviteToken(token);
  if (!normalized) throw new Error('invalid_invite_token');
  return path.join(UNLIMITED_INVITES_DIR, `${normalized}.json`);
};

const normalizeInviteUses = (uses) => {
  if (!Array.isArray(uses)) return [];
  return uses
    .map((entry) => {
      const email = sanitizeEmail(entry?.email);
      if (!email) return null;
      const usedAt = normalizeIsoDate(entry?.usedAt) || new Date().toISOString();
      return { email, usedAt };
    })
    .filter(Boolean);
};

const loadUnlimitedInvite = async (token) => {
  const normalized = normalizeInviteToken(token);
  if (!normalized) return null;
  try {
    const raw = await readFile(unlimitedInviteFilePath(normalized), 'utf8');
    const invite = JSON.parse(raw);
    invite.token = normalizeInviteToken(invite.token) || normalized;
    invite.maxUses = Number.isInteger(invite.maxUses) && invite.maxUses > 0 ? invite.maxUses : 1;
    invite.uses = normalizeInviteUses(invite.uses);
    invite.createdAt = normalizeIsoDate(invite.createdAt) || new Date().toISOString();
    invite.expiresAt = normalizeIsoDate(invite.expiresAt);
    invite.note = cleanNullableString(invite.note);
    invite.issuedBy = cleanNullableString(invite.issuedBy);
    invite.lastUsedAt = normalizeIsoDate(invite.lastUsedAt);
    invite.lastUsedBy = sanitizeEmail(invite.lastUsedBy);
    return invite;
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
};

const saveUnlimitedInvite = async (invite) => {
  const normalized = normalizeInviteToken(invite?.token);
  if (!normalized) throw new Error('invalid_invite_token');
  const record = {
    token: normalized,
    createdAt: normalizeIsoDate(invite?.createdAt) || new Date().toISOString(),
    issuedBy: cleanNullableString(invite?.issuedBy),
    note: cleanNullableString(invite?.note),
    expiresAt: normalizeIsoDate(invite?.expiresAt),
    maxUses: Number.isInteger(invite?.maxUses) && invite.maxUses > 0 ? invite.maxUses : 1,
    uses: normalizeInviteUses(invite?.uses),
    lastUsedAt: normalizeIsoDate(invite?.lastUsedAt),
    lastUsedBy: sanitizeEmail(invite?.lastUsedBy),
  };
  await ensureUnlimitedInviteDir();
  await writeFile(unlimitedInviteFilePath(normalized), JSON.stringify(record, null, 2));
  return record;
};

const inviteIsExpired = (invite, nowMs = Date.now()) => {
  if (!invite?.expiresAt) return false;
  const expires = new Date(invite.expiresAt).getTime();
  return Number.isFinite(expires) && expires < nowMs;
};

const summarizeUnlimitedInvite = (invite) => {
  if (!invite) return null;
  const limit = Number.isInteger(invite.maxUses) && invite.maxUses > 0 ? invite.maxUses : 1;
  const uses = normalizeInviteUses(invite.uses);
  const remainingUses = Math.max(limit - uses.length, 0);
  const expired = inviteIsExpired(invite);
  return {
    token: invite.token,
    note: cleanNullableString(invite.note),
    issuedBy: cleanNullableString(invite.issuedBy),
    createdAt: normalizeIsoDate(invite.createdAt),
    expiresAt: normalizeIsoDate(invite.expiresAt),
    maxUses: limit,
    usesCount: uses.length,
    remainingUses,
    expired,
    valid: !expired && remainingUses > 0,
    lastUsedAt: normalizeIsoDate(invite.lastUsedAt),
  };
};

const createUnlimitedInviteRecord = async ({ issuedBy = null, note = null, maxUses = 1, expiresAt = null } = {}) => {
  const token = generateUnlimitedInviteToken();
  const record = {
    token,
    createdAt: new Date().toISOString(),
    issuedBy: cleanNullableString(issuedBy),
    note: cleanNullableString(note),
    maxUses: Number.isInteger(maxUses) && maxUses > 0 ? maxUses : 1,
    uses: [],
    expiresAt: normalizeIsoDate(expiresAt),
    lastUsedAt: null,
    lastUsedBy: null,
  };
  await saveUnlimitedInvite(record);
  return summarizeUnlimitedInvite(record);
};

const getUnlimitedInviteStatus = async (token) => {
  const invite = await loadUnlimitedInvite(token);
  if (!invite) return null;
  return summarizeUnlimitedInvite(invite);
};

const redeemUnlimitedInvite = async (token, email) => {
  const normalizedEmail = sanitizeEmail(email);
  if (!normalizedEmail) return { ok: false, reason: 'invalid_email' };
  const invite = await loadUnlimitedInvite(token);
  if (!invite) return { ok: false, reason: 'invalid_token' };
  if (inviteIsExpired(invite)) {
    return { ok: false, reason: 'expired', invite: summarizeUnlimitedInvite(invite) };
  }
  const limit = Number.isInteger(invite.maxUses) && invite.maxUses > 0 ? invite.maxUses : 1;
  const uses = normalizeInviteUses(invite.uses);
  const existingIndex = uses.findIndex((entry) => entry.email === normalizedEmail);
  if (existingIndex === -1 && uses.length >= limit) {
    return { ok: false, reason: 'exhausted', invite: summarizeUnlimitedInvite({ ...invite, uses }) };
  }
  const nowIso = new Date().toISOString();
  if (existingIndex === -1) {
    uses.push({ email: normalizedEmail, usedAt: nowIso });
  } else {
    uses[existingIndex] = { email: normalizedEmail, usedAt: nowIso };
  }
  const updatedInvite = {
    ...invite,
    uses,
    lastUsedAt: nowIso,
    lastUsedBy: normalizedEmail,
  };
  await saveUnlimitedInvite(updatedInvite);
  return { ok: true, invite: summarizeUnlimitedInvite(updatedInvite) };
};

const inviteErrorMessage = (reason) => {
  switch (reason) {
    case 'expired':
      return 'Invite link has expired. Request a new one from the team.';
    case 'exhausted':
      return 'This invite has already been used the maximum number of times.';
    case 'invalid_email':
      return 'Unable to redeem invite without a valid email address.';
    case 'invalid_token':
    default:
      return 'Invite link is invalid.';
  }
};

const sendInviteRedemptionError = (res, reason, inviteSummary = null) => {
  const statusMap = {
    expired: 410,
    exhausted: 409,
    invalid_email: 400,
    invalid_token: 400,
  };
  const status = statusMap[reason] || 400;
  res.status(status).json({
    error: `unlimited_invite_${reason}`,
    message: inviteErrorMessage(reason),
    invite: inviteSummary,
  });
};

const sanitizeFolder = (payload = {}) => {
  const nowIso = new Date().toISOString();
  const id = ensureId(payload.id);
  const nameSource = payload.name ?? payload.title ?? 'Untitled Folder';
  const folder = {
    id,
    name: String(nameSource || 'Untitled Folder').trim() || 'Untitled Folder',
    color: cleanNullableString(payload.color),
    icon: cleanNullableString(payload.icon),
    sortOrder:
      Number.isFinite(payload.sortOrder) || Number.isInteger(payload.sortOrder)
        ? Number(payload.sortOrder)
        : null,
    metadata: typeof payload.metadata === 'object' && payload.metadata ? payload.metadata : {},
    createdAt: cleanNullableString(payload.createdAt) || nowIso,
    updatedAt: nowIso,
  };
  return folder;
};

const mergeFolder = (folder, updates = {}) => {
  if ('name' in updates || 'title' in updates) {
    const nameSource = updates.name ?? updates.title;
    if (nameSource) folder.name = String(nameSource).trim() || folder.name;
  }
  if ('color' in updates) folder.color = cleanNullableString(updates.color);
  if ('icon' in updates) folder.icon = cleanNullableString(updates.icon);
  if ('sortOrder' in updates) {
    folder.sortOrder =
      Number.isFinite(updates.sortOrder) || Number.isInteger(updates.sortOrder)
        ? Number(updates.sortOrder)
        : folder.sortOrder;
  }
  if ('metadata' in updates && typeof updates.metadata === 'object' && updates.metadata) {
    folder.metadata = { ...folder.metadata, ...updates.metadata };
  }
  folder.updatedAt = new Date().toISOString();
  return folder;
};

const sanitizeMeeting = (payload = {}, { defaultFolderId = null } = {}) => {
  const nowIso = new Date().toISOString();
  const id = ensureId(payload.id);
  const normalizedFolderId = cleanNullableString(payload.folderId) || defaultFolderId;
  const meeting = {
    id,
    folderId: normalizedFolderId,
    title: cleanNullableString(payload.title) || 'Untitled Meeting',
    subtitle: cleanNullableString(payload.subtitle),
    notes: cleanNullableString(payload.notes),
    summary: cleanNullableString(payload.summary),
    transcript: cleanNullableString(payload.transcript),
    status: cleanNullableString(payload.status) || 'draft',
    durationSeconds: Number.isFinite(payload.durationSeconds)
      ? Number(payload.durationSeconds)
      : null,
    meetingAt: cleanNullableString(payload.meetingAt) || nowIso,
    createdAt: cleanNullableString(payload.createdAt) || nowIso,
    updatedAt: nowIso,
    metadata: typeof payload.metadata === 'object' && payload.metadata ? payload.metadata : {},
    participants: Array.isArray(payload.participants) ? payload.participants : [],
    agenda: cleanNullableString(payload.agenda),
    actionItems: Array.isArray(payload.actionItems) ? payload.actionItems : [],
    attachments: Array.isArray(payload.attachments) ? payload.attachments : [],
  };
  if (payload.content && typeof payload.content === 'object') {
    meeting.content = payload.content;
  } else if (cleanNullableString(payload.content)) {
    meeting.content = payload.content;
  }
  if (payload.highlights && typeof payload.highlights === 'object') {
    meeting.highlights = payload.highlights;
  }
  if (payload.extra && typeof payload.extra === 'object') {
    meeting.extra = payload.extra;
  }
  return meeting;
};

const mergeMeeting = (meeting, updates = {}) => {
  const maybeSetString = (key, sourceKey = key) => {
    if (sourceKey in updates) {
      const value = cleanNullableString(updates[sourceKey]);
      meeting[key] = value !== null ? value : meeting[key];
    }
  };

  maybeSetString('title');
  maybeSetString('subtitle');
  maybeSetString('notes');
  maybeSetString('summary');
  maybeSetString('transcript');
  maybeSetString('status');
  maybeSetString('meetingAt');
  maybeSetString('agenda');

  if ('folderId' in updates) {
    meeting.folderId = cleanNullableString(updates.folderId);
  }
  if ('durationSeconds' in updates) {
    const duration = Number(updates.durationSeconds);
    if (!Number.isNaN(duration) && duration >= 0) meeting.durationSeconds = duration;
  }
  if ('participants' in updates && Array.isArray(updates.participants)) {
    meeting.participants = updates.participants;
  }
  if ('actionItems' in updates && Array.isArray(updates.actionItems)) {
    meeting.actionItems = updates.actionItems;
  }
  if ('attachments' in updates && Array.isArray(updates.attachments)) {
    meeting.attachments = updates.attachments;
  }
  if ('metadata' in updates && typeof updates.metadata === 'object' && updates.metadata) {
    meeting.metadata = { ...meeting.metadata, ...updates.metadata };
  }
  if ('content' in updates) {
    if (typeof updates.content === 'object') meeting.content = updates.content;
    else if (cleanNullableString(updates.content)) meeting.content = updates.content;
  }
  if ('highlights' in updates) {
    meeting.highlights = updates.highlights;
  }
  if ('extra' in updates && typeof updates.extra === 'object' && updates.extra) {
    meeting.extra = { ...(meeting.extra || {}), ...updates.extra };
  }

  meeting.updatedAt = new Date().toISOString();
  return meeting;
};

const ensureMeetingCollections = (user) => {
  if (!Array.isArray(user.meetings)) user.meetings = [];
  if (!Array.isArray(user.folders)) user.folders = [];
  return user;
};

const ensureMeetingFolderAssignment = (user, meeting) => {
  if (!meeting.folderId) return meeting;
  const folders = Array.isArray(user?.folders) ? user.folders : [];
  if (!folders.some((folder) => folder.id === meeting.folderId)) {
    meeting.folderId = null;
  }
  return meeting;
};

const addMeetingToUser = (user, meeting) => {
  ensureMeetingCollections(user);
  const duplicate = user.meetings.some((entry) => entry.id === meeting.id);
  if (duplicate) meeting.id = crypto.randomUUID();
  ensureMeetingFolderAssignment(user, meeting);
  user.meetings.push(meeting);
  normalizeMeetingUsage(user);
  return meeting;
};

const updateMeetingForUser = (user, meetingId, updates = {}) => {
  ensureMeetingCollections(user);
  const meeting = user.meetings.find((entry) => entry.id === meetingId);
  if (!meeting) return null;
  mergeMeeting(meeting, updates);
  ensureMeetingFolderAssignment(user, meeting);
  normalizeMeetingUsage(user);
  return meeting;
};

const removeMeetingFromUser = (user, meetingId) => {
  ensureMeetingCollections(user);
  const index = user.meetings.findIndex((entry) => entry.id === meetingId);
  if (index === -1) return null;
  const [removed] = user.meetings.splice(index, 1);
  normalizeMeetingUsage(user);
  return removed;
};

const requireAuth = async (req, res, next) => {
  const header = req.get('authorization') || '';
  if (!header.startsWith('Bearer ')) {
    res.status(401).json({ error: 'missing_token', message: 'Authorization header missing.' });
    return;
  }
  try {
    const payload = jwt.verify(header.slice(7).trim(), JWT_SECRET);
    const email = sanitizeEmail(payload.email || payload.sub);
    if (!email) throw new Error('Token missing email');
    let user = await loadUser(email);
    if (!user) {
      res.status(401).json({ error: 'user_not_found', message: 'User not found.' });
      return;
    }
    if (shouldSyncSubscription(user)) {
      user = await syncStripeSubscription(user);
    }
    // All Google users are verified, no check needed
    req.user = user;
    next();
  } catch (error) {
    res.status(401).json({ error: 'invalid_token', message: 'Token is invalid or expired.' });
  }
};

// Email/password authentication REMOVED - Google login only

app.get(
  '/login/google',
  asyncRoute(async (req, res) => {
    if (!oauth2Client) {
      res.status(500).json({ error: 'google_auth_not_configured', message: 'Google login is not configured.' });
      return;
    }
    const clientIp = extractClientIp(req);
    const deviceId = extractDeviceId(req);
    const browserId = extractBrowserId(req);
    pruneStates();
    const state = crypto.randomBytes(16).toString('hex');
    const redirect = allowedRedirect(req.query.redirect) || CLIENT_BASE_URL || null;
    pendingStates.set(state, {
      redirect,
      createdAt: Date.now(),
      ip: clientIp || null,
      deviceId: deviceId || null,
      browserId: browserId || null,
    });
    const url = oauth2Client.generateAuthUrl({
      scope: ['openid', 'email', 'profile'],
      access_type: 'offline',
      prompt: 'consent',
      redirect_uri: GOOGLE_REDIRECT_URI,
      state,
    });
    res.json({ url });
  }),
);

app.get(
  '/google/callback',
  asyncRoute(async (req, res) => {
    if (!oauth2Client) {
      res.status(500).json({ error: 'google_auth_not_configured', message: 'Google login is not configured.' });
      return;
    }
    
    // Handle Google OAuth errors (user cancelled, access_denied, etc.)
    const error = req.query.error;
    if (error) {
      const errorDescription = req.query.error_description || '';
      const appUrl = CLIENT_BASE_URL || 'https://app.tivly.se';
      
      console.log(`[google] OAuth error: ${error} - ${errorDescription}`);
      
      // Redirect to app with error parameters
      try {
        const redirectUrl = new URL(appUrl);
        redirectUrl.searchParams.set('auth_error', error);
        if (errorDescription) {
          redirectUrl.searchParams.set('auth_error_description', errorDescription);
        }
        res.redirect(redirectUrl.toString());
        return;
      } catch (err) {
        console.error('[google] Failed to build redirect URL', err);
        res.redirect(appUrl);
        return;
      }
    }
    
    const { code, state } = req.query;
    if (!code) {
      const message =
        'Google signin callback reached without an authorization code. Start the login flow from the app.';
      if (req.accepts('html')) {
        res
          .status(200)
          .send(
            `<html><body style="font-family:Arial,sans-serif;padding:24px;background:#f5f6f8;"><h1 style="color:#111;">Tivly Google Sign‑in</h1><p>${message}</p><p><a href="${
              CLIENT_BASE_URL || 'https://app.tivly.se'
            }" style="color:#0057ff;">Return to the app</a></p></body></html>`,
          );
        return;
      }
      res.status(200).json({ message, requiresLoginStart: true });
      return;
    }
    pruneStates();
    const stateInfo = state ? pendingStates.get(state) : null;
    if (state) pendingStates.delete(state);
    if (!stateInfo) {
      res.status(400).json({ error: 'invalid_state', message: 'OAuth state is invalid or expired.' });
      return;
    }
    const clientIp = stateInfo.ip || extractClientIp(req);
    const deviceId = stateInfo.deviceId || extractDeviceId(req);
    const browserId = stateInfo.browserId || extractBrowserId(req);
    const { tokens } = await oauth2Client.getToken({ code, redirect_uri: GOOGLE_REDIRECT_URI });
    const ticket = await oauth2Client.verifyIdToken({
      idToken: tokens.id_token,
      audience: GOOGLE_CLIENT_ID,
    });
    const payload = ticket.getPayload();
    const normalizedEmail = sanitizeEmail(payload?.email);
    if (!normalizedEmail) {
      res.status(400).json({ error: 'missing_email', message: 'Google account did not provide an email.' });
      return;
    }
    
    let user = await loadUser(normalizedEmail);
    
    // Check if user can create new account (IP/browser/device restrictions for free accounts)
    // Block only if an existing FREE account already uses this browser
    if (!user && browserId) {
      const browserConflict = await findUserByBrowser(browserId, normalizedEmail);
      if (browserConflict && (browserConflict.plan || 'free') === 'free') {
        const redirectTarget = stateInfo.redirect || CLIENT_BASE_URL || null;
        const message = 'Det går inte att skapa fler gratiskonton från samma webbläsare.';
        console.log(`[google] Blocked duplicate free account attempt from browser: ${browserId} (existing user: ${browserConflict.email})`);
        
        if (redirectTarget) {
          try {
            const target = new URL(redirectTarget);
            target.searchParams.set('error', 'browser_blocked');
            target.searchParams.set('message', message);
            res.redirect(target.toString());
            return;
          } catch (error) {
            console.error('[google] redirect error', error);
          }
        }
        
        res.status(429).json({
          error: 'browser_blocked',
          message,
        });
        return;
      }
    }
    
    const now = new Date().toISOString();
    const isNewUser = !user;
    if (!user) {
      user = baseUser(normalizedEmail);
      registerUserIp(user, clientIp);
      registerUserDevice(user, deviceId);
      registerUserBrowser(user, browserId);
    }
    registerUserIp(user, clientIp);
    registerUserDevice(user, deviceId);
    registerUserBrowser(user, browserId);
    user.googleId = payload?.sub || user.googleId || null;
    user.lastLoginAt = now;
    user.isVerified = true;
    user.verifiedAt = user.verifiedAt || now;
    user.verificationCode = null;
    user.verificationExpiresAt = null;
    user.lastVerificationSentAt = null;
    await persistUser(user);
    
    // Send welcome email to new users
    if (isNewUser) {
      console.log(`[google] 🎉 New user created: ${normalizedEmail} - Triggering welcome email`);
      sendWelcomeEmail(normalizedEmail).catch(err => 
        console.error('[google] Failed to send welcome email', err)
      );
    }
    const safeUser = presentUser(user);
    const token = issueToken(user);
    if (stateInfo.redirect) {
      try {
        const target = new URL(stateInfo.redirect);
        target.searchParams.set('token', token);
        target.searchParams.set('email', safeUser.email);
        res.redirect(target.toString());
        return;
      } catch {
        // fallback to JSON below
      }
    }
    res.json({ token, user: safeUser });
  }),
);

// Email verification endpoint REMOVED - Google login only

// Email verification resend/status endpoints REMOVED - Google login only

const resolvePlanAndPrice = (payload = {}) => {
  const planInput = payload.plan;
  const priceInput = payload.priceId || payload.price || payload.stripePriceId;
  let plan = normalizePlan(planInput);
  let priceId = null;

  if (priceInput) {
    const trimmed = String(priceInput).trim();
    if (trimmed) {
      priceId = trimmed;
      const planFromPrice =
        PRICE_TO_PLAN.get(trimmed) ||
        PRICE_TO_PLAN.get(trimmed.toLowerCase()) ||
        normalizePlan(trimmed);
      if (!plan && planFromPrice) plan = planFromPrice;
    }
  }

  if (!plan && !priceId) return { plan: null, priceId: null };

  if (!plan && priceId) {
    const mapped =
      PRICE_TO_PLAN.get(priceId) ||
      PRICE_TO_PLAN.get(priceId.toLowerCase()) ||
      normalizePlan(priceId);
    if (mapped) plan = mapped;
  }

  if (plan && !priceId) priceId = PLAN_PRICE_MAP[plan] || null;

  return { plan, priceId };
};

const inviteRedemptionUrl = (token) => {
  if (!token) return null;
  if (!CLIENT_BASE_URL) return null;
  const base = CLIENT_BASE_URL.replace(/\/$/, '');
  return `${base}/unlimited-invite?token=${token}`;
};

app.post(
  '/invites/unlimited',
  asyncRoute(async (req, res) => {
    if (!UNLIMITED_INVITE_SECRET) {
      res.status(500).json({
        error: 'invite_not_configured',
        message: 'Unlimited invite secret is not configured on the server.',
      });
      return;
    }
    const providedSecret =
      cleanNullableString(req.get('x-invite-secret')) || cleanNullableString(req.body?.secret);
    if (providedSecret !== UNLIMITED_INVITE_SECRET) {
      res.status(401).json({ error: 'unauthorized', message: 'Invalid invite secret.' });
      return;
    }
    const issuedBy = cleanNullableString(req.body?.issuedBy || req.get('x-issued-by'));
    const note = cleanNullableString(req.body?.note);
    const requestedMaxUses = Number(req.body?.maxUses ?? req.body?.max_use ?? 1);
    const parsedMaxUses = Number.isFinite(requestedMaxUses) ? Math.trunc(requestedMaxUses) : 1;
    const maxUses = parsedMaxUses > 0 ? Math.min(parsedMaxUses, 50) : 1;
    const expiresInMinutes = Number(req.body?.expiresInMinutes ?? req.body?.ttlMinutes ?? req.body?.ttl);
    let expiresAt = cleanNullableString(req.body?.expiresAt) || null;
    if (Number.isFinite(expiresInMinutes) && expiresInMinutes > 0) {
      expiresAt = new Date(Date.now() + expiresInMinutes * 60 * 1000).toISOString();
    } else if (expiresAt) {
      const normalized = normalizeIsoDate(expiresAt);
      expiresAt = normalized;
    }
    const invite = await createUnlimitedInviteRecord({ issuedBy, note, maxUses, expiresAt });
    res.status(201).json({
      token: invite.token,
      invite,
      redemptionUrl: inviteRedemptionUrl(invite.token),
    });
  }),
);

app.get(
  '/invites/unlimited/:token',
  asyncRoute(async (req, res) => {
    const status = await getUnlimitedInviteStatus(req.params.token);
    if (!status) {
      res
        .status(404)
        .json({ error: 'invite_not_found', message: 'Invite token not found or invalid.' });
      return;
    }
    res.json({ invite: status });
  }),
);

const safeAttachPaymentMethod = async ({ customerId, paymentMethodId }) => {
  if (!paymentMethodId) return null;
  try {
    await stripe.paymentMethods.attach(paymentMethodId, { customer: customerId });
  } catch (error) {
    if (error.code !== 'resource_already_exists') throw error;
  }
  await stripe.customers.update(customerId, {
    invoice_settings: { default_payment_method: paymentMethodId },
  });
  return paymentMethodId;
};

const createSubscriptionIntent = async (req, res) => {
  if (!stripe) {
    res.status(500).json({ error: 'stripe_not_configured', message: 'Stripe is not configured.' });
    return;
  }
  const { plan, priceId } = resolvePlanAndPrice(req.body || {});
  if (!plan || plan === 'free') {
    res.status(400).json({
      error: 'invalid_plan',
      message: 'A paid plan is required.',
      receivedPlan: req.body?.plan ?? null,
      receivedPriceId: req.body?.priceId ?? req.body?.price ?? req.body?.stripePriceId ?? null,
    });
    return;
  }
  const resolvedPriceId = priceId || priceForPlan(plan);
  if (!resolvedPriceId) {
    res.status(400).json({
      error: 'missing_price',
      message: `No Stripe price configured for plan ${plan}.`,
    });
    return;
  }
  req.user = await ensureStripeCustomer(req.user);
  const customerId = req.user.stripe?.customerId;
  if (!customerId) {
    res.status(500).json({
      error: 'customer_missing',
      message: 'Unable to determine Stripe customer for subscription.',
    });
    return;
  }
  const paymentMethodId =
    req.body?.paymentMethodId || req.body?.payment_method_id || req.body?.payment_method;

  try {
    if (paymentMethodId) {
      await safeAttachPaymentMethod({ customerId, paymentMethodId });
    }

    const subscriptionState = {
      subscription: null,
      invoice: null,
      paymentIntent: null,
      useLatestInvoice: true,
    };

    const existingSubscriptionId = req.user.stripe?.subscriptionId;
    if (existingSubscriptionId) {
      try {
        const existing = await stripe.subscriptions.retrieve(existingSubscriptionId, {
          expand: ['items.data.price', 'latest_invoice.payment_intent'],
        });
        const existingItem = existing.items?.data?.[0] || null;
        const existingPriceId = existingItem?.price?.id || null;
        const existingStatus = existing.status || null;
        const existingIsIncomplete =
          existingStatus && ['incomplete', 'incomplete_expired', 'canceled'].includes(existingStatus);

        if (!existingItem || existingIsIncomplete) {
          await cancelStripeSubscription(req.user, { atPeriodEnd: false });
        } else if (existingPriceId === resolvedPriceId) {
          subscriptionState.subscription = existing;
          subscriptionState.useLatestInvoice = false;
        } else {
          const updateParams = {
            cancel_at_period_end: false,
            payment_behavior: paymentMethodId ? 'allow_incomplete' : 'default_incomplete',
            proration_behavior: 'create_prorations',
            items: [{ id: existingItem.id, price: resolvedPriceId }],
            metadata: {
              ...(existing.metadata || {}),
              email: req.user.email,
              plan,
              priceId: resolvedPriceId,
            },
          };
          if (paymentMethodId) updateParams.default_payment_method = paymentMethodId;
          subscriptionState.subscription = await stripe.subscriptions.update(
            existingSubscriptionId,
            updateParams,
            { expand: ['latest_invoice.payment_intent', 'items.data.price'] },
          );
        }
      } catch (error) {
        console.error('[stripe] existing subscription update failed', error);
        try {
          await cancelStripeSubscription(req.user, { atPeriodEnd: false });
        } catch (cancelError) {
          console.error('[stripe] fallback cancellation failed', cancelError);
        }
      }
    }

    if (!subscriptionState.subscription) {
      const subscriptionParams = {
        customer: customerId,
        items: [{ price: resolvedPriceId }],
        payment_behavior: paymentMethodId ? 'allow_incomplete' : 'default_incomplete',
        payment_settings: {
          save_default_payment_method: 'on_subscription',
          payment_method_types: SUPPORTED_PAYMENT_METHOD_TYPES,
        },
        expand: ['latest_invoice.payment_intent'],
        metadata: { email: req.user.email, plan, priceId: resolvedPriceId },
      };

      if (paymentMethodId) subscriptionParams.default_payment_method = paymentMethodId;

      subscriptionState.subscription = await stripe.subscriptions.create(subscriptionParams);
    }

    if (subscriptionState.useLatestInvoice) {
      subscriptionState.invoice = subscriptionState.subscription.latest_invoice || null;
      subscriptionState.paymentIntent =
        subscriptionState.invoice?.payment_intent || null;
    }

    if (!req.user.stripe) req.user.stripe = {};
    const activePriceId =
      subscriptionState.subscription.items?.data?.[0]?.price?.id || resolvedPriceId;
    req.user.stripe.priceId = activePriceId;
    req.user.stripe.subscriptionId = subscriptionState.subscription.id;
    req.user.stripe.cancelAtPeriodEnd = Boolean(subscriptionState.subscription.cancel_at_period_end);
    req.user.paymentStatus = subscriptionState.subscription.status;
    if (subscriptionState.subscription.status !== 'incomplete') {
      req.user.plan = plan;
    }
    req.user.stripe.lastSyncAt = new Date().toISOString();
    capUserUsage(req.user);
    await persistUser(req.user);

    res.json({
      subscriptionId: subscriptionState.subscription.id,
      clientSecret: subscriptionState.paymentIntent?.client_secret || null,
      status: subscriptionState.subscription.status,
      plan,
      priceId: activePriceId,
      requiresAction: subscriptionState.paymentIntent
        ? subscriptionState.paymentIntent.status === 'requires_action'
        : false,
      nextAction: subscriptionState.paymentIntent?.next_action || null,
    });
  } catch (error) {
    console.error('[stripe] subscription create failed', error);
    res.status(500).json({
      error: 'internal_error',
      message: 'Unable to create subscription.',
    });
  }
};

const createSetupIntent = async (req, res) => {
  if (!stripe) {
    res.status(500).json({ error: 'stripe_not_configured', message: 'Stripe is not configured.' });
    return;
  }

  req.user = await ensureStripeCustomer(req.user);
  const customerId = req.user.stripe?.customerId;
  if (!customerId) {
    res.status(500).json({
      error: 'customer_missing',
      message: 'Unable to determine Stripe customer for setup intent.',
    });
    return;
  }

  const { plan } = resolvePlanAndPrice(req.body || {});
  const planMetadata = plan || req.user.plan || 'free';

  try {
    const setupIntent = await stripe.setupIntents.create({
      customer: customerId,
      usage: 'off_session',
      payment_method_types: SUPPORTED_PAYMENT_METHOD_TYPES,
      metadata: {
        email: req.user.email,
        plan: planMetadata,
      },
    });

    res.json({
      setupIntentId: setupIntent.id,
      clientSecret: setupIntent.client_secret,
      status: setupIntent.status,
    });
  } catch (error) {
    console.error('[stripe] setup intent create failed', error);
    res.status(500).json({
      error: 'internal_error',
      message: 'Unable to create setup intent.',
    });
  }
};

app.post('/stripe/checkout', requireAuth, asyncRoute(createSubscriptionIntent));
app.post('/create-subscription', requireAuth, asyncRoute(createSubscriptionIntent));
app.post('/stripe/setup-intent', requireAuth, asyncRoute(createSetupIntent));

app.post(
  '/stripe/portal',
  requireAuth,
  asyncRoute(async (req, res) => {
    if (!stripe) {
      res.status(500).json({ error: 'stripe_not_configured', message: 'Stripe is not configured.' });
      return;
    }
    await ensureStripeCustomer(req.user);
    const returnUrl =
      allowedRedirect(req.body?.returnUrl) ||
      (CLIENT_BASE_URL && `${CLIENT_BASE_URL.replace(/\/$/, '')}/billing/return`);
    if (!returnUrl) {
      res.status(400).json({
        error: 'missing_return_url',
        message: 'Provide returnUrl or configure CLIENT_BASE_URL.',
      });
      return;
    }
    const session = await stripe.billingPortal.sessions.create({
      customer: req.user.stripe.customerId,
      return_url: returnUrl,
    });
    res.json({ url: session.url });
  }),
);

app.get(
  '/folders',
  requireAuth,
  asyncRoute(async (req, res) => {
    res.json({ folders: req.user.folders || [] });
  }),
);

app.post(
  '/folders',
  requireAuth,
  asyncRoute(async (req, res) => {
    const newFolder = sanitizeFolder(req.body || {});
    const exists = (req.user.folders || []).some((folder) => folder.id === newFolder.id);
    if (exists) newFolder.id = crypto.randomUUID();
    if (newFolder.sortOrder === null || newFolder.sortOrder === undefined) {
      newFolder.sortOrder = (req.user.folders || []).length;
    }
    req.user.folders.push(newFolder);
    await persistUser(req.user);
    res.status(201).json({ folder: newFolder, folders: req.user.folders });
  }),
);

app.put(
  '/folders/:id',
  requireAuth,
  asyncRoute(async (req, res) => {
    const targetId = req.params.id;
    const folder = (req.user.folders || []).find((entry) => entry.id === targetId);
    if (!folder) {
      res.status(404).json({ error: 'folder_not_found', message: 'Folder does not exist.' });
      return;
    }
    mergeFolder(folder, req.body || {});
    await persistUser(req.user);
    res.json({ folder, folders: req.user.folders });
  }),
);

app.delete(
  '/folders/:id',
  requireAuth,
  asyncRoute(async (req, res) => {
    const targetId = req.params.id;
    const folders = req.user.folders || [];
    const index = folders.findIndex((folder) => folder.id === targetId);
    if (index === -1) {
      res.status(404).json({ error: 'folder_not_found', message: 'Folder does not exist.' });
      return;
    }
    const [removed] = folders.splice(index, 1);
    if (Array.isArray(req.user.meetings)) {
      req.user.meetings = req.user.meetings.map((meeting) =>
        meeting.folderId === targetId ? { ...meeting, folderId: null } : meeting,
      );
    }
    await persistUser(req.user);
    res.json({ folder: removed, folders });
  }),
);

app.get(
  '/meetings',
  requireAuth,
  asyncRoute(async (req, res) => {
    ensureMeetingCollections(req.user);
    normalizeMeetingUsage(req.user);
    let meetings = req.user.meetings || [];
    const { folderId } = req.query;
    if (folderId) {
      const normalizedFolderId = cleanNullableString(folderId);
      meetings = meetings.filter(
        (meeting) => (meeting.folderId || null) === (normalizedFolderId || null),
      );
    }
    res.json({ meetings, ...getMeetingUsage(req.user) });
  }),
);

app.get(
  '/meetings/:id',
  requireAuth,
  asyncRoute(async (req, res) => {
    ensureMeetingCollections(req.user);
    normalizeMeetingUsage(req.user);
    const meeting = req.user.meetings.find((entry) => entry.id === req.params.id);
    if (!meeting) {
      res.status(404).json({ error: 'meeting_not_found', message: 'Meeting does not exist.' });
      return;
    }
    res.json({ meeting, ...getMeetingUsage(req.user) });
  }),
);

app.post(
  '/meetings',
  requireAuth,
  asyncRoute(async (req, res) => {
    const defaultFolderId = cleanNullableString(req.body?.folderId);
    const meeting = sanitizeMeeting(req.body || {}, { defaultFolderId });
    addMeetingToUser(req.user, meeting);
    await persistUser(req.user);
    res.status(201).json({ meeting, meetings: req.user.meetings, ...getMeetingUsage(req.user) });
  }),
);

app.put(
  '/meetings/:id',
  requireAuth,
  asyncRoute(async (req, res) => {
    const meeting = updateMeetingForUser(req.user, req.params.id, req.body || {});
    if (!meeting) {
      res.status(404).json({ error: 'meeting_not_found', message: 'Meeting does not exist.' });
      return;
    }
    await persistUser(req.user);
    res.json({ meeting, meetings: req.user.meetings, ...getMeetingUsage(req.user) });
  }),
);

app.delete(
  '/meetings/:id',
  requireAuth,
  asyncRoute(async (req, res) => {
    const removed = removeMeetingFromUser(req.user, req.params.id);
    if (!removed) {
      res.status(404).json({ error: 'meeting_not_found', message: 'Meeting does not exist.' });
      return;
    }
    await persistUser(req.user);
    res.json({ meeting: removed, meetings: req.user.meetings, ...getMeetingUsage(req.user) });
  }),
);

// ===== AGENDA ENDPOINTS =====

app.post(
  '/agenda/save',
  requireAuth,
  asyncRoute(async (req, res) => {
    const { name, textContent } = req.body || {};
    
    if (!isNonEmptyString(name)) {
      res.status(400).json({ error: 'invalid_name', message: 'Agenda name is required.' });
      return;
    }
    
    if (!isNonEmptyString(textContent)) {
      res.status(400).json({ error: 'invalid_content', message: 'Agenda text content is required.' });
      return;
    }
    
    const agendaId = crypto.randomUUID();
    const userId = req.user.email;
    const uploadDate = new Date().toISOString();
    
    const agenda = {
      id: agendaId,
      userId,
      name: name.trim(),
      textContent: textContent.trim(),
      uploadDate,
      createdAt: uploadDate,
      updatedAt: uploadDate,
    };
    
    // Ensure agendas directory exists
    await mkdir(AGENDAS_DIR, { recursive: true });
    
    // Save agenda to file
    const agendaPath = path.join(AGENDAS_DIR, `${agendaId}.json`);
    await writeFile(agendaPath, JSON.stringify(agenda, null, 2), 'utf8');
    
    console.log(`[agenda] Created agenda: ${agendaId} for user: ${userId}`);
    
    res.status(201).json({
      ok: true,
      agenda: {
        id: agenda.id,
        name: agenda.name,
        uploadDate: agenda.uploadDate,
      },
    });
  }),
);

app.get(
  '/agenda/list/:userId',
  requireAuth,
  asyncRoute(async (req, res) => {
    const requestedUserId = req.params.userId;
    
    // Users can only access their own agendas
    if (requestedUserId !== req.user.email) {
      res.status(403).json({ error: 'forbidden', message: 'You can only access your own agendas.' });
      return;
    }
    
    try {
      await mkdir(AGENDAS_DIR, { recursive: true });
      const files = await readdir(AGENDAS_DIR);
      
      const agendas = [];
      for (const file of files) {
        if (!file.endsWith('.json')) continue;
        
        try {
          const agendaPath = path.join(AGENDAS_DIR, file);
          const content = await readFile(agendaPath, 'utf8');
          const agenda = JSON.parse(content);
          
          // Only return agendas for this user
          if (agenda.userId === requestedUserId) {
            agendas.push({
              id: agenda.id,
              name: agenda.name,
              uploadDate: agenda.uploadDate,
            });
          }
        } catch (err) {
          console.error(`[agenda] Failed to read agenda file ${file}:`, err.message);
        }
      }
      
      // Sort by uploadDate descending (newest first)
      agendas.sort((a, b) => new Date(b.uploadDate) - new Date(a.uploadDate));
      
      res.json({ agendas });
    } catch (error) {
      console.error('[agenda] Failed to list agendas:', error);
      res.status(500).json({ error: 'server_error', message: 'Failed to list agendas.' });
    }
  }),
);

app.get(
  '/agenda/:agendaId',
  requireAuth,
  asyncRoute(async (req, res) => {
    const { agendaId } = req.params;
    
    try {
      const agendaPath = path.join(AGENDAS_DIR, `${agendaId}.json`);
      const content = await readFile(agendaPath, 'utf8');
      const agenda = JSON.parse(content);
      
      // Users can only access their own agendas
      if (agenda.userId !== req.user.email) {
        res.status(403).json({ error: 'forbidden', message: 'You can only access your own agendas.' });
        return;
      }
      
      res.json({
        agenda: {
          id: agenda.id,
          name: agenda.name,
          textContent: agenda.textContent,
          uploadDate: agenda.uploadDate,
          createdAt: agenda.createdAt,
          updatedAt: agenda.updatedAt,
        },
      });
    } catch (error) {
      if (error.code === 'ENOENT') {
        res.status(404).json({ error: 'agenda_not_found', message: 'Agenda does not exist.' });
        return;
      }
      console.error('[agenda] Failed to get agenda:', error);
      res.status(500).json({ error: 'server_error', message: 'Failed to retrieve agenda.' });
    }
  }),
);

app.delete(
  '/agenda/:agendaId',
  requireAuth,
  asyncRoute(async (req, res) => {
    const { agendaId } = req.params;
    
    try {
      const agendaPath = path.join(AGENDAS_DIR, `${agendaId}.json`);
      const content = await readFile(agendaPath, 'utf8');
      const agenda = JSON.parse(content);
      
      // Users can only delete their own agendas
      if (agenda.userId !== req.user.email) {
        res.status(403).json({ error: 'forbidden', message: 'You can only delete your own agendas.' });
        return;
      }
      
      // Delete the file
      await unlink(agendaPath);
      
      console.log(`[agenda] Deleted agenda: ${agendaId} for user: ${agenda.userId}`);
      
      res.json({
        ok: true,
        message: 'Agenda deleted successfully.',
        agendaId,
      });
    } catch (error) {
      if (error.code === 'ENOENT') {
        res.status(404).json({ error: 'agenda_not_found', message: 'Agenda does not exist.' });
        return;
      }
      console.error('[agenda] Failed to delete agenda:', error);
      res.status(500).json({ error: 'server_error', message: 'Failed to delete agenda.' });
    }
  }),
);

app.post(
  '/subscription/cancel',
  requireAuth,
  asyncRoute(async (req, res) => {
    if (!stripe) {
      res.status(500).json({
        error: 'stripe_not_configured',
        message: 'Stripe is not configured on this server.',
      });
      return;
    }
    if (!req.user.stripe?.subscriptionId) {
      res.json({
        message: 'No active subscription to cancel.',
        subscriptionId: null,
        cancelAtPeriodEnd: false,
        status: req.user.paymentStatus || 'free',
        plan: req.user.plan,
      });
      return;
    }

    const atPeriodEnd = req.body?.atPeriodEnd !== false;
    let subscription;
    try {
      subscription = await cancelStripeSubscription(req.user, { atPeriodEnd });
    } catch (error) {
      res.status(502).json({
        error: 'stripe_cancel_failed',
        message: error?.message || 'Unable to cancel subscription with Stripe.',
      });
      return;
    }

    const synced = await syncStripeSubscription(req.user);
    res.json({
      message: atPeriodEnd
        ? 'Subscription will cancel at the end of the current period.'
        : 'Subscription has been cancelled immediately.',
      subscriptionId: subscription?.id || null,
      cancelAtPeriodEnd: Boolean(subscription?.cancel_at_period_end),
      status: synced.paymentStatus,
      plan: synced.plan,
      currentPeriodEnd: subscription?.current_period_end
        ? new Date(subscription.current_period_end * 1000).toISOString()
        : null,
    });
  }),
);

const handleAccountTermination = async (req, res) => {
  const outcome = await terminateAccountData(req.user);
  if (!outcome.dataDeleted) {
    res.status(500).json({
      error: 'account_termination_failed',
      message: 'Unable to fully remove account data. Please contact support.',
      details: outcome.errors,
    });
    return;
  }
  res.json({
    terminated: true,
    subscriptionCancelled: outcome.subscriptionCancelled,
    customerDeleted: outcome.customerDeleted,
    dataDeleted: outcome.dataDeleted,
    message:
      'Account has been permanently removed. Please clear any saved tokens and log out on all devices.',
  });
};

app.post('/account/terminate', requireAuth, asyncRoute(handleAccountTermination));
app.delete('/delete-account', requireAuth, asyncRoute(handleAccountTermination));
app.post('/send-protocol-email', requireAuth, asyncRoute(handleSendProtocolEmail));

app.post(
  '/stripe/webhook',
  asyncRoute(async (req, res) => {
    if (!stripe || !STRIPE_WEBHOOK_SECRET) {
      res.status(500).json({
        error: 'stripe_not_configured',
        message: 'Stripe webhook handling is not configured.',
      });
      return;
    }
    const signature = req.headers['stripe-signature'];
    let event;
    try {
      event = stripe.webhooks.constructEvent(req.body, signature, STRIPE_WEBHOOK_SECRET);
    } catch (error) {
      console.error('[stripe] webhook signature verification failed', error.message);
      res.status(400).send(`Webhook Error: ${error.message}`);
      return;
    }

    try {
      if (event.type === 'checkout.session.completed') {
        const session = event.data.object;
        const sessionEmail =
          sanitizeEmail(session.metadata?.email || session.customer_details?.email) ||
          (await fetchStripeCustomerEmail(session.customer));
        await markPaidPlan({
          email: sessionEmail,
          plan: normalizePlan(session.metadata?.plan),
          customerId: session.customer || session.customer_details?.id,
          subscriptionId: session.subscription || null,
          priceId: session.metadata?.priceId || null,
          paymentStatus: 'paid',
          eventId: event.id,
          cancelAtPeriodEnd: Boolean(session.cancel_at_period_end),
        });
      } else if (event.type === 'invoice.payment_succeeded') {
        const invoice = event.data.object;
        const invoiceEmail =
          sanitizeEmail(invoice.customer_email || invoice.metadata?.email) ||
          (await fetchStripeCustomerEmail(invoice.customer));
        const priceId = invoice.lines?.data?.[0]?.price?.id || null;
        const plan = normalizePlan(invoice.lines?.data?.[0]?.price?.nickname || invoice.lines?.data?.[0]?.price?.metadata?.plan);
        await markPaidPlan({
          email: invoiceEmail,
          plan,
          customerId: invoice.customer,
          subscriptionId: invoice.subscription,
          priceId,
          paymentStatus: 'paid',
          eventId: event.id,
          cancelAtPeriodEnd: false,
        });
      } else if (event.type === 'invoice.payment_failed') {
        const invoice = event.data.object;
        const invoiceEmail =
          sanitizeEmail(invoice.customer_email || invoice.metadata?.email) ||
          (await fetchStripeCustomerEmail(invoice.customer));
        await markPaidPlan({
          email: invoiceEmail,
          plan: normalizePlan(invoice.lines?.data?.[0]?.price?.metadata?.plan),
          customerId: invoice.customer,
          subscriptionId: invoice.subscription,
          priceId: invoice.lines?.data?.[0]?.price?.id,
          paymentStatus: 'past_due',
          eventId: event.id,
          cancelAtPeriodEnd: false,
        });
      } else if (event.type === 'customer.subscription.deleted') {
        const subscription = event.data.object;
        const subscriptionEmail =
          sanitizeEmail(subscription.metadata?.email) ||
          (await fetchStripeCustomerEmail(subscription.customer));
        await markPaidPlan({
          email: subscriptionEmail,
          plan: 'free',
          customerId: subscription.customer,
          subscriptionId: null,
          priceId: null,
          paymentStatus: 'canceled',
          eventId: event.id,
          cancelAtPeriodEnd: false,
        });
      } else if (event.type === 'customer.subscription.updated') {
        const subscription = event.data.object;
        const subscriptionEmail =
          sanitizeEmail(subscription.metadata?.email) ||
          (await fetchStripeCustomerEmail(subscription.customer));
        await markPaidPlan({
          email: subscriptionEmail,
          plan: normalizePlan(subscription.metadata?.plan) || mapPriceToPlan(subscription.items?.data?.[0]?.price?.id),
          customerId: subscription.customer,
          subscriptionId: subscription.id,
          priceId: subscription.items?.data?.[0]?.price?.id,
          paymentStatus: subscription.status,
          eventId: event.id,
          cancelAtPeriodEnd: Boolean(subscription.cancel_at_period_end),
        });
      }
    } catch (error) {
      console.error('[stripe] webhook processing failed', error);
      res.status(500).json({ error: 'webhook_processing_failed' });
      return;
    }

    res.json({ received: true });
  }),
);

app.get('/me', requireAuth, (req, res) => {
  res.json({ user: presentUser(req.user) });
});

app.post(
  '/update-plan',
  requireAuth,
  asyncRoute(async (req, res) => {
    const { plan, paymentStatus } = req.body || {};
    if (!plan) {
      res.status(400).json({ error: 'missing_plan', message: 'Plan is required.' });
      return;
    }
    const nextPlan = normalizePlan(plan);
    if (!nextPlan) {
      res.status(400).json({ error: 'invalid_plan', message: 'Unsupported plan selected.' });
      return;
    }
    req.user.plan = nextPlan;
    if (paymentStatus !== undefined) req.user.paymentStatus = String(paymentStatus);
    capUserUsage(req.user);
    await persistUser(req.user);
    res.json({ user: presentUser(req.user) });
  }),
);

app.post(
  '/increment-meetings',
  requireAuth,
  asyncRoute(async (req, res) => {
    const increment = Number(req.body?.count ?? 1);
    if (!Number.isInteger(increment) || increment < 1) {
      res.status(400).json({ error: 'invalid_count', message: 'Count must be a positive integer.' });
      return;
    }
    req.user.meetingCount = Number(req.user.meetingCount || 0) + increment;
    await persistUser(req.user);
    res.json({ user: presentUser(req.user) });
  }),
);

app.use('/matcher', matcherRouter);

app.get('/health', (_req, res) => res.json({ ok: true }));

app.use((err, req, res, _next) => {
  console.error('[server error]', err);
  
  // Ensure CORS headers are sent even on errors
  const originHeader = req.headers.origin;
  if (originHeader && corsOriginAllowed(originHeader)) {
    res.header('Access-Control-Allow-Origin', originHeader);
    res.header('Access-Control-Allow-Credentials', 'true');
    res.header('Vary', 'Origin');
  }
  
  res
    .status(err.status || 500)
    .json({ error: err.code || 'internal_error', message: err.message || 'Unexpected error.' });
});

app.listen(PORT, () => {
  console.log(`Server started - listening on port ${PORT}`);
});

const sendWelcomeEmail = async (email) => {
  if (!mailTransport) {
    console.warn('[mail] Mail transport not configured, skipping welcome email');
    return;
  }

  console.log(`[mail] 📧 Preparing to send welcome email to: ${email}`);
  
  const appUrl = CLIENT_BASE_URL || 'https://app.tivly.se';
  
  const htmlContent = `
<!DOCTYPE html>
<html lang="sv">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Välkommen till Tivly</title>
</head>
<body style="margin: 0; padding: 0; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif; background-color: #fafafa;">
  <table role="presentation" style="width: 100%; border-collapse: collapse; background-color: #fafafa;">
    <tr>
      <td align="center" style="padding: 60px 20px;">
        <table role="presentation" style="max-width: 560px; width: 100%; background-color: #ffffff; border-radius: 12px; overflow: hidden; box-shadow: 0 2px 8px rgba(0, 0, 0, 0.04);">
          
          <!-- Header -->
          <tr>
            <td style="background-color: #8b7bea; padding: 40px 32px; text-align: center;">
              <h1 style="margin: 0; color: #ffffff; font-size: 28px; font-weight: 600; letter-spacing: -0.3px;">
                Välkommen till Tivly
              </h1>
            </td>
          </tr>

          <!-- Content -->
          <tr>
            <td style="padding: 40px 32px;">
              <p style="margin: 0 0 28px; color: #1a1a1a; font-size: 17px; line-height: 1.6; font-weight: 500;">
                Hej och välkommen! 👋
              </p>
              
              <p style="margin: 0 0 28px; color: #525252; font-size: 15px; line-height: 1.7;">
                Tivly är AI-driven mötesdokumentation som lyssnar, transkriberar och sammanfattar automatiskt. Fokusera på mötet – vi tar hand om resten.
              </p>

              <div style="background-color: #f8f7fe; border-left: 3px solid #8b7bea; padding: 24px; margin: 32px 0; border-radius: 6px;">
                <p style="margin: 0 0 16px; color: #1a1a1a; font-size: 15px; font-weight: 600;">
                  Vad Tivly gör för dig:
                </p>
                <p style="margin: 0 0 12px; color: #525252; font-size: 14px; line-height: 1.8;">
                  <strong style="color: #8b7bea;">→</strong> AI-transkribering på svenska med precision
                </p>
                <p style="margin: 0 0 12px; color: #525252; font-size: 14px; line-height: 1.8;">
                  <strong style="color: #8b7bea;">→</strong> Automatiska sammanfattningar och insikter
                </p>
                <p style="margin: 0 0 12px; color: #525252; font-size: 14px; line-height: 1.8;">
                  <strong style="color: #8b7bea;">→</strong> AI-chatassistent för alla dina möten
                </p>
                <p style="margin: 0; color: #525252; font-size: 14px; line-height: 1.8;">
                  <strong style="color: #8b7bea;">→</strong> Dela och exportera enkelt till Word/PDF
                </p>
              </div>

              <!-- CTA Button -->
              <table role="presentation" style="margin: 36px 0; width: 100%;">
                <tr>
                  <td align="center">
                    <a href="${appUrl}" style="display: inline-block; background-color: #8b7bea; color: #ffffff; text-decoration: none; padding: 14px 40px; border-radius: 8px; font-size: 15px; font-weight: 600;">
                      Kom igång →
                    </a>
                  </td>
                </tr>
              </table>

              <p style="margin: 32px 0 0; color: #737373; font-size: 13px; line-height: 1.6; text-align: center;">
                Frågor? Svara på detta mail eller besök vår FAQ.
              </p>
            </td>
          </tr>

          <!-- Footer -->
          <tr>
            <td style="background-color: #fafafa; padding: 24px 32px; text-align: center; border-top: 1px solid #f0f0f0;">
              <p style="margin: 0; color: #a3a3a3; font-size: 12px;">
                © ${new Date().getFullYear()} Tivly
              </p>
            </td>
          </tr>

        </table>
      </td>
    </tr>
  </table>
</body>
</html>
  `.trim();

  const textContent = `
Välkommen till Tivly!

Hej och varmt välkommen!

Vi är glada att ha dig ombord. Tivly hjälper dig att organisera och dokumentera möten på ett enkelt och effektivt sätt.

Vad du kan göra med Tivly:
• Skapa och organisera mötesanteckningar
• Dela protokoll via e-post
• Hantera mappar för olika projekt
• Spara viktiga beslut och åtgärdspunkter

Kom igång nu: ${appUrl}

Har du frågor? Svara bara på det här mailet så hjälper vi dig.

Med vänliga hälsningar,
Tivly-teamet

© ${new Date().getFullYear()} Tivly. Alla rättigheter förbehållna.
  `.trim();

  try {
    // Verify SMTP connection before sending
    console.log('[mail] 🔌 Verifying SMTP connection...');
    await mailTransport.verify();
    console.log('[mail] ✅ SMTP connection verified successfully');

    const info = await mailTransport.sendMail({
      from: MAIL_FROM_ADDRESS,
      to: email,
      subject: 'Välkommen till Tivly! 🎉',
      text: textContent,
      html: htmlContent,
    });

    console.log(`[mail] ✅ Welcome email successfully sent to: ${email}`);
    console.info('[mail] Welcome email sent', {
      email,
      messageId: info?.messageId || null,
      accepted: info?.accepted || [],
      rejected: info?.rejected || [],
    });

    return true;
  } catch (error) {
    console.error(`[mail] ❌ Failed to send welcome email to: ${email}`);
    
    // Detailed error diagnostics
    const errorCode = error?.code;
    const errorMessage = error?.message || String(error);
    
    if (errorCode === 'ECONNECTION' || errorCode === 'ETIMEDOUT' || errorMessage.includes('timeout')) {
      console.error('[mail] 🚫 Connection timeout - Possible causes:');
      console.error('  - Outbound SMTP ports (587/465) may be blocked by firewall');
      console.error('  - Check if smtp.fastmail.com is reachable');
      console.error(`  - Current config: ${MAIL_HOST}:${MAIL_PORT_NUM} (secure=${MAIL_SECURE_BOOL})`);
    } else if (errorCode === 'EAUTH' || errorMessage.includes('Invalid login') || errorMessage.includes('authentication')) {
      console.error('[mail] 🔐 Authentication failed - Possible causes:');
      console.error('  - App password is incorrect or expired');
      console.error('  - SMTP access not enabled for this Fastmail account');
      console.error(`  - Username: ${MAIL_USER}`);
    } else {
      console.error('[mail] ⚠️  Unknown error:', errorCode || errorMessage);
    }
    
    console.error('[mail] Welcome email send failed', {
      email,
      error: errorMessage,
      code: errorCode,
    });
    
    return false;
  }
};

