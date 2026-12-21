import { randomBytes } from "node:crypto";
import type {
  Subscription,
  SubscriptionStatus,
  StreamEvent,
  NotificationChannelType,
  SubscriptionConfig,
  StreamEventType,
  NotificationDigestOption,
  QuietHoursConfig,
  NotificationAuditEntry,
  AuditFieldChange,
  AuditContext,
  AuditHistoryPage,
  AuditActionType,
  AuditSource,
  AuditActorProofType,
} from "./types.ts";
import {
  DEFAULT_DIGEST_HOUR_LOCAL,
  canonicalizeTimeZone,
  computeNextDigestAt,
  type DigestSchedule,
} from "./digest-schedule.ts";
import { sanitizeWebhookUrl, sanitizeTelegramChatId } from "../privacy.ts";

/**
 * Bounded retention cap for per-address notification preference audit history.
 * When exceeded, the oldest entries are pruned and the pruned count is tracked.
 */
export const AUDIT_RETENTION_CAP_PER_ADDRESS = 200;
export const REJECTED_RETENTION_CAP_PER_ADDRESS = 50;

export interface CreateSubscriptionInput {
  address: string;
  channel: NotificationChannelType;
  config: SubscriptionConfig;
  eventTypes: StreamEventType[];
  digest?: NotificationDigestOption;
  destinationVerified?: boolean;
  quietHours?: QuietHoursConfig;
  /** IANA zone; opts the subscription into timezone-aware digest scheduling. */
  timeZone?: string;
  /** Local hour (0-23) for `daily_digest`; defaults to DEFAULT_DIGEST_HOUR_LOCAL. */
  digestHourLocal?: number;
}

export function getDestinationKey(
  channel: NotificationChannelType,
  config: SubscriptionConfig
): string | null {
  switch (channel) {
    case "sms":
      return config.sms?.phoneNumber ? `sms:${config.sms.phoneNumber.trim()}` : null;
    case "web_push":
      return config.web_push?.endpoint ? `web_push:${config.web_push.endpoint.trim()}` : null;
    case "email":
      return config.email?.email ? `email:${config.email.email.trim().toLowerCase()}` : null;
    case "telegram":
      return config.telegram?.chatId ? `telegram:${config.telegram.chatId.trim()}` : null;
    case "webhook":
      return config.webhook?.url ? `webhook:${config.webhook.url.trim()}` : null;
  }
}

export interface DigestScheduleUpdate {
  digest?: NotificationDigestOption;
  /** `null` removes the time zone and restores the pre-#875 behaviour. */
  timeZone?: string | null;
  digestHourLocal?: number;
}

const toSeconds = (ms: number): number => Math.floor(ms / 1000);

/** A buffered digest event and when it entered the buffer. */
export interface PendingDigestEvent {
  event: StreamEvent;
  /** Epoch ms the event was buffered; drives expiry. */
  enqueuedAt: number;
}

/** Why buffered digest events were discarded instead of delivered. */
export type DigestDropReason = "expired" | "buffer_overflow" | "subscription_removed" | "unsubscribed";

/** Audit record written whenever buffered digest events are discarded. */
export interface DigestDropRecord {
  subscriptionId: string;
  address: string;
  reason: DigestDropReason;
  eventIds: string[];
  /** Epoch ms of the drop. */
  at: number;
}

/**
 * Buffered events older than this are expired (with a drop record) rather than
 * kept forever, e.g. for a subscription that stays paused or bounced.
 */
export const DIGEST_EVENT_MAX_AGE_MS = 7 * 24 * 3_600_000;
/** Per-subscription buffer cap; the oldest events are dropped (with a record) beyond it. */
export const DIGEST_BUFFER_MAX_EVENTS = 1_000;
/** First retry delay after a failed digest delivery; doubles per failure. */
export const DIGEST_RETRY_BASE_MS = 5 * 60_000;
/** Upper bound for the digest retry delay. */
export const DIGEST_RETRY_MAX_MS = 60 * 60_000;
const DIGEST_DROP_LOG_MAX = 500;

/** Backoff before the next digest retry after `failures` consecutive failures (>= 1). */
export function digestRetryDelayMs(failures: number): number {
  const exponent = Math.max(0, failures - 1);
  return Math.min(DIGEST_RETRY_MAX_MS, DIGEST_RETRY_BASE_MS * 2 ** exponent);
}

/**
 * The digest schedule a subscription follows, or `null` when its events are
 * handled by the existing non-timezone path. Only email subscriptions that carry a time zone
 * and a non-instant digest are scheduled; everything else (including every
 * subscription created before #875) keeps the existing non-timezone digest behaviour.
 */
export function digestScheduleOf(
  sub: Pick<Subscription, "channel" | "digest" | "timeZone" | "digestHourLocal">
): DigestSchedule | null {
  if (sub.channel !== "email" || sub.digest === "instant" || !sub.timeZone) return null;
  return {
    digest: sub.digest,
    timeZone: sub.timeZone,
    digestHourLocal: sub.digestHourLocal ?? DEFAULT_DIGEST_HOUR_LOCAL,
  };
}

