import { createHash } from "node:crypto";
import { and, asc, eq, inArray, lt } from "drizzle-orm";
import { drizzleDB } from "@/services/db/postgres";
import { tenderSettlementsTable as table } from "@/services/db/schema";

/** Where a settlement is. `completed`, `reversed` and `ambiguous` are final here. */
export type SettlementState =
    "authorized" | "completed" | "compensating" | "reversed" | "ambiguous";

/** Identifies one settlement: an order, a tender and the plugin's reference. */
export interface SettlementKey {
    orderId: string;
    tenderId: string;
    reference: string;
}

/** SHA-256 hex of a reference: fixed length, so any reference can be keyed. */
export const referenceHash = (reference: string): string =>
    createHash("sha256").update(reference, "utf8").digest("hex");

/**
 * A reference as it is safe to log: a plugin may return a very long one, so
 * only its start is shown, with its length and hash to find the full row.
 */
export function describeReference(reference: string): string {
    return reference.length <= 200
        ? reference
        : `${reference.slice(0, 200)}... (${reference.length} characters, sha256 ${referenceHash(reference)})`;
}

const where = (k: SettlementKey) =>
    and(
        eq(table.orderId, k.orderId),
        eq(table.tenderId, k.tenderId),
        eq(table.referenceHash, referenceHash(k.reference)),
    );

const row = (k: SettlementKey, state: SettlementState) => ({
    ...k,
    referenceHash: referenceHash(k.reference),
    state,
});

/**
 * Records an approval. A repeated reference for the same order is the same
 * settlement (plugin-sdk's `Tender` contract), so an `authorized` row is
 * reused; any other state means the reference is spoken for.
 * @returns true when the caller may go on to complete the order
 */
export async function recordAuthorized(k: SettlementKey): Promise<boolean> {
    const [inserted] = await drizzleDB
        .insert(table)
        .values(row(k, "authorized"))
        .onConflictDoNothing()
        .returning({ state: table.state });
    if (inserted) return true;
    const [existing] = await drizzleDB
        .select({ state: table.state })
        .from(table)
        .where(where(k));
    return existing?.state === "authorized";
}

/**
 * Takes the right to reverse a reference. Exactly one caller gets true for
 * a reference: a row that is `authorized` (or absent) moves to
 * `compensating`; one already `completed`, `compensating`, `reversed` or
 * `ambiguous` is not touched.
 */
export async function claimCompensation(k: SettlementKey): Promise<boolean> {
    const [inserted] = await drizzleDB
        .insert(table)
        .values(row(k, "compensating"))
        .onConflictDoNothing()
        .returning({ state: table.state });
    if (inserted) return true;
    return transition(k, "authorized", "compensating");
}

/** What `claimRefund` found: ours to reverse, already reversed, or taken. */
export type RefundClaim = "claimed" | "reversed" | "busy";

/**
 * Takes the right to reverse a completed settlement for a staff refund.
 * Exactly one caller gets `claimed`: a `completed` row (or none, for an order
 * paid before settlements were recorded) moves to `compensating`. A row that
 * is already `reversed` means the plugin has undone it and only the order's
 * own marker is left to write. `compensating` and `ambiguous` mean another
 * reverse is running or its outcome is unknown, so a second one must wait.
 */
export async function claimRefund(k: SettlementKey): Promise<RefundClaim> {
    const [inserted] = await drizzleDB
        .insert(table)
        .values(row(k, "compensating"))
        .onConflictDoNothing()
        .returning({ state: table.state });
    if (inserted) return "claimed";
    if (await transition(k, "completed", "compensating")) return "claimed";
    const [existing] = await drizzleDB
        .select({ state: table.state })
        .from(table)
        .where(where(k));
    return existing?.state === "reversed" ? "reversed" : "busy";
}

/** One settlement row as the stale report shows it. */
export interface StaleSettlement {
    orderId: string;
    tenderId: string;
    reference: string;
    referenceHash: string;
    state: SettlementState;
    createdAt: Date;
    updatedAt: Date;
}

/**
 * Read-only: the settlements that have sat in the given states since before
 * the cutoff, oldest first. Nothing is cleared or changed; an operator checks
 * the plugin's ledger and resolves a row by hand.
 * @param opts.olderThanMs only rows whose last change is at least this old
 * @param opts.states default `compensating` and `ambiguous`
 * @param opts.limit at most this many rows (default 100)
 */
export async function listStaleSettlements(opts: {
    olderThanMs: number;
    states?: SettlementState[];
    limit?: number;
}): Promise<StaleSettlement[]> {
    const states = opts.states ?? ["compensating", "ambiguous"];
    return (await drizzleDB
        .select({
            orderId: table.orderId,
            tenderId: table.tenderId,
            reference: table.reference,
            referenceHash: table.referenceHash,
            state: table.state,
            createdAt: table.createdAt,
            updatedAt: table.updatedAt,
        })
        .from(table)
        .where(
            and(
                inArray(table.state, states),
                lt(table.updatedAt, new Date(Date.now() - opts.olderThanMs)),
            ),
        )
        .orderBy(asc(table.updatedAt))
        .limit(opts.limit ?? 100)) as StaleSettlement[];
}

/**
 * Records an approval the host could not write as `authorized` (the database
 * refused or was unreachable), as `ambiguous`, so the reference stays blocked
 * and shows up when stale settlements are listed. Never reverses anything:
 * another worker may have committed the same reference.
 */
export async function recordUnrecorded(k: SettlementKey): Promise<void> {
    await drizzleDB
        .insert(table)
        .values(row(k, "ambiguous"))
        .onConflictDoNothing();
}

/**
 * Moves a settlement from one state to another only if it is still in the
 * expected one, so a worker that lost the race changes nothing.
 * @param db a transaction, to make the change part of it
 * @returns true when this call made the change
 */
export async function transition(
    k: SettlementKey,
    from: SettlementState,
    to: SettlementState,
    db: Pick<typeof drizzleDB, "update"> = drizzleDB,
): Promise<boolean> {
    const rows = await db
        .update(table)
        .set({ state: to, updatedAt: new Date() })
        .where(and(where(k), eq(table.state, from)))
        .returning({ state: table.state });
    return rows.length > 0;
}
