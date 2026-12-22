import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  DEFAULT_TTL, LeaseBusyError, describe, holders, leaseDir, leaseFile, release, renew, take, wait, who, withLease,
} from '../index.js';

/** A temp lease directory and a clock the test moves by hand. */
function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), 'device-lease-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const clock = { t: 1_000_000 };
  return { dir, clock, opts: { dir, now: () => clock.t } };
}

test('take gives a free resource to the first holder', (t) => {
  const { opts, clock } = setup(t);
  const got = take('phone', 'a', { ...opts, purpose: 'filling the form' });
  assert.equal(got.ok, true);
  assert.deepEqual(got.lease, {
    mode: 'exclusive', holder: 'a', purpose: 'filling the form', resource: 'phone',
    since: clock.t, expires: clock.t + DEFAULT_TTL * 1000, pid: process.pid,
  });
  assert.deepEqual(who('phone', opts), got.lease);
  assert.deepEqual(holders('phone', opts), [got.lease]);
});

test('who is null for a resource nobody has taken', (t) => {
  const { opts } = setup(t);
  assert.equal(who('phone', opts), null);
  assert.deepEqual(holders('phone', opts), []);
});

test('taking again by the same holder renews: later expiry, same since, purpose kept', (t) => {
  const { opts, clock } = setup(t);
  take('phone', 'a', { ...opts, purpose: 'first job', ttl: 60 });
  const since = clock.t;
  clock.t += 30_000;
  const again = take('phone', 'a', { ...opts, ttl: 60 });
  assert.equal(again.ok, true);
  assert.equal(again.lease.since, since);
  assert.equal(again.lease.expires, clock.t + 60_000);
  assert.equal(again.lease.purpose, 'first job');
  assert.equal(take('phone', 'a', { ...opts, purpose: 'second job' }).lease.purpose, 'second job');
});

test('a second holder is refused and told who has it', (t) => {
  const { opts } = setup(t);
  const first = take('phone', 'a', { ...opts, purpose: 'busy' });
  const second = take('phone', 'b', opts);
  assert.equal(second.ok, false);
  assert.deepEqual(second.lease, first.lease);
  assert.equal(who('phone', opts).holder, 'a');
});

test('a second holder is allowed once the lease expires', (t) => {
  const { opts, clock } = setup(t);
  take('phone', 'a', { ...opts, ttl: 60 });
  clock.t += 59_999;
  assert.equal(take('phone', 'b', opts).ok, false);
  clock.t += 1; // expires > now is the test, so the lease is dead AT its expiry
  assert.equal(who('phone', opts), null);
  const got = take('phone', 'b', opts);
  assert.equal(got.ok, true);
  assert.equal(got.lease.since, clock.t, 'a new holder starts a new lease');
  assert.equal(take('phone', 'a', opts).ok, false, 'the old holder is now the one refused');
});

test('a second holder is allowed after release', (t) => {
  const { opts } = setup(t);
  take('phone', 'a', opts);
  assert.equal(release('phone', 'a', opts), true);
  assert.equal(who('phone', opts), null);
  assert.equal(existsSync(leaseFile('phone', opts)), false);
  assert.equal(take('phone', 'b', opts).ok, true);
});

test('release by a non-holder is refused, and force overrides', (t) => {
  const { opts } = setup(t);
  take('phone', 'a', opts);
  assert.equal(release('phone', 'b', opts), false);
  assert.equal(who('phone', opts).holder, 'a');
  assert.equal(release('phone', 'b', { ...opts, force: true }), true);
  assert.equal(who('phone', opts), null);
});

test('release of a free resource is true, and clears an expired file', (t) => {
  const { opts, clock } = setup(t);
  assert.equal(release('phone', 'a', opts), true);
  take('phone', 'a', { ...opts, ttl: 1 });
  clock.t += 5000;
  assert.equal(release('phone', 'b', opts), true);
  assert.equal(existsSync(leaseFile('phone', opts)), false);
});

test('renew extends a held lease and never takes a free or foreign one', (t) => {
  const { opts, clock } = setup(t);
  assert.deepEqual(renew('phone', 'a', opts), { ok: false, lease: null, holders: [] });
  assert.equal(who('phone', opts), null, 'renew did not take it');

  take('phone', 'a', { ...opts, ttl: 60, purpose: 'job' });
  clock.t += 10_000;
  const again = renew('phone', 'a', { ...opts, ttl: 60 });
  assert.equal(again.ok, true);
  assert.equal(again.lease.expires, clock.t + 60_000);
  assert.equal(again.lease.purpose, 'job');

  const other = renew('phone', 'b', opts);
  assert.equal(other.ok, false);
  assert.equal(other.lease.holder, 'a');

  clock.t += 60_000;
  assert.equal(renew('phone', 'a', opts).ok, false, 'an expired lease cannot be renewed');
});

