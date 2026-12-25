import "@/test/squareProvider";
import { afterEach, before, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { defineTender } from "@tessellatepos/plugin-sdk/server";
import type { PluginManifest } from "@tessellatepos/plugin-sdk";
import { Plugin } from "@/plugin/plugin";
import { grantedPermissions } from "@/plugin/lifecycle/manifest";
import { drizzleDB } from "@/services/db/postgres";
import { ordersTable, tenderSettlementsTable } from "@/services/db/schema";
import { getOrderById, syncOrderFromSquare } from "@/services/db/orders";
import { insertOnlinePayment } from "@/services/db/onlinePayments";
import { setActiveProvider } from "@/services/providers";
import { externalTenderRetry } from "@/services/providers/square/externalTender";
import { applyProcessorEvents } from "@/services/processors/inbound";
import { mapSquareEvent } from "@/services/processors/square";
import {
    listStaleSettlements,
    providerIdempotencyKey,
} from "@/services/tenders/settlement";
import { FakeSquare } from "@/test/fakeSquare";
import { LOC, useTenderHarness } from "@/test/tenderHarness";
import {
    squarePaymentUpdated,
    squareOrderUpdated,
} from "./fixtures/squareWebhooks";

const settle = () => new Promise((resolve) => setTimeout(resolve, 60));

describe("plugin tenders on the Square provider", () => {
    const h = useTenderHarness();
    const square = new FakeSquare();
    let counter = 0;

    before(async () => {
        const manifest = {
            name: "acme2",
            version: "1.0.0",
            engines: { tessellate: "0.0.3-alpha" },
            tessellate: { permissions: ["TENDER"] },
        } as unknown as PluginManifest;
        const plugin = new Plugin(manifest, grantedPermissions(manifest));
        plugin.register(
            "tender",
            defineTender({
                id: "acme2-voucher",
                label: "Gift voucher",
                type: "OTHER",
                authorize: async () => ({ ok: true, reference: "vch-9" }),
                reverse: async (req) => {
                    h.reversed.push(req.reference);
                },
            }),
        );
        await h.registry.loadPlugin("acme2", plugin);
        externalTenderRetry.backoffMs = 1;
    });

    beforeEach(async () => {
        square.reset();
        square.install();
        await setActiveProvider("square");
    });

    afterEach(async () => {
        square.restore();
        await setActiveProvider("square");
    });

    /** An open order the till knows by its reference id and Square by `squareId`. */
    async function seed(opts: { total?: string; squareTotal?: bigint } = {}) {
        const ref = randomUUID();
        const squareId = `SQ-ORDER-${++counter}`;
        await drizzleDB.insert(ordersTable).values({
            id: squareId,
            referenceId: ref,
            locationId: LOC,
            state: "OPEN",
            version: 0,
            discounts: [],
            tenders: [],
            customerId: "cust-1",
            totalMoney: { amount: opts.total ?? "700", currency: "CAD" },
            lineItems: [
                {
                    name: "Tea",
                    quantity: 2,
                    priceMoney: { amount: "350", currency: "CAD" },
                },
            ],
        });
        square.addOrder(squareId, opts.squareTotal ?? 700n);
        return { ref, squareId };
    }

    const settlements = (ref: string) =>
        drizzleDB
            .select()
            .from(tenderSettlementsTable)
            .where(eq(tenderSettlementsTable.orderId, ref));

    const payVoucher = (ref: string) =>
        h.call("POST", `/orders/${ref}/pay-plugin/acme2-voucher`, {
            input: {},
        });

    describe("paying", () => {
        it("lists the plugin tenders on Square, with only orders:write", async () => {
            h.scopes = ["orders:write"];
            const res = await h.call("GET", "/orders/tenders");
            assert.equal(res.status, 200);
            assert.deepEqual(
                res.body.tenders.map((t: { id: string }) => t.id).sort(),
                ["acme-tab", "acme2-voucher"],
            );
        });

        it("records an ACCOUNT tender in Square as STORED_BALANCE and completes the order once", async () => {
            const { ref, squareId } = await seed();

            const res = await h.pay(ref);

            assert.equal(res.status, 200, JSON.stringify(res.body));
            assert.equal(res.body.state, "COMPLETED");
            const tender = res.body.tenders[0];
            assert.equal(tender.type, "ACCOUNT");
            assert.equal(tender.pluginTender.reference, "tab-42");
            assert.deepEqual(tender.pluginTender.providerPayment, {
                provider: "square",
                paymentId: "PAY-1",
            });

            // What Square was asked: its own order id, the total, the label
            // and the plugin's reference.
            assert.equal(square.createCalls.length, 1);
            const sent = square.createCalls[0] as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
            assert.equal(sent.sourceId, "EXTERNAL");
            assert.equal(sent.orderId, squareId);
            assert.notEqual(sent.orderId, ref);
            assert.equal(sent.locationId, LOC);
            assert.equal(sent.autocomplete, true);
            assert.deepEqual(sent.amountMoney, {
                amount: 700n,
                currency: "CAD",
            });
            assert.deepEqual(sent.externalDetails, {
                type: "STORED_BALANCE",
                source: "House tab",
                sourceId: "tab-42",
            });
            assert.ok(sent.idempotencyKey.length <= 45);

            const [row] = await settlements(ref);
            assert.equal(row.state, "completed");
            assert.equal(row.provider, "square");
            assert.equal(row.providerPaymentId, "PAY-1");
            assert.equal(row.providerRefundId, null);

            await settle();
            assert.deepEqual(h.completedEvents, ["ACCOUNT"]);
            assert.equal((await getOrderById(ref))?.version, 1);
            assert.deepEqual(h.reversed, []);
        });

        it("records an OTHER tender in Square as OTHER", async () => {
            const { ref } = await seed();

            const res = await payVoucher(ref);

            assert.equal(res.status, 200, JSON.stringify(res.body));
            assert.equal(res.body.tenders[0].type, "OTHER");
            const sent = square.createCalls[0] as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
            assert.deepEqual(sent.externalDetails, {
                type: "OTHER",
                source: "Gift voucher",
                sourceId: "vch-9",
            });
        });

        it("accepts Square's own order id from the till and keys the settlement by the reference id", async () => {
            const { ref, squareId } = await seed();

            const res = await h.pay(squareId);

            assert.equal(res.status, 200, JSON.stringify(res.body));
            assert.equal((await settlements(ref)).length, 1);
            assert.equal((await settlements(squareId)).length, 0);
        });

        it("keeps the idempotency key within Square's 45 characters and stable per settlement", () => {
            const long = {
                orderId: "o".repeat(255),
                tenderId: "t".repeat(255),
                reference: "r".repeat(5000),
            };
            const pay = providerIdempotencyKey(long, "pay");
            const refund = providerIdempotencyKey(long, "refund");
            assert.ok(pay.length <= 45 && refund.length <= 45);
            assert.equal(pay, providerIdempotencyKey({ ...long }, "pay"));
            assert.notEqual(pay, refund);
            assert.notEqual(
                pay,
                providerIdempotencyKey({ ...long, reference: "x" }, "pay"),
            );
        });

        it("refuses before charging when the Square order total differs", async () => {
            const { ref } = await seed({ squareTotal: 900n });

            const res = await h.pay(ref);

            assert.equal(res.status, 409);
            assert.equal(res.body.code, "provider_rejected");
            assert.equal(h.authorizeCalls.length, 0);
            assert.equal(square.createCalls.length, 0);
        });

        it("refuses before charging when the Square currency differs", async () => {
            const { ref, squareId } = await seed();
            square.orders.get(squareId)!.totalMoney.currency = "USD";

            const res = await h.pay(ref);

            assert.equal(res.status, 409);
            assert.equal(h.authorizeCalls.length, 0);
        });

        it("refuses before charging when Square has no such order or cannot be reached", async () => {
            const { ref, squareId } = await seed();
            square.orders.delete(squareId);
            const missing = await h.pay(ref);
            assert.equal(missing.status, 409);
            assert.equal(missing.body.code, "provider_rejected");
            assert.equal(h.authorizeCalls.length, 0);
        });

        it("refuses an order that Square already holds a payment for, so a crash after Square paid cannot charge the tab twice", async () => {
            const { ref, squareId } = await seed();
            // The earlier attempt got as far as Square, then the process died.
            const sq = square.orders.get(squareId)!;
            sq.state = "COMPLETED";
            sq.tenders.push({ id: "PAY-OLD", paymentId: "PAY-OLD" });

            const res = await h.pay(ref);

            assert.equal(res.status, 409);
            assert.equal(h.authorizeCalls.length, 0);
            assert.deepEqual(h.reversed, []);
        });

        it("finishes an order whose settlement was authorized before the process died, from the stored approval, with one Square payment and no second charge", async () => {
            const { ref } = await seed();
            await drizzleDB.insert(tenderSettlementsTable).values({
                orderId: ref,
                tenderId: "acme-tab",
                reference: "tab-42",
                referenceHash: (
                    await import("@/services/tenders/settlement")
                ).referenceHash("tab-42"),
                state: "authorized",
                provider: "square",
                chargeAmount: "700",
                chargeCurrency: "CAD",
            });

            const res = await h.pay(ref);

            assert.equal(res.status, 200, JSON.stringify(res.body));
            assert.equal(
                square.paymentsFor(square.createCalls[0].orderId as string)
                    .length,
                1,
            );
            const [row] = await settlements(ref);
            assert.equal(row.state, "completed");
            assert.equal(
                h.authorizeCalls.length,
                0,
                "the tab is not charged again",
            );
        });

        it("refuses an invoiced order and an order with a live checkout", async () => {
            const invoiced = await seed();
            await drizzleDB
                .update(ordersTable)
                .set({ invoicedAt: new Date() })
                .where(eq(ordersTable.referenceId, invoiced.ref));
            const a = await h.pay(invoiced.ref);
            assert.equal(a.status, 409);
            assert.equal(a.body.code, "order_invoiced");

            const live = await seed();
            await insertOnlinePayment({
                id: randomUUID(),
                order_reference: live.ref,
                processor_id: "square",
                kind: "checkout",
                external_id: `LINK-${randomUUID()}`,
                status: "created",
                amount: { amount: "700", currency: "CAD" },
                expires_at: new Date(Date.now() + 3600_000),
            });
            const b = await h.pay(live.ref);
            assert.equal(b.status, 409);
            assert.equal(b.body.code, "payment_in_progress");
            assert.equal(h.authorizeCalls.length, 0);
        });
    });

    describe("when Square says no or does not answer", () => {
        it("reverses the plugin and tells the till when Square rejects the payment after authorize", async () => {
            const { ref, squareId } = await seed();
            square.createModes = ["reject"];

            const res = await h.pay(ref);

            assert.equal(res.status, 409);
            assert.equal(res.body.code, "provider_rejected");
            assert.match(res.body.message, /House tab was reversed/);
            assert.deepEqual(h.reversed, ["tab-42"]);
            assert.equal(h.authorizeCalls.length, 1);
            assert.equal(
                square.createCalls.length,
                1,
                "a refusal is not retried",
            );
            assert.equal(square.paymentsFor(squareId).length, 0);
            assert.equal((await getOrderById(ref))?.state, "OPEN");
            const [row] = await settlements(ref);
            assert.equal(row.state, "reversed");
            assert.equal(row.providerPaymentId, null);
            await settle();
            assert.deepEqual(h.completedEvents, []);
        });

        it("leaves the settlement ambiguous when Square rejects and the plugin cannot be reversed", async () => {
            const { ref } = await seed();
            square.createModes = ["reject"];
            h.behaviour.reverse = async () => {
                throw new Error("ledger down");
            };

            const res = await h.pay(ref);

            assert.equal(res.status, 500);
            assert.equal(res.body.code, "reversal_failed");
            const [row] = await settlements(ref);
            assert.equal(row.state, "ambiguous");
        });

        it("asks again with the same key when Square times out having applied the payment: one payment, no reversal", async () => {
            const { ref, squareId } = await seed();
            square.createModes = ["timeout-applied"];

            const res = await h.pay(ref);

            assert.equal(res.status, 200, JSON.stringify(res.body));
            assert.equal(square.createCalls.length, 2);
            assert.equal(
                square.createCalls[0].idempotencyKey,
                square.createCalls[1].idempotencyKey,
            );
            assert.equal(square.paymentsFor(squareId).length, 1);
            assert.deepEqual(h.reversed, []);
            assert.equal(
                res.body.tenders[0].pluginTender.providerPayment.paymentId,
                "PAY-1",
            );
        });

        it("asks again with the same key when Square times out without applying it: one payment", async () => {
            const { ref, squareId } = await seed();
            square.createModes = ["timeout-lost", "server-error"];

            const res = await h.pay(ref);

            assert.equal(res.status, 200, JSON.stringify(res.body));
            assert.equal(square.createCalls.length, 3);
            assert.equal(
                new Set(square.createCalls.map((c) => c.idempotencyKey)).size,
                1,
            );
            assert.equal(square.paymentsFor(squareId).length, 1);
            assert.deepEqual(h.reversed, []);
        });

        it("looks the payment up when every request timed out, and finds the one that was applied", async () => {
            const { ref, squareId } = await seed();
            square.createModes = ["timeout-applied", "timeout", "timeout"];

            const res = await h.pay(ref);

            assert.equal(res.status, 200, JSON.stringify(res.body));
            assert.equal(square.createCalls.length, 3);
            assert.equal(square.paymentsFor(squareId).length, 1);
            assert.deepEqual(h.reversed, []);
            assert.equal((await settlements(ref))[0].state, "completed");
        });

        it("does not reverse the plugin when Square never says whether it recorded the payment", async () => {
            const { ref, squareId } = await seed();
            square.createModes = [
                "timeout-lost",
                "timeout-lost",
                "timeout-lost",
            ];

            const res = await h.pay(ref);

            assert.equal(res.status, 502);
            assert.equal(res.body.code, "provider_unresolved");
            assert.match(res.body.message, /Try the same tender again/);
            assert.match(res.body.message, /Do not take another payment/);
            assert.deepEqual(h.reversed, [], "the tab stays charged");
            assert.equal(square.paymentsFor(squareId).length, 0);
            assert.equal((await getOrderById(ref))?.state, "OPEN");

            // The settlement says so, and the stale report lists it.
            const [row] = await settlements(ref);
            assert.equal(row.state, "paying");
            assert.equal(row.provider, "square");
            assert.equal(row.providerPaymentId, null);
            const stale = await listStaleSettlements({ olderThanMs: 0 });
            assert.ok(stale.some((s) => s.orderId === ref));
            await settle();
            assert.deepEqual(h.completedEvents, []);
        });

        it("parks the order and keeps the tab charged when the order cannot be saved after Square paid", async () => {
            const { ref } = await seed();
            // Someone cancels the order locally while Square records the payment.
            square.afterApplied = async () => {
                await drizzleDB
                    .update(ordersTable)
                    .set({ state: "CANCELED" })
                    .where(eq(ordersTable.referenceId, ref));
            };

            const res = await h.pay(ref);

            assert.equal(res.status, 500);
            assert.equal(res.body.code, "order_not_recorded");
            assert.deepEqual(h.reversed, [], "Square holds the payment");
            const [row] = await settlements(ref);
            assert.equal(row.state, "paying", "a retry finishes it");
            assert.equal(row.providerPaymentId, "PAY-1");
        });
    });

    describe("refunding", () => {
        it("reverses the plugin, then refunds the Square payment, and ends reversed", async () => {
            const { ref } = await seed();
            assert.equal((await h.pay(ref)).status, 200);

            const res = await h.cancel(ref);

            assert.equal(res.status, 200, JSON.stringify(res.body));
            assert.equal(res.body.state, "CANCELED");
            assert.deepEqual(h.reversed, ["tab-42"]);
            assert.equal(square.refundCalls.length, 1);
            const sent = square.refundCalls[0] as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
            assert.equal(sent.paymentId, "PAY-1");
            assert.deepEqual(sent.amountMoney, {
                amount: 700n,
                currency: "CAD",
            });
            assert.ok(sent.idempotencyKey.length <= 45);
            const [row] = await settlements(ref);
            assert.equal(row.state, "reversed");
            assert.ok(row.providerRefundId);
            assert.ok(res.body.tenders[0].pluginTender.reversedAt);
        });

        it("records a Square refund failure, leaves the order paid, and a retry refunds without reversing the plugin again", async () => {
            const { ref } = await seed();
            assert.equal((await h.pay(ref)).status, 200);
            square.refundModes = ["server-error"];

            const first = await h.cancel(ref);

            assert.equal(first.status, 502);
            assert.equal(first.body.code, "provider_refund_failed");
            assert.match(first.body.message, /not reversed again/);
            assert.deepEqual(h.reversed, ["tab-42"]);
            assert.equal((await getOrderById(ref))?.state, "COMPLETED");
            const [stuck] = await settlements(ref);
            assert.equal(stuck.state, "reversed");
            assert.equal(stuck.providerRefundId, null, "the refund is owed");

            const second = await h.cancel(ref);

            assert.equal(second.status, 200, JSON.stringify(second.body));
            assert.equal(second.body.state, "CANCELED");
            assert.deepEqual(h.reversed, ["tab-42"], "reverse ran once");
            assert.equal(square.refundCalls.length, 2);
            assert.equal(
                square.refundCalls[0].idempotencyKey,
                square.refundCalls[1].idempotencyKey,
            );
            assert.equal(square.refunds.size, 1);
            assert.ok((await settlements(ref))[0].providerRefundId);
        });

        it("is safe when the refund timed out having been applied: the retry gets the same refund", async () => {
            const { ref } = await seed();
            assert.equal((await h.pay(ref)).status, 200);
            square.refundModes = ["timeout-applied"];

            assert.equal((await h.cancel(ref)).status, 502);
            const again = await h.cancel(ref);

            assert.equal(again.status, 200);
            assert.equal(square.refunds.size, 1);
            assert.deepEqual(h.reversed, ["tab-42"]);
        });

        it("still refunds at Square after the store switched to the local provider", async () => {
            const { ref } = await seed();
            assert.equal((await h.pay(ref)).status, 200);
            await setActiveProvider("local");

            const res = await h.cancel(ref);

            assert.equal(res.status, 200, JSON.stringify(res.body));
            assert.equal(square.refundCalls.length, 1);
            assert.equal(square.refundCalls[0].paymentId, "PAY-1");
        });

        it("does not skip the Square refund after a switch when Square fails: the order stays paid and retryable", async () => {
            const { ref } = await seed();
            assert.equal((await h.pay(ref)).status, 200);
            await setActiveProvider("local");
            square.refundModes = ["server-error"];

            const res = await h.cancel(ref);

            assert.equal(res.status, 502);
            assert.equal((await getOrderById(ref))?.state, "COMPLETED");
            assert.equal((await settlements(ref))[0].providerRefundId, null);
        });
    });

    describe("Square's webhooks", () => {
        const attempt = async (squareId: string, ref: string) =>
            insertOnlinePayment({
                id: randomUUID(),
                order_reference: ref,
                processor_id: "square",
                kind: "checkout",
                external_id: squareId,
                status: "expired",
                amount: { amount: "700", currency: "CAD" },
            });

        const deliver = (body: string) =>
            applyProcessorEvents(
                "square",
                [mapSquareEvent(JSON.parse(body))],
                h.registry,
            );

        it("changes nothing when Square reports our payment, order and refund after the order completed", async () => {
            const { ref, squareId } = await seed();
            assert.equal((await h.pay(ref)).status, 200);
            await settle();
            const before = await getOrderById(ref);

            await deliver(
                squarePaymentUpdated({
                    eventId: `evt-${randomUUID()}`,
                    orderId: squareId,
                    status: "COMPLETED",
                    amount: 700,
                }),
            );
            await deliver(
                squareOrderUpdated({
                    eventId: `evt-${randomUUID()}`,
                    orderId: squareId,
                    state: "COMPLETED",
                }),
            );
            // A refund notification maps to nothing the host acts on.
            assert.equal(
                mapSquareEvent({
                    event_id: "evt-refund",
                    type: "refund.updated",
                    data: {
                        object: {
                            refund: { id: "REF", status: "COMPLETED" },
                        },
                    } as never,
                }).type,
                "ignored",
            );

            const after = await getOrderById(ref);
            assert.deepEqual(after?.tenders, before?.tenders);
            assert.equal(after?.version, before?.version);
            await settle();
            assert.deepEqual(h.completedEvents, ["ACCOUNT"], "emitted once");
        });

        it("does not touch the stored plugin tender when an attempt for the same Square order reports paid afterwards", async () => {
            const { ref, squareId } = await seed();
            // Contrived: a lapsed attempt that names our Square order, so a
            // paid notification for it is still acted on.
            await attempt(squareId, ref);
            assert.equal((await h.pay(ref)).status, 200);
            await settle();

            await deliver(
                squarePaymentUpdated({
                    eventId: `evt-${randomUUID()}`,
                    orderId: squareId,
                    status: "COMPLETED",
                    amount: 700,
                }),
            );

            const row = await getOrderById(ref);
            const tenders = row?.tenders as {
                type: string;
                pluginTender?: unknown;
            }[];
            assert.equal(tenders.length, 1);
            assert.equal(tenders[0].type, "ACCOUNT");
            assert.ok(tenders[0].pluginTender);
            await settle();
            assert.deepEqual(h.completedEvents, ["ACCOUNT"]);
        });

        it("when a webhook completes the order first, the tab is not reversed and the settlement says so", async () => {
            const { ref, squareId } = await seed();
            await attempt(squareId, ref);
            // Square's notification wins the race against our completion.
            square.afterApplied = async () => {
                await deliver(
                    squarePaymentUpdated({
                        eventId: `evt-${randomUUID()}`,
                        orderId: squareId,
                        status: "COMPLETED",
                        amount: 700,
                    }),
                );
            };

            const res = await h.pay(ref);

            assert.equal(res.status, 500);
            assert.equal(res.body.code, "order_not_recorded");
            assert.deepEqual(h.reversed, []);
            const [row] = await settlements(ref);
            assert.equal(row.state, "paying");
            assert.equal(row.providerPaymentId, "PAY-1");
            const order = await getOrderById(ref);
            assert.equal(order?.state, "COMPLETED");
            assert.equal((order?.tenders as unknown[]).length, 1);
            await settle();
            assert.deepEqual(h.completedEvents, ["CARD"], "emitted once");
        });

        it("keeps the plugin tender and the refund when Square's copy of the order is synced in", async () => {
            const { ref, squareId } = await seed();
            assert.equal((await h.pay(ref)).status, 200);
            const fromSquare = {
                id: squareId,
                referenceId: ref,
                locationId: LOC,
                state: "COMPLETED" as const,
                discounts: [],
                tenders: [
                    {
                        id: "PAY-1",
                        locationId: LOC,
                        transactionId: "PAY-1",
                        createdAt: new Date().toISOString(),
                        type: "OTHER" as const,
                        amountMoney: { amount: 700n, currency: "CAD" as const },
                    },
                ],
                totalMoney: { amount: 700n, currency: "CAD" as const },
            };

            await syncOrderFromSquare(fromSquare);
            const paid = await getOrderById(ref);
            const tenders = paid?.tenders as {
                type: string;
                pluginTender?: unknown;
            }[];
            assert.equal(tenders[0].type, "ACCOUNT");
            assert.ok(tenders[0].pluginTender);

            assert.equal((await h.cancel(ref)).status, 200);
            await syncOrderFromSquare(fromSquare);
            assert.equal((await getOrderById(ref))?.state, "CANCELED");
        });
    });

    describe("the local provider", () => {
        it("does not ask Square for anything", async () => {
            await setActiveProvider("local");
            const { ref } = await seed();

            const res = await h.pay(ref);

            assert.equal(res.status, 200, JSON.stringify(res.body));
            assert.equal(square.createCalls.length, 0);
            assert.equal(square.getOrderCalls, 0);
            assert.equal(
                res.body.tenders[0].pluginTender.providerPayment,
                undefined,
            );
            const [row] = await settlements(ref);
            assert.equal(row.provider, null);
        });
    });
});
