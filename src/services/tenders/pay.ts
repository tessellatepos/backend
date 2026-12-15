import type { Request } from "express";
import { Logger } from "tslog";
import type { Order, Principal } from "@tessellatepos/sdk";
import { hooks } from "@tessellatepos/plugin-sdk/server";
import { withRedisLock } from "@/gateway/createGuard";
import { getOrderByAnyId, rowToOrder } from "@/services/db/orders";
import { completeOrderFromPayment } from "@/services/processors/completeOrder";
import { pluginContext } from "@/utils/pluginContext";
import type { TessellatePluginRegistry } from "@/utils/registry/plugin/pluginRegistry";
import type { RegisteredTender } from "./registry";
import { pluginTendersOf, type PluginTenderRecord } from "./record";
import { TENDER_TIMEOUT_MS, callWithTimeout } from "./timeout";

const logger = new Logger();

/** The longest decline reason the host passes on to the till. */
const MAX_REASON_LENGTH = 200;

export type PayWithTenderResult =
    | { ok: true; order: Order }
    | { ok: false; status: number; code: string; message: string };

export interface PayWithTenderRequest {
    /** The order's reference id. */
    orderId: string;
    tender: RegisteredTender;
    principal: Principal;
    /** What the tender's UI passed to `submit(input)`; the plugin checks it. */
    input: unknown;
    registry: TessellatePluginRegistry;
    caller: Pick<Request, "principal">;
    /** The till taking the payment, recorded on the order. */
    deviceId?: string | null;
    /** Longest wait for `authorize` and `reverse`; default 10s. */
    timeoutMs?: number;
}

const refuse = (
    status: number,
    code: string,
    message: string,
): PayWithTenderResult => ({ ok: false, status, code, message });

/**
 * Undoes an authorization the host cannot keep. Best effort: a failure is
 * logged with the reference so someone can settle it by hand.
 * @returns true when the plugin reversed it
 */
async function reverseQuietly(
    tender: RegisteredTender,
    order: Order,
    reference: string,
    timeoutMs: number,
): Promise<boolean> {
    const done = await callWithTimeout(
        () => tender.reverse({ order, reference }),
        timeoutMs,
    );
    if (done.status === "ok") return true;
    logger.error(
        `Tender "${tender.id}" reverse ${done.status === "timeout" ? "timed out" : "failed"} for order ${order.referenceId ?? order.id}, reference ${reference}; settle it by hand`,
        done.status === "error" ? done.error : undefined,
    );
    return false;
}

/**
 * @param tenders an order's stored tenders
 * @param tenderId the plugin tender's id
 * @param reference what `authorize` returned
 * @returns true when the order already records that settlement. For one
 * order the same reference from the same tender is the same settlement (the
 * contract in plugin-sdk's `Tender`), so the host must not reverse it.
 */
function recordsSettlement(
    tenders: unknown,
    tenderId: string,
    reference: string,
): boolean {
    return pluginTendersOf(tenders).some(
        (t) =>
            t.pluginTender?.tenderId === tenderId &&
            t.pluginTender.reference === reference,
    );
}

/**
 * Deals with an `authorize` that approved after the host gave up waiting. If
 * the order now records that very settlement (a retry returned the same
 * reference and completed the order) it is kept; otherwise nothing records
 * it and it is reversed. Decided under the order lock, so a payment that is
 * still being taken is never misjudged. When the lock cannot be taken the
 * outcome is unknown and reversing could undo a real payment, so it is
 * logged for someone to settle by hand.
 */
async function settleLateApproval(
    tender: RegisteredTender,
    orderId: string,
    order: Order,
    reference: string,
    timeoutMs: number,
): Promise<void> {
    const locked = await withRedisLock(`tender-lock:${orderId}`, async () => {
        const row = await getOrderByAnyId(orderId);
        if (recordsSettlement(row?.tenders, tender.id, reference)) {
            logger.info(
                `Tender "${tender.id}" answered late for order ${orderId} with reference ${reference}, which the order already records; keeping it`,
            );
            return;
        }
        await reverseQuietly(tender, order, reference, timeoutMs);
    });
    if (!locked) {
        logger.error(
            `Tender "${tender.id}" answered late for order ${orderId} (reference ${reference}) but the order stayed locked; not reversing, settle it by hand`,
        );
    }
}

/**
 * Takes payment for an open order with a plugin tender: the
 * `beforePayment` hook, the tender's `authorize` (bounded by a timeout, a
 * timeout counts as a decline), then the order is completed with the
 * tender's type and `paymentCompleted` fires. If the order cannot be
 * completed after `authorize` succeeded, the tender is reversed.
 *
 * Serialised per order, so two requests never authorize the same order twice.
 * @param req what to pay with and for
 * @returns the completed order, or why not
 */