export interface UpdateSubscriptionInput {
  channel?: NotificationChannelType;
  config?: SubscriptionConfig;
  webhookSecret?: string;
  eventTypes?: StreamEventType[];
  digest?: NotificationDigestOption;
  status?: SubscriptionStatus;
}

export interface SubscriptionStoreOptions {
  maxAuditEntriesPerAddress?: number;
}

/**
 * Masks an email address by redacting the local-part beyond the first 1-2
 * characters so preference history remains distinguishable without exposing PII.
 * e.g. "alice@example.com" -> "al***@example.com"
 */
export function maskEmailLocalPart(email?: string | null): string {
  if (!email || !email.includes("@")) return "unknown";
  const atIndex = email.indexOf("@");
  const local = email.slice(0, atIndex);
  const domain = email.slice(atIndex + 1);
  if (!domain) return "unknown";
  if (local.length <= 1) return `*@${domain}`;
  if (local.length === 2) return `${local[0]}*@${domain}`;
  return `${local.slice(0, 2)}***@${domain}`;
}

/**
 * Produces a redacted destination string for audit logs and UI timelines.
 * Never exposes email local-parts in full, webhook secrets/paths, or full chat IDs.
 */
export function maskDestination(
  channel: NotificationChannelType,
  config?: SubscriptionConfig
): string | undefined {
  if (!config) return undefined;
  if (channel === "email") {
    return maskEmailLocalPart(config.email?.email);
  }
  if (channel === "webhook") {
    return sanitizeWebhookUrl(config.webhook?.url);
  }
  if (channel === "telegram") {
    return sanitizeTelegramChatId(config.telegram?.chatId);
  }
  return undefined;
}

function getRawDestination(
  channel: NotificationChannelType,
  config?: SubscriptionConfig
): string {
  if (!config) return "";
  if (channel === "email") return config.email?.email ?? "";
  if (channel === "webhook") return config.webhook?.url ?? "";
  if (channel === "telegram") return config.telegram?.chatId ?? "";
  return "";
}

function freezeAuditEntry(entry: NotificationAuditEntry): NotificationAuditEntry {
  const frozenChanges = Object.freeze(
    entry.changes.map((c) =>
      Object.freeze({
        field: c.field,
        before: Array.isArray(c.before) ? Object.freeze([...c.before]) : c.before,
        after: Array.isArray(c.after) ? Object.freeze([...c.after]) : c.after,
      })
    )
  );
  return Object.freeze({
    ...entry,
    changes: frozenChanges,
  });
}

function normalizeEventTypes(types: StreamEventType[]): StreamEventType[] {
  return [...new Set(types)].sort();
}

export class SubscriptionStore {
  private subscriptions = new Map<string, Subscription>();
  private disabledDestinations = new Map<string, string>();
  private deliveredIdempotencyKeys = new Set<string>();
  private digestQueue = new Map<string, StreamEvent[]>();
  private pendingDigestEvents = new Map<string, PendingDigestEvent[]>();
  private digestDropLog: DigestDropRecord[] = [];
  private auditHistory = new Map<string, NotificationAuditEntry[]>();
  private rejectedHistory = new Map<string, NotificationAuditEntry[]>();
  private auditSequence = new Map<string, number>();
  private prunedAuditCounts = new Map<string, number>();
  private addressLocks = new Map<string, Promise<unknown>>();
  private readonly maxAuditEntriesPerAddress: number;

  constructor(options: SubscriptionStoreOptions = {}) {
    this.maxAuditEntriesPerAddress =
      options.maxAuditEntriesPerAddress ?? AUDIT_RETENTION_CAP_PER_ADDRESS;
  }

  /**
   * Serializes async operations per address so concurrent updates produce
   * strictly monotonic audit sequence numbers and consistent before/after diffs.
   */
  private withAddressLock<T>(address: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.addressLocks.get(address) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    const tail = next.then(
      () => undefined,
      () => undefined
    );
    this.addressLocks.set(address, tail);
    return next;
  }

  private appendAuditEntry(
    address: string,
    params: Omit<NotificationAuditEntry, "id" | "sequence" | "address" | "timestamp">
  ): NotificationAuditEntry {
    const nextSeq = (this.auditSequence.get(address) ?? 0) + 1;
    this.auditSequence.set(address, nextSeq);

    const entry = freezeAuditEntry({
      id: `aud_${randomBytes(12).toString("hex")}`,
      sequence: nextSeq,
      address,
      timestamp: Math.floor(Date.now() / 1000),
      ...params,
    });

    const list = this.auditHistory.get(address) ?? [];
    list.push(entry);

    if (list.length > this.maxAuditEntriesPerAddress) {
      const overflow = list.length - this.maxAuditEntriesPerAddress;
      list.splice(0, overflow);
      this.prunedAuditCounts.set(
        address,
        (this.prunedAuditCounts.get(address) ?? 0) + overflow
      );
    }

    this.auditHistory.set(address, list);
    return entry;
  }

