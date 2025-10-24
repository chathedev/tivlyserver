#!/usr/bin/env node

// Generate a JWT token for a user (for testing purposes)
const jwt = require('jsonwebtoken');
require('dotenv').config({ path: require('path').resolve(__dirname, '../.env') });

const email = process.argv[2];

if (!email) {
  console.error('Usage: node generate-token.js <email>');
  process.exit(1);
}

const JWT_SECRET = process.env.JWT_SECRET;
if (!JWT_SECRET) {
  console.error('Error: JWT_SECRET not found in .env file');
  process.exit(1);
}

const token = jwt.sign({ email }, JWT_SECRET, { expiresIn: '7d' });

console.log('\n=== JWT Token for', email, '===\n');
console.log(token);
console.log('\n=== Curl Command ===\n');
console.log(`curl -H "Authorization: Bearer ${token}" https://api.tivly.se/me`);
console.log('\n');
