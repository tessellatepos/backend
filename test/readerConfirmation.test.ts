import "@/test/localProvider";
import {
    after,
    before,
    beforeEach,
    afterEach,
    describe,
    it,
    mock,
} from "node:test";
import assert from "node:assert/strict";
import express from "express";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { ordersv1Endpoint } from "@/endpoints/v1/orders";
import { closeTestDb, setupTestDb, truncate } from "@/test/db";
import { TessellatePluginRegistry } from "@/utils/registry/plugin/pluginRegistry";
import { getOrderById, insertOrder, updateOrder } from "@/services/db/orders";
import { appEvents } from "@/services/websocket/events";
import { setActiveProvider } from "@/services/providers";
import { squareClient } from "@/services/providers/square";
import { events, hooks } from "@tessellatepos/plugin-sdk/server";

let server: Server;
const registry = new TessellatePluginRegistry();
const status = mock.fn(),
    update = mock.fn();
before(async () => {
    await setupTestDb();
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
        req.principal = {
            kind: "user",
            id: "cashier",
            display_name: "Cashier",
            roles: ["cashier"],
            scopes: ["orders:write"],
            location_ids: "all",
        };
        next();
    });
    app.locals.pluginRegistry = registry;
    app.use("/orders", ordersv1Endpoint.router);
    server = await new Promise((resolve) => {
        const s = app.listen(0, "127.0.0.1", () => resolve(s));
    });
    appEvents.on("payment_status", status);
    appEvents.on("db_update", update);
});
after(async () => {
    appEvents.off("payment_status", status);
    appEvents.off("db_update", update);
    await setActiveProvider("local");
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await closeTestDb();
});
afterEach(() => mock.restoreAll());