  private appendRejectedEntry(
    address: string,
    params: Omit<NotificationAuditEntry, "id" | "sequence" | "address" | "timestamp">
  ): NotificationAuditEntry {
    const nextSeq = (this.auditSequence.get(address) ?? 0) + 1;
    this.auditSequence.set(address, nextSeq);

    const entry = freezeAuditEntry({
      id: `aud_${randomBytes(12).toString("hex")}`,
      sequence: nextSeq,
      address,
      timestamp: Math.floor(Date.now() / 1000),
      ...params,
    });

    const list = this.rejectedHistory.get(address) ?? [];
    list.push(entry);
    if (list.length > REJECTED_RETENTION_CAP_PER_ADDRESS) {
      list.splice(0, list.length - REJECTED_RETENTION_CAP_PER_ADDRESS);
    }
    this.rejectedHistory.set(address, list);
    return entry;
  }

  /**
   * Adds a new verified subscription for a Stellar address and appends an audit entry.
   */
  async addSubscription(
    input: CreateSubscriptionInput,
    auditContextOrNowMs: AuditContext | number = {},
    explicitNowMs?: number
  ): Promise<Subscription> {
    const auditContext: AuditContext =
      typeof auditContextOrNowMs === "number" ? {} : auditContextOrNowMs;
    const nowMs =
      typeof auditContextOrNowMs === "number"
        ? auditContextOrNowMs
        : (explicitNowMs ?? Date.now());

    return this.withAddressLock(input.address, async () => {
      const destKey = getDestinationKey(input.channel, input.config);
      if (destKey && this.disabledDestinations.has(destKey)) {
        throw new Error(
          `Destination is permanently unsubscribed (${this.disabledDestinations.get(destKey)}).`
        );
      }

      const id = `sub_${randomBytes(12).toString("hex")}`;
      const now = toSeconds(nowMs);

      let timeZone: string | undefined;
      if (input.timeZone !== undefined) {
        const canonical = canonicalizeTimeZone(input.timeZone);
        if (!canonical) throw new RangeError(`Invalid IANA time zone: ${String(input.timeZone)}`);
        timeZone = canonical;
      }

      const subscription: Subscription = {
        id,
        address: input.address,
        channel: input.channel,
        config: input.config,
        eventTypes:
          input.eventTypes.length > 0 ? [...input.eventTypes] : ["claim", "liveness", "cancel"],
        digest: input.digest ?? "instant",
        status: "active",
        verifiedAt: now,
        destinationVerified:
          input.destinationVerified ??
          (input.channel !== "sms" && input.channel !== "web_push"),
        quietHours: input.quietHours,
        consecutiveFailures: 0,
        createdAt: now,
        updatedAt: now,
      };

      if (timeZone) {
        subscription.timeZone = timeZone;
        subscription.digestHourLocal = input.digestHourLocal ?? DEFAULT_DIGEST_HOUR_LOCAL;
        const schedule = digestScheduleOf(subscription);
        if (schedule) subscription.nextDigestAt = toSeconds(computeNextDigestAt(nowMs, schedule));
      }

      this.subscriptions.set(id, subscription);

      const destinationMasked = maskDestination(subscription.channel, subscription.config);
      this.appendAuditEntry(input.address, {
        subscriptionId: id,
        action: "subscribe",
        outcome: "applied",
        actorProofType: auditContext.actorProofType ?? "signature_challenge",
        source: auditContext.source ?? "API",
        destinationMasked,
        changes: [
          { field: "channel", before: null, after: subscription.channel },
          { field: "destination", before: null, after: destinationMasked ?? null },
          { field: "eventTypes", before: null, after: [...subscription.eventTypes] },
          { field: "digest", before: null, after: subscription.digest },
          { field: "status", before: null, after: subscription.status },
        ],
        reason: auditContext.reason,
      });

      return { ...subscription };
    });
  }

