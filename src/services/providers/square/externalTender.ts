import { SquareError } from "square";
import type { Currency, SquareClient } from "square";
import type { Money } from "@tessellatepos/sdk";
import { Logger } from "tslog";
import {
    ExternalPaymentRejected,
    ExternalPaymentUnknown,
    type ExternalTender,
} from "../types";

const logger = new Logger();

/** The part of the Square client these calls use, so tests can stand in. */
export type SquareTenderClient = Pick<
    SquareClient,
    "orders" | "payments" | "refunds"
>;

/**
 * Every Square call in this flow is bounded and never retried by the client:
 * its default is 60 seconds and two retries of its own, which can hide an
 * unanswered request from the loop below. Nothing here depends on how long
 * the flow takes: the settlement row, not a lock lease, decides who may ask
 * Square and who may reverse the plugin.
 */
const CALL = { timeoutInSeconds: 2, maxRetries: 0 } as const;
const REFUND_CALL = { timeoutInSeconds: 5, maxRetries: 0 } as const;

/** Square's limit for a refund's `reason`. */
const MAX_REASON = 192;

/**
 * How often a payment that got no answer is asked for again (always with the
 * same idempotency key) before the payment is looked up. Tests shorten it.
 */
export const externalTenderRetry = { attempts: 3, backoffMs: 200 };

/**
 * How a plugin tender is typed in Square. `STORED_BALANCE` is Square's type
 * for "house accounts, store credit, and so forth"; the balance itself stays
 * with the plugin. Square's own `SQUARE_ACCOUNT` payments cannot be created
 * through the API.
 */
const SQUARE_TYPE: Record<ExternalTender["type"], string> = {
    ACCOUNT: "STORED_BALANCE",
    OTHER: "OTHER",
};

/** Square's limit for `source` and `source_id` on an external payment. */
const MAX_FIELD = 255;

const clip = (value: string) =>
    value.length <= MAX_FIELD ? value : value.slice(0, MAX_FIELD);

/**
 * Whether Square said "no" in a way that proves nothing was created: a 4xx
 * answer to this request. A timeout, a 5xx, a dropped connection, a 408 and a
 * 429 prove nothing, so they are not definitive.
 * @param error what the client threw
 * @returns true when the request was refused
 */
function isRefusal(error: unknown): error is SquareError {
    if (!(error instanceof SquareError)) return false;
    const status = error.statusCode;
    return (
        status !== undefined &&
        status >= 400 &&
        status < 500 &&
        status !== 408 &&
        status !== 429
    );
}

const sameMoney = (a: Money | undefined, b: Money) =>
    a?.amount !== undefined &&
    BigInt(a.amount) === BigInt(b.amount) &&
    a.currency === b.currency;

type SquareOrder = NonNullable<
    Awaited<ReturnType<SquareTenderClient["orders"]["get"]>>["order"]
>;

/**
 * @returns Square's order
 * @throws ExternalPaymentRejected when Square has no such order
 */
async function readOrder(
    client: SquareTenderClient,
    orderId: string,
): Promise<SquareOrder> {
    let order;
    try {
        order = (await client.orders.get({ orderId }, CALL)).order;
    } catch (error) {
        if (error instanceof SquareError && error.statusCode === 404) {
            throw new ExternalPaymentRejected(
                "Square has no such order, so it cannot record the payment",
            );
        }
        throw error;
    }
    if (!order?.locationId) {
        throw new ExternalPaymentRejected("Square did not return the order");
    }
    return order;
}

/** Whether the order is still open and unpaid in Square. */
const isPayable = (order: SquareOrder) =>
    order.state === "OPEN" && (order.tenders?.length ?? 0) === 0;

/**
 * @throws ExternalPaymentRejected when the order's total or currency differs
 */
function requireTotal(order: SquareOrder, amount: Money): void {
    if (!sameMoney(order.totalMoney as Money | undefined, amount)) {
        throw new ExternalPaymentRejected(
            "The Square order total does not match the amount to charge",
        );
    }
}

/**
 * Before a plugin is asked to charge: whether Square can record a payment of
 * this amount against its order.
 * @param client the Square client
 * @param orderId Square's order id (not our reference id)
 * @param amount the order total
 * @throws ExternalPaymentRejected when it cannot
 */
