'use strict';

const { Timestamp } = require('firebase-admin/firestore');

const toTimestamp = (date) => Timestamp.fromDate(date);
const normalizePlan = (value) => (value || '').toLowerCase();
const addDays = (date, days) => new Date(date.getTime() + days * 86400000);
const readTimestamp = (value) => (!value ? null : value.toDate ? value.toDate() : new Date(value));
const isNonEmptyString = (value) => typeof value === 'string' && value.trim().length > 0;
const isValidEmail = (value) => isNonEmptyString(value) && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value.trim());
const cleanEmailList = (value) =>
  (Array.isArray(value) ? value : value ? [value] : []).map((email) => email.trim()).filter(isValidEmail);
const decodeBase64 = (input) => {
  if (!isNonEmptyString(input)) return null;
  try {
    return Buffer.from(input, 'base64');
  } catch (error) {
    console.warn(`Failed to decode base64 payload: ${error.message}`);
    return null;
  }
};
const ensureArray = (value) => (Array.isArray(value) ? value : value ? [value] : []);
const toStringList = (value) =>
  ensureArray(value)
    .map((item) => (isNonEmptyString(item) ? item.trim() : null))
    .filter(Boolean);
const normalizeActionItems = (items) =>
  ensureArray(items)
    .map((item) => {
      if (!item) return null;
      if (isNonEmptyString(item)) return { description: item.trim() };
      if (typeof item === 'object') {
        const description =
          (isNonEmptyString(item.description) && item.description.trim()) ||
          (isNonEmptyString(item.item) && item.item.trim());
        if (!description) return null;
        const normalized = { description };
        const owner =
          (isNonEmptyString(item.owner) && item.owner.trim()) ||
          (isNonEmptyString(item.assignee) && item.assignee.trim());
        if (owner) normalized.owner = owner;
        const due =
          (isNonEmptyString(item.dueDate) && item.dueDate.trim()) ||
          (isNonEmptyString(item.due) && item.due.trim());
        if (due) normalized.dueDate = due;
        return normalized;
      }
      return null;
    })
    .filter(Boolean);
const normalizeProtocol = (payload, fallbackTitle) => {
  const data = payload && typeof payload === 'object' ? payload : {};
  const title = isNonEmptyString(data.title) ? data.title.trim() : fallbackTitle || 'Meeting Protocol';
  const summary = isNonEmptyString(data.summary) ? data.summary.trim() : '';
  const mainPoints = toStringList(data.mainPoints);
  const decisions = toStringList(data.decisions);
  const actionItems = normalizeActionItems(data.actionItems);
  return { title, summary, mainPoints, decisions, actionItems };
};
const fetchWithTimeout = async (url, options = {}) => {
  const { timeout = 4000, ...requestOptions } = options;
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), timeout);
  try {
    return await fetch(url, { ...requestOptions, signal: controller.signal });
  } finally {
    clearTimeout(timeoutId);
  }
};
const getClientIp = (req) => {
  const forwarded = req.headers['x-forwarded-for'];
  if (Array.isArray(forwarded) && forwarded.length) return forwarded[0];
  if (typeof forwarded === 'string' && forwarded.length) return forwarded.split(',')[0].trim();
  const candidate = req.socket?.remoteAddress || req.ip;
  return candidate ? candidate.replace('::ffff:', '') : null;
};
const asyncHandler = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
const calculatePlanLimit = (doc, planLimits) => {
  const plan = normalizePlan(doc?.plan || 'test');
  let limit = planLimits[plan] || 0;
  if (doc?.addons?.extra50) limit += 50;
  return { plan, limit };
};
const extractJsonObject = (payload) => {
  if (!isNonEmptyString(payload)) return null;
  const cleaned = payload
    .trim()
    .replace(/^```json/i, '')
    .replace(/^```/, '')
    .replace(/```$/, '')
    .trim();
  const start = cleaned.indexOf('{');
  const end = cleaned.lastIndexOf('}');
  if (start === -1 || end === -1 || end <= start) return null;
  try {
    return JSON.parse(cleaned.slice(start, end + 1));
  } catch (error) {
    console.warn(`Failed to parse JSON content: ${error.message}`);
    return null;
  }
};

module.exports = {
  addDays,
  asyncHandler,
  calculatePlanLimit,
  cleanEmailList,
  decodeBase64,
  ensureArray,
  fetchWithTimeout,
  getClientIp,
  isNonEmptyString,
  isValidEmail,
  normalizeActionItems,
  normalizePlan,
  normalizeProtocol,
  readTimestamp,
  toStringList,
  toTimestamp,
  extractJsonObject,
};