  /**
   * Updates an existing subscription owned by `address` and appends an audit entry
   * with masked before/after diffs (or a `no_op` entry if nothing changed).
   */
  async updateSubscription(
    id: string,
    address: string,
    patch: UpdateSubscriptionInput,
    auditContext: AuditContext = {}
  ): Promise<Subscription | null> {
    return this.withAddressLock(address, async () => {
      const sub = this.subscriptions.get(id);
      if (!sub || sub.address !== address) return null;

      const changes: AuditFieldChange[] = [];
      const nextChannel = patch.channel ?? sub.channel;
      let nextConfig: SubscriptionConfig = patch.config ?? sub.config;

      if (nextChannel === "webhook") {
        const mergedWebhook = {
          ...(sub.config.webhook ?? { url: "", secret: "" }),
          ...(patch.config?.webhook ?? {}),
          ...(patch.webhookSecret !== undefined ? { secret: patch.webhookSecret } : {}),
        };
        if (patch.config !== undefined || patch.webhookSecret !== undefined) {
          nextConfig = {
            ...nextConfig,
            webhook: mergedWebhook,
          };
        }
      }

      if (patch.channel !== undefined && patch.channel !== sub.channel) {
        changes.push({
          field: "channel",
          before: sub.channel,
          after: patch.channel,
        });
      }

      const prevRawDest = getRawDestination(sub.channel, sub.config);
      const nextRawDest = getRawDestination(nextChannel, nextConfig);
      if (
        (patch.config !== undefined || patch.channel !== undefined) &&
        prevRawDest !== nextRawDest
      ) {
        changes.push({
          field: "destination",
          before: maskDestination(sub.channel, sub.config) ?? null,
          after: maskDestination(nextChannel, nextConfig) ?? null,
        });
      }

      if (nextChannel === "webhook") {
        const prevSecret = sub.channel === "webhook" ? (sub.config.webhook?.secret ?? "") : "";
        const nextSecret = nextConfig.webhook?.secret ?? "";
        if (
          (patch.webhookSecret !== undefined || patch.config?.webhook?.secret !== undefined) &&
          prevSecret !== nextSecret
        ) {
          changes.push({
            field: "webhookSecret",
            before: prevSecret ? "[REDACTED]" : null,
            after: nextSecret ? "[REDACTED]" : null,
          });
        }
      }

      if (patch.eventTypes !== undefined) {
        const prevNorm = normalizeEventTypes(sub.eventTypes);
        const nextNorm = normalizeEventTypes(patch.eventTypes);
        if (
          prevNorm.length !== nextNorm.length ||
          prevNorm.some((v, idx) => v !== nextNorm[idx])
        ) {
          changes.push({
            field: "eventTypes",
            before: [...sub.eventTypes],
            after: [...patch.eventTypes],
          });
        }
      }

      if (patch.digest !== undefined && patch.digest !== sub.digest) {
        changes.push({
          field: "digest",
          before: sub.digest,
          after: patch.digest,
        });
      }

      if (patch.status !== undefined && patch.status !== sub.status) {
        changes.push({
          field: "status",
          before: sub.status,
          after: patch.status,
        });
      }

      const destinationMasked = maskDestination(nextChannel, nextConfig);

      if (changes.length === 0) {
        this.appendAuditEntry(address, {
          subscriptionId: id,
          action: "update",
          outcome: "no_op",
          actorProofType: auditContext.actorProofType ?? "signature_challenge",
          source: auditContext.source ?? "API",
          destinationMasked,
          changes: [],
          reason: auditContext.reason ?? "No preference fields changed.",
        });
        return { ...sub };
      }

      sub.channel = nextChannel;
      sub.config = nextConfig;
      if (patch.eventTypes !== undefined) {
        sub.eventTypes = [...patch.eventTypes];
      }
      if (patch.digest !== undefined) {
        sub.digest = patch.digest;
      }
      if (patch.status !== undefined) {
        sub.status = patch.status;
        if (patch.status === "active") {
          sub.consecutiveFailures = 0;
          sub.bounceReason = undefined;
        }
      }
      sub.updatedAt = Math.floor(Date.now() / 1000);

      const action: AuditActionType =
        changes.length === 1 && changes[0].field === "status"
          ? "status_change"
          : "update";

      this.appendAuditEntry(address, {
        subscriptionId: id,
        action,
        outcome: "applied",
        actorProofType: auditContext.actorProofType ?? "signature_challenge",
        source: auditContext.source ?? "API",
        destinationMasked,
        changes,
        reason: auditContext.reason,
      });

      return { ...sub };
    });
  }

  /**
   * Changes a subscription's digest cadence, time zone or hour. The next fire
   * is recomputed in the new zone, skipping any period already served, so a
   * change mid-window neither duplicates nor drops the current period's digest
   * (buffered events stay queued for the next fire).
   *
   * Removing the schedule (`timeZone: null` or `digest: "instant"`) leaves any
   * buffered events queued; `findDueDigestSubscriptions` reports them as due
   * at once, so the next flush (or `NotificationDispatcher.flushPendingDigest`,
   * which the PATCH route calls) delivers them instead of stranding them.
   */
  async updateDigestSchedule(
    id: string,
    address: string,
    update: DigestScheduleUpdate,
    nowMs: number = Date.now()
  ): Promise<Subscription | null> {
    const sub = this.subscriptions.get(id);
    if (!sub || sub.address !== address) return null;

    if (update.timeZone !== undefined && update.timeZone !== null) {
      const canonical = canonicalizeTimeZone(update.timeZone);
      if (!canonical) throw new RangeError(`Invalid IANA time zone: ${String(update.timeZone)}`);
      sub.timeZone = canonical;
      sub.digestHourLocal = sub.digestHourLocal ?? DEFAULT_DIGEST_HOUR_LOCAL;
    } else if (update.timeZone === null) {
      sub.timeZone = undefined;
      sub.digestHourLocal = undefined;
    }
    if (update.digest !== undefined) sub.digest = update.digest;
    if (update.digestHourLocal !== undefined && sub.timeZone) {
      sub.digestHourLocal = update.digestHourLocal;
    }

    const schedule = digestScheduleOf(sub);
    if (schedule) {
      const served = sub.lastDigestPeriodAt === undefined ? undefined : sub.lastDigestPeriodAt * 1000;
      sub.nextDigestAt = toSeconds(computeNextDigestAt(nowMs, schedule, served));
    } else {
      sub.nextDigestAt = undefined;
    }
    sub.updatedAt = toSeconds(nowMs);
    return { ...sub };
  }