export async function checkExternalTender(
    client: SquareTenderClient,
    orderId: string,
    amount: Money,
): Promise<void> {
    const order = await readOrder(client, orderId);
    if (!isPayable(order)) {
        throw new ExternalPaymentRejected(
            "The Square order is not open and unpaid",
        );
    }
    requireTotal(order, amount);
}

const isRefunded = (payment: {
    refundedMoney?: { amount?: bigint | number | null };
    refundIds?: string[];
}) =>
    BigInt(payment.refundedMoney?.amount ?? 0) > 0n ||
    (payment.refundIds?.length ?? 0) > 0;

/**
 * Finds the payment this settlement made, even though its answer was lost.
 * It is ours only if all of these match: the settlement's `referenceId`, this
 * Square order, `EXTERNAL`, COMPLETED, the amount and currency, the payment
 * id we already hold (if any), and nothing refunded. The label and the
 * plugin's reference are for people and are not compared.
 * @returns Square's payment id, or null when the order holds no such payment
 * @throws whatever the client throws, when the lookup itself fails
 */
async function findPayment(
    client: SquareTenderClient,
    order: SquareOrder,
    tender: Pick<ExternalTender, "referenceId" | "knownPaymentId">,
    amount: Money,
): Promise<string | null> {
    for (const t of order.tenders ?? []) {
        if (!t.paymentId) continue;
        const payment = (
            await client.payments.get({ paymentId: t.paymentId }, CALL)
        ).payment;
        if (
            payment?.id &&
            payment.status === "COMPLETED" &&
            payment.sourceType === "EXTERNAL" &&
            payment.referenceId === tender.referenceId &&
            payment.orderId === order.id &&
            sameMoney(payment.amountMoney as Money | undefined, amount) &&
            (!tender.knownPaymentId || payment.id === tender.knownPaymentId) &&
            !isRefunded(payment)
        ) {
            return payment.id;
        }
    }
    return null;
}

/**
 * Records a plugin tender's payment against a Square order as an external
 * payment. The call is retried with the same idempotency key while Square
 * does not answer, because a request that timed out may have been applied:
 * the key makes asking again safe. If it still gets no answer the order is
 * searched for the payment. Only a 4xx refusal, or finding nothing after a
 * clear answer, counts as "not recorded"; anything else stays unknown.
 * @param client the Square client
 * @param orderId Square's order id (not our reference id)
 * @param amount the order total, currency included
 * @param tender what to call the payment; `referenceId` recognises it
 * @returns Square's payment id
 * @throws ExternalPaymentRejected when Square certainly recorded nothing
 * @throws ExternalPaymentUnknown when it is not known whether it did
 */
