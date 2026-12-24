import { createHash } from "node:crypto";
import {
    and,
    asc,
    eq,
    inArray,
    isNotNull,
    isNull,
    lt,
    ne,
    or,
} from "drizzle-orm";
import type { Money } from "@tessellatepos/sdk";
import { drizzleDB } from "@/services/db/postgres";
import { tenderSettlementsTable as table } from "@/services/db/schema";

/**
 * Where a settlement is. `completed`, `reversed` and `ambiguous` are final
 * here. `paying` means the provider was, or is about to be, asked to record
 * the payment, so it may hold one; `ambiguous` is only an uncertain reversal.
 */
export type SettlementState =
    | "authorized"
    | "paying"
    | "completed"
    | "compensating"
    | "reversed"
    | "ambiguous";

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

const digestOf = (k: SettlementKey, extra = ""): string =>
    createHash("sha256")
        .update(
            `${k.orderId}\n${k.tenderId}\n${referenceHash(k.reference)}${extra}`,
        )
        .digest("hex")
        .slice(0, 40);

/**
 * The id the provider is given to recognise this settlement's payment by:
 * host-generated, 40 hex digits (Square's `referenceId` limit is 40).
 */
export const providerReferenceId = (k: SettlementKey): string => digestOf(k);

/**
 * An idempotency key for what a settlement asks a provider to do. Derived
 * from the settlement, so repeating the same step (a retry after a timeout or
 * a crash) is the same request and cannot create a second payment or refund.
 * Square limits keys to 45 characters: a one-letter purpose and 40 hex digits.
 * @param k the settlement
 * @param purpose `pay` or `refund`
 * @param failedRefundId a refund of this settlement that is known to have
 *   failed: the next refund is a new request, so its key changes
 */
