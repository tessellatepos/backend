import { and, eq } from "drizzle-orm";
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

const where = (k: SettlementKey) =>
    and(
        eq(table.orderId, k.orderId),
        eq(table.tenderId, k.tenderId),
        eq(table.reference, k.reference),
    );

/**
 * Records an approval. A repeated reference for the same order is the same
 * settlement (plugin-sdk's `Tender` contract), so an `authorized` row is
 * reused; any other state means the reference is spoken for.
 * @returns true when the caller may go on to complete the order
 */
export async function recordAuthorized(k: SettlementKey): Promise<boolean> {
    const [inserted] = await drizzleDB
        .insert(table)
        .values({ ...k, state: "authorized" })
        .onConflictDoNothing()
        .returning({ state: table.state });
    if (inserted) return true;
    const [row] = await drizzleDB
        .select({ state: table.state })
        .from(table)
        .where(where(k));
    return row?.state === "authorized";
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
        .values({ ...k, state: "compensating" })
        .onConflictDoNothing()
        .returning({ state: table.state });
    if (inserted) return true;
    return transition(k, "authorized", "compensating");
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