test('a corrupt lease file is treated as free', (t) => {
  const { opts } = setup(t);
  take('phone', 'a', opts); // makes the directory
  for (const junk of ['', '{ "holder": "a", "expi', 'null', '[]', '{"holder":"a"}', '{"holder":"a","expires":"soon"}']) {
    writeFileSync(leaseFile('phone', opts), junk);
    assert.equal(who('phone', opts), null, `who: ${JSON.stringify(junk)}`);
    const got = take('phone', 'b', opts);
    assert.equal(got.ok, true, `take: ${JSON.stringify(junk)}`);
    assert.equal(JSON.parse(readFileSync(leaseFile('phone', opts), 'utf8')).holder, 'b');
  }
});

test('resource names are made safe for file names', (t) => {
  const { dir, opts } = setup(t);
  assert.equal(leaseFile('usb:1/2 three', opts), join(dir, 'usb_1_2_three.json'));
  assert.equal(leaseFile('../../etc/passwd', opts), join(dir, '.._.._etc_passwd.json'));
  assert.equal(leaseFile('gpu-0.main', opts), join(dir, 'gpu-0.main.json'));
  take('../escape', 'a', opts);
  assert.deepEqual(readdirSync(dir), ['.._escape.json']);
  assert.throws(() => leaseFile('', opts), TypeError);
  assert.throws(() => take('phone', '', opts), TypeError);
  assert.throws(() => take('phone', 'a', { ...opts, ttl: 0 }), TypeError);
});

test('the directory comes from the option, then DEVICE_LEASE_DIR, then a per-user folder', (t) => {
  const before = process.env.DEVICE_LEASE_DIR;
  t.after(() => { if (before === undefined) delete process.env.DEVICE_LEASE_DIR; else process.env.DEVICE_LEASE_DIR = before; });
  process.env.DEVICE_LEASE_DIR = join('from', 'env');
  assert.equal(leaseDir('explicit'), 'explicit');
  assert.equal(leaseDir(), join('from', 'env'));
  delete process.env.DEVICE_LEASE_DIR;
  assert.match(leaseDir(), /device-lease$/);
});

test('nothing but the lease file is left behind', (t) => {
  const { dir, opts } = setup(t);
  take('phone', 'a', opts);
  take('phone', 'a', opts);
  take('phone', 'b', opts);
  assert.deepEqual(readdirSync(dir), ['phone.json']);
  release('phone', 'a', opts);
  assert.deepEqual(readdirSync(dir), []);
});

test('a guard left by a dead process is cleared, not waited on for ever', (t) => {
  const { opts } = setup(t);
  take('phone', 'a', opts);
  release('phone', 'a', opts);
  const guard = `${leaseFile('phone', opts)}.lock`;
  writeFileSync(guard, '');
  const old = new Date(Date.now() - 60_000);
  utimesSync(guard, old, old);
  assert.equal(take('phone', 'b', opts).ok, true);
  assert.equal(existsSync(guard), false);
});

test('describe says who, what and for how long', () => {
  assert.equal(describe(null), 'nobody');
  assert.equal(describe({ holder: 'a', purpose: '', expires: 61_000 }, 1000), 'a, for another 60s');
  assert.equal(describe({ holder: 'a', purpose: 'the form', expires: 61_000 }, 1000), 'a (the form), for another 60s');
  assert.equal(describe({ holder: 'a', purpose: '', expires: 500 }, 1000), 'a, for another 0s');
});

// ---------- wait ----------

test('wait takes a free resource at once', async (t) => {
  const { opts } = setup(t);
  const got = await wait('phone', 'a', { ...opts, seconds: 5 });
  assert.equal(got.ok, true);
});

test('wait succeeds when the holder releases in time', async (t) => {
  const { dir } = setup(t);
  take('phone', 'a', { dir });
  setTimeout(() => release('phone', 'a', { dir }), 150);
  const started = Date.now();
  const got = await wait('phone', 'b', { dir, seconds: 10, pollMs: 25 });
  assert.equal(got.ok, true);
  assert.equal(got.lease.holder, 'b');
  assert.ok(Date.now() - started < 5000);
});

