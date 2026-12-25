import type { Request } from "express";
import { randomUUID } from "node:crypto";
import { Logger } from "tslog";
import type { Money, Order, Principal } from "@tessellatepos/sdk";
import { hooks } from "@tessellatepos/plugin-sdk/server";
import { withRedisLock } from "@/gateway/createGuard";
import { parseMoney } from "@tessellatepos/sdk";
import { getOrderByAnyId, rowToOrder } from "@/services/db/orders";
import { listLiveCheckouts } from "@/services/db/onlinePayments";
import { getActiveProvider, getActiveProviderId } from "@/services/providers";
import {
    ExternalPaymentRejected,
    type ExternalTender,
    type PaymentProvider,
} from "@/services/providers/types";
import { completeOrderFromPayment } from "@/services/processors/completeOrder";
import { pluginContext } from "@/utils/pluginContext";
import type { TessellatePluginRegistry } from "@/utils/registry/plugin/pluginRegistry";
import type { RegisteredTender } from "./registry";
import type { PluginTenderRecord } from "./record";
import {
    claimCompensation,
    claimToPay,
    describeReference,
    findUnresolved,
    getProviderSide,
    providerIdempotencyKey,
    providerReferenceId,
    recordAuthorized,
    recordProviderPayment,
    recordUnrecorded,
    takeOver,
    transition,
    type Charge,
    type SettlementKey,
    type SettlementRow,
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
    askedBy?: string,
): Promise<Compensation> {
    try {
        if (!(await claimCompensation(key, askedBy))) return "skipped";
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

/** A provider that records a plugin tender's payment on its own books. */
type ExternalProvider = PaymentProvider &
    Required<
        Pick<PaymentProvider, "checkExternalTender" | "payWithExternalTender">
    >;

const recordsExternalTenders = (
    provider: PaymentProvider,
): provider is ExternalProvider =>
    typeof provider.payWithExternalTender === "function" &&
    typeof provider.checkExternalTender === "function";

/**
 * Before the plugin is asked to charge anything: can the provider record this
 * order's payment? A charge the provider would then refuse has to be
 * reversed, so refusing now is better for everyone.
 * @returns a refusal, or null when the order may go on
 */
async function preflightProvider(
    provider: ExternalProvider,
    row: NonNullable<Awaited<ReturnType<typeof getOrderByAnyId>>>,
    total: Money,
): Promise<PayWithTenderResult | null> {
    if (!row.id) {
        return refuse(
            409,
            "order_not_payable",
            "This order is not held by the active provider",
        );
    }
    if (row.invoicedAt) {
        return refuse(
            409,
            "order_invoiced",
            "An invoiced order is paid through its invoice: cancel the invoice first",
        );
    }
    if ((await listLiveCheckouts(row.referenceId, new Date())).length > 0) {
        return refuse(
            409,
            "payment_in_progress",
            "A checkout for this order is in progress: wait for it to finish or expire",
        );
    }
    try {
        await provider.checkExternalTender(row.id, total);
    } catch (error) {
        if (error instanceof ExternalPaymentRejected) {
            return refuse(409, "provider_rejected", error.message);
        }
        logger.error(
            `Could not check order ${row.referenceId} with the provider before taking a tender`,
            error,
        );
        return refuse(
            502,
            "provider_unavailable",
            "The payment provider could not be reached, so nothing was charged",
        );
    }
    return null;
}

/**
 * The order is paid at the provider and the plugin holds the charge, but the
 * order here could not be completed. Neither side may be undone on a guess:
 * the settlement stays `paying` (with the payment id when it can be written),
 * so it shows in the stale report and a retry finishes it from the payment.
 */
async function strandAfterProvider(
    tender: RegisteredTender,
    key: SettlementKey,
    paymentId: string,
    why: string,
): Promise<PayWithTenderResult> {
    const now = await getProviderSide(key).catch(() => null);
    if (now?.state === "completed") {
        // Another request finished it while this one was waiting.
        return refuse(
            409,
            "order_not_payable",
            "Only an open, unpaid order can be paid",
        );
    }
    await recordProviderPayment(key, paymentId).catch((error) =>
        logger.error("Could not note the provider payment", error),
    );
    logger.error(
        `Order ${key.orderId} was paid at the provider (payment ${paymentId}) with tender "${tender.id}" reference ${describeReference(key.reference)} but ${why}; nothing was reversed, a retry finishes it`,
    );
    return refuse(
        500,
        "order_not_recorded",
        `The payment was recorded and ${tender.label} was charged, but the order could not be completed here; try the same tender again to finish it, and do not take another payment for this order`,
    );
}

const unresolvedRefusal = (tender: RegisteredTender): PayWithTenderResult =>
    refuse(
        502,
        "provider_unresolved",
        `${tender.label} was charged, but the payment provider did not confirm the payment. Try the same tender again to check it. Do not take another payment for this order`,
    );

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
    const { tender, registry } = req;
    const timeoutMs = req.timeoutMs ?? TENDER_TIMEOUT_MS;
    // The reference id, whichever id the till used: it keys the lock and the
    // settlement, and the refund finds them by it. The provider's own order id
    // is a different thing (`row.id`).
    const orderId =
        (await getOrderByAnyId(req.orderId))?.referenceId ?? req.orderId;
    const provider = getActiveProvider();
    const external = recordsExternalTenders(provider) ? provider : null;
    // Captured now: the provider that takes the payment is the one that is
    // refunded later, even if the active provider is switched mid-request.
    const providerId = getActiveProviderId();
    // Names this request on the settlement row it moves to `paying`.
    const askToken = randomUUID();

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
            const charge = external
                ? { provider: providerId, amount: total }
                : undefined;

            const keyFor = (reference: string): SettlementKey => ({
                orderId,
                tenderId: tender.id,
                reference,
            });
            // Everything after the plugin approved `reference`. For a provider
            // that records the payment, the row is claimed `paying` first
            // (one conditional update; nothing is sent unless it won), then
            // the provider is asked, then the order is completed. `resumed`:
            // the row was already `paying` and this request took it over, so
            // it may finish the payment but never reverse the plugin.
            const finish = async (
                reference: string,
                resume?: SettlementRow,
            ): Promise<PayWithTenderResult> => {
                const key = keyFor(reference);
                const record: PluginTenderRecord = {
                    tenderId: tender.id,
                    pluginName: tender.plugin,
                    label: tender.label,
                    reference,
                };
                let paymentId: string | undefined;
                if (external) {
                    if (!resume || resume.state === "authorized") {
                        try {
                            if (!(await claimToPay(key, askToken))) {
                                return refuse(
                                    409,
                                    "settlement_unresolved",
                                    `${tender.label} is being settled by another request; try again`,
                                );
                            }
                        } catch (error) {
                            return refuse(
                                500,
                                "settlement_unrecorded",
                                await flagUnrecorded(
                                    tender,
                                    key,
                                    error,
                                    charge,
                                ),
                            );
                        }
                    }
                    try {
                        ({ paymentId } = await external.payWithExternalTender(
                            row.id!,
                            total,
                            {
                                type: tender.type as ExternalTender["type"],
                                label: tender.label,
                                reference,
                                referenceId: providerReferenceId(key),
                                knownPaymentId:
                                    resume?.providerPaymentId ?? undefined,
                                idempotencyKey: providerIdempotencyKey(
                                    key,
                                    "pay",
                                ),
                            },
                        ));
                    } catch (error) {
                        // Only a refusal that proves nothing was sent, from
                        // the request that claimed the row, may reverse.
                        if (
                            !(error instanceof ExternalPaymentRejected) ||
                            resume?.state === "paying"
                        ) {
                            logger.error(
                                `Provider gave no usable answer for order ${orderId} (tender "${tender.id}", reference ${describeReference(reference)}); the tender stays charged, the row stays paying`,
                                error,
                            );
                            return unresolvedRefusal(tender);
                        }
                        const undone = await compensate(
                            tender,
                            order,
                            key,
                            timeoutMs,
                            askToken,
                        );
                        if (undone === "skipped") {
                            return refuse(
                                409,
                                "settlement_unresolved",
                                `${tender.label} is being settled by another request; try again`,
                            );
                        }
                        return undone === "ambiguous"
                            ? refuse(
                                  500,
                                  "reversal_failed",
                                  `The payment provider refused the payment and ${tender.label} could not be reversed (reference ${describeReference(reference)}); settle it by hand`,
                              )
                            : refuse(
                                  409,
                                  "provider_rejected",
                                  `${error.message}; ${tender.label} was reversed`,
                              );
                    }
                    record.providerPayment = {
                        provider: providerId,
                        paymentId,
                    };
                }

                const complete = async () => {
                    try {
                        return await completeOrderFromPayment(
                            orderId,
                            {
                                paymentId: reference,
                                amount: total,
                                deviceId: req.deviceId,
                                settlement: key,
                                providerPaymentId: paymentId,
                                caller: req.caller,
                                tender: {
                                    type: tender.type,
                                    fields: {
                                        customerId: order.customerId ?? null,
                                        paymentId: reference,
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
                        return null;
                    }
                };
                let completed = await complete();
                // The provider already holds the payment, so a database hiccup
                // is worth one more try before the order is parked for a person.
                if (!completed && paymentId) completed = await complete();
                if (completed?.outcome === "completed") {
                    return { ok: true, order: completed.order };
                }
                if (paymentId) {
                    // Never reverse the plugin while the provider holds the
                    // payment: the money would be refunded on one side only.
                    return strandAfterProvider(
                        tender,
                        key,
                        paymentId,
                        completed
                            ? `the order here was ${completed.outcome}`
                            : "saving the order here failed",
                    );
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
                        `The order could not be completed and ${tender.label} could not be reversed (reference ${describeReference(reference)}); settle it by hand`,
                    );
                }
                return refuse(
                    completed ? 409 : 500,
                    "payment_not_completed",
                    `The order could not be completed; ${tender.label} was reversed`,
                );
            };

            // A settlement a provider may hold a payment for, left by an
            // earlier request, comes before anything else and whichever
            // provider is active now.
            const unresolved = await findUnresolved(orderId);
            if (unresolved.length > 0) {
                const [only] = unresolved;
                const blocked = (why: string) =>
                    refuse(
                        409,
                        "settlement_unresolved",
                        `An earlier payment on this order is not settled (${why}); ask the owner to resolve it`,
                    );
                if (
                    unresolved.length > 1 ||
                    only.tenderId !== tender.id ||
                    only.state === "compensating" ||
                    only.state === "ambiguous"
                ) {
                    return blocked("it needs a person to look at it");
                }
                if (only.provider !== providerId || !external) {
                    return blocked(
                        `it was taken with ${only.provider}, which is not the active provider`,
                    );
                }
                if (
                    only.chargeAmount !== String(total.amount) ||
                    only.chargeCurrency !== total.currency
                ) {
                    return blocked("the order total changed since");
                }
                if (only.state === "paying") {
                    if (
                        !(await takeOver(
                            keyFor(only.reference),
                            only.providerAskedBy,
                            askToken,
                        ))
                    ) {
                        return refuse(
                            409,
                            "payment_in_progress",
                            "A payment for this order is already being taken",
                        );
                    }
                }
                // `authorized`: the provider was never asked, and the plugin
                // already charged, so it is finished from the stored approval.
                return finish(only.reference, only);
            }

            if (external) {
                const refused = await preflightProvider(external, row, total);
                if (refused) return refused;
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
                // With the provider and the amount, so a later retry cannot
                // settle the approval on another provider or at another price.
                recorded = await recordAuthorized(key, charge);
            } catch (error) {
                return refuse(
                    500,
                    "settlement_unrecorded",
                    await flagUnrecorded(tender, key, error, charge),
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
            return finish(result.reference);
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
    charge?: Charge,
): Promise<string> {
    const what = `tender "${tender.id}" approved order ${key.orderId} with reference ${describeReference(key.reference)}`;
    logger.error(`Could not record that ${what}`, cause);
    try {
        await recordUnrecorded(key, charge);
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