export async function payWithPluginTender(
    req: PayWithTenderRequest,
): Promise<PayWithTenderResult> {
    const { orderId, tender, registry } = req;
    const timeoutMs = req.timeoutMs ?? TENDER_TIMEOUT_MS;

    const locked = await withRedisLock(
        `tender-lock:${orderId}`,
        async (): Promise<PayWithTenderResult> => {
            const row = await getOrderByAnyId(orderId);
            if (!row) return refuse(404, "not_found", "Order not found");
            const tenders = Array.isArray(row.tenders) ? row.tenders : [];
            if (row.state !== "OPEN" || tenders.length > 0) {
                return refuse(
                    409,
                    "order_not_payable",
                    "Only an open, unpaid order can be paid",
                );
            }
            const order = rowToOrder(row);
            const total = order.totalMoney;
            if (!total || total.amount == null) {
                return refuse(409, "order_not_payable", "Order has no total");
            }

            // HOOK: beforePayment — plugins can block payment (gate)
            const gate = await registry.runHook(
                hooks.beforePayment,
                { orderId, method: tender.type },
                { context: pluginContext(req.caller, order) },
            );
            if (!gate.ok) {
                return refuse(400, "payment_blocked", gate.reason);
            }

            const attempt = await callWithTimeout(
                () =>
                    tender.authorize({
                        order,
                        principal: req.principal,
                        input: req.input,
                        customerId: order.customerId ?? undefined,
                    }),
                timeoutMs,
            );
            if (attempt.status === "timeout") {
                logger.warn(
                    `Tender "${tender.id}" authorize timed out for order ${orderId}`,
                );
                // If it answers later with a charge, undo it unless a retry
                // settled the order with that same reference.
                void attempt.late.then(async (late) => {
                    if ("value" in late && isApproval(late.value)) {
                        await settleLateApproval(
                            tender,
                            orderId,
                            order,
                            late.value.reference,
                            timeoutMs,
                        );
                    }
                });
                return refuse(
                    402,
                    "declined",
                    `${tender.label} did not answer in time`,
                );
            }
            if (attempt.status === "error") {
                logger.error(
                    `Tender "${tender.id}" authorize threw for order ${orderId}`,
                    attempt.error,
                );
                return refuse(402, "declined", `${tender.label} failed`);
            }

            const result: unknown = attempt.value;
            if (!isApproval(result)) {
                const reason = declineReason(result);
                return refuse(402, "declined", reason);
            }

            const record: PluginTenderRecord = {
                tenderId: tender.id,
                pluginName: tender.plugin,
                label: tender.label,
                reference: result.reference,
            };
            let completed;
            try {
                completed = await completeOrderFromPayment(
                    orderId,
                    {
                        paymentId: result.reference,
                        deviceId: req.deviceId,
                        tender: {
                            type: tender.type,
                            fields: {
                                customerId: order.customerId ?? null,
                                paymentId: result.reference,
                                accountDetails: { status: "CAPTURED" },
                                pluginTender: record,
                            },
                        },
                    },
                    registry,
                );
            } catch (error) {
                logger.error(
                    `Completing order ${orderId} failed after tender "${tender.id}" authorized`,
                    error,
                );
                completed = null;
            }
            if (completed?.outcome === "completed") {
                return { ok: true, order: completed.order };
            }

            // Same ownership rule as a late approval: never reverse a
            // settlement the order records. (Under the lock taken above.)
            const current = await getOrderByAnyId(orderId);
            if (
                recordsSettlement(current?.tenders, tender.id, result.reference)
            ) {
                logger.warn(
                    `Tender "${tender.id}" reference ${result.reference} is already recorded on order ${orderId}; not reversing`,
                );
                return refuse(
                    409,
                    "order_not_payable",
                    "Only an open, unpaid order can be paid",
                );
            }
            const reversed = await reverseQuietly(
                tender,
                order,
                result.reference,
                timeoutMs,
            );
            if (!reversed) {
                return refuse(
                    500,
                    "reversal_failed",
                    `The order could not be completed and ${tender.label} could not be reversed (reference ${result.reference}); settle it by hand`,
                );
            }
            return refuse(
                completed ? 409 : 500,
                "payment_not_completed",
                `The order could not be completed; ${tender.label} was reversed`,
            );
        },
    );
    if (!locked) {
        return refuse(
            409,
            "payment_in_progress",
            "A payment for this order is already being taken",
        );
    }
    return locked.value;
}

function isApproval(value: unknown): value is { ok: true; reference: string } {
    return (
        typeof value === "object" &&
        value !== null &&
        (value as { ok?: unknown }).ok === true &&
        typeof (value as { reference?: unknown }).reference === "string" &&
        (value as { reference: string }).reference !== ""
    );
}

function declineReason(value: unknown): string {
    const reason =
        typeof value === "object" && value !== null
            ? (value as { reason?: unknown }).reason
            : undefined;
    return typeof reason === "string" && reason.trim() !== ""
        ? reason.slice(0, MAX_REASON_LENGTH)
        : "Declined";
}
