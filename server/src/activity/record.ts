// Append-only audit log, ported from linekeep's `activity/record.ts`
// pattern (same shape: actor, category/action, optional target, a small
// flat JSON `details`). Nothing here is ever updated or deleted by
// application code — it's the record of who did what, for support and
// compliance review.
export interface ActivityActor {
  type: "customer" | "admin" | "system";
  id?: string;
  name?: string;
}

export interface ActivityTarget {
  type: string;
  id: string;
  label?: string;
}

export interface ActivityEntry {
  actor: ActivityActor;
  channel: "storefront" | "admin" | "system";
  category: string;
  action: string;
  target?: ActivityTarget;
  /** Small, flat, non-secret facts (e.g. `{ method: "whatsapp" }`). Never a raw code, token or password. */
  details?: Record<string, string | number | boolean | null>;
}

export async function recordActivity(db: D1Database, entry: ActivityEntry): Promise<void> {
  await db.prepare(
    `INSERT INTO activity_log
       (id, actor_type, actor_id, actor_name, category, action, target_type, target_id, target_label, channel, details)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).bind(
    `act_${crypto.randomUUID()}`,
    entry.actor.type,
    entry.actor.id ?? null,
    entry.actor.name ?? null,
    entry.category,
    entry.action,
    entry.target?.type ?? null,
    entry.target?.id ?? null,
    entry.target?.label ?? null,
    entry.channel,
    entry.details ? JSON.stringify(entry.details) : null,
  ).run();
}