export function providerIdempotencyKey(
    k: SettlementKey,
    purpose: "pay" | "refund",
    failedRefundId?: string | null,
): string {
    return `${purpose === "pay" ? "p" : "r"}-${digestOf(k, failedRefundId ? `\n${failedRefundId}` : "")}`;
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

/** What a provider is asked to record for an approval. */
export interface Charge {
    provider: string;
    amount: Money;
}

/**
 * Records an approval, with the provider and the amount when a provider will
 * record the payment. A repeated reference for the same order is the same
 * settlement (plugin-sdk's `Tender` contract), so an `authorized` row is
 * reused when it was approved for the same provider and amount; any other
 * state, provider or amount means the reference is not ours to use.
 * @returns true when the caller may go on to complete the order
 */
export async function recordAuthorized(
    k: SettlementKey,
    charge?: Charge,
): Promise<boolean> {
    const [inserted] = await drizzleDB
        .insert(table)
        .values({
            ...row(k, "authorized"),
            provider: charge?.provider ?? null,
            chargeAmount: charge ? String(charge.amount.amount) : null,
            chargeCurrency: charge?.amount.currency ?? null,
        })
        .onConflictDoNothing()
        .returning({ state: table.state });
    if (inserted) return true;
    const [existing] = await drizzleDB
        .select({
            state: table.state,
            provider: table.provider,
            chargeAmount: table.chargeAmount,
            chargeCurrency: table.chargeCurrency,
        })
        .from(table)
        .where(where(k));
    return (
        existing?.state === "authorized" &&
        existing.provider === (charge?.provider ?? null) &&
        existing.chargeAmount ===
            (charge ? String(charge.amount.amount) : null) &&
        existing.chargeCurrency === (charge?.amount.currency ?? null)
    );
}

/**
 * Takes the right to ask the provider to record the payment: one conditional
 * update, `authorized` to `paying`, under the caller's token. Send nothing to
 * the provider unless this returns true.
 */
export async function claimToPay(
    k: SettlementKey,
    token: string,
): Promise<boolean> {
    const rows = await drizzleDB
        .update(table)
        .set({ state: "paying", providerAskedBy: token, updatedAt: new Date() })
        .where(and(where(k), eq(table.state, "authorized")))
        .returning({ state: table.state });
    return rows.length > 0;
}

/**
 * A retry takes over a `paying` row from whoever marked it: one update that
 * only works while the old token is still on the row. After it nobody holds
 * the old token, so the earlier request can no longer reverse the plugin.
 */
export async function takeOver(
    k: SettlementKey,
    oldToken: string | null,
    token: string,
): Promise<boolean> {
    if (!oldToken) return false;
    const rows = await drizzleDB
        .update(table)
        .set({ providerAskedBy: token, updatedAt: new Date() })
        .where(
            and(
                where(k),
                eq(table.state, "paying"),
                eq(table.providerAskedBy, oldToken),
            ),
        )
        .returning({ state: table.state });
    return rows.length > 0;
}

/**
 * Takes the right to reverse a reference. Exactly one caller gets true for
 * a reference: a row that is `authorized` (or absent) moves to
 * `compensating`; one already `completed`, `compensating`, `reversed` or
 * `ambiguous` is not touched. A `paying` row can be reversed only by the
 * request whose token is on it, and that request must know nothing it sent
 * can have reached the provider.
 * @param askedBy this request's token, when it moved the row to `paying`
 */
export async function claimCompensation(
    k: SettlementKey,
    askedBy?: string,
): Promise<boolean> {
    const [inserted] = await drizzleDB
        .insert(table)
        .values(row(k, "compensating"))
        .onConflictDoNothing()
        .returning({ state: table.state });
    if (inserted) return true;
    const claimed = await drizzleDB
        .update(table)
        .set({ state: "compensating", updatedAt: new Date() })
        .where(
            and(
                where(k),
                askedBy === undefined
                    ? eq(table.state, "authorized")
                    : or(
                          eq(table.state, "authorized"),
                          and(
                              eq(table.state, "paying"),
                              eq(table.providerAskedBy, askedBy),
                          ),
                      ),
            ),
        )
        .returning({ state: table.state });
    return claimed.length > 0;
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

/** What a provider holds for a settlement. */
export interface ProviderSide {
    provider: string | null;
    providerPaymentId: string | null;
    providerRefundId: string | null;
    providerRefundStatus: string | null;
}

/**
 * @returns the provider's side of a settlement, or null when there is no row
 */
export async function getProviderSide(
    k: SettlementKey,
): Promise<(ProviderSide & { state: SettlementState }) | null> {
    const [found] = await drizzleDB
        .select({
            state: table.state,
            provider: table.provider,
            providerPaymentId: table.providerPaymentId,
            providerRefundId: table.providerRefundId,
            providerRefundStatus: table.providerRefundStatus,
        })
        .from(table)
        .where(where(k));
    return (
        (found as (ProviderSide & { state: SettlementState }) | null) ?? null
    );
}

/** A settlement row, as stored. */
export type SettlementRow = typeof table.$inferSelect;

/**
 * Every settlement of an order a provider may hold a payment for, or that
 * is not settled either way: `authorized`, `paying`, `compensating` or
 * `ambiguous`, with a provider set. Rows of the local provider have none.
 * @param orderId the order's reference id
 */
export function findUnresolved(orderId: string): Promise<SettlementRow[]> {
    return drizzleDB
        .select()
        .from(table)
        .where(
            and(
                eq(table.orderId, orderId),
                isNotNull(table.provider),
                inArray(table.state, [
                    "authorized",
                    "paying",
                    "compensating",
                    "ambiguous",
                ]),
            ),
        )
        .orderBy(asc(table.createdAt));
}

/**
 * Writes the provider's payment id on a `paying` row whose order could not
 * be completed, so the stale report and the next lookup name the payment.
 */
export async function recordProviderPayment(
    k: SettlementKey,
    paymentId: string,
): Promise<void> {
    await drizzleDB
        .update(table)
        .set({ providerPaymentId: paymentId, updatedAt: new Date() })
        .where(and(where(k), eq(table.state, "paying")));
}

/**
 * Completes a settlement inside the transaction that completes the order. A
 * provider payment moves `paying` to `completed` and is written with it; with
 * no payment the row must be `authorized` and have no provider, so an order
 * a provider may hold a payment for never completes without it.
 * @returns true when this call made the change
 */
export async function completeSettlement(
    k: SettlementKey,
    paymentId: string | undefined,
    db: Pick<typeof drizzleDB, "update">,
): Promise<boolean> {
    const rows = await db
        .update(table)
        .set({
            state: "completed",
            ...(paymentId ? { providerPaymentId: paymentId } : {}),
            updatedAt: new Date(),
        })
        .where(
            and(
                where(k),
                paymentId
                    ? eq(table.state, "paying")
                    : and(
                          eq(table.state, "authorized"),
                          isNull(table.provider),
                      ),
            ),
        )
        .returning({ state: table.state });
    return rows.length > 0;
}

/** Records a refund of the settlement's payment and its latest status. */
export async function recordProviderRefund(
    k: SettlementKey,
    refundId: string,
    status: string | null,
): Promise<void> {
    await drizzleDB
        .update(table)
        .set({
            providerRefundId: refundId,
            providerRefundStatus: status,
            updatedAt: new Date(),
        })
        .where(where(k));
}

/** One settlement row as the stale report shows it. */
export interface StaleSettlement extends ProviderSide {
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
 * @param opts.states default: every row someone may have to act on:
 *   `paying`, `compensating`, `ambiguous`, `authorized` with a provider, and
 *   `reversed` with a provider payment whose refund is not `COMPLETED`
 * @param opts.limit at most this many rows (default 100)
 */
export async function listStaleSettlements(opts: {
    olderThanMs: number;
    states?: SettlementState[];
    limit?: number;
}): Promise<StaleSettlement[]> {
    const states = opts.states;
    return (await drizzleDB
        .select({
            orderId: table.orderId,
            tenderId: table.tenderId,
            reference: table.reference,
            referenceHash: table.referenceHash,
            state: table.state,
            provider: table.provider,
            providerPaymentId: table.providerPaymentId,
            providerRefundId: table.providerRefundId,
            providerRefundStatus: table.providerRefundStatus,
            createdAt: table.createdAt,
            updatedAt: table.updatedAt,
        })
        .from(table)
        .where(
            and(
                states
                    ? inArray(table.state, states)
                    : or(
                          inArray(table.state, [
                              "paying",
                              "compensating",
                              "ambiguous",
                          ]),
                          and(
                              eq(table.state, "authorized"),
                              isNotNull(table.provider),
                          ),
                          // The plugin undid the tender; the provider refund
                          // is still owed.
                          and(
                              eq(table.state, "reversed"),
                              isNotNull(table.providerPaymentId),
                              or(
                                  isNull(table.providerRefundStatus),
                                  ne(table.providerRefundStatus, "COMPLETED"),
                              ),
                          ),
                      ),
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
 * another worker may have committed the same reference. With a charge, the
 * row keeps the provider and terms, so {@link findUnresolved} sees it and a
 * retry under a new reference cannot charge the tab again.
 */
export async function recordUnrecorded(
    k: SettlementKey,
    charge?: Charge,
): Promise<void> {
    await drizzleDB
        .insert(table)
        .values({
            ...row(k, "ambiguous"),
            provider: charge?.provider ?? null,
            chargeAmount: charge ? String(charge.amount.amount) : null,
            chargeCurrency: charge?.amount.currency ?? null,
        })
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
