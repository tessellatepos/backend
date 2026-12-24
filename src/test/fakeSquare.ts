import { mock } from "node:test";
import { SquareError, SquareTimeoutError } from "square";
import type { Square } from "square";
import { squareClient } from "@/services/providers/square";

/** What the fake does with one call, in the order calls arrive. */
export type CreateMode =
    /** Square applies the request and answers. */
    | "ok"
    /** Square refuses it (HTTP 400); nothing is recorded. */
    | "reject"
    /** Square applies it, but the answer never arrives. */
    | "timeout-applied"
    /** The request never reaches Square. */
    | "timeout-lost"
    /** Square is down (HTTP 500); nothing is recorded. */
    | "server-error"
    /** The answer never arrives, and nothing new is applied (a retry). */
    | "timeout";

export interface FakePayment {
    id: string;
    /** The payment's own status, separate from the order's state. */
    status: string;
    orderId: string;
    amountMoney: { amount: bigint; currency: string };
    externalDetails: { type: string; source: string; sourceId: string };
    referenceId?: string;
    sourceType: string;
    refundedMoney?: { amount: bigint; currency: string };
    refundIds?: string[];
    idempotencyKey: string;
}

export interface FakeRefund {
    id: string;
    status: string;
    paymentId: string;
    key: string;
}

export interface FakeSquareOrder {
    id: string;
    locationId: string;
    state: string;
    totalMoney: { amount: bigint; currency: string };
    tenders: { id: string; paymentId: string }[];
}

/**
 * A stand-in for the parts of the Square client plugin tenders use, with
 * Square's documented idempotency: a repeated key answers with the first
 * result. It replaces the real client's methods with node:test mocks and
 * records every request, so tests assert on what was sent. Nothing here has
 * run against Square; the shapes follow the SDK's types.
 */
export class FakeSquare {
    orders = new Map<string, FakeSquareOrder>();
    payments = new Map<string, FakePayment>();
    /** Keyed by the idempotency key of the request that made them. */
    refunds = new Map<string, FakeRefund>();
    /** The status each new refund gets, in order; "COMPLETED" once it runs out. */
    refundStatuses: string[] = [];
    createCalls: Record<string, unknown>[] = [];
    refundCalls: Record<string, unknown>[] = [];
    getOrderCalls = 0;
    /** The request options (timeout, retries) each Square call was given. */
    callOptions: { call: string; options: unknown }[] = [];
    /** One entry per `payments.create` call; "ok" once it runs out. */
    createModes: CreateMode[] = [];
    /** One entry per `refunds.refundPayment` call; "ok" once it runs out. */
    refundModes: CreateMode[] = [];
    /** Runs right after Square applies a payment, before it answers. */
    afterApplied?: (payment: FakePayment, call: number) => Promise<void>;
    /** Runs when `payments.create` starts, before Square does anything. */
    beforeCreate?: (call: number) => Promise<void>;
    private next = 1;

    /** Replaces the client's methods; call `restore` (or mock.restoreAll) after. */
    install(): void {
        mock.method(
            squareClient.orders,
            "get",
            async (req: Square.GetOrdersRequest, options?: unknown) => {
                this.callOptions.push({ call: "orders.get", options });
                this.getOrderCalls++;
                const order = this.orders.get(req.orderId);
                if (!order) {
                    throw new SquareError({
                        message: "not found",
                        statusCode: 404,
                    });
                }
                return { order: { ...order, tenders: [...order.tenders] } };
            },
        );
        mock.method(
            squareClient.payments,
            "create",
            (req: Square.CreatePaymentRequest, options?: unknown) => {
                this.callOptions.push({ call: "payments.create", options });
                return this.create(req);
            },
        );
        mock.method(
            squareClient.payments,
            "get",
            async (req: Square.GetPaymentsRequest, options?: unknown) => {
                this.callOptions.push({ call: "payments.get", options });
                const payment = this.payments.get(req.paymentId);
                if (!payment) {
                    throw new SquareError({
                        message: "not found",
                        statusCode: 404,
                    });
                }
                return { payment };
            },
        );
        mock.method(
            squareClient.refunds,
            "get",
            async (req: Square.GetRefundsRequest, options?: unknown) => {
                this.callOptions.push({ call: "refunds.get", options });
                const refund = [...this.refunds.values()].find(
                    (r) => r.id === req.refundId,
                );
                if (!refund) {
                    throw new SquareError({
                        message: "not found",
                        statusCode: 404,
                    });
                }
                return { refund };
            },
        );
        mock.method(
            squareClient.refunds,
            "refundPayment",
            (req: Square.RefundPaymentRequest, options?: unknown) => {
                this.callOptions.push({
                    call: "refunds.refundPayment",
                    options,
                });
                return this.refund(req);
            },
        );
    }

    restore(): void {
        mock.restoreAll();
    }

