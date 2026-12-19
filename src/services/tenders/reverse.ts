import { and, eq } from "drizzle-orm";
import { Logger } from "tslog";
import { stripBigints } from "@tessellatepos/sdk";
import type { Order } from "@tessellatepos/sdk";
import { events } from "@tessellatepos/plugin-sdk/server";
import type { Request } from "express";
import { withRedisLock } from "@/gateway/createGuard";
import { drizzleDB } from "@/services/db/postgres";
import { ordersTable } from "@/services/db/schema";
import { getOrderByAnyId, rowToOrder } from "@/services/db/orders";
import { pluginContext } from "@/utils/pluginContext";
import type { TessellatePluginRegistry } from "@/utils/registry/plugin/pluginRegistry";
import { pluginTendersOf, type StoredTender } from "./record";
import {
    claimRefund,
    describeReference,
    transition,
    type SettlementKey,
} from "./settlement";
import { TENDER_TIMEOUT_MS, callWithTimeout } from "./timeout";

const logger = new Logger();

export type RefundResult =
    | { ok: true; order: Order }
    | { ok: false; status: number; code: string; message: string };

const refuse = (
    status: number,
    code: string,
    message: string,
): RefundResult => ({
    ok: false,
    status,
    code,
    message,
});

/**
 * Cancels (refunds) an order that a plugin tender paid: each tender that is
 * not yet reversed has its `reverse` called, then the order becomes
 * CANCELED and `orderCancelled` fires. If a `reverse` fails or times out the
 * order stays COMPLETED, tenders already reversed stay marked so a retry
 * does not reverse them twice.
 * @param orderId the order's reference id
 * @param registry the plugin registry (tenders, events)
 * @param caller the request, for the plugin context
 * @param timeoutMs longest wait per `reverse`; default 10s
 * @returns the canceled order, or why not
 */
export async function refundPluginTenderOrder(
    orderId: string,
    registry: TessellatePluginRegistry,
    caller: Pick<Request, "principal">,
    timeoutMs: number = TENDER_TIMEOUT_MS,
): Promise<RefundResult> {
    const locked = await withRedisLock(
        `tender-lock:${orderId}`,
        async (): Promise<RefundResult> => {
            const row = await getOrderByAnyId(orderId);
            if (!row) return refuse(404, "not_found", "Order not found");
            if (row.state !== "COMPLETED") {
                return refuse(
                    409,
                    "order_not_refundable",
                    "Only a paid order can be refunded",
                );
            }
            const order = rowToOrder(row);
            let stored = (order.tenders ?? []) as StoredTender[];
            const mine = pluginTendersOf(stored);
            if (mine.length === 0) {
                return refuse(
                    409,
                    "order_not_refundable",
                    "This order was not paid with a plugin tender",
                );
            }

            for (const tender of mine) {
                const record = tender.pluginTender!;
                if (record.reversedAt) continue;
                const key: SettlementKey = {
                    orderId: row.referenceId,
                    tenderId: record.tenderId,
                    reference: record.reference,
                };
                // The refund is claimed in the database before the plugin is
                // called, so a second refund cannot call `reverse` again
                // while this one is running or its outcome is unknown.
                const claim = await claimRefund(key);
                if (claim === "busy") {
                    return refuse(
                        409,
                        "refund_in_progress",
                        `${record.label} has a refund that is still running or unresolved; check it before trying again`,
                    );
                }
                if (claim === "claimed") {
                    // Only a reverse that has to run needs the plugin: a
                    // settlement already `reversed` finishes without it.
                    const registered = registry
                        .getTenders()
                        .get(record.tenderId);
                    if (!registered) {
                        await transition(key, "compensating", "completed");
                        return refuse(
                            409,
                            "tender_unavailable",
                            `${record.label} is not loaded, so it cannot be reversed`,
                        );
                    }
                    const done = await callWithTimeout(
                        () =>
                            registered.reverse({
                                order,
                                reference: record.reference,
                                principal: caller.principal ?? null,
                            }),
                        timeoutMs,
                    );
                    if (done.status === "ok") {
                        await transition(key, "compensating", "reversed");
                    } else if (done.status === "error") {
                        // The plugin said it cannot undo this: not charged
                        // twice by asking again, so release the claim.
                        await transition(key, "compensating", "completed");
                        logger.error(
                            `Tender "${record.tenderId}" reverse failed for order ${orderId}, reference ${describeReference(record.reference)}`,
                            done.error,
                        );
                        return refuse(
                            502,
                            "reverse_failed",
                            `${record.label} could not reverse the payment; the order is unchanged`,
                        );
                    } else {
                        // No answer: it may still go through. Keep the claim
                        // as ambiguous and watch for the late result.
                        await transition(key, "compensating", "ambiguous");
                        logger.error(
                            `Tender "${record.tenderId}" reverse timed out for order ${orderId}, reference ${describeReference(record.reference)}; further refunds wait until it is resolved`,
                        );
                        void done.late
                            .then(async (late) => {
                                if ("value" in late) {
                                    await transition(
                                        key,
                                        "ambiguous",
                                        "reversed",
                                    );
                                } else {
                                    logger.error(
                                        `Tender "${record.tenderId}" reverse for order ${orderId}, reference ${describeReference(record.reference)}, failed after it timed out; the refund stays unresolved`,
                                        late.error,
                                    );
                                }
                            })
                            .catch((error) =>
                                logger.error(
                                    "Late refund bookkeeping failed",
                                    error,
                                ),
                            );
                        return refuse(
                            502,
                            "reverse_failed",
                            `${record.label} did not answer; the refund is unresolved and the order is unchanged`,
                        );
                    }
                }
                stored = stored.map((t) =>
                    t === tender
                        ? {
                              ...t,
                              pluginTender: {
                                  ...record,
                                  reversedAt: new Date().toISOString(),
                              },
                          }
                        : t,
                );
                // Persist each reversal at once, so a later failure or a
                // retry never reverses it again.
                await drizzleDB
                    .update(ordersTable)
                    .set({ tenders: stripBigints(stored) })
                    .where(eq(ordersTable.referenceId, row.referenceId));
            }

            const [updated] = await drizzleDB
                .update(ordersTable)
                .set({
                    state: "CANCELED",
                    tenders: stripBigints(stored),
                    version: (row.version ?? 0) + 1,
                    updatedAt: new Date(),
                })
                .where(
                    and(
                        eq(ordersTable.referenceId, row.referenceId),
                        eq(ordersTable.state, "COMPLETED"),
                    ),
                )
                .returning();
            if (!updated) {
                return refuse(
                    409,
                    "order_not_refundable",
                    "The order changed while it was refunded",
                );
            }
            const canceled = rowToOrder(updated);
            registry.emit(
                events.orderCancelled,
                canceled,
                pluginContext(caller, canceled),
            );
            return { ok: true, order: canceled };
        },
    );
    if (!locked) {
        return refuse(
            409,
            "payment_in_progress",
            "A payment on this order is being processed",
        );
    }
    return locked.value;
}
