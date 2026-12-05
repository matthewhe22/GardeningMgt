// Links in emails (password reset, job reports) never trust the request's Host
// header in production: APP_URL, else Vercel's production domain.
process.env.SESSION_SECRET = process.env.SESSION_SECRET || 'test-secret-for-unit-tests';
const test = require('node:test');
const assert = require('node:assert');
const { baseUrlFrom } = require('../src/jobReport');

test('email link base: APP_URL, then the Vercel production domain, then the request', () => {
  const saved = { ...process.env };
  const req = { protocol: 'https', get: () => 'evil.example' };
  try {
    delete process.env.APP_URL; delete process.env.VERCEL_ENV; delete process.env.VERCEL_PROJECT_PRODUCTION_URL;
    assert.strictEqual(baseUrlFrom(req), 'https://evil.example'); // local/dev only
    process.env.VERCEL_ENV = 'production';
    process.env.VERCEL_PROJECT_PRODUCTION_URL = 'gardening.example.com';
    assert.strictEqual(baseUrlFrom(req), 'https://gardening.example.com');
    process.env.APP_URL = 'https://app.example.com/';
    assert.strictEqual(baseUrlFrom(req), 'https://app.example.com');
  } finally {
    for (const k of ['APP_URL', 'VERCEL_ENV', 'VERCEL_PROJECT_PRODUCTION_URL']) {
      if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k];
    }
  }
});
