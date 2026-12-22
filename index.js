// device-lease: an expiring lease on a shared resource, for several scripts or
// agents on one machine.
//
// One device, several drivers. Two drivers on one screen do not fail loudly:
// each one's input lands in the other's window, and both report success. So
// every driver takes a lease before it touches the resource and releases it
// when it is done.
//
//   <dir>/<resource>.json
//   { "holder": "agent-a", "purpose": "filling the form", "since": ..., "expires": ... }
//
// It EXPIRES. A driver that crashes, or a session that is closed mid-task, must
// not strand the resource, so a lease is a claim for a few minutes that a live
// holder keeps renewing. It is not a lock that someone has to remember to undo.
//
// It only works while every driver takes one. It cannot see a program that
// uses the resource without asking.
import {
  closeSync, linkSync, mkdirSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

/** Seconds a lease lasts when no `ttl` is given. */
export const DEFAULT_TTL = 300;

// The guard around each change to a lease file. It is held for the few
// milliseconds a read, a write and a rename take.
const GUARD_STALE_MS = 10_000; // a guard this old belongs to a process that died holding it
const GUARD_TIMEOUT_MS = 15_000; // give up and throw after this long
const BUSY_CODES = new Set(['EEXIST', 'EPERM', 'EACCES', 'EBUSY']);

/** The directory lease files live in: the option, then DEVICE_LEASE_DIR, then a per-user folder. */
export function leaseDir(dir) {
  return dir
    || process.env.DEVICE_LEASE_DIR
    || join(process.env.LOCALAPPDATA || join(homedir(), '.local', 'state'), 'device-lease');
}

/** The lease file for a resource. Characters outside [A-Za-z0-9_.-] become "_". */
export function leaseFile(resource, { dir } = {}) {
  const name = String(resource ?? '').replace(/[^\w.-]/g, '_');
  if (!name) throw new TypeError('device-lease: a resource name is required');
  return join(leaseDir(dir), `${name}.json`);
}

function needHolder(holder) {
  if (typeof holder !== 'string' || !holder) throw new TypeError('device-lease: a holder name is required');
}

function needTtl(ttl) {
  if (typeof ttl !== 'number' || !Number.isFinite(ttl) || ttl <= 0) {
    throw new TypeError('device-lease: ttl must be a positive number of seconds');
  }
}

const sleepCell = new Int32Array(new SharedArrayBuffer(4));
const sleepSync = (ms) => { Atomics.wait(sleepCell, 0, 0, ms); };

// ---------- the guard ----------

function guard(file, fn) {
  const path = `${file}.lock`;
  const deadline = Date.now() + GUARD_TIMEOUT_MS;
  for (;;) {
    try {
      closeSync(openSync(path, 'wx')); // create-if-absent: the one atomic step every OS gives us
      break;
    } catch (err) {
      if (!BUSY_CODES.has(err.code)) throw err;
    }
    clearStaleGuard(path);
    if (Date.now() > deadline) {
      throw new Error(`device-lease: could not get the guard ${path} in ${GUARD_TIMEOUT_MS / 1000}s; delete it if no process is using it`);
    }
    sleepSync(1 + Math.floor(Math.random() * 4));
  }
  try {
    return fn();
  } finally {
    try { unlinkSync(path); } catch { /* already gone */ }
  }
}

// A process that died between creating the guard and removing it would block
// everyone for ever. Its guard is moved aside (one mover wins) and deleted.
function clearStaleGuard(path) {
  try {
    if (Date.now() - statSync(path).mtimeMs <= GUARD_STALE_MS) return;
    const aside = `${path}.${process.pid}.${Math.random().toString(36).slice(2)}`;
    renameSync(path, aside);
    // Between the look and the move, another process may have cleared the old
    // guard and made its own. If that is the one we moved, put it back.
    if (Date.now() - statSync(aside).mtimeMs <= GUARD_STALE_MS) {
      try { linkSync(aside, path); } catch { /* someone made a new one */ }
    }
    unlinkSync(aside);
  } catch { /* it went away, or someone else cleared it */ }
}

// ---------- reading and writing ----------

/** The live leases in a file. A missing, unreadable or corrupt file holds none. */
function read(file, now) {
  try {
    const data = JSON.parse(readFileSync(file, 'utf8'));
    if (data.mode === 'shared') {
      const leases = Object.entries(data.holders || {})
        .filter(([, h]) => h && h.expires > now)
        .map(([holder, h]) => ({
          mode: 'shared', holder, purpose: h.purpose || '', resource: data.resource, since: h.since, expires: h.expires, pid: h.pid,
        }));
      return { mode: leases.length ? 'shared' : null, leases };
    }
    if (data.expires > now) return { mode: 'exclusive', leases: [{ ...data, mode: 'exclusive' }] };
  } catch { /* nobody's */ }
  return { mode: null, leases: [] };
}

// Written beside and renamed over, so a reader never sees half a file.
function write(file, data) {
  const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
  writeFileSync(tmp, JSON.stringify(data, null, 2));
  for (let attempt = 0; ; attempt++) {
    try {
      renameSync(tmp, file);
      return;
    } catch (err) {
      // Some systems refuse a rename for an instant while a reader has the file open.
      if (attempt >= 50 || !BUSY_CODES.has(err.code)) {
        try { unlinkSync(tmp); } catch { /* nothing to clean */ }
        throw err;
      }
      sleepSync(2);
    }
  }
}

function remove(file) {
  try { unlinkSync(file); } catch { /* already gone */ }
}

const sharedFile = (resource, leases) => ({
  mode: 'shared',
  resource,
  holders: Object.fromEntries(leases.map((l) => [l.holder, {
    purpose: l.purpose, since: l.since, expires: l.expires, pid: l.pid,
  }])),
});

/** The lease a newcomer waits longest for. */
const blocker = (leases) => leases.reduce((a, b) => (a && a.expires >= b.expires ? a : b), null);

// ---------- the API ----------

/** Every live lease on a resource: one when exclusive, any number when shared, none when free. */
export function holders(resource, { dir, now = Date.now } = {}) {
  return read(leaseFile(resource, { dir }), now()).leases;
}

/**
 * The live lease on a resource, or null. An expired one is nobody's. When the
 * resource is shared, this is the shared lease that expires last.
 */
export function who(resource, opts = {}) {
  return blocker(holders(resource, opts));
}

function claim(resource, holder, {
  purpose = '', ttl = DEFAULT_TTL, shared, dir, now = Date.now, mustHold = false,
} = {}) {
  needHolder(holder);
  needTtl(ttl);
  const file = leaseFile(resource, { dir });
  mkdirSync(leaseDir(dir), { recursive: true });
  return guard(file, () => {
    const state = read(file, now());
    const mine = state.leases.find((l) => l.holder === holder);
    const others = state.leases.filter((l) => l.holder !== holder);
    const refused = (leases) => ({ ok: false, lease: blocker(leases), holders: leases });

    if (mustHold && !mine) return refused(state.leases);
    const wantShared = shared ?? (mustHold ? mine.mode === 'shared' : false);
    // An exclusive taker waits for every other holder. A shared taker waits
    // only for an exclusive one.
    if (!wantShared && others.length) return refused(others);
    if (wantShared && state.mode === 'exclusive' && others.length) return refused(others);

    const lease = {
      mode: wantShared ? 'shared' : 'exclusive',
      holder,
      purpose: purpose || mine?.purpose || '',
      resource: String(resource),
      since: mine?.since || now(),
      expires: now() + ttl * 1000,
      pid: process.pid,
    };
    write(file, wantShared ? sharedFile(String(resource), [...others, lease]) : lease);

    // Read back what is on disk and answer from that, not from what we meant to write.
    const after = read(file, now());
    const got = after.leases.find((l) => l.holder === holder);
    return got ? { ok: true, lease: got, holders: after.leases } : refused(after.leases);
  });
}

/**
 * Take the resource, or renew our own claim on it. Returns
 * { ok: true, lease } or { ok: false, lease: <the holder's> }.
 */
export function take(resource, holder, opts = {}) {
  return claim(resource, holder, { ...opts, mustHold: false });
}

/** Extend a lease we still hold. Unlike take(), it never takes a free resource. */
export function renew(resource, holder, opts = {}) {
  return claim(resource, holder, { ...opts, mustHold: true });
}

/** Give it back. Only a holder can; anyone can with force (a wedged lease). */
export function release(resource, holder, { force = false, dir, now = Date.now } = {}) {
  needHolder(holder);
  const file = leaseFile(resource, { dir });
  const state = read(file, now());
  if (!state.leases.length) { // free already: clear an expired or corrupt file if we can
    try { guard(file, () => { if (!read(file, now()).leases.length) remove(file); }); } catch { /* no directory yet */ }
    return true;
  }
  return guard(file, () => {
    const live = read(file, now());
    const others = live.leases.filter((l) => l.holder !== holder);
    const mine = live.leases.length > others.length;
    if (others.length && !mine && !force) return false;
    if (live.mode === 'shared' && others.length && !force) write(file, sharedFile(String(resource), others));
    else remove(file);
    return true;
  });
}

/** Wait up to `seconds` for the resource to come free, then take it. */
export async function wait(resource, holder, { seconds = 0, pollMs, ...opts } = {}) {
  const now = opts.now || Date.now;
  const until = now() + seconds * 1000;
  for (;;) {
    const got = take(resource, holder, opts);
    if (got.ok || now() >= until) return got;
    const guess = pollMs ?? Math.min(5000, Math.max(500, got.lease ? got.lease.expires - now() : 1000));
    const delay = Math.max(1, Math.min(guess, until - now()));
    await new Promise((r) => { setTimeout(r, delay); });
  }
}

/** Thrown by withLease() when the resource is someone else's. `lease` is theirs. */
export class LeaseBusyError extends Error {
  constructor(resource, result, now) {
    super(`${resource} is held by ${describe(result.lease, now)}`);
    this.name = 'LeaseBusyError';
    this.code = 'ELEASEBUSY';
    this.resource = String(resource);
    this.lease = result.lease;
    this.holders = result.holders;
  }
}

/**
 * Take the lease, run fn(lease, signal), and always release. The lease is
 * renewed on a timer while fn runs. `signal` aborts if a renewal finds the
 * lease gone (the process was frozen past the expiry and someone else took it).
 */
export async function withLease(resource, holder, fn, { wait: waitSeconds = 0, renewEvery, ...opts } = {}) {
  const ttl = opts.ttl ?? DEFAULT_TTL;
  const got = waitSeconds > 0
    ? await wait(resource, holder, { ...opts, seconds: waitSeconds })
    : take(resource, holder, opts);
  if (!got.ok) throw new LeaseBusyError(resource, got, (opts.now || Date.now)());

  const lost = new AbortController();
  const timer = setInterval(() => {
    try {
      const again = renew(resource, holder, { ttl, dir: opts.dir, now: opts.now });
      if (!again.ok && !lost.signal.aborted) lost.abort(new Error(`device-lease: the lease on ${resource} was lost`));
    } catch { /* a failed renewal is tried again on the next tick */ }
  }, (renewEvery ?? ttl / 3) * 1000);
  try {
    return await fn(got.lease, lost.signal);
  } finally {
    clearInterval(timer);
    release(resource, holder, { dir: opts.dir, now: opts.now });
  }
}

/** "agent-a (filling the form), for another 240s", or "nobody". */
export const describe = (lease, now = Date.now()) => (lease
  ? `${lease.holder}${lease.purpose ? ` (${lease.purpose})` : ''}, for another ${Math.max(0, Math.round((lease.expires - now) / 1000))}s`
  : 'nobody');