test('wait succeeds when the lease runs out by itself', async (t) => {
  const { dir } = setup(t);
  take('phone', 'a', { dir, ttl: 0.3 });
  const got = await wait('phone', 'b', { dir, seconds: 10 });
  assert.equal(got.ok, true);
});

test('wait times out and reports the holder', async (t) => {
  const { dir } = setup(t);
  take('phone', 'a', { dir, purpose: 'long job' });
  const started = Date.now();
  const got = await wait('phone', 'b', { dir, seconds: 0.4 });
  const took = Date.now() - started;
  assert.equal(got.ok, false);
  assert.equal(got.lease.holder, 'a');
  assert.ok(took >= 350 && took < 3000, `returned after ${took}ms`);
  assert.equal(who('phone', { dir }).holder, 'a');
});

test('wait with no seconds tries once', async (t) => {
  const { dir } = setup(t);
  take('phone', 'a', { dir });
  const started = Date.now();
  assert.equal((await wait('phone', 'b', { dir })).ok, false);
  assert.ok(Date.now() - started < 400);
});

// ---------- withLease ----------

test('withLease holds the lease while fn runs, returns its value, then releases', async (t) => {
  const { dir } = setup(t);
  const value = await withLease('phone', 'a', async (lease, signal) => {
    assert.equal(lease.holder, 'a');
    assert.equal(signal.aborted, false);
    assert.equal(who('phone', { dir }).holder, 'a');
    assert.equal(take('phone', 'b', { dir }).ok, false);
    return 42;
  }, { dir, purpose: 'job' });
  assert.equal(value, 42);
  assert.equal(who('phone', { dir }), null);
});

test('withLease releases when fn throws, and passes the error on', async (t) => {
  const { dir } = setup(t);
  await assert.rejects(withLease('phone', 'a', async () => { throw new Error('boom'); }, { dir }), /boom/);
  assert.equal(who('phone', { dir }), null);
  await assert.rejects(withLease('phone', 'a', () => { throw new Error('sync boom'); }, { dir }), /sync boom/);
  assert.equal(who('phone', { dir }), null);
});

test('withLease rejects with LeaseBusyError and does not run fn or release the holder', async (t) => {
  const { dir } = setup(t);
  take('phone', 'a', { dir, purpose: 'mine' });
  let ran = false;
  await assert.rejects(withLease('phone', 'b', () => { ran = true; }, { dir }), (err) => {
    assert.ok(err instanceof LeaseBusyError);
    assert.equal(err.code, 'ELEASEBUSY');
    assert.equal(err.lease.holder, 'a');
    assert.match(err.message, /phone is held by a \(mine\)/);
    return true;
  });
  assert.equal(ran, false);
  assert.equal(who('phone', { dir }).holder, 'a');
});

test('withLease renews on a timer, so fn can outlast the ttl', async (t) => {
  const { dir } = setup(t);
  await withLease('phone', 'a', async (lease) => {
    await new Promise((r) => { setTimeout(r, 900); }); // three times the ttl
    const now = who('phone', { dir });
    assert.equal(now?.holder, 'a');
    assert.ok(now.expires > lease.expires, 'the expiry moved on');
    assert.equal(take('phone', 'b', { dir }).ok, false);
  }, { dir, ttl: 0.3 });
  assert.equal(who('phone', { dir }), null);
});

test('withLease aborts its signal when the lease is lost', async (t) => {
  const { dir } = setup(t);
  await withLease('phone', 'a', async (lease, signal) => {
    release('phone', 'x', { dir, force: true }); // someone clears it by force
    take('phone', 'b', { dir });
    await new Promise((r) => { signal.addEventListener('abort', r); });
    assert.equal(signal.aborted, true);
  }, { dir, ttl: 0.3 });
  assert.equal(who('phone', { dir }).holder, 'b', 'the new holder is not released by the old one');
});

test('withLease can wait for the resource', async (t) => {
  const { dir } = setup(t);
  take('phone', 'a', { dir });
  setTimeout(() => release('phone', 'a', { dir }), 100);
  assert.equal(await withLease('phone', 'b', () => 'done', { dir, wait: 10, pollMs: 25 }), 'done');
});

// ---------- shared ----------

