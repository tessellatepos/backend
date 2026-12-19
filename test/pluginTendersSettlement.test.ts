import "@/test/localProvider";
import { after, afterEach, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { and, eq, sql } from "drizzle-orm";
import type { TenderAuthorizeResult } from "@tessellatepos/plugin-sdk/server";
import { drizzleDB } from "@/services/db/postgres";
import { ordersTable, tenderSettlementsTable } from "@/services/db/schema";
import { getOrderById } from "@/services/db/orders";
import { getRedisClient } from "@/services/redis";
import { appEvents } from "@/services/websocket/events";
import { completeOrderFromPayment } from "@/services/processors/completeOrder";
import { lateSettlement, payWithPluginTender } from "@/services/tenders/pay";
import {
    claimCompensation,
    referenceHash,
} from "@/services/tenders/settlement";

import { useTenderHarness } from "@/test/tenderHarness";

const wait = (ms = 80) => new Promise((resolve) => setTimeout(resolve, ms));

const held = () => {
    let finish!: (result: TenderAuthorizeResult) => void;
    const pending = new Promise<TenderAuthorizeResult>((resolve) => {
        finish = resolve;
    });
    return { pending, finish };
};

const stateOf = async (orderId: string, reference: string) =>
    (
        await drizzleDB
            .select({ state: tenderSettlementsTable.state })
            .from(tenderSettlementsTable)
            .where(
                and(
                    eq(tenderSettlementsTable.orderId, orderId),
                    eq(tenderSettlementsTable.reference, reference),
                ),
            )
    )[0]?.state;

describe("plugin tender settlement state", () => {
    const h = useTenderHarness();
    const saved = { ...lateSettlement };
    before(() => {
        Object.assign(lateSettlement, {
            lockWaitMs: 40,
            attempts: 8,
            backoffMs: 40,
        });
    });
    after(() => Object.assign(lateSettlement, saved));

    const attempt = (
        id: string,
        timeoutMs = 40,
        caller: { principal: unknown } = { principal: null },
    ) =>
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
            caller: caller as never,
            timeoutMs,
        });

    it("does not let a worker whose lock lease expired complete a reference that was reversed", async () => {
        const id = await h.createOrder();
        const first = held();
        h.behaviour.authorize = () => first.pending;
        assert.equal((await attempt(id)).ok, false);

        const second = held();
        h.behaviour.authorize = () => second.pending;
        const retry = attempt(id, 2000);
        await wait();
        // The lease on the order lock lapses while the retry is waiting.
        await (await getRedisClient())!.del(`tender-lock:${id}`);
        first.finish({ ok: true, reference: "expired" });
        await wait();
        assert.deepEqual(h.reversed, ["expired"]);
        second.finish({ ok: true, reference: "expired" });

        const result = await retry;
        assert.equal(result.ok, false);
        assert.equal((await getOrderById(id))?.state, "OPEN");
        assert.deepEqual(h.reversed, ["expired"]);
        assert.equal(await stateOf(id, "expired"), "reversed");
    });

    it("refuses to complete an order for a settlement that is no longer authorized", async () => {
        const id = await h.createOrder();
        const key = { orderId: id, tenderId: "acme-tab", reference: "gone" };
        assert.equal(await claimCompensation(key), true);
        assert.equal(await claimCompensation(key), false);
        const result = await completeOrderFromPayment(
            id,
            { paymentId: "gone", settlement: key },
            h.registry,
        );
        assert.equal(result.outcome, "settlement_lost");
        assert.equal((await getOrderById(id))?.state, "OPEN");
    });

    it("reverses one distinct reference once when two late approvals repeat it", async () => {
        const id = await h.createOrder();
        const a = held();
        const b = held();
        h.behaviour.authorize = () => a.pending;
        await attempt(id);
        h.behaviour.authorize = () => b.pending;
        await attempt(id);
        h.behaviour.authorize = async () => ({ ok: true, reference: "winner" });
        assert.equal((await attempt(id)).ok, true);

        a.finish({ ok: true, reference: "orphan" });
        b.finish({ ok: true, reference: "orphan" });
        await wait(250);

        assert.deepEqual(h.reversed, ["orphan"]);
    });

    it("retries a busy lock and reverses the distinct late reference once the retry completes", async () => {
        const id = await h.createOrder();
        const a = held();
        h.behaviour.authorize = () => a.pending;
        await attempt(id);
        const b = held();
        h.behaviour.authorize = () => b.pending;
        const retry = attempt(id, 2000);
        await wait();
        a.finish({ ok: true, reference: "orphan" });
        await wait(250); // longer than the late handler's lock wait
        assert.deepEqual(h.reversed, []);
        b.finish({ ok: true, reference: "winner" });
        assert.equal((await retry).ok, true);
        await wait(400);

        assert.deepEqual(h.reversed, ["orphan"]);
        assert.equal((await getOrderById(id))?.state, "COMPLETED");
    });

    it("compensates when the order total changed during authorize", async () => {
        const id = await h.createOrder();
        h.behaviour.authorize = async () => {
            await drizzleDB
                .update(ordersTable)
                .set({ totalMoney: { amount: "800", currency: "CAD" } })
                .where(eq(ordersTable.referenceId, id));
            return { ok: true, reference: "seven-hundred" };
        };
        const result = await attempt(id, 2000);
        assert.equal(result.ok, false);
        assert.equal((await getOrderById(id))?.state, "OPEN");
        assert.deepEqual(h.reversed, ["seven-hundred"]);
        assert.equal(await stateOf(id, "seven-hundred"), "reversed");
    });

    it("leaves a reverse that fails ambiguous, blocks the reference and survives the rejection", async () => {
        h.behaviour.reverse = async () => {
            throw new Error("ledger down");
        };
        const rejections: unknown[] = [];
        const onRejection = (e: unknown) => rejections.push(e);
        process.on("unhandledRejection", onRejection);
        const open = await h.createOrder();
        h.behaviour.authorize = async () => {
            await drizzleDB
                .update(ordersTable)
                .set({ state: "CANCELED" })
                .where(eq(ordersTable.referenceId, open));
            return { ok: true, reference: "stuck" };
        };
        const failed = await attempt(open, 2000);
        assert.equal(!failed.ok && failed.code, "reversal_failed");
        assert.equal(await stateOf(open, "stuck"), "ambiguous");

        // A reopened order cannot reuse the reference.
        await drizzleDB
            .update(ordersTable)
            .set({ state: "OPEN" })
            .where(eq(ordersTable.referenceId, open));
        h.behaviour.authorize = async () => ({ ok: true, reference: "stuck" });
        const retry = await attempt(open, 2000);
        assert.equal(!retry.ok && retry.code, "settlement_unresolved");
        await wait();
        process.off("unhandledRejection", onRejection);
        assert.deepEqual(rejections, []);
    });

    it("emits one order_updated and reports the till caller to paymentCompleted", async () => {
        const id = await h.createOrder();
        const updates: unknown[] = [];
        const count = (e: { type: string }) => {
            if (e.type === "order_updated") updates.push(e);
        };
        appEvents.on("db_update", count);
        const res = await h.pay(id);
        appEvents.off("db_update", count);
        assert.equal(res.status, 200);
        assert.equal(updates.length, 1);
        assert.equal(h.completedContexts.length, 1);
        assert.equal(h.completedContexts[0]?.principal?.id, "test-cashier");
    });

    describe("references of any length", () => {
        for (const length of [256, 10_000]) {
            it(`settles an approval whose reference is ${length} characters, kept in full`, async () => {
                const id = await h.createOrder();
                const reference = "r".repeat(length);
                h.behaviour.authorize = async () => ({ ok: true, reference });
                const res = await attempt(id, 2000);
                assert.equal(res.ok, true);
                assert.equal((await getOrderById(id))?.state, "COMPLETED");
                const [row] = await drizzleDB
                    .select()
                    .from(tenderSettlementsTable)
                    .where(eq(tenderSettlementsTable.orderId, id));
                assert.equal(row?.reference, reference);
                assert.equal(row?.referenceHash, referenceHash(reference));
                assert.equal(row?.state, "completed");
                assert.deepEqual(h.reversed, []);
            });
        }

        it("tells two long references apart that share their first 255 characters", async () => {
            const id = await h.createOrder();
            const prefix = "p".repeat(300);
            const a = {
                orderId: id,
                tenderId: "acme-tab",
                reference: `${prefix}a`,
            };
            const b = { ...a, reference: `${prefix}b` };
            assert.equal(await claimCompensation(a), true);
            assert.equal(await claimCompensation(b), true);
            assert.equal(await claimCompensation(a), false);
        });
    });

    describe("a settlement write that fails after the plugin approved", () => {
        const trigger = async (on: boolean) => {
            if (on) {
                await drizzleDB.execute(sql`
                    CREATE OR REPLACE FUNCTION fail_authorized() RETURNS trigger AS $$
                    BEGIN
                        IF NEW.state = 'authorized' THEN
                            RAISE EXCEPTION 'simulated settlement write failure';
                        END IF;
                        RETURN NEW;
                    END $$ LANGUAGE plpgsql`);
                await drizzleDB.execute(sql`
                    CREATE TRIGGER fail_authorized BEFORE INSERT
                    ON "tessellate-tender-settlements"
                    FOR EACH ROW EXECUTE FUNCTION fail_authorized()`);
            } else {
                await drizzleDB.execute(
                    sql`DROP TRIGGER IF EXISTS fail_authorized ON "tessellate-tender-settlements"`,
                );
            }
        };
        afterEach(() => trigger(false));

        it("records an ambiguous row, leaves the order open, blocks the reference and does not reverse", async () => {
            const id = await h.createOrder();
            await trigger(true);
            const res = await attempt(id, 2000);
            await trigger(false);

            assert.equal(res.ok, false);
            assert.equal(!res.ok && res.code, "settlement_unrecorded");
            assert.equal((await getOrderById(id))?.state, "OPEN");
            assert.deepEqual(h.reversed, []);
            assert.equal(await stateOf(id, "tab-42"), "ambiguous");

            // The reference stays blocked until an operator settles it.
            const retry = await attempt(id, 2000);
            assert.equal(!retry.ok && retry.code, "settlement_unresolved");
            assert.equal((await getOrderById(id))?.state, "OPEN");
        });
    });
});