for (const provider of ["local", "square"] as const)
    describe(provider + " reader confirmation", () => {
        const id = provider === "local" ? "ref" : "square-id";
        const totalMoney = { amount: 1599n, currency: "CAD" } as const;
        const order = {
            id,
            referenceId: "ref",
            locationId: "LOC",
            totalMoney,
            discounts: [],
            state: "OPEN",
        } as const;
        const card = {
            id: "card",
            transactionId: "txn",
            locationId: "LOC",
            type: "CARD",
            paymentId: "pay",
            amountMoney: totalMoney,
        } as const;
        const paid = { ...order, state: "COMPLETED", tenders: [card] } as const;
        let remote: Record<string, unknown>;
        let amountMoney: { amount: bigint; currency?: string };
        let blockNext: () => void;
        let holdHooks: (n: number) => void;
        let onHook: (run: () => Promise<unknown>) => void;
        let counts: (n: number, gates?: number, verified?: number) => void;
        beforeEach(async () => {
            await truncate("tessellate-orders");
            await setActiveProvider(provider);
            amountMoney = { ...totalMoney };
            remote = { ...paid, taxes: [{ uid: "tax" }] };
            mock.method(squareClient.orders, "get", async () => ({
                order: remote,
            }));
            const verify = mock.method(
                squareClient.payments,
                "get",
                async () => ({
                    payment: {
                        id: "pay",
                        orderId: id,
                        status: "COMPLETED",
                        amountMoney,
                    },
                }),
            );
            const hook = mock.method(registry, "runHook");
            blockNext = () =>
                hook.mock.mockImplementationOnce(async () => ({
                    ok: false,
                    reason: "blocked",
                }));
            onHook = (run) =>
                hook.mock.mockImplementation(async (_hook, data) => {
                    await run();
                    return { ok: true, data };
                });
            // Nobody gets past the gate until n requests are waiting at it.
            holdHooks = (n) => {
                let open!: () => void;
                const all = new Promise<void>((resolve) => (open = resolve));
                onHook(() => (--n === 0 && open(), all));
            };
            const emit = mock.method(registry, "emit");
            status.mock.resetCalls();
            update.mock.resetCalls();
            counts = (n, gates = n, verified = gates) => {
                assert.equal(
                    hook.mock.calls.filter(
                        (c) => c.arguments[0] === hooks.beforePayment,
                    ).length,
                    gates,
                    "beforePayment",
                );
                assert.equal(
                    emit.mock.calls.filter(
                        (c) => c.arguments[0] === events.paymentCompleted,
                    ).length,
                    n,
                    "paymentCompleted",
                );
                assert.equal(status.mock.callCount(), n, "payment_status");
                assert.equal(update.mock.callCount(), n, "order_updated");
                assert.equal(
                    verify.mock.callCount(),
                    provider === "square" ? verified : 0,
                    "Square verification",
                );
            };
        });
        async function post(paymentId: unknown = "pay") {
            const port = (server.address() as AddressInfo).port;
            const response = await fetch(
                `http://127.0.0.1:${port}/orders/${id}/pay-mobile-reader`,
                {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({ paymentId }),
                },
            );
            return { status: response.status, body: await response.json() };
        }
        for (const concurrent of [false, true])
            it(
                concurrent
                    ? "serializes simultaneous confirmations"
                    : "replays without side effects",
                async () => {
                    await insertOrder(order);
                    if (concurrent) holdHooks(2);
                    const [a, b] = concurrent
                        ? await Promise.all([post(), post()])
                        : [await post(), await post()];
                    assert.equal(a.status, 200);
                    assert.equal(b.status, 200);
                    assert.deepEqual(b.body, a.body);
                    assert.equal(a.body.state, "COMPLETED");
                    assert.equal(a.body.tenders.length, 1);
                    assert.equal(a.body.tenders[0].paymentId, "pay");
                    assert.deepEqual(a.body.tenders[0].amountMoney, {
                        amount: "1599",
                        currency: "CAD",
                    });
                    if (provider === "square")
                        assert.deepEqual(a.body.taxes, [{ uid: "tax" }]);
                    counts(1, concurrent ? 2 : 1);
                },
            );
        it("lets the payment hook write to the order", async () => {
            await insertOrder(order);
            onHook(() => updateOrder("ref", { deviceId: "from-hook" }));
            const res = await post();
            assert.equal(res.status, 200);
            assert.equal(res.body.deviceId, "from-hook");
            counts(1);
        });
        it("refuses an order canceled while the hook ran", async () => {
            await insertOrder(order);
            onHook(() => updateOrder("ref", { state: "CANCELED" }));
            assert.equal((await post()).status, 409);
            assert.equal((await getOrderById("ref"))?.state, "CANCELED");
            counts(0, 1);
        });
        it("ignores spaces around the payment id", async () => {
            await insertOrder(order);
            assert.equal((await post(" pay ")).status, 200);
            const again = await post();
            assert.equal(again.status, 200);
            assert.equal(again.body.tenders[0].paymentId, "pay");
            counts(1);
        });
        it("recognizes a persisted confirmation without process state", async () => {
            await insertOrder(paid);
            const res = await post();
            assert.equal(res.status, 200);
            assert.equal(res.body.tenders[0].paymentId, "pay");
            counts(0);
        });
        it("rejects another payment on a paid order", async () => {
            await insertOrder(paid);
            const res = await post("other");
            assert.equal(res.status, 409);
            assert.match(res.body.message, /paid/i);
            counts(0);
        });
        it("rejects a canceled order", async () => {
            await insertOrder({ ...order, state: "CANCELED" });
            const res = await post();
            assert.equal(res.status, 409);
            assert.match(res.body.message, /cancel/i);
            counts(0);
        });
        it("rejects non-string payment ids", async () => {
            await insertOrder(order);
            assert.equal((await post({ id: "pay" })).status, 400);
            counts(0);
        });
        it("rejects a blank payment id", async () => {
            await insertOrder(order);
            assert.equal((await post("   ")).status, 400);
            counts(0);
        });
        it("does not treat a non-card tender as a reader payment", async () => {
            await insertOrder({
                ...paid,
                tenders: [{ ...card, type: "CASH" }],
            });
            assert.equal((await post()).status, 409);
            counts(0);
        });
        it("keeps a blocked order open", async () => {
            await insertOrder(order);
            blockNext();
            assert.equal((await post()).status, 400);
            counts(0, 1, 0);
            assert.equal((await post()).status, 200);
            counts(1, 2, 1);
        });
        if (provider === "local")
            it("rejects a missing order", async () => {
                assert.equal((await post()).status, 404);
                counts(0);
            });
        if (provider === "square") {
            it("replays from storage when Square still shows the order open", async () => {
                await insertOrder(paid);
                remote = order;
                const result = await post();
                assert.equal(result.status, 200);
                assert.equal(result.body.state, "COMPLETED");
                counts(0);
            });
            it("rejects a different charge already on Square", async () => {
                await insertOrder(order);
                assert.equal((await post("other")).status, 409);
                counts(0);
            });
            it("rejects a cancellation already on Square", async () => {
                await insertOrder(order);
                remote = { ...order, state: "CANCELED" };
                assert.equal((await post()).status, 409);
                counts(0);
            });
            it("does not complete an open Square order", async () => {
                await insertOrder(order);
                remote = order;
                assert.equal((await post()).status, 400);
                counts(0);
            });
            it("requires a currency even when both codes are absent", async () => {
                await insertOrder(order);
                amountMoney = { amount: 1599n };
                remote = { ...paid, totalMoney: amountMoney };
                assert.equal((await post()).status, 400);
                counts(0, 1);
            });
            it("rejects a missing reference", async () => {
                await insertOrder(order);
                remote = { ...paid, referenceId: undefined };
                assert.equal((await post()).status, 400);
                counts(0);
            });
            it("refuses an untracked Square order", async () => {
                assert.equal((await post()).status, 404);
                counts(0);
            });
            it("refuses a reference belonging to another order", async () => {
                await insertOrder({ ...order, id: "different" });
                assert.equal((await post()).status, 404);
                counts(0);
            });

            for (const [name, money] of [
                ["wrong amount", { amount: 1600n, currency: "CAD" }],
                ["wrong currency", { amount: 1599n, currency: "USD" }],
                ["missing currency", { amount: 1599n }],
            ] as const)
                it("rejects " + name, async () => {
                    await insertOrder(order);
                    amountMoney = money;
                    assert.equal((await post()).status, 400);
                    counts(0, 1);
                });
        }
    });
