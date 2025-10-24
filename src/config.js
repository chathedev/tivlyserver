'use strict';

const path = require('path');

const fromEnv = (key, fallback) => {
  const value = process.env[key];
  return value === undefined || value === '' ? fallback : value;
};

const requireEnv = (key) => {
  const value = fromEnv(key);
  if (value === undefined || value === '') throw new Error(`Missing ${key} in environment`);
  return value;
};

const boolEnv = (key, fallback = 'false') =>
  String(fromEnv(key, fallback)).trim().toLowerCase() === 'true';

const defaultMailUser = fromEnv('MAIL_USER', 'noreply@tivly.se');
const defaultMailFrom = fromEnv('MAIL_FROM', 'Tivly <noreply@tivly.se>');
const isNonEmptyString = (value) => typeof value === 'string' && value.trim().length > 0;
const parseCsv = (value) =>
  !isNonEmptyString(value)
    ? []
    : value
        .split(',')
        .map((part) => part.trim())
        .filter(Boolean);

module.exports = {
  port: Number(fromEnv('PORT', 8080)),
  stripeSecret: requireEnv('STRIPE_SECRET_KEY'),
  stripeWebhookSecret: requireEnv('STRIPE_WEBHOOK_SECRET'),
  pricePro: fromEnv('STRIPE_PRICE_PRO', fromEnv('STRIPE_PRICE_STANDARD')),
  priceMax: fromEnv('STRIPE_PRICE_MAX', fromEnv('STRIPE_PRICE_PLUS')),
  priceAddon: fromEnv('STRIPE_PRICE_ADDON'),
  publishableKey: fromEnv('STRIPE_PUBLISHABLE_KEY'),
  clientBaseUrl: fromEnv('CLIENT_BASE_URL'),
  embedReturnUrl: fromEnv('EMBEDDED_RETURN_URL'),
  embedCancelUrl: fromEnv('EMBEDDED_CANCEL_URL'),
  ipinfoToken: fromEnv('IPINFO_TOKEN'),
  serviceAccountPath: path.resolve(
    fromEnv('FIREBASE_SERVICE_ACCOUNT_PATH', path.join(__dirname, '..', 'firebase-key.json')),
  ),
  firebaseDbUrl: fromEnv('FIREBASE_DB_URL'),
  mailHost: fromEnv('MAIL_HOST', 'smtp.mail.me.com'),
  mailPort: Number(fromEnv('MAIL_PORT', 587)),
  mailSecure: boolEnv('MAIL_SECURE', 'false'),
  mailUser: defaultMailUser,
  mailPass: requireEnv('MAIL_PASS'),
  mailFrom: defaultMailFrom,
  groqApiKey: requireEnv('GROQ_API_KEY'),
  groqModel: fromEnv('GROQ_MODEL', 'llama-3.1-8b-instant'),
  subscriptionAllowedOrigins: parseCsv(
    fromEnv('SUBSCRIPTION_ALLOWED_ORIGINS', 'https://app.tivly.se'),
  ),
};
