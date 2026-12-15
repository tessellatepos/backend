import "@/test/localProvider";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { eq } from "drizzle-orm";
import type { TenderAuthorizeResult } from "@tessellatepos/plugin-sdk/server";
import { drizzleDB } from "@/services/db/postgres";
import { ordersTable, tenderSettlementsTable } from "@/services/db/schema";
import { getOrderById } from "@/services/db/orders";
import { payWithPluginTender } from "@/services/tenders/pay";
import { referenceHash } from "@/services/tenders/settlement";
import { useTenderHarness } from "@/test/tenderHarness";

const settle = () => new Promise((resolve) => setTimeout(resolve, 60));

describe("plugin tenders (POST /orders/:id/pay-plugin/:tenderId)", () => {
    const h = useTenderHarness();

    it("lists the registered tenders for the till", async () => {
        const res = await h.call("GET", "/orders/tenders");
        assert.equal(res.status, 200);
        assert.deepEqual(res.body.tenders, [
            {
                id: "acme-tab",
                label: "House tab",
                type: "ACCOUNT",
                plugin: "acme",
            },
        ]);
    });

    it("authorizes, completes the order as ACCOUNT, stores the tender and fires paymentCompleted", async () => {
        const id = await h.createOrder();

        const res = await h.pay(id);

        assert.equal(res.status, 200, JSON.stringify(res.body));
        assert.equal(res.body.state, "COMPLETED");
        assert.equal(res.body.tenders.length, 1);
        const tender = res.body.tenders[0];
        assert.equal(tender.type, "ACCOUNT");
        assert.equal(tender.amountMoney.amount, "700");
        assert.equal(tender.transactionId, "tab-42");
        assert.deepEqual(tender.pluginTender, {
            tenderId: "acme-tab",
            pluginName: "acme",
            label: "House tab",
            reference: "tab-42",
        });
        assert.equal(tender.cashDetails, undefined);

        assert.equal((await getOrderById(id))?.version, 1);

        assert.equal(h.authorizeCalls.length, 1);
        assert.equal(h.authorizeCalls[0].customerId, "cust-1");
        assert.deepEqual(h.authorizeCalls[0].input, { pin: "1234" });
        assert.equal(h.authorizeCalls[0].principal.id, "test-cashier");
        assert.equal(h.authorizeCalls[0].order.referenceId, id);
        assert.deepEqual(h.gateMethods, ["ACCOUNT"]);
        await new Promise((resolve) => setTimeout(resolve, 20));
        assert.deepEqual(h.completedEvents, ["ACCOUNT"]);
    });

    it("gives the plugin the till's device id from the request as its session", async () => {
        const id = await h.createOrder();

        const res = await h.pay(id, {
            input: { pin: "1234" },
            deviceId: "till-7",
        });

        assert.equal(res.status, 200, JSON.stringify(res.body));
        assert.equal(h.authorizeCalls.length, 1);
        assert.equal(h.authorizeCalls[0].ctx.session.deviceId, "till-7");
    });

    it("gives authorize the plugin's context: its own database, the paying principal and a defined session", async () => {
        const id = await h.createOrder();
        h.behaviour.authorize = async (req) => {
            await req.ctx.db
                .table("ledger")
                .insert({ memo: req.order.referenceId });
            const rows = await req.ctx.db.table("ledger").find();
            return { ok: true, reference: `rows-${rows.length}` };
        };

        const res = await h.pay(id);

        assert.equal(res.status, 200);
        const [call] = h.authorizeCalls;
        assert.equal(call.ctx.principal?.id, "test-cashier");
        assert.equal(call.ctx.principal, call.principal);
        assert.equal(call.ctx.session.deviceId, "host");
        assert.equal(call.ctx.session.locationId, call.order.locationId ?? "");
        const rows = await call.ctx.db.table("ledger").find();
        assert.ok(rows.some((r) => r.memo === id));
        assert.equal((await getOrderById(id))?.state, "COMPLETED");
    });

    it("leaves the order open and returns the plugin's reason on a decline", async () => {
        h.behaviour.authorize = async () => ({
            ok: false,
            reason: "Tab limit reached",
        });
        const id = await h.createOrder();

        const res = await h.pay(id);

        assert.equal(res.status, 402);
        assert.equal(res.body.code, "declined");
        assert.equal(res.body.message, "Tab limit reached");
        const row = await getOrderById(id);
        assert.equal(row?.state, "OPEN");
        assert.equal((row?.tenders as unknown[] | null)?.length ?? 0, 0);
        assert.deepEqual(h.completedEvents, []);
    });

    it("treats a throwing authorize as a decline without leaking its error", async () => {
        h.behaviour.authorize = async () => {
            throw new Error("db password is hunter2");
        };
        const id = await h.createOrder();
        const res = await h.pay(id);
        assert.equal(res.status, 402);
        assert.equal(res.body.code, "declined");
        assert.doesNotMatch(res.body.message, /hunter2/);
        assert.equal((await getOrderById(id))?.state, "OPEN");
    });

    it("blocks payment when beforePayment refuses, without calling authorize", async () => {
        h.block = "Till is closed";
        const id = await h.createOrder();
        const res = await h.pay(id);
        assert.equal(res.status, 400);
        assert.equal(res.body.message, "Till is closed");
        assert.equal(h.authorizeCalls.length, 0);
        assert.equal((await getOrderById(id))?.state, "OPEN");
    });

    it("answers 404 for an unknown tender and 409 for an order that is already paid", async () => {
        const id = await h.createOrder();
        const unknown = await h.call(
            "POST",
            `/orders/${id}/pay-plugin/nope`,
            {},
        );
        assert.equal(unknown.status, 404);
        assert.equal(unknown.body.code, "tender_not_found");

        assert.equal((await h.pay(id)).status, 200);
        const again = await h.pay(id);
        assert.equal(again.status, 409);
        assert.equal(again.body.code, "order_not_payable");
        assert.equal(h.authorizeCalls.length, 1);
    });

    it("authorizes once when two payments race", async () => {
        h.behaviour.authorize = async () => {
            await new Promise((resolve) => setTimeout(resolve, 100));
            return { ok: true, reference: "once" };
        };
        const id = await h.createOrder();
        const results = await Promise.all([h.pay(id), h.pay(id)]);
        assert.deepEqual(results.map((r) => r.status).sort(), [200, 409]);
        assert.equal(h.authorizeCalls.length, 1);
        assert.equal(
            ((await getOrderById(id))?.tenders as unknown[]).length,
            1,
        );
    });

    describe("completion fails after authorize", () => {
        /** Changes the order row while the tender is authorizing. */
        const during =
            (
                id: string,
                reference: string,
                set: Partial<typeof ordersTable.$inferInsert>,
            ) =>
            async () => {
                await drizzleDB
                    .update(ordersTable)
                    .set(set)
                    .where(eq(ordersTable.referenceId, id));
                return { ok: true, reference } as const;
            };
        const cancelDuring = (id: string, reference: string) =>
            during(id, reference, { state: "CANCELED" });

        it("reverses the tender", async () => {
            const id = await h.createOrder();
            h.behaviour.authorize = cancelDuring(id, "orphan-1");

            const res = await h.pay(id);

            assert.equal(res.status, 409);
            assert.equal(res.body.code, "payment_not_completed");
            assert.deepEqual(h.reversed, ["orphan-1"]);
            assert.equal((await getOrderById(id))?.state, "CANCELED");
            assert.deepEqual(h.completedEvents, []);
        });

        it("reverses with a null principal and the host session, since no caller is behind it", async () => {
            const id = await h.createOrder();
            h.behaviour.authorize = cancelDuring(id, "orphan-2");

            await h.pay(id);

            const [call] = h.reverseCalls;
            assert.equal(call.ctx.principal, null);
            assert.equal(call.ctx.session.deviceId, "host");
            assert.equal(
                call.ctx.session.locationId,
                call.order.locationId ?? "",
            );
            // It is still the plugin's own repository.
            assert.ok(Array.isArray(await call.ctx.db.table("ledger").find()));
        });

        it("says so when that reversal fails too, naming the reference", async () => {
            const id = await h.createOrder();
            h.behaviour.authorize = cancelDuring(id, "orphan-2");
            h.behaviour.reverse = async () => {
                throw new Error("ledger down");
            };
            const res = await h.pay(id);
            assert.equal(res.status, 500);
            assert.equal(res.body.code, "reversal_failed");
            assert.match(res.body.message, /orphan-2/);
        });

        it("names only the start of a very long reference when the reversal fails", async () => {
            const id = await h.createOrder();
            const long = "x".repeat(10_000);
            h.behaviour.authorize = cancelDuring(id, long);
            h.behaviour.reverse = async () => {
                throw new Error("ledger down");
            };
            const res = await h.pay(id);
            assert.equal(res.status, 500);
            assert.equal(res.body.code, "reversal_failed");
            assert.ok(!res.body.message.includes(long));
            assert.ok(res.body.message.length < 1000);
            assert.match(res.body.message, /10000 characters/);
        });

        it("does not reverse a reference that the order already records", async () => {
            // A retry already paid the order with this reference.
            const id = await h.createOrder();
            const pluginTender = {
                tenderId: "acme-tab",
                pluginName: "acme",
                label: "House tab",
                reference: "same-1",
            };
            const completeBehindUs = during(id, "same-1", {
                state: "COMPLETED",
                tenders: [{ type: "ACCOUNT", pluginTender }],
            });
            h.behaviour.authorize = async () => {
                // What the retry's completion writes alongside the order.
                await drizzleDB.insert(tenderSettlementsTable).values({
                    orderId: id,
                    tenderId: "acme-tab",
                    reference: "same-1",
                    referenceHash: referenceHash("same-1"),
                    state: "completed",
                });
                return completeBehindUs();
            };

            assert.equal((await h.pay(id)).status, 409);
            assert.deepEqual(h.reversed, []);
        });
    });

    describe("timeout", () => {
        /** A controllable authorize: resolve it by hand. */
        function held() {
            let finish!: (result: TenderAuthorizeResult) => void;
            const pending = new Promise<TenderAuthorizeResult>((resolve) => {
                finish = resolve;
            });
            return { pending, finish };
        }

        const attempt = (id: string, timeoutMs = 40) =>
            payWithPluginTender({
                orderId: id,
                tender: h.tenders.get("acme-tab")!,
                principal: {
                    kind: "user",
                    id: "u",
                    display_name: "U",
                    roles: [],
                    scopes: [],
                    location_ids: "all",
                } as never,
                input: undefined,
                registry: h.registry,
                caller: { principal: null },
                timeoutMs,
            });

        it("counts a timeout as a decline, and reverses a charge that lands late", async () => {
            const first = held();
            h.behaviour.authorize = () => first.pending;
            const id = await h.createOrder();

            const result = await attempt(id);

            assert.equal(result.ok, false);
            assert.equal(!result.ok && result.code, "declined");
            assert.equal((await getOrderById(id))?.state, "OPEN");
            assert.deepEqual(h.reversed, []);
            first.finish({ ok: true, reference: "late-1" });
            await settle();
            assert.deepEqual(h.reversed, ["late-1"]);
        });

        it("keeps the settlement when the late approval repeats the reference a retry completed with", async () => {
            const first = held();
            h.behaviour.authorize = () => first.pending;
            const id = await h.createOrder();
            await attempt(id);
            h.behaviour.authorize = async () => ({
                ok: true,
                reference: "late-1",
            });
            const retry = await attempt(id);
            assert.equal(retry.ok, true);

            first.finish({ ok: true, reference: "late-1" });
            await settle();

            assert.deepEqual(h.reversed, []);
            const row = await getOrderById(id);
            assert.equal(row?.state, "COMPLETED");
        });

        it("reverses a late approval exactly once when the retry settled with a different reference", async () => {
            const first = held();
            h.behaviour.authorize = () => first.pending;
            const id = await h.createOrder();
            await attempt(id);
            h.behaviour.authorize = async () => ({
                ok: true,
                reference: "retry-1",
            });
            assert.equal((await attempt(id)).ok, true);

            first.finish({ ok: true, reference: "late-2" });
            await settle();

            assert.deepEqual(h.reversed, ["late-2"]);
            const tenders = (await getOrderById(id))?.tenders as {
                pluginTender: { reference: string };
            }[];
            assert.deepEqual(
                tenders.map((t) => t.pluginTender.reference),
                ["retry-1"],
            );
        });

        it("blocks reuse while reverse is unresolved", async () => {
            const id = await h.createOrder();
            const first = held();
            const started = Promise.withResolvers<void>();
            const finish = Promise.withResolvers<void>();
            const ended = Promise.withResolvers<void>();
            h.behaviour.authorize = () => first.pending;
            h.behaviour.reverse = async (ref) => {
                started.resolve();
                await finish.promise;
                h.reversed.push(ref);
                ended.resolve();
            };
            assert.equal((await attempt(id)).ok, false);
            first.finish({ ok: true, reference: "shared" });
            await started.promise;
            h.behaviour.authorize = async () => ({
                ok: true,
                reference: "shared",
            });
            const retry = await attempt(id, 2000);
            finish.resolve();
            await ended.promise;
            assert.equal(retry.ok, false);
            assert.equal((await getOrderById(id))?.state, "OPEN");
        });

        it("waits for the order lock before deciding, so a payment in flight is not misjudged", async () => {
            const first = held();
            const second = held();
            h.behaviour.authorize = () => first.pending;
            const id = await h.createOrder();
            await attempt(id);

            // The retry is still authorizing (holds the lock) when the late
            // answer arrives; it then completes with the same reference.
            h.behaviour.authorize = () => second.pending;
            const retry = attempt(id, 2000);
            await settle();
            first.finish({ ok: true, reference: "late-3" });
            await settle();
            assert.deepEqual(h.reversed, []);
            second.finish({ ok: true, reference: "late-3" });
            assert.equal((await retry).ok, true);
            await settle();

            assert.deepEqual(h.reversed, []);
            assert.equal((await getOrderById(id))?.state, "COMPLETED");
        });
    });
});
