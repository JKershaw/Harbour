// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-4582 (Security Review, 10 Nov): email sign-in budgets can't be
 * multiplied by inbox aliases, and a provider refusal isn't hidden.
 *
 *   - plus aliases (every domain) and Gmail dot aliases share one inbox's
 *     send budget, through POST /auth/email/send; dots elsewhere do not;
 *   - the identity is untouched: signing in through `a+tag@x.io` makes an
 *     account whose email scope is `a+tag@x.io`;
 *   - a provider-wide refusal (429, 5xx, 401/403, network) answers 503 with the
 *     `email-send-unavailable` page and spends no slot, so retrying during the
 *     refusal leaves nobody locked out once it heals;
 *   - a refusal about one recipient (422) keeps the check-inbox page and the
 *     spent slot (the refund must not open a bounce channel).
 *
 * Run with: node scripts/run-unit-tests.mjs tests/unit/lin-4582-inbox-budget.test.js
 */
import { test, describe, before, after, beforeEach } from 'node:test';
import assert from 'node:assert';
import { startEmailAuthHarness, tokenFromOutbox } from '../fixtures/email-auth-harness.js';
import { createCaptureTransport } from '../../lib/email-transport.js';
import { EMAIL_SEND_THROTTLE_MAX, EMAIL_SEND_DAILY_MAX } from '../../lib/email-auth.js';

// A capture transport whose answer can be scripted: `refuse = {ok:false, …}`
// makes every send resolve that (as the Resend transport does), `null` sends.
function scriptedTransport() {
  const capture = createCaptureTransport();
  return {
    kind: 'capture',
    outbox: capture.outbox,
    lastMessageTo: to => capture.lastMessageTo(to),
    refuse: null,
    attempts: 0,
    async send(message) {
      this.attempts++;
      if (this.refuse) return { ...this.refuse };
      return capture.send(message);
    },
  };
}

function silenced(fn) {
  return async () => {
    const originals = { warn: console.warn, error: console.error };
    console.warn = () => {};
    console.error = () => {};
    try { return await fn(); } finally { Object.assign(console, originals); }
  };
}

describe('LIN-4582: aliases of one inbox share one send budget', () => {
  let harness;
  before(async () => { harness = await startEmailAuthHarness({ transport: scriptedTransport() }); });
  after(async () => { await harness?.close(); });
  beforeEach(async () => { await harness.db.collection('email-magic-links').deleteMany({}); harness.transport.outbox.length = 0; });

  test('a@x.io, a+1@x.io, a+2@x.io then a+3@x.io: the fourth issues no row and sends no mail', silenced(async () => {
    for (const email of ['a@x.io', 'a+1@x.io', 'a+2@x.io']) {
      const res = await harness.browser().requestLink(email);
      assert.strictEqual(res.status, 200);
    }
    const links = harness.db.collection('email-magic-links');
    assert.strictEqual(await links.countDocuments({}), EMAIL_SEND_THROTTLE_MAX);

    const res = await harness.browser().requestLink('a+3@x.io');
    assert.strictEqual(res.status, 200);
    assert.match(res.text, /data-testid="email-check-inbox"/, 'a throttled alias gets the same page');
    assert.strictEqual(await links.countDocuments({}), EMAIL_SEND_THROTTLE_MAX, 'no fourth row');
    assert.strictEqual(harness.transport.lastMessageTo('a+3@x.io'), null, 'no fourth email');
  }));

  test('Gmail: a.b@gmail.com and ab+z@googlemail.com share one budget', silenced(async () => {
    for (const email of ['a.b@gmail.com', 'ab@gmail.com', 'A.B+x@GoogleMail.com']) await harness.browser().requestLink(email);
    await harness.browser().requestLink('ab+z@googlemail.com');
    assert.strictEqual(await harness.db.collection('email-magic-links').countDocuments({}), EMAIL_SEND_THROTTLE_MAX);
    assert.strictEqual(harness.transport.lastMessageTo('ab+z@googlemail.com'), null);
  }));

  test('the guard: john.smith@x.io and johnsmith@x.io are two budgets (dots kept off Gmail)', silenced(async () => {
    for (let i = 0; i < EMAIL_SEND_THROTTLE_MAX; i++) await harness.browser().requestLink('john.smith@x.io');
    const res = await harness.browser().requestLink('johnsmith@x.io');
    assert.strictEqual(res.status, 200);
    assert.ok(harness.transport.lastMessageTo('johnsmith@x.io'), 'johnsmith still gets a link');
  }));

  test('the daily cap is per inbox too', silenced(async () => {
    const links = harness.db.collection('email-magic-links');
    const past = new Date(Date.now() - 60 * 60 * 1000);
    const rows = Array.from({ length: EMAIL_SEND_DAILY_MAX }, (_, i) => ({
      _id: `seed-${i}`, emailNorm: `d+${i}@x.io`, budgetKey: 'd@x.io', mode: 'signin', linkToAccountId: null,
      requestNonceHash: null, createdAt: past, expiresAt: new Date(past.getTime() + 15 * 60 * 1000), consumedAt: null,
    }));
    await links.insertMany(rows);
    await harness.browser().requestLink('d+new@x.io');
    assert.strictEqual(await links.countDocuments({}), EMAIL_SEND_DAILY_MAX, 'refused at the daily cap');
    assert.strictEqual(harness.transport.lastMessageTo('d+new@x.io'), null);
  }));

  test('the identity is untouched: signing in through a+tag@x.io makes an account scoped a+tag@x.io', silenced(async () => {
    const browser = harness.browser();
    await browser.requestLink('A+Tag@x.io');
    const t = tokenFromOutbox(harness.transport, 'a+tag@x.io');
    assert.ok(t, 'the link went to the address as typed (normalised)');
    const { nonce } = await browser.openConfirm(t);
    await browser.confirm(t, nonce);
    const { accountStore } = harness.stores;
    assert.ok(await accountStore.findAccountByIdentity('email', 'a+tag@x.io'), 'scope is the address, not the budget key');
    assert.strictEqual(await accountStore.findAccountByIdentity('email', 'a@x.io'), null);
  }));
});