    reset(): void {
        this.orders.clear();
        this.payments.clear();
        this.refunds.clear();
        this.createCalls = [];
        this.refundCalls = [];
        this.getOrderCalls = 0;
        this.callOptions = [];
        this.beforeCreate = undefined;
        this.createModes = [];
        this.refundModes = [];
        this.refundStatuses = [];
        this.afterApplied = undefined;
        this.next = 1;
    }

    addOrder(id: string, amount: bigint, currency = "CAD"): FakeSquareOrder {
        const order: FakeSquareOrder = {
            id,
            locationId: "LOC-TENDER",
            state: "OPEN",
            totalMoney: { amount, currency },
            tenders: [],
        };
        this.orders.set(id, order);
        return order;
    }

    /** Payments Square holds for an order. */
    paymentsFor(orderId: string): FakePayment[] {
        return [...this.payments.values()].filter((p) => p.orderId === orderId);
    }

    /** A payment Square holds for an order, as if an earlier request made it. */
    applyPayment(
        orderId: string,
        opts: {
            reference: string;
            label: string;
            amount: bigint;
            type?: string;
            /** The host's settlement id, when the payment is ours. */
            referenceId?: string;
        },
    ): FakePayment {
        return this.apply({
            idempotencyKey: `earlier-${this.next}`,
            sourceId: "EXTERNAL",
            referenceId: opts.referenceId,
            orderId,
            amountMoney: { amount: opts.amount, currency: "CAD" },
            externalDetails: {
                type: opts.type ?? "STORED_BALANCE",
                source: opts.label,
                sourceId: opts.reference,
            },
        } as Square.CreatePaymentRequest);
    }

    private async create(req: Square.CreatePaymentRequest) {
        this.createCalls.push(req as unknown as Record<string, unknown>);
        const call = this.createCalls.length;
        await this.beforeCreate?.(call);
        const mode = this.createModes[this.createCalls.length - 1] ?? "ok";
        // A key that already succeeded replays its payment, whatever refusal
        // was scripted for this call.
        const replay = [...this.payments.values()].find(
            (p) => p.idempotencyKey === req.idempotencyKey,
        );
        if (replay && (mode === "reject" || mode === "server-error")) {
            return { payment: replay };
        }
        if (mode === "reject") {
            throw new SquareError({
                message: "INVALID_REQUEST_ERROR",
                statusCode: 400,
            });
        }
        if (mode === "server-error") {
            throw new SquareError({ message: "boom", statusCode: 500 });
        }
        if (mode === "timeout-lost" || mode === "timeout") {
            throw new SquareTimeoutError("Timeout exceeded");
        }
        const payment = this.apply(req);
        await this.afterApplied?.(payment, call);
        if (mode === "timeout-applied") {
            throw new SquareTimeoutError("Timeout exceeded");
        }
        return { payment };
    }

    /** Square's idempotency: the same key is the same payment. */
    private apply(req: Square.CreatePaymentRequest): FakePayment {
        const existing = [...this.payments.values()].find(
            (p) => p.idempotencyKey === req.idempotencyKey,
        );
        if (existing) return existing;
        const orderId = req.orderId ?? "";
        const order = this.orders.get(orderId);
        const payment: FakePayment = {
            id: `PAY-${this.next++}`,
            status: "COMPLETED",
            orderId,
            amountMoney: req.amountMoney as FakePayment["amountMoney"],
            externalDetails:
                req.externalDetails as FakePayment["externalDetails"],
            idempotencyKey: req.idempotencyKey,
            referenceId: req.referenceId,
            sourceType: req.sourceId === "EXTERNAL" ? "EXTERNAL" : "CARD",
        };
        this.payments.set(payment.id, payment);
        if (order) {
            order.state = "COMPLETED";
            order.tenders.push({ id: payment.id, paymentId: payment.id });
        }
        return payment;
    }

    private async refund(req: Square.RefundPaymentRequest) {
        this.refundCalls.push(req as unknown as Record<string, unknown>);
        const mode = this.refundModes[this.refundCalls.length - 1] ?? "ok";
        const replay = this.refunds.get(req.idempotencyKey);
        if (replay && mode === "server-error") return { refund: replay };
        if (mode === "server-error") {
            throw new SquareError({ message: "boom", statusCode: 500 });
        }
        if (mode === "timeout-lost") {
            throw new SquareTimeoutError("Timeout exceeded");
        }
        const paymentId = req.paymentId ?? "";
        let refund = replay;
        if (!refund) {
            refund = {
                id: `REF-${this.next++}`,
                status: this.refundStatuses.shift() ?? "COMPLETED",
                paymentId,
                key: req.idempotencyKey,
            };
            this.refunds.set(req.idempotencyKey, refund);
            const payment = this.payments.get(paymentId);
            if (
                payment &&
                refund.status !== "FAILED" &&
                refund.status !== "REJECTED"
            ) {
                payment.refundedMoney =
                    req.amountMoney as FakePayment["amountMoney"];
                payment.refundIds = [refund.id];
            }
        }
        if (mode === "timeout-applied") {
            throw new SquareTimeoutError("Timeout exceeded");
        }
        return { refund };
    }
}