export async function payWithExternalTender(
    client: SquareTenderClient,
    orderId: string,
    amount: Money,
    tender: ExternalTender,
): Promise<{ paymentId: string }> {
    const sourceId = clip(tender.reference);

    // The order is read again: it may have changed while the plugin worked.
    // Nothing has been sent to Square yet by this request. An order that is
    // no longer open may hold the payment a request of the same settlement
    // made (an earlier one whose lock lease ran out), and that is success.
    let locationId: string;
    try {
        const order = await readOrder(client, orderId);
        if (!isPayable(order)) {
            let found: string | null;
            try {
                found = await findPayment(client, order, tender, amount);
            } catch {
                throw new ExternalPaymentUnknown(
                    "Square could not say whether the order holds this payment",
                );
            }
            if (found) return { paymentId: found };
            throw new ExternalPaymentRejected(
                "The Square order is not open and unpaid",
            );
        }
        requireTotal(order, amount);
        locationId = order.locationId!;
    } catch (error) {
        if (
            error instanceof ExternalPaymentRejected ||
            error instanceof ExternalPaymentUnknown
        ) {
            throw error;
        }
        throw new ExternalPaymentRejected(
            "Square could not be reached to check the order",
        );
    }

    // A refusal (4xx) proves nothing was recorded only when no earlier
    // request of this call went unanswered: that one may have been applied.
    let unanswered = false;
    let lastError: unknown;
    for (let attempt = 1; attempt <= externalTenderRetry.attempts; attempt++) {
        try {
            const { payment } = await client.payments.create(
                {
                    idempotencyKey: tender.idempotencyKey,
                    sourceId: "EXTERNAL",
                    amountMoney: {
                        amount: amount.amount,
                        currency: amount.currency as Currency,
                    },
                    autocomplete: true,
                    orderId,
                    locationId,
                    referenceId: tender.referenceId,
                    externalDetails: {
                        type: SQUARE_TYPE[tender.type],
                        source: clip(tender.label),
                        sourceId,
                    },
                },
                CALL,
            );
            if (payment?.id && payment.status === "COMPLETED") {
                return { paymentId: payment.id };
            }
            if (
                !unanswered &&
                (payment?.status === "FAILED" || payment?.status === "CANCELED")
            ) {
                throw new ExternalPaymentRejected(
                    `Square did not complete the payment (${payment.status})`,
                );
            }
            unanswered = true;
            lastError = new Error(
                `Square answered without a completed payment (${payment?.status ?? "none"})`,
            );
        } catch (error) {
            if (error instanceof ExternalPaymentRejected) throw error;
            if (isRefusal(error) && !unanswered) {
                throw new ExternalPaymentRejected(
                    `Square refused the payment: ${error.message}`,
                );
            }
            unanswered = true;
            lastError = error;
        }
        if (attempt < externalTenderRetry.attempts) {
            await new Promise((resolve) =>
                setTimeout(resolve, externalTenderRetry.backoffMs * attempt),
            );
        }
    }

    logger.warn(
        `Square gave no clear answer to the payment requests for order ${orderId}; looking for the payment`,
        lastError,
    );
    try {
        const order = await readOrder(client, orderId);
        const found = await findPayment(client, order, tender, amount);
        if (found) return { paymentId: found };
    } catch (error) {
        logger.warn(
            `Looking up the payment for order ${orderId} failed`,
            error,
        );
    }
    throw new ExternalPaymentUnknown(
        "Square did not say whether it recorded the payment",
    );
}

/**
 * Refunds an external payment in full. Idempotent on the key, so a retry
 * after a timeout cannot refund twice. The refund is returned with its
 * status; only `COMPLETED` means the money is back.
 * @param client the Square client
 * @param paymentId Square's payment id
 * @param amount the amount to refund
 * @param options.idempotencyKey at most 45 characters
 * @param options.reason shown on the refund in Square, cut to Square's limit
 * @returns Square's refund id and its status
 * @throws when Square returns no refund, or does not answer
 */
export async function refundExternalPayment(
    client: SquareTenderClient,
    paymentId: string,
    amount: Money,
    options: { idempotencyKey: string; reason: string },
): Promise<{ refundId: string; status: string | null }> {
    const { refund } = await client.refunds.refundPayment(
        {
            idempotencyKey: options.idempotencyKey,
            paymentId,
            amountMoney: {
                amount: amount.amount,
                currency: amount.currency as Currency,
            },
            reason: options.reason.slice(0, MAX_REASON),
        },
        REFUND_CALL,
    );
    if (!refund?.id) throw new Error("Square returned no refund");
    return { refundId: refund.id, status: refund.status ?? null };
}

/**
 * @param client the Square client
 * @param refundId a refund `refundExternalPayment` returned
 * @returns the refund's current status
 * @throws when Square cannot be asked
 */
export async function getExternalRefund(
    client: SquareTenderClient,
    refundId: string,
): Promise<{ status: string | null }> {
    const { refund } = await client.refunds.get({ refundId }, REFUND_CALL);
    return { status: refund?.status ?? null };
}

/**
 * @param client the Square client
 * @param paymentId Square's payment id
 * @returns whether any part of the payment is already refunded
 * @throws when Square cannot be asked, or has no such payment
 */
export async function isExternalPaymentRefunded(
    client: SquareTenderClient,
    paymentId: string,
): Promise<boolean> {
    const { payment } = await client.payments.get({ paymentId }, CALL);
    if (!payment) throw new Error("Square returned no payment");
    return isRefunded(payment);
}