  /**
   * Buffers an event for a scheduled digest (deduplicated by event id). When
   * the buffer is full the oldest events are dropped and recorded.
   */
  async enqueueDigestEvent(
    subscriptionId: string,
    event: StreamEvent,
    nowMs: number = Date.now()
  ): Promise<void> {
    const queue = this.pendingDigestEvents.get(subscriptionId) ?? [];
    if (!queue.some((e) => e.event.id === event.id)) queue.push({ event, enqueuedAt: nowMs });
    if (queue.length > DIGEST_BUFFER_MAX_EVENTS) {
      const overflow = queue.splice(0, queue.length - DIGEST_BUFFER_MAX_EVENTS);
      this.recordDigestDrop(subscriptionId, "buffer_overflow", overflow, nowMs);
    }
    this.pendingDigestEvents.set(subscriptionId, queue);
  }

  /** Removes and returns every buffered digest event for a subscription, oldest first. */
  async takeDigestEvents(subscriptionId: string): Promise<PendingDigestEvent[]> {
    const queue = this.pendingDigestEvents.get(subscriptionId) ?? [];
    this.pendingDigestEvents.delete(subscriptionId);
    return queue;
  }

  /** Puts events back at the front of the buffer after a failed digest delivery. */
  async restoreDigestEvents(subscriptionId: string, events: PendingDigestEvent[]): Promise<void> {
    const queue = this.pendingDigestEvents.get(subscriptionId) ?? [];
    const ids = new Set(events.map((e) => e.event.id));
    const merged = [...events, ...queue.filter((e) => !ids.has(e.event.id))];
    if (merged.length > 0) this.pendingDigestEvents.set(subscriptionId, merged);
  }

  async pendingDigestCount(subscriptionId: string): Promise<number> {
    return this.pendingDigestEvents.get(subscriptionId)?.length ?? 0;
  }

  /**
   * Expires buffered events older than `maxAgeMs`, on every subscription
   * whatever its status, and records each expiry. Returns the drop records.
   */
  async expireStaleDigestEvents(
    nowMs: number = Date.now(),
    maxAgeMs: number = DIGEST_EVENT_MAX_AGE_MS
  ): Promise<DigestDropRecord[]> {
    const records: DigestDropRecord[] = [];
    for (const [subscriptionId, queue] of this.pendingDigestEvents) {
      const stale = queue.filter((e) => nowMs - e.enqueuedAt > maxAgeMs);
      if (stale.length === 0) continue;
      const fresh = queue.filter((e) => nowMs - e.enqueuedAt <= maxAgeMs);
      if (fresh.length > 0) this.pendingDigestEvents.set(subscriptionId, fresh);
      else this.pendingDigestEvents.delete(subscriptionId);
      const record = this.recordDigestDrop(subscriptionId, "expired", stale, nowMs);
      if (record) records.push(record);
      if (fresh.length === 0) this.clearDigestRetry(subscriptionId);
    }
    return records;
  }

  /** Audit trail of buffered events that were discarded, oldest first. */
  getDigestDropLog(): DigestDropRecord[] {
    return this.digestDropLog.map((r) => ({ ...r, eventIds: [...r.eventIds] }));
  }

  /**
   * Active subscriptions with a digest to send at `nowMs`:
   * - a scheduled digest whose next fire is due;
   * - a failed digest whose retry is due;
   * - events still buffered on a subscription whose schedule was removed
   *   (switched to instant or its time zone cleared), sent straight away.
   */
  async findDueDigestSubscriptions(nowMs: number = Date.now()): Promise<Subscription[]> {
    const due: Subscription[] = [];
    for (const sub of this.subscriptions.values()) {
      if (sub.status !== "active") continue;
      const scheduled = digestScheduleOf(sub) !== null;
      const pending = (this.pendingDigestEvents.get(sub.id)?.length ?? 0) > 0;
      const scheduleDue =
        scheduled && sub.nextDigestAt !== undefined && sub.nextDigestAt * 1000 <= nowMs;
      const retryDue = pending && sub.digestRetryAt !== undefined && sub.digestRetryAt * 1000 <= nowMs;
      const orphaned = !scheduled && pending && sub.digestRetryAt === undefined;
      if (scheduleDue || retryDue || orphaned) due.push({ ...sub });
    }
    return due;
  }

