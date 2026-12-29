import { and, eq } from "drizzle-orm";
import { Logger } from "tslog";
import { parseMoney, stripBigints } from "@tessellatepos/sdk";
import type { Order } from "@tessellatepos/sdk";
import { events } from "@tessellatepos/plugin-sdk/server";
import type { Request } from "express";
import { withRedisLock } from "@/gateway/createGuard";
import { drizzleDB } from "@/services/db/postgres";
import { ordersTable } from "@/services/db/schema";
import { getOrderByAnyId, rowToOrder } from "@/services/db/orders";
import { pluginContext } from "@/utils/pluginContext";
import type { TessellatePluginRegistry } from "@/utils/registry/plugin/pluginRegistry";
import { getProviderById } from "@/services/providers";
import { pluginTendersOf, type StoredTender } from "./record";
import {
    claimRefund,
    describeReference,
    getProviderSide,
    providerIdempotencyKey,
    recordProviderRefund,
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

const FINAL_FAILURES = ["FAILED", "REJECTED"];

/**
 * How long a new provider refund is watched before the caller is told it is
 * pending. Square answers `PENDING` and completes the refund moments later.
 * Kept short because the order lock is held meanwhile. Tests shorten it.
 */
export const refundSettling = { waitMs: 4_000, pollMs: 400 };

/**
 * Before the plugin is reversed: the provider payment must be there to refund
 * and untouched. A payment refunded elsewhere (the Square dashboard) would
 * make our refund fail after the tab was already credited.
 * @returns a refusal, or null when the refund may start
 */
async function checkRefundable(
    tender: StoredTender,
    key: SettlementKey,
): Promise<RefundResult | null> {
    const record = tender.pluginTender!;
    const side = await getProviderSide(key);
    if (!side?.provider || side.state !== "completed") return null;
    const paid = record.providerPayment;
    if (!paid) {
        return refuse(
            409,
            "provider_payment_missing",
            `${record.label} was recorded with ${side.provider} but the order does not say which payment; nothing was reversed, reconcile it by hand`,
        );
    }
    try {
        const provider = getProviderById(paid.provider);
        if (await provider.isExternalPaymentRefunded?.(paid.paymentId)) {
            return refuse(
                409,
                "provider_already_refunded",
                `The ${paid.provider} payment was already refunded outside this app; nothing was reversed, reconcile it by hand`,
            );
        }
    } catch (error) {
        logger.error(`Could not read ${paid.provider} payment`, error);
        return refuse(
            502,
            "provider_unavailable",
            `The ${paid.provider} payment could not be checked; nothing was reversed, try again`,
        );
    }
    return null;
}

/**
 * Reads a refund by id until it is final or `refundSettling.waitMs` is up,
 * including the time a slow read takes. A read that fails, or runs past the
 * limit, ends the wait: the refund exists, so it is still pending, not failed.
 * @param read reads the refund's current status
 * @param status the status known so far
 * @returns the last status read
 */
async function settleRefund(
    read: () => Promise<{ status: string | null }>,
    status: string | null,
): Promise<string | null> {
    const { waitMs, pollMs } = refundSettling;
    const deadline = Date.now() + waitMs;
    let last = status;
    while (
        last !== "COMPLETED" &&
        !FINAL_FAILURES.includes(last ?? "") &&
        Date.now() + pollMs < deadline
    ) {
        await new Promise((resolve) => setTimeout(resolve, pollMs));
        const done = await callWithTimeout(
            read,
            Math.max(1, deadline - Date.now()),
        );
        if (done.status !== "ok") {
            logger.warn(
                "Could not read a pending refund",
                done.status === "error" ? done.error : "no answer in time",
            );
            break;
        }
        last = done.value.status ?? last;
    }
    return last;
}

/**
 * Refunds a tender's payment at the provider that took it. The provider is
 * the one named on the tender, not the active one: a store that switched
 * provider since still owes its customer the refund. Only a `COMPLETED`
 * refund finishes the cancel: the refund id and status are stored, a pending
 * refund is watched for a few seconds and then read again by id on the next
 * attempt (never created twice), and a failed one makes the next attempt a
 * new request.
 * @returns a refusal when the refund is not done, null when it is done
 *  or there was nothing to refund
 */
async function refundAtProvider(
    tender: StoredTender,
    key: SettlementKey,
    orderId: string,
): Promise<RefundResult | null> {
    const record = tender.pluginTender!;
    const paid = record.providerPayment;
    if (!paid) return null;
    const side = await getProviderSide(key);
    if (side?.providerRefundStatus === "COMPLETED") return null;
    const amount = parseMoney(tender.amountMoney);
    const provider = getProviderById(paid.provider);
    const owed = (code: string, message: string) =>
        refuse(
            502,
            code,
            `${record.label} was reversed, but ${message}; retry the refund to finish it (${record.label} is not reversed again)`,
        );
    if (!amount || !provider.refundExternalPayment) {
        logger.error(
            `Order ${orderId}: cannot refund payment ${paid.paymentId} at ${paid.provider}`,
        );
        return owed(
            "provider_refund_failed",
            `the ${paid.provider} refund cannot be made`,
        );
    }
    try {
        const refundId = side?.providerRefundId ?? null;
        const failed = FINAL_FAILURES.includes(
            side?.providerRefundStatus ?? "",
        );
        let status: string | null;
        if (refundId && !failed && provider.getExternalRefund) {
            status = (await provider.getExternalRefund(refundId)).status;
            await recordProviderRefund(key, refundId, status);
        } else {
            const made = await provider.refundExternalPayment(
                paid.paymentId,
                amount,
                {
                    idempotencyKey: providerIdempotencyKey(
                        key,
                        "refund",
                        failed ? refundId : null,
                    ),
                    reason: `Refund of ${record.label}`,
                },
            );
            status = made.status;
            await recordProviderRefund(key, made.refundId, status);
            const read = provider.getExternalRefund;
            const settled = read
                ? await settleRefund(() => read(made.refundId), status)
                : status;
            if (settled !== status) {
                status = settled;
                await recordProviderRefund(key, made.refundId, status);
            }
        }
        if (status === "COMPLETED") return null;
        logger.error(
            `Order ${orderId}: ${paid.provider} refund of payment ${paid.paymentId} is ${status ?? "without a status"}; tender "${record.tenderId}" reference ${describeReference(record.reference)} is reversed, the refund is owed`,
        );
        return FINAL_FAILURES.includes(status ?? "")
            ? owed(
                  "provider_refund_failed",
                  `the ${paid.provider} refund was ${status}`,
              )
            : owed(
                  "provider_refund_pending",
                  `the ${paid.provider} refund is not complete yet (${status ?? "no status"})`,
              );
    } catch (error) {
        logger.error(
            `Order ${orderId}: refund of ${paid.provider} payment ${paid.paymentId} failed; tender "${record.tenderId}" reference ${describeReference(record.reference)} is reversed, the refund is owed`,
            error,
        );
        return owed(
            "provider_refund_failed",
            `the ${paid.provider} refund failed`,
        );
    }
}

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
                const unfit = await checkRefundable(tender, key);
                if (unfit) return unfit;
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
                // The plugin has undone the tender (now or on an earlier
                // try). If a provider recorded the payment on its own books,
                // that payment is refunded next. A failure leaves the
                // settlement `reversed` and the tender unmarked, so a retry
                // skips the plugin and only repeats this step, with the same
                // idempotency key.
                const providerFailure = await refundAtProvider(
                    tender,
                    key,
                    orderId,
                );
                if (providerFailure) return providerFailure;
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