test('many shared holders hold at once, each with its own expiry', (t) => {
  const { opts, clock } = setup(t);
  assert.equal(take('browser', 'a', { ...opts, shared: true, ttl: 60, purpose: 'scraping' }).ok, true);
  const b = take('browser', 'b', { ...opts, shared: true, ttl: 120 });
  assert.equal(b.ok, true);
  assert.deepEqual(b.holders.map((l) => l.holder).sort(), ['a', 'b']);
  assert.deepEqual(holders('browser', opts).map((l) => [l.holder, l.mode, l.purpose, l.expires - clock.t]).sort(),
    [['a', 'shared', 'scraping', 60_000], ['b', 'shared', '', 120_000]]);
  assert.equal(who('browser', opts).holder, 'b', 'who is the one that expires last');

  clock.t += 60_000;
  assert.deepEqual(holders('browser', opts).map((l) => l.holder), ['b'], 'a ran out, b did not');
});

test('an exclusive taker waits until no shared holder remains', (t) => {
  const { opts, clock } = setup(t);
  take('browser', 'a', { ...opts, shared: true, ttl: 60 });
  take('browser', 'b', { ...opts, shared: true, ttl: 120 });

  const refused = take('browser', 'restart', opts);
  assert.equal(refused.ok, false);
  assert.equal(refused.lease.holder, 'b');
  assert.deepEqual(refused.holders.map((l) => l.holder).sort(), ['a', 'b']);

  assert.equal(release('browser', 'a', opts), true);
  assert.equal(take('browser', 'restart', opts).ok, false, 'b remains');
  clock.t += 120_000;
  const got = take('browser', 'restart', opts);
  assert.equal(got.ok, true);
  assert.equal(got.lease.mode, 'exclusive');
});

test('a shared taker is refused while an exclusive lease is live', (t) => {
  const { opts, clock } = setup(t);
  take('browser', 'restart', { ...opts, ttl: 30 });
  const refused = take('browser', 'a', { ...opts, shared: true });
  assert.equal(refused.ok, false);
  assert.equal(refused.lease.holder, 'restart');
  clock.t += 30_000;
  assert.equal(take('browser', 'a', { ...opts, shared: true }).ok, true);
});

test('a shared holder renews only itself and keeps its mode', (t) => {
  const { opts, clock } = setup(t);
  take('browser', 'a', { ...opts, shared: true, ttl: 60 });
  take('browser', 'b', { ...opts, shared: true, ttl: 60 });
  clock.t += 30_000;
  const again = renew('browser', 'a', { ...opts, ttl: 60 });
  assert.equal(again.ok, true);
  assert.equal(again.lease.mode, 'shared');
  clock.t += 30_000;
  assert.deepEqual(holders('browser', opts).map((l) => l.holder), ['a']);
});

test('release in shared mode removes one holder; a stranger is refused', (t) => {
  const { opts } = setup(t);
  take('browser', 'a', { ...opts, shared: true });
  take('browser', 'b', { ...opts, shared: true });
  assert.equal(release('browser', 'stranger', opts), false);
  assert.equal(release('browser', 'a', opts), true);
  assert.deepEqual(holders('browser', opts).map((l) => l.holder), ['b']);
  assert.equal(release('browser', 'b', opts), true);
  assert.equal(existsSync(leaseFile('browser', opts)), false);

  take('browser', 'a', { ...opts, shared: true });
  take('browser', 'b', { ...opts, shared: true });
  assert.equal(release('browser', 'stranger', { ...opts, force: true }), true);
  assert.deepEqual(holders('browser', opts), []);
});

test('your own hold never blocks you: a lone shared holder can go exclusive and back', (t) => {
  const { opts, clock } = setup(t);
  take('browser', 'a', { ...opts, shared: true, purpose: 'job' });
  const since = clock.t;
  clock.t += 1000;
  const up = take('browser', 'a', opts);
  assert.equal(up.ok, true);
  assert.equal(up.lease.mode, 'exclusive');
  assert.equal(up.lease.since, since);
  assert.equal(take('browser', 'b', { ...opts, shared: true }).ok, false);
  assert.equal(take('browser', 'a', { ...opts, shared: true }).lease.mode, 'shared');
  assert.equal(take('browser', 'b', { ...opts, shared: true }).ok, true);
  assert.equal(take('browser', 'a', opts).ok, false, 'not while b shares it');
});

test('withLease works in shared mode and leaves the other holders alone', async (t) => {
  const { dir } = setup(t);
  take('browser', 'b', { dir, shared: true });
  await assert.rejects(withLease('browser', 'a', async () => {
    assert.deepEqual(holders('browser', { dir }).map((l) => l.holder).sort(), ['a', 'b']);
    throw new Error('boom');
  }, { dir, shared: true }), /boom/);
  assert.deepEqual(holders('browser', { dir }).map((l) => l.holder), ['b']);
});