  /**
   * Schedules a retry of a failed digest delivery with exponential backoff.
   * `periodAtMs` is the period being retried, so the retry keeps its
   * idempotency key.
   */
  async scheduleDigestRetry(
    subscriptionId: string,
    periodAtMs: number | undefined,
    nowMs: number = Date.now()
  ): Promise<void> {
    const sub = this.subscriptions.get(subscriptionId);
    if (!sub) return;
    sub.digestFailures = (sub.digestFailures ?? 0) + 1;
    sub.digestRetryAt = toSeconds(nowMs + digestRetryDelayMs(sub.digestFailures));
    sub.digestRetryPeriodAt = periodAtMs === undefined ? undefined : toSeconds(periodAtMs);
    sub.updatedAt = toSeconds(nowMs);
  }

  /** Clears retry state after a digest is delivered (or nothing is left to send). */
  async clearDigestRetryState(subscriptionId: string): Promise<void> {
    this.clearDigestRetry(subscriptionId);
  }

  private clearDigestRetry(subscriptionId: string): void {
    const sub = this.subscriptions.get(subscriptionId);
    if (!sub) return;
    sub.digestFailures = undefined;
    sub.digestRetryAt = undefined;
    sub.digestRetryPeriodAt = undefined;
  }

  private recordDigestDrop(
    subscriptionId: string,
    reason: DigestDropReason,
    dropped: PendingDigestEvent[],
    nowMs: number
  ): DigestDropRecord | null {
    if (dropped.length === 0) return null;
    const sub = this.subscriptions.get(subscriptionId);
    const record: DigestDropRecord = {
      subscriptionId,
      address: sub?.address ?? "unknown",
      reason,
      eventIds: dropped.map((e) => e.event.id),
      at: nowMs,
    };
    this.digestDropLog.push(record);
    if (this.digestDropLog.length > DIGEST_DROP_LOG_MAX) {
      this.digestDropLog.splice(0, this.digestDropLog.length - DIGEST_DROP_LOG_MAX);
    }
    if (sub) {
      sub.droppedDigestEvents = (sub.droppedDigestEvents ?? 0) + dropped.length;
      sub.lastDigestDrop = { reason, count: dropped.length, at: toSeconds(nowMs) };
    }
    console.warn(
      `[notifications] dropped ${dropped.length} buffered digest event(s) for ${subscriptionId}: ${reason}`
    );
    return record;
  }

  /**
   * Records that the period whose scheduled fire time is `periodAtMs` has been
   * served, and schedules the next fire strictly after `nowMs` in a later
   * period. Advancing from `nowMs` (not from the missed fire time) is what turns
   * a backlog after downtime into a single digest instead of a burst.
   */
  async markDigestServed(
    subscriptionId: string,
    periodAtMs: number,
    nowMs: number = Date.now()
  ): Promise<void> {
    const sub = this.subscriptions.get(subscriptionId);
    if (!sub) return;
    const schedule = digestScheduleOf(sub);
    sub.lastDigestPeriodAt = toSeconds(periodAtMs);
    sub.nextDigestAt = schedule
      ? toSeconds(computeNextDigestAt(Math.max(nowMs, periodAtMs), schedule, periodAtMs))
      : undefined;
    sub.updatedAt = toSeconds(nowMs);
  }

  /**
   * Lists all subscriptions registered by a given address.
   */
  async getSubscriptionsForAddress(address: string): Promise<Subscription[]> {
    const results: Subscription[] = [];
    for (const sub of this.subscriptions.values()) {
      if (sub.address === address) {
        results.push({ ...sub });
      }
    }
    return results.sort((a, b) => b.createdAt - a.createdAt);
  }

  /**
   * Finds all active subscriptions that match a given stream event.
   */
  async findSubscriptionsForEvent(event: StreamEvent): Promise<Subscription[]> {
    const matched: Subscription[] = [];
    for (const sub of this.subscriptions.values()) {
      if (
        sub.address === event.address &&
        sub.status === "active" &&
        sub.eventTypes.includes(event.type)
      ) {
        matched.push({ ...sub });
      }
    }
    return matched;
  }

  /**
   * Updates delivery success status, resetting failure counters.
   */
  async recordDeliverySuccess(subscriptionId: string): Promise<void> {
    const sub = this.subscriptions.get(subscriptionId);
    if (!sub) return;

    sub.consecutiveFailures = 0;
    sub.lastDeliveredAt = Math.floor(Date.now() / 1000);
    sub.updatedAt = Math.floor(Date.now() / 1000);
  }