describe('LIN-4582: a provider-wide refusal is shown, and costs no slot', () => {
  let harness;
  before(async () => { harness = await startEmailAuthHarness({ transport: scriptedTransport() }); });
  after(async () => { await harness?.close(); });
  beforeEach(async () => {
    await harness.db.collection('email-magic-links').deleteMany({});
    harness.transport.outbox.length = 0;
    harness.transport.refuse = null;
  });

  test('the lockout, end to end: four sends during a 429 are each a 503 with no row; once healed the next one sends', silenced(async () => {
    const links = harness.db.collection('email-magic-links');
    harness.transport.refuse = { ok: false, status: 429 };
    for (let i = 0; i < EMAIL_SEND_THROTTLE_MAX + 1; i++) {
      const res = await harness.browser().requestLink('retry@x.io');
      assert.strictEqual(res.status, 503, `attempt ${i + 1}`);
      assert.match(res.text, /data-testid="email-send-unavailable"/);
      assert.doesNotMatch(res.text, /retry@x\.io/, 'no address on the page');
      assert.doesNotMatch(res.text, /429|resend/i, 'no provider detail on the page');
      assert.strictEqual(await links.countDocuments({}), 0, 'the slot was returned');
    }
    assert.strictEqual(harness.transport.attempts >= EMAIL_SEND_THROTTLE_MAX + 1, true, 'each attempt really reached the provider');

    harness.transport.refuse = null;
    const res = await harness.browser().requestLink('retry@x.io');
    assert.strictEqual(res.status, 200);
    assert.match(res.text, /data-testid="email-check-inbox"/);
    assert.ok(tokenFromOutbox(harness.transport, 'retry@x.io'), 'the healed send goes out');
  }));

  for (const refuse of [{ ok: false, error: 'TimeoutError' }, { ok: false, status: 503 }, { ok: false, status: 401 }, { ok: false, status: 403 }]) {
    test(`site-wide: ${JSON.stringify(refuse)} answers 503 and keeps no row`, silenced(async () => {
      harness.transport.refuse = refuse;
      const res = await harness.browser().requestLink('wide@x.io');
      assert.strictEqual(res.status, 503);
      assert.match(res.text, /data-testid="email-send-unavailable"/);
      assert.strictEqual(await harness.db.collection('email-magic-links').countDocuments({}), 0);
    }));
  }

  test('recipient-specific (422): byte-identical to check-inbox, and the slot stays spent — three leave the fourth refused', silenced(async () => {
    const healthy = await harness.browser().requestLink('fine@x.io');
    harness.transport.refuse = { ok: false, status: 422 };
    const links = harness.db.collection('email-magic-links');
    for (let i = 0; i < EMAIL_SEND_THROTTLE_MAX; i++) {
      const res = await harness.browser().requestLink('bounce@x.io');
      assert.strictEqual(res.status, 200);
      assert.strictEqual(res.text, healthy.text, 'byte-identical to a delivered send');
    }
    assert.strictEqual(await links.countDocuments({ emailNorm: 'bounce@x.io' }), EMAIL_SEND_THROTTLE_MAX, 'no refund');
    const before = harness.transport.attempts;
    const fourth = await harness.browser().requestLink('bounce@x.io');
    assert.strictEqual(fourth.text, healthy.text);
    assert.strictEqual(harness.transport.attempts, before, 'the fourth never reaches the provider');
  }));

  test('the log line names the refusal and the status, never the address or link', async () => {
    harness.transport.refuse = { ok: false, status: 429 };
    const lines = [];
    const originals = { log: console.log, warn: console.warn, error: console.error };
    for (const level of Object.keys(originals)) console[level] = (...args) => lines.push(args.map(String).join(' '));
    try {
      await harness.browser().requestLink('logme@x.io');
    } finally {
      Object.assign(console, originals);
    }
    const joined = lines.join('\n');
    assert.match(joined, /\[email-auth\] send refused: provider status=429/);
    assert.ok(!joined.includes('logme@x.io'));
    assert.doesNotMatch(joined, /auth\/email\/confirm\?t=/);
  });
});

describe('LIN-4582: a throw after issue withdraws the row (the page is unchanged)', () => {
  test('a Resend transport with no link origin: check-inbox page, no mail, and no slot spent', silenced(async () => {
    const sent = [];
    const resendLike = { kind: 'resend', async send(message) { sent.push(message); return { ok: true }; } };
    const harness = await startEmailAuthHarness({ transport: resendLike });
    try {
      const res = await harness.browser().requestLink('noorigin@x.io');
      assert.strictEqual(res.status, 200);
      assert.match(res.text, /data-testid="email-check-inbox"/);
      assert.deepStrictEqual(sent, []);
      assert.strictEqual(await harness.db.collection('email-magic-links').countDocuments({}), 0, 'the unsent link was withdrawn');
    } finally {
      await harness.close();
    }
  }));
});
