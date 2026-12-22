/** Seconds a lease lasts when no `ttl` is given (300). */
export const DEFAULT_TTL: number;

export type LeaseMode = 'exclusive' | 'shared';

export interface Lease {
  mode: LeaseMode;
  /** The name the lease was taken with. */
  holder: string;
  /** What the holder said it is doing. Empty when it said nothing. */
  purpose: string;
  resource: string;
  /** Milliseconds since the epoch: when this holder first took it. Renewals keep it. */
  since: number;
  /** Milliseconds since the epoch: when the lease lapses unless renewed. */
  expires: number;
  /** The process that last took or renewed it. Informational only. */
  pid: number;
}

export interface LeaseOptions {
  /** Lease directory. Default: DEVICE_LEASE_DIR, else a per-user folder. */
  dir?: string;
  /** The clock, in milliseconds. Default Date.now. For tests. */
  now?: () => number;
}

export interface TakeOptions extends LeaseOptions {
  /** What you are doing, shown to anyone who is refused. Kept across renewals. */
  purpose?: string;
  /** Seconds the lease lasts without a renewal. Default 300. */
  ttl?: number;
  /**
   * Hold alongside other shared holders. Default false (exclusive) for take();
   * renew() keeps the mode the lease already has.
   */
  shared?: boolean;
}

export interface TakeResult {
  /** True when the resource is yours. */
  ok: boolean;
  /** When ok, your lease. Otherwise the lease in your way (the one that expires last), or null. */
  lease: Lease | null;
  /** When ok, every live lease including yours. Otherwise every lease in your way. */
  holders: Lease[];
}

export interface WaitOptions extends TakeOptions {
  /** How long to keep trying. Default 0: try once. */
  seconds?: number;
  /** Milliseconds between tries. Default: until the holder's expiry, between 500 and 5000. */
  pollMs?: number;
}

export interface WithLeaseOptions extends TakeOptions {
  /** Seconds to wait for the resource before giving up. Default 0. */
  wait?: number;
  /** Seconds between renewals. Default ttl / 3. */
  renewEvery?: number;
}

/** The directory lease files live in. */
export function leaseDir(dir?: string): string;

/** The lease file for a resource. Characters outside [A-Za-z0-9_.-] become "_". */
export function leaseFile(resource: string, options?: { dir?: string }): string;

/** Every live lease on a resource: one when exclusive, any number when shared, none when free. */
export function holders(resource: string, options?: LeaseOptions): Lease[];

/**
 * The live lease on a resource, or null. An expired, missing or unreadable
 * lease is nobody's. When shared, the shared lease that expires last.
 */
export function who(resource: string, options?: LeaseOptions): Lease | null;

/** Take the resource, or renew your own lease on it. Never throws for "busy". */
export function take(resource: string, holder: string, options?: TakeOptions): TakeResult;

/** Extend a lease you still hold. Unlike take(), it never takes a free resource. */
export function renew(resource: string, holder: string, options?: TakeOptions): TakeResult;

/**
 * Give it back. True when the resource is no longer yours (including when it
 * never was and nobody holds it). False when someone else holds it and
 * `force` is not set.
 */
export function release(resource: string, holder: string, options?: LeaseOptions & { force?: boolean }): boolean;

/** Wait up to `seconds` for the resource to come free, then take it. */
export function wait(resource: string, holder: string, options?: WaitOptions): Promise<TakeResult>;

/** Thrown by withLease() when the resource is someone else's. */
export class LeaseBusyError extends Error {
  name: 'LeaseBusyError';
  code: 'ELEASEBUSY';
  resource: string;
  lease: Lease | null;
  holders: Lease[];
}

/**
 * Take the lease, run `fn`, and always release, whether `fn` returns or throws.
 * The lease is renewed on a timer while `fn` runs. `signal` aborts if a renewal
 * finds the lease gone. Rejects with LeaseBusyError when it cannot be taken.
 */
export function withLease<T>(
  resource: string,
  holder: string,
  fn: (lease: Lease, signal: AbortSignal) => T | Promise<T>,
  options?: WithLeaseOptions,
): Promise<T>;

/** "agent-a (filling the form), for another 240s", or "nobody". `now` in milliseconds. */
export function describe(lease: Lease | null, now?: number): string;