  /**
   * Records a failed delivery attempt. Automatically marks subscription as
   * 'bounced' if an email hard bounces, or 'paused' after 5 consecutive failures.
   */
  async recordDeliveryFailure(
    subscriptionId: string,
    opts: { isBounce?: boolean; reason?: string } = {}
  ): Promise<void> {
    const sub = this.subscriptions.get(subscriptionId);
    if (!sub) return;

    sub.consecutiveFailures += 1;
    sub.updatedAt = Math.floor(Date.now() / 1000);

    if (opts.isBounce) {
      sub.status = "bounced";
      sub.bounceReason = opts.reason || "Hard bounce detected by delivery provider.";
    } else if (sub.consecutiveFailures >= 5) {
      sub.status = "paused";
      sub.bounceReason = opts.reason || "Paused after 5 consecutive delivery failures.";
    }
  }

  /**
   * Removes a subscription, verifying that the caller address owns it,
   * and appends an unsubscribe audit entry.
   */
  async removeSubscription(
    id: string,
    address: string,
    auditContext: AuditContext = {}
  ): Promise<boolean> {
    return this.withAddressLock(address, async () => {
      const sub = this.subscriptions.get(id);
      if (!sub || sub.address !== address) return false;
      // The channel is gone, so buffered events cannot be delivered: record them.
      const pending = this.pendingDigestEvents.get(id) ?? [];
      this.recordDigestDrop(id, "subscription_removed", pending, Date.now());
      this.pendingDigestEvents.delete(id);
      this.digestQueue.delete(id);
      const deleted = this.subscriptions.delete(id);
      if (!deleted) return false;

      const destinationMasked = maskDestination(sub.channel, sub.config);
      this.appendAuditEntry(address, {
        subscriptionId: id,
        action: "unsubscribe",
        outcome: "applied",
        actorProofType: auditContext.actorProofType ?? "signature_challenge",
        source: auditContext.source ?? "API",
        destinationMasked,
        changes: [
          { field: "channel", before: sub.channel, after: null },
          { field: "destination", before: destinationMasked ?? null, after: null },
          { field: "status", before: sub.status, after: "removed" },
        ],
        reason: auditContext.reason,
      });

      return true;
    });
  }

  /**
   * Updates subscription status (e.g. user manually pauses or reactivates).
   */
  async updateStatus(
    id: string,
    address: string,
    status: SubscriptionStatus,
    auditContext: AuditContext = {}
  ): Promise<Subscription | null> {
    return this.updateSubscription(id, address, { status }, auditContext);
  }

  /**
   * Permanently disables a destination (e.g. SMS STOP or Web Push 410 Gone)
   * across replays and future re-subscriptions.
   */
  async permanentlyDisableDestination(
    subscriptionId: string,
    reason: string
  ): Promise<void> {
    const sub = this.subscriptions.get(subscriptionId);
    if (!sub) return;
    const now = Math.floor(Date.now() / 1000);
    sub.status = "unsubscribed";
    sub.unsubscribedAt = now;
    sub.unsubscribeReason = reason;
    sub.bounceReason = reason;
    sub.updatedAt = now;

    const destKey = getDestinationKey(sub.channel, sub.config);
    if (destKey) {
      this.disabledDestinations.set(destKey, reason);
    }
    this.digestQueue.delete(subscriptionId);
    this.recordDigestDrop(subscriptionId, "unsubscribed", this.pendingDigestEvents.get(subscriptionId) ?? [], Date.now());
    this.pendingDigestEvents.delete(subscriptionId);
  }

  async unsubscribeByDestination(
    channel: NotificationChannelType,
    destination: string,
    reason = "User requested STOP/unsubscribe",
    ownerAddress?: string
  ): Promise<number> {
    const normalized =
      channel === "email" ? destination.trim().toLowerCase() : destination.trim();
    const destKey = `${channel}:${normalized}`;
    let count = 0;
    const now = Math.floor(Date.now() / 1000);
    for (const sub of this.subscriptions.values()) {
      // When an owner is given (authenticated API path), only that owner's
      // subscriptions are touched; a bare destination can no longer
      // unsubscribe other people's subscriptions.
      if (ownerAddress !== undefined && sub.address !== ownerAddress) continue;
      if (getDestinationKey(sub.channel, sub.config) === destKey) {
        sub.status = "unsubscribed";
        sub.unsubscribedAt = now;
        sub.unsubscribeReason = reason;
        sub.updatedAt = now;
        this.digestQueue.delete(sub.id);
        this.recordDigestDrop(sub.id, "unsubscribed", this.pendingDigestEvents.get(sub.id) ?? [], now * 1000);
        this.pendingDigestEvents.delete(sub.id);
        count++;
      }
    }
    // Permanently disable the destination only when it actually belonged
    // to a subscription we unsubscribed (or on the unscoped carrier-STOP
    // path), so an authenticated caller cannot block a stranger's number.
    if (ownerAddress === undefined || count > 0) {
      this.disabledDestinations.set(destKey, reason);
    }
    return count;
  }

