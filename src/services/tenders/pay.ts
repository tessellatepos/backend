import type { Request } from "express";
import { Logger } from "tslog";
import type { Order, Principal } from "@tessellatepos/sdk";
import { hooks } from "@tessellatepos/plugin-sdk/server";
import { withRedisLock } from "@/gateway/createGuard";
import { parseMoney } from "@tessellatepos/sdk";
import { getOrderByAnyId, rowToOrder } from "@/services/db/orders";
import { completeOrderFromPayment } from "@/services/processors/completeOrder";
import { pluginContext } from "@/utils/pluginContext";
import type { TessellatePluginRegistry } from "@/utils/registry/plugin/pluginRegistry";
import type { RegisteredTender } from "./registry";
import type { PluginTenderRecord } from "./record";
import {
    claimCompensation,
    describeReference,
    recordAuthorized,
    recordUnrecorded,
    transition,
    type SettlementKey,
} from "./settlement";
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

/** How a late approval waits for the order lock before it gives up. */
export const lateSettlement = {
    lockWaitMs: 5_000,
    attempts: 6,
    backoffMs: 500,
};

type Compensation = "reversed" | "ambiguous" | "skipped";

/**
 * Undoes an authorization the host cannot keep. The settlement row is
 * claimed `compensating` first, so only one caller ever reverses a reference
 * and a retry cannot reuse it. A reverse that fails or times out leaves the
 * row `ambiguous`: it stays blocked and is logged for an operator.
 * @returns what became of the reference; `skipped` when someone else owns it
 */
async function compensate(
    tender: RegisteredTender,
    order: Order,
    key: SettlementKey,
    timeoutMs: number,
): Promise<Compensation> {
    try {
        if (!(await claimCompensation(key))) return "skipped";
    } catch (error) {
        // Without the claim nothing may be reversed: another worker could
        // have committed this reference.
        logger.error(
            `Could not claim tender "${tender.id}" reference ${describeReference(key.reference)} for order ${key.orderId}; not reversing it, settle it by hand`,
            error,
        );
        return "ambiguous";
    }
    const done = await callWithTimeout(
        () => tender.reverse({ order, reference: key.reference }),
        timeoutMs,
    );
    if (done.status === "ok") {
        await transition(key, "compensating", "reversed");
        return "reversed";
    }
    await transition(key, "compensating", "ambiguous");
    logger.error(
        `Tender "${tender.id}" reverse ${done.status === "timeout" ? "timed out" : "failed"} for order ${key.orderId}, reference ${describeReference(key.reference)}; the reference stays blocked, settle it by hand`,
        done.status === "error" ? done.error : undefined,
    );
    if (done.status === "timeout") {
        // A reverse that finishes after the deadline resolves the doubt.
        void done.late
            .then(async (late) => {
                if ("value" in late) {
                    await transition(key, "ambiguous", "reversed");
                }
            })
            .catch((error) =>
                logger.error("Late reverse bookkeeping failed", error),
            );
    }
    return "ambiguous";
}

/**
 * Handles an `authorize` that approved after the host gave up. Under the
 * order lock (so a retry in flight finishes first) the reference is reversed
 * unless the settlement table says it is the retry's: a completed, reversed
 * or already claimed reference is left alone. A busy lock is retried with
 * backoff, not dropped.
 */
async function settleLateApproval(
    tender: RegisteredTender,
    order: Order,
    key: SettlementKey,
    timeoutMs: number,
): Promise<void> {
    for (let attempt = 0; attempt < lateSettlement.attempts; attempt++) {
        const locked = await withRedisLock(
            `tender-lock:${key.orderId}`,
            () => compensate(tender, order, key, timeoutMs),
            lateSettlement.lockWaitMs,
        );
        if (locked) return;
        await new Promise((resolve) =>
            setTimeout(resolve, lateSettlement.backoffMs * 2 ** attempt),
        );
    }
    logger.error(
        `Tender "${tender.id}" answered late for order ${key.orderId} (reference ${describeReference(key.reference)}) but the order stayed locked; not reversing, settle it by hand`,
    );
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
            // What the plugin is asked to charge; completion must match it.
            const total = parseMoney(row.totalMoney);
            if (!total) {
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

            const keyFor = (reference: string): SettlementKey => ({
                orderId,
                tenderId: tender.id,
                reference,
            });
            const attempt = await callWithTimeout(
                () =>
                    tender.authorize({
                        order,
                        principal: req.principal,
                        input: req.input,
                        customerId: order.customerId ?? undefined,
                        deviceId: req.deviceId ?? undefined,
                    }),
                timeoutMs,
            );
            if (attempt.status === "timeout") {
                logger.warn(
                    `Tender "${tender.id}" authorize timed out for order ${orderId}`,
                );
                // If it answers later with a charge, undo it unless a retry
                // settled the order with that same reference.
                void attempt.late
                    .then(async (late) => {
                        if ("value" in late && isApproval(late.value)) {
                            await settleLateApproval(
                                tender,
                                order,
                                keyFor(late.value.reference),
                                timeoutMs,
                            );
                        }
                    })
                    .catch((error) =>
                        logger.error(
                            `Settling a late approval for order ${orderId} failed`,
                            error,
                        ),
                    );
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

            const key = keyFor(result.reference);
            let recorded: boolean;
            try {
                recorded = await recordAuthorized(key);
            } catch (error) {
                return refuse(
                    500,
                    "settlement_unrecorded",
                    await flagUnrecorded(tender, key, error),
                );
            }
            if (!recorded) {
                // Reversed, being reversed or unresolved: not ours to use.
                logger.error(
                    `Tender "${tender.id}" approved order ${orderId} with reference ${describeReference(result.reference)}, which is already settled or being reversed; not completing`,
                );
                return refuse(
                    409,
                    "settlement_unresolved",
                    `${tender.label} returned a reference that is being reversed; try again`,
                );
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
                        amount: total,
                        deviceId: req.deviceId,
                        settlement: key,
                        caller: req.caller,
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

            const undone = await compensate(tender, order, key, timeoutMs);
            if (undone === "skipped") {
                return refuse(
                    409,
                    "order_not_payable",
                    "Only an open, unpaid order can be paid",
                );
            }
            if (undone === "ambiguous") {
                return refuse(
                    500,
                    "reversal_failed",
                    `The order could not be completed and ${tender.label} could not be reversed (reference ${describeReference(result.reference)}); settle it by hand`,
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

/**
 * The settlement row could not be written after the plugin approved. The
 * reference is not reversed (another worker may have committed it); a
 * reconciliation row is attempted, and the failure is logged with the order,
 * tender and reference either way. The order stays open.
 * @returns the message for the till
 */
async function flagUnrecorded(
    tender: RegisteredTender,
    key: SettlementKey,
    cause: unknown,
): Promise<string> {
    const what = `tender "${tender.id}" approved order ${key.orderId} with reference ${describeReference(key.reference)}`;
    logger.error(`Could not record that ${what}`, cause);
    try {
        await recordUnrecorded(key);
    } catch (error) {
        logger.error(
            `Could not write a reconciliation row either; ${what}: settle it by hand`,
            error,
        );
    }
    return `${tender.label} approved the payment but it could not be recorded; the order stays open, do not retry until it is settled by hand`;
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
