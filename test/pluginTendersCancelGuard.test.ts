import "@/test/squareProvider";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { events } from "@tessellatepos/plugin-sdk/server";
import { drizzleDB } from "@/services/db/postgres";
import { ordersTable, tenderSettlementsTable } from "@/services/db/schema";
import { getOrderByAnyId } from "@/services/db/orders";
import { cancelUnpaidOrder } from "@/services/onlineOrders";
import { expireStaleOrders } from "@/gateway/orderExpiry";
import { setActiveProvider } from "@/services/providers";
import { squareClient } from "@/services/providers/square";
import { externalTenderRetry } from "@/services/providers/square/externalTender";
import {
    claimToPay,
    recordAuthorized,
    type SettlementKey,
} from "@/services/tenders/settlement";
import { FakeSquare } from "@/test/fakeSquare";
import { LOC, useTenderHarness } from "@/test/tenderHarness";

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** A promise whose resolution the test controls. */
function gate() {
    let release!: () => void;
    const promise = new Promise<void>((r) => {
        release = r;
    });
    return { promise, release };
}

const charge = {
    provider: "square",
    amount: { amount: 700n, currency: "CAD" },
};

describe("cancel and expiry respect an unsettled plugin tender", () => {
    const h = useTenderHarness();
    const square = new FakeSquare();
    let seq = 0;
    const refs = new Map<string, string>();
    let cancelled: string[];
    let updateCalls: { orderId: string }[];
    let updateGate: Promise<void> | null;
    externalTenderRetry.backoffMs = 1;

    beforeEach(async () => {
        square.reset();
        square.install();
        await setActiveProvider("square");
        cancelled = [];
        updateCalls = [];
        updateGate = null;
        const emit = h.registry.emit.bind(h.registry) as (
            ...a: unknown[]
        ) => unknown;
        mock.method(
            h.registry,
            "emit",
            (event: { name: string }, ...a: unknown[]) => {
                if (event.name === events.orderCancelled.name) {
                    cancelled.push(event.name);
                }
                return emit(event, ...a);
            },
        );
        // What Square does when asked to cancel an order.
        mock.method(
            squareClient.orders,
            "update",
            async (req: { orderId: string }) => {
                updateCalls.push({ orderId: req.orderId });
                await updateGate;
                const o = square.orders.get(req.orderId)!;
                o.state = "CANCELED";
                return {
                    order: {
                        ...o,
                        referenceId: refs.get(o.id),
                        tenders: [...o.tenders],
                    },
                };
            },
        );
    });

    afterEach(async () => {
        square.restore();
        await setActiveProvider("square");
    });

    async function seed(old = false) {
        const ref = randomUUID();
        const squareId = `SQ-CG-${++seq}`;
        await drizzleDB.insert(ordersTable).values({
            id: squareId,
            referenceId: ref,
            locationId: LOC,
            state: "OPEN",
            version: 0,
            discounts: [],
            tenders: [],
            customerId: "cust-1",
            totalMoney: { amount: "700", currency: "CAD" },
            ...(old
                ? {
                      createdByCredential: "gw-test",
                      createdAt: new Date(Date.now() - 24 * 60 * 60 * 1000),
                  }
                : {}),
        });
        square.addOrder(squareId, 700n);
        refs.set(squareId, ref);
        return { ref, squareId };
    }

    const keyOf = (ref: string, reference = "tab-42"): SettlementKey => ({
        orderId: ref,
        tenderId: "acme-tab",
        reference,
    });

    const rows = (ref: string) =>
        drizzleDB
            .select()
            .from(tenderSettlementsTable)
            .where(eq(tenderSettlementsTable.orderId, ref));

    /** An order whose plugin payment was handed to Square and not confirmed. */
    async function seedPaying(old = false) {
        const o = await seed(old);
        await recordAuthorized(keyOf(o.ref), charge);
        await claimToPay(keyOf(o.ref), "tok-a");
        return o;
    }

    const expire = () =>
        expireStaleOrders({ registry: h.registry, windowMs: 60_000 });

    describe("a manual cancel", () => {
        it("is refused while a settlement is unresolved: nothing canceled, no event, Square not called", async () => {
            const { ref, squareId } = await seedPaying();

            const res = await cancelUnpaidOrder(
                (await getOrderByAnyId(ref))!,
                h.registry,
            );

            assert.equal(res.ok, false);
            assert.equal(!res.ok && res.status, 409);
            assert.equal(!res.ok && res.code, "settlement_unresolved");
            assert.equal(square.orders.get(squareId)?.state, "OPEN");
            assert.equal((await getOrderByAnyId(ref))?.state, "OPEN");
            assert.deepEqual(cancelled, []);
            assert.equal(updateCalls.length, 0);
        });

        it("is refused for an authorized or ambiguous row too", async () => {
            for (const state of ["authorized", "ambiguous"]) {
                const { ref, squareId } = await seed();
                await recordAuthorized(keyOf(ref), charge);
                if (state === "ambiguous") {
                    await drizzleDB.execute(
                        sql`update "tessellate-tender-settlements" set state = 'ambiguous' where order_id = ${ref}`,
                    );
                }
                const res = await cancelUnpaidOrder(
                    (await getOrderByAnyId(ref))!,
                    h.registry,
                );
                assert.equal(
                    !res.ok && res.code,
                    "settlement_unresolved",
                    state,
                );
                assert.equal(square.orders.get(squareId)?.state, "OPEN");
            }
            assert.equal(updateCalls.length, 0);
            assert.deepEqual(cancelled, []);
        });

        it("answers 409 payment_in_progress while a payment holds the tender lock", async () => {
            const { ref, squareId } = await seed();
            const release = gate();
            h.behaviour.authorize = async () => {
                await release.promise;
                return { ok: true, reference: "tab-42" };
            };
            const paying = h.pay(ref);
            for (let i = 0; i < 200 && h.authorizeCalls.length === 0; i++) {
                await pause(10);
            }
            assert.equal(h.authorizeCalls.length, 1);

            const res = await h.cancel(ref);
            assert.equal(square.orders.get(squareId)?.state, "OPEN");
            release.release();
            await paying;

            assert.equal(res.status, 409);
            assert.equal(res.body.code, "payment_in_progress");
            assert.equal(updateCalls.length, 0);
            assert.deepEqual(cancelled, []);
        });

        it("holds the lock while canceling: a pay that starts meanwhile does not charge the plugin", async () => {
            const { ref, squareId } = await seed();
            const release = gate();
            updateGate = release.promise;
            const canceling = cancelUnpaidOrder(
                (await getOrderByAnyId(ref))!,
                h.registry,
            );
            for (let i = 0; i < 200 && updateCalls.length === 0; i++) {
                await pause(10);
            }
            assert.equal(updateCalls.length, 1, "cancel reached Square");

            const paying = h.pay(ref);
            await pause(150);
            assert.equal(h.authorizeCalls.length, 0, "pay waits for the lock");
            release.release();
            const [cancel, pay] = await Promise.all([canceling, paying]);

            assert.equal(cancel.ok, true);
            assert.equal(pay.status, 409, JSON.stringify(pay.body));
            assert.equal(h.authorizeCalls.length, 0);
            assert.equal(square.createCalls.length, 0);
            assert.equal(square.orders.get(squareId)?.state, "CANCELED");
            assert.equal((await getOrderByAnyId(ref))?.state, "CANCELED");
        });

        it("still cancels an ordinary unpaid order", async () => {
            const { ref, squareId } = await seed();

            const res = await cancelUnpaidOrder(
                (await getOrderByAnyId(ref))!,
                h.registry,
            );

            assert.equal(res.ok, true);
            assert.equal(square.orders.get(squareId)?.state, "CANCELED");
            assert.equal((await getOrderByAnyId(ref))?.state, "CANCELED");
            assert.equal(cancelled.length, 1);
        });
    });

    describe("order expiry", () => {
        it("skips an order with a paying row: not canceled, no event, Square not called", async () => {
            const { ref, squareId } = await seedPaying(true);

            const count = await expire();

            assert.equal(count, 0);
            assert.equal(square.orders.get(squareId)?.state, "OPEN");
            assert.equal((await getOrderByAnyId(ref))?.state, "OPEN");
            assert.deepEqual(cancelled, []);
            assert.equal(updateCalls.length, 0);
        });

        it("skips an order whose tender lock is busy, and still cancels the next stale order", async () => {
            const busy = await seed(true);
            const other = await seed(true);
            const release = gate();
            h.behaviour.authorize = async () => {
                await release.promise;
                return { ok: true, reference: "tab-42" };
            };
            const paying = h.pay(busy.ref);
            for (let i = 0; i < 200 && h.authorizeCalls.length === 0; i++) {
                await pause(10);
            }

            const count = await expire();
            assert.equal(square.orders.get(busy.squareId)?.state, "OPEN");
            release.release();
            await paying;

            assert.equal(count, 1);
            assert.deepEqual(
                updateCalls.map((c) => c.orderId),
                [other.squareId],
            );
            assert.equal(cancelled.length, 1);
        });

        it("skips the unresolved order and still cancels the next stale one", async () => {
            const stuck = await seedPaying(true);
            const other = await seed(true);

            const count = await expire();

            assert.equal(count, 1);
            assert.equal(square.orders.get(stuck.squareId)?.state, "OPEN");
            assert.equal((await getOrderByAnyId(stuck.ref))?.state, "OPEN");
            assert.equal(square.orders.get(other.squareId)?.state, "CANCELED");
            assert.equal((await getOrderByAnyId(other.ref))?.state, "CANCELED");
            assert.equal(cancelled.length, 1);
            assert.deepEqual(
                updateCalls.map((c) => c.orderId),
                [other.squareId],
            );
        });

        it("still expires an ordinary unpaid order", async () => {
            const { ref, squareId } = await seed(true);

            assert.equal(await expire(), 1);

            assert.equal(square.orders.get(squareId)?.state, "CANCELED");
            assert.equal((await getOrderByAnyId(ref))?.state, "CANCELED");
            assert.equal(cancelled.length, 1);
        });
    });

    describe("an approval the database could not record", () => {
        it("is kept as ambiguous with its provider, and a retry under a new reference is refused without calling the plugin", async () => {
            const { ref } = await seed();
            await drizzleDB.execute(
                sql`CREATE OR REPLACE FUNCTION fail_authorized() RETURNS trigger AS $$ BEGIN IF NEW.state = 'authorized' THEN RAISE EXCEPTION 'insert refused'; END IF; RETURN NEW; END $$ LANGUAGE plpgsql`,
            );
            await drizzleDB.execute(
                sql`CREATE TRIGGER fail_authorized BEFORE INSERT ON "tessellate-tender-settlements" FOR EACH ROW EXECUTE FUNCTION fail_authorized()`,
            );
            let first;
            try {
                first = await h.pay(ref);
            } finally {
                await drizzleDB.execute(
                    sql`DROP TRIGGER fail_authorized ON "tessellate-tender-settlements"`,
                );
            }
            assert.equal(first.status, 500);
            assert.equal(first.body.code, "settlement_unrecorded");
            const [row] = await rows(ref);
            assert.equal(row.state, "ambiguous");
            assert.equal(row.provider, "square");
            assert.equal(row.chargeAmount, "700");
            assert.equal(row.chargeCurrency, "CAD");
            assert.equal(h.authorizeCalls.length, 1);

            h.behaviour.authorize = async () => ({
                ok: true,
                reference: "tab-43",
            });
            const retry = await h.pay(ref);

            assert.equal(retry.status, 409, JSON.stringify(retry.body));
            assert.equal(h.authorizeCalls.length, 1, "the plugin is not asked");
            assert.equal(square.createCalls.length, 0);
            assert.equal((await rows(ref)).length, 1);

            const res = await cancelUnpaidOrder(
                (await getOrderByAnyId(ref))!,
                h.registry,
            );
            assert.equal(!res.ok && res.code, "settlement_unresolved");
        });
    });
});