  isDestinationDisabled(
    channel: NotificationChannelType,
    config: SubscriptionConfig
  ): boolean {
    const destKey = getDestinationKey(channel, config);
    return destKey ? this.disabledDestinations.has(destKey) : false;
  }

  hasDeliveredIdempotencyKey(idempotencyKey: string): boolean {
    return this.deliveredIdempotencyKeys.has(idempotencyKey);
  }

  markIdempotencyKeyDelivered(idempotencyKey: string): void {
    this.deliveredIdempotencyKeys.add(idempotencyKey);
  }

  enqueueDigestItem(subscriptionId: string, event: StreamEvent): void {
    const queue = this.digestQueue.get(subscriptionId) ?? [];
    if (!queue.some((e) => e.id === event.id)) {
      queue.push(event);
      this.digestQueue.set(subscriptionId, queue);
    }
  }

  getDigestQueue(subscriptionId: string): StreamEvent[] {
    return [...(this.digestQueue.get(subscriptionId) ?? [])];
  }

  drainDigestQueue(subscriptionId: string): StreamEvent[] {
    const items = this.digestQueue.get(subscriptionId) ?? [];
    this.digestQueue.delete(subscriptionId);
    return items;
  }

  async updatePreferences(
    id: string,
    address: string,
    prefs: {
      eventTypes?: StreamEventType[];
      digest?: NotificationDigestOption;
      quietHours?: QuietHoursConfig;
      destinationVerified?: boolean;
    }
  ): Promise<Subscription | null> {
    const sub = this.subscriptions.get(id);
    if (!sub || sub.address !== address) return null;
    if (prefs.eventTypes) sub.eventTypes = prefs.eventTypes;
    if (prefs.digest) sub.digest = prefs.digest;
    if (prefs.quietHours !== undefined) sub.quietHours = prefs.quietHours;
    if (prefs.destinationVerified !== undefined) {
      sub.destinationVerified = prefs.destinationVerified;
    }
    sub.updatedAt = Math.floor(Date.now() / 1000);
    return { ...sub };
  }

  /**
   * Appends a rejected / unauthenticated attempt entry into a separate bounded
   * buffer so unauthenticated flooding can never erase or roll over authenticated
   * preference change history.
   */
  async recordRejectedAttempt(input: {
    address: string;
    action: AuditActionType;
    subscriptionId?: string;
    source?: AuditSource;
    actorProofType?: AuditActorProofType;
    reason: string;
  }): Promise<NotificationAuditEntry> {
    return this.withAddressLock(input.address, async () => {
      return this.appendRejectedEntry(input.address, {
        subscriptionId: input.subscriptionId,
        action: input.action,
        outcome: "rejected",
        actorProofType: input.actorProofType ?? "none",
        source: input.source ?? "API",
        changes: [],
        reason: input.reason,
      });
    });
  }

  /**
   * Returns append-only audit history for a single address, newest-first and paginated.
   * Returned entries are frozen snapshots; the store exposes no update or delete path.
   */
  async getAuditHistory(
    address: string,
    options: { page?: number; pageSize?: number } = {}
  ): Promise<AuditHistoryPage> {
    const rawPage = Number.isFinite(options.page) ? Math.floor(options.page!) : 1;
    const rawPageSize = Number.isFinite(options.pageSize)
      ? Math.floor(options.pageSize!)
      : 20;
    const page = Math.max(1, rawPage);
    const pageSize = Math.min(100, Math.max(1, rawPageSize));

    const authEntries = this.auditHistory.get(address) ?? [];
    const rejectedEntries = this.rejectedHistory.get(address) ?? [];
    const newestFirst = [...authEntries, ...rejectedEntries].sort(
      (a, b) => b.sequence - a.sequence
    );
    const total = newestFirst.length;
    const totalPages = Math.max(1, Math.ceil(total / pageSize));
    const offset = (page - 1) * pageSize;

    const entries = newestFirst.slice(offset, offset + pageSize).map(freezeAuditEntry);

    return {
      entries,
      total,
      page,
      pageSize,
      totalPages,
      hasMore: offset + entries.length < total,
      prunedCount: this.prunedAuditCounts.get(address) ?? 0,
    };
  }

  /**
   * Resets all subscriptions and audit history in memory (primarily for unit/integration tests).
   */
  clear(): void {
    this.subscriptions.clear();
    this.disabledDestinations.clear();
    this.deliveredIdempotencyKeys.clear();
    this.digestQueue.clear();
    this.pendingDigestEvents.clear();
    this.digestDropLog = [];
    this.auditHistory.clear();
    this.rejectedHistory.clear();
    this.auditSequence.clear();
    this.prunedAuditCounts.clear();
    this.addressLocks.clear();
  }
}

// Global singleton instance for runtime state
export const defaultSubscriptionStore = new SubscriptionStore();
