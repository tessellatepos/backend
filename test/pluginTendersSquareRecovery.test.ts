import "@/test/squareProvider";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { SquareError } from "square";
import { drizzleDB, pool } from "@/services/db/postgres";
import { ordersTable, tenderSettlementsTable } from "@/services/db/schema";
import { getOrderById, syncOrderFromSquare } from "@/services/db/orders";
import { getRedisClient } from "@/services/redis";
import { setActiveProvider } from "@/services/providers";
import { squareClient } from "@/services/providers/square";
import { externalTenderRetry } from "@/services/providers/square/externalTender";
import {
    claimCompensation,
    claimToPay,
    completeSettlement,
    listStaleSettlements,
    providerIdempotencyKey,
    providerReferenceId,
    referenceHash,
    takeOver,
    transition,
    type SettlementKey,
} from "@/services/tenders/settlement";
import { refundSettling } from "@/services/tenders/reverse";
import { FakeSquare, type FakePayment } from "@/test/fakeSquare";
import { LOC, useTenderHarness } from "@/test/tenderHarness";

const until = async (done: () => boolean) => {
    for (let i = 0; i < 400 && !done(); i++) {
        await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.ok(done(), "condition not reached in time");
};
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("plugin tenders on Square: one owner per charge", () => {
    const h = useTenderHarness();
    const square = new FakeSquare();
    let counter = 0;
    externalTenderRetry.backoffMs = 1;
    refundSettling.waitMs = 50;
    refundSettling.pollMs = 5;

    beforeEach(async () => {
        square.reset();
        square.install();
        await setActiveProvider("square");
    });

    afterEach(async () => {
        square.restore();
        await setActiveProvider("square");
    });

    async function seed() {
        const ref = randomUUID();
        const squareId = `SQ-REC-${++counter}`;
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
        });
        square.addOrder(squareId, 700n);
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

    /** A settlement row as an earlier request or a crash left it. */
    const insertRow = (
        ref: string,
        state: string,
        extra: Partial<typeof tenderSettlementsTable.$inferInsert> = {},
    ) =>
        drizzleDB.insert(tenderSettlementsTable).values({
            orderId: ref,
            tenderId: "acme-tab",
            reference: "tab-42",
            referenceHash: referenceHash("tab-42"),
            state,
            provider: "square",
            chargeAmount: "700",
            chargeCurrency: "CAD",
            ...(state === "paying" ? { providerAskedBy: "dead-request" } : {}),
            ...extra,
        });

    /** A payment Square holds for the order, made by this settlement. */
    const ours = (
        squareId: string,
        ref: string,
        change: (p: FakePayment) => void = () => undefined,
    ) => {
        const p = square.applyPayment(squareId, {
            reference: "tab-42",
            label: "House tab",
            amount: 700n,
            referenceId: providerReferenceId(keyOf(ref)),
        });
        change(p);
        return p;
    };

    /**
     * Runs `body` and, right after the first database query whose text
     * contains `pattern` returns, runs `after`: a real pause between two
     * database steps of the code under test.
     */
    const afterQuery = async (
        pattern: string,
        after: () => Promise<void>,
        body: () => Promise<void>,
    ) => {
        const original = pool.query.bind(pool) as (
            ...a: unknown[]
        ) => Promise<unknown>;
        let hit = false;
        mock.method(pool, "query", async (q: unknown, ...args: unknown[]) => {
            const result = await original(q, ...args);
            const text =
                typeof q === "string" ? q : (q as { text: string }).text;
            if (!hit && text.includes(pattern)) {
                hit = true;
                await after();
            }
            return result;
        });
        try {
            await body();
            assert.ok(hit, `no query matched ${pattern}`);
        } finally {
            mock.restoreAll();
            square.install();
        }
    };

    describe("a refusal after an unanswered request proves nothing", () => {
        it("keeps the payment when attempt 1 timed out having applied it and attempt 2 is refused", async () => {
            const { ref, squareId } = await seed();
            square.createModes = ["timeout-applied", "reject"];

            const res = await h.pay(ref);

            assert.equal(res.status, 200, JSON.stringify(res.body));
            assert.deepEqual(h.reversed, [], "Square holds the payment");
            assert.equal(square.paymentsFor(squareId).length, 1);
            assert.equal((await rows(ref))[0].state, "completed");
        });

        it("stays unknown, and does not reverse, when attempt 1 was lost and the next two are refused", async () => {
            const { ref } = await seed();
            square.createModes = ["timeout-lost", "reject", "reject"];

            const res = await h.pay(ref);

            assert.equal(res.status, 502);
            assert.equal(res.body.code, "provider_unresolved");
            assert.match(res.body.message, /Try the same tender again/);
            assert.match(res.body.message, /Do not take another payment/);
            assert.deepEqual(h.reversed, []);
            assert.equal((await rows(ref))[0].state, "paying");
        });

        it("stays unknown when a server error is followed by refusals", async () => {
            const { ref } = await seed();
            square.createModes = ["server-error", "reject", "reject"];

            assert.equal((await h.pay(ref)).status, 502);
            assert.equal((await rows(ref))[0].state, "paying");
            assert.deepEqual(h.reversed, []);
        });

        it("still reverses on a refusal to the very first request", async () => {
            const { ref } = await seed();
            square.createModes = ["reject"];

            assert.equal((await h.pay(ref)).status, 409);
            assert.deepEqual(h.reversed, ["tab-42"]);
            assert.equal((await rows(ref))[0].state, "reversed");
        });

        it("turns off the client's own retries and bounds every Square call, refunds included", async () => {
            const { ref } = await seed();
            assert.equal((await h.pay(ref)).status, 200);
            assert.equal((await h.cancel(ref)).status, 200);

            const seen = new Set(square.callOptions.map((c) => c.call));
            for (const call of [
                "orders.get",
                "payments.create",
                "refunds.refundPayment",
            ]) {
                assert.ok(seen.has(call), `${call} was not called`);
            }
            for (const { call, options } of square.callOptions) {
                const o = options as {
                    maxRetries?: number;
                    timeoutInSeconds?: number;
                };
                assert.equal(o.maxRetries, 0, call);
                assert.ok(
                    o.timeoutInSeconds !== undefined && o.timeoutInSeconds <= 5,
                    `${call} timeout`,
                );
            }
            const timeoutOf = (call: string) =>
                (
                    square.callOptions.find((c) => c.call === call)
                        ?.options as { timeoutInSeconds: number }
                ).timeoutInSeconds;
            assert.equal(timeoutOf("payments.create"), 2);
            assert.equal(timeoutOf("refunds.refundPayment"), 5);
        });
    });

    describe("losing the lock does not let two requests act", () => {
        it("a late compensation between the approval and the claim to pay leaves Square unasked", async () => {
            const { ref } = await seed();
            await afterQuery(
                'insert into "tessellate-tender-settlements"',
                async () => {
                    await (await getRedisClient()).del(`tender-lock:${ref}`);
                    assert.ok(await claimCompensation(keyOf(ref)));
                    await h.behaviour.reverse("tab-42");
                    await transition(keyOf(ref), "compensating", "reversed");
                },
                async () => {
                    const res = await h.pay(ref);
                    assert.equal(res.status, 409);
                },
            );

            assert.equal(square.createCalls.length, 0, "Square is not asked");
            assert.equal(square.payments.size, 0);
            const [row] = await rows(ref);
            assert.equal(row.state, "reversed");
            assert.equal(row.providerPaymentId, null);
            assert.equal(row.providerAskedBy, null);
        });

        it("a request that took the row over cannot be reversed under by an earlier one that was refused", async () => {
            const { ref } = await seed();
            let releaseA: (() => void) | undefined;
            let releaseB: (() => void) | undefined;
            square.beforeCreate = async (call) => {
                if (call === 1) {
                    await new Promise<void>((r) => (releaseA = r));
                    throw new SquareError({
                        statusCode: 400,
                        message: "refused",
                    });
                }
                await new Promise<void>((r) => (releaseB = r));
            };

            const a = h.pay(ref);
            await until(() => !!releaseA);
            // A's lock lapses; a retry arrives and takes the row over.
            await (await getRedisClient()).del(`tender-lock:${ref}`);
            const b = h.pay(ref);
            await until(() => !!releaseB);
            releaseA!();
            const resA = await a;
            releaseB!();
            const resB = await b;

            assert.equal(resA.status, 409, JSON.stringify(resA.body));
            assert.equal(resA.body.code, "settlement_unresolved");
            assert.equal(resB.status, 200, JSON.stringify(resB.body));
            assert.deepEqual(h.reversed, [], "nothing was reversed");
            assert.equal(square.payments.size, 1);
            const [row] = await rows(ref);
            assert.equal(row.state, "completed");
            assert.equal(row.providerPaymentId, "PAY-1");
            assert.equal(h.authorizeCalls.length, 1, "charged once");
            assert.equal(
                ((await getOrderById(ref))?.tenders as unknown[]).length,
                1,
            );
            await pause(60);
            assert.deepEqual(h.completedEvents, ["ACCOUNT"]);
        });

        it("claims are single conditional updates: only the right token or state wins", async () => {
            const { ref } = await seed();
            const key = keyOf(ref);
            await insertRow(ref, "authorized");

            assert.equal(await claimToPay(key, "A"), true);
            assert.equal(await claimToPay(key, "B"), false, "already paying");
            assert.equal(await claimCompensation(key), false, "no token");
            assert.equal(await claimCompensation(key, "B"), false);
            assert.equal(await takeOver(key, "B", "C"), false, "wrong token");
            assert.equal(await takeOver(key, "A", "C"), true);
            assert.equal(
                await claimCompensation(key, "A"),
                false,
                "taken over",
            );
            assert.equal(await claimCompensation(key, "C"), true, "the owner");
        });

        it("completion needs the provider's payment for a provider row, and only moves it from paying", async () => {
            const { ref } = await seed();
            const key = keyOf(ref);
            await insertRow(ref, "authorized");

            assert.equal(
                await completeSettlement(key, undefined, drizzleDB),
                false,
                "no payment, but a provider may hold one",
            );
            assert.equal(
                await completeSettlement(key, "PAY-1", drizzleDB),
                false,
                "not claimed yet",
            );
            await claimToPay(key, "A");
            assert.equal(
                await completeSettlement(key, "PAY-1", drizzleDB),
                true,
            );
            const [row] = await rows(ref);
            assert.equal(row.state, "completed");
            assert.equal(row.providerPaymentId, "PAY-1");

            const local = await seed();
            await insertRow(local.ref, "authorized", {
                provider: null,
                chargeAmount: null,
                chargeCurrency: null,
            });
            assert.equal(
                await completeSettlement(
                    keyOf(local.ref),
                    undefined,
                    drizzleDB,
                ),
                true,
                "a local row completes as before",
            );
        });

        it("a claim that throws sends nothing to Square, reverses nothing and leaves the row visible", async () => {
            const { ref } = await seed();
            await drizzleDB.execute(
                sql`CREATE OR REPLACE FUNCTION no_pay() RETURNS trigger AS $$ BEGIN IF NEW.state = 'paying' THEN RAISE EXCEPTION 'claim refused'; END IF; RETURN NEW; END $$ LANGUAGE plpgsql`,
            );
            await drizzleDB.execute(
                sql`CREATE TRIGGER no_pay_t BEFORE UPDATE ON "tessellate-tender-settlements" FOR EACH ROW EXECUTE FUNCTION no_pay()`,
            );
            try {
                const res = await h.pay(ref);
                assert.equal(res.status, 500);
                assert.equal(res.body.code, "settlement_unrecorded");
            } finally {
                await drizzleDB.execute(
                    sql`DROP TRIGGER no_pay_t ON "tessellate-tender-settlements"`,
                );
            }

            assert.equal(square.createCalls.length, 0);
            assert.deepEqual(h.reversed, []);
            const [row] = await rows(ref);
            assert.equal(row.state, "authorized");
            assert.equal(row.provider, "square");
            const stale = await listStaleSettlements({ olderThanMs: 0 });
            assert.ok(stale.some((s) => s.orderId === ref));
        });

        it("a payment id that cannot be stored does not complete the settlement", async () => {
            const { ref } = await seed();
            await pool.query(
                'ALTER TABLE "tessellate-tender-settlements" ADD CONSTRAINT noid CHECK (provider_payment_id IS NULL)',
            );
            try {
                const res = await h.pay(ref);
                assert.equal(res.status, 500);
            } finally {
                await pool.query(
                    'ALTER TABLE "tessellate-tender-settlements" DROP CONSTRAINT noid',
                );
            }
            const [row] = await rows(ref);
            assert.equal(row.state, "paying");
            assert.equal((await getOrderById(ref))?.state, "OPEN");
            assert.deepEqual(h.reversed, []);
        });
    });

    describe("finishing what an earlier request left", () => {
        it("a paying row whose payment Square holds is finished from it: no charge, no new payment, one event", async () => {
            const { ref, squareId } = await seed();
            ours(squareId, ref);
            await insertRow(ref, "paying");

            const res = await h.pay(ref);

            assert.equal(res.status, 200, JSON.stringify(res.body));
            assert.equal(h.authorizeCalls.length, 0);
            assert.equal(square.createCalls.length, 0);
            assert.equal(square.paymentsFor(squareId).length, 1);
            assert.deepEqual(res.body.tenders[0].pluginTender.providerPayment, {
                provider: "square",
                paymentId: "PAY-1",
            });
            const [row] = await rows(ref);
            assert.equal(row.state, "completed");
            assert.equal(row.providerPaymentId, "PAY-1");
            await pause(60);
            assert.deepEqual(h.completedEvents, ["ACCOUNT"]);
        });

        it("a paying row Square holds nothing for is sent again with the same key and the stored terms", async () => {
            const { ref, squareId } = await seed();
            await insertRow(ref, "paying");

            const res = await h.pay(ref);

            assert.equal(res.status, 200, JSON.stringify(res.body));
            assert.equal(h.authorizeCalls.length, 0);
            assert.equal(square.createCalls.length, 1);
            assert.equal(
                square.createCalls[0].idempotencyKey,
                providerIdempotencyKey(keyOf(ref), "pay"),
            );
            assert.equal(
                square.createCalls[0].referenceId,
                providerReferenceId(keyOf(ref)),
            );
            assert.equal(square.paymentsFor(squareId).length, 1);
        });

        it("a refusal of that second send leaves the row paying and does not reverse", async () => {
            const { ref } = await seed();
            await insertRow(ref, "paying");
            square.createModes = ["reject"];

            const res = await h.pay(ref);

            assert.equal(res.status, 502);
            assert.equal(res.body.code, "provider_unresolved");
            assert.deepEqual(h.reversed, []);
            assert.equal(h.authorizeCalls.length, 0);
            assert.equal((await rows(ref))[0].state, "paying");
        });

        it("a paying row whose Square order was paid by something else stays paying and nothing is reversed", async () => {
            const { ref, squareId } = await seed();
            await insertRow(ref, "paying");
            square.applyPayment(squareId, {
                reference: "tab-42",
                label: "Other POS",
                amount: 700n,
                type: "OTHER",
            });

            const res = await h.pay(ref);

            assert.equal(res.status, 502);
            assert.deepEqual(h.reversed, []);
            assert.equal((await rows(ref))[0].state, "paying");
        });

        for (const mode of [
            "foreign reference id",
            "no reference id",
            "other payment id",
            "amount",
            "currency",
            "refunded",
            "other order",
            "not external",
            "not completed",
        ] as const) {
            it(`does not take a payment as ours when it has the wrong ${mode}`, async () => {
                const { ref, squareId } = await seed();
                ours(squareId, ref, (x) => {
                    if (mode === "foreign reference id")
                        x.referenceId = "a".repeat(40);
                    if (mode === "no reference id") x.referenceId = undefined;
                    if (mode === "amount")
                        x.amountMoney = { ...x.amountMoney, amount: 600n };
                    if (mode === "currency")
                        x.amountMoney = { ...x.amountMoney, currency: "USD" };
                    if (mode === "refunded")
                        x.refundedMoney = { ...x.amountMoney };
                    if (mode === "other order") x.orderId = "other";
                    if (mode === "not external") x.sourceType = "CARD";
                    if (mode === "not completed") x.status = "CANCELED";
                });
                await insertRow(ref, "paying", {
                    providerPaymentId:
                        mode === "other payment id" ? "PAY-99" : null,
                });

                const res = await h.pay(ref);

                assert.notEqual(res.status, 200, mode);
                assert.deepEqual(h.reversed, []);
                assert.equal((await rows(ref))[0].state, "paying");
                assert.equal((await getOrderById(ref))?.state, "OPEN");
            });
        }

        it("takes the payment whose stored payment id matches", async () => {
            const { ref, squareId } = await seed();
            ours(squareId, ref);
            await insertRow(ref, "paying", { providerPaymentId: "PAY-1" });

            assert.equal((await h.pay(ref)).status, 200);
        });

        it("an authorized row is finished from the stored approval without charging again, even if the plugin would return a new reference", async () => {
            const { ref, squareId } = await seed();
            await insertRow(ref, "authorized");
            h.behaviour.authorize = async () => ({
                ok: true,
                reference: "new",
            });

            const res = await h.pay(ref);

            assert.equal(res.status, 200, JSON.stringify(res.body));
            assert.equal(h.authorizeCalls.length, 0);
            assert.equal((await rows(ref)).length, 1);
            assert.equal(square.paymentsFor(squareId).length, 1);
            assert.equal((await rows(ref))[0].state, "completed");
        });

        it("an authorized row whose Square order was paid elsewhere is reversed, because Square was never asked", async () => {
            const { ref, squareId } = await seed();
            await insertRow(ref, "authorized");
            square.applyPayment(squareId, {
                reference: "x",
                label: "Other POS",
                amount: 700n,
                type: "OTHER",
            });

            const res = await h.pay(ref);

            assert.equal(res.status, 409);
            assert.equal(res.body.code, "provider_rejected");
            assert.equal(square.createCalls.length, 0);
            assert.deepEqual(h.reversed, ["tab-42"]);
            assert.equal((await rows(ref))[0].state, "reversed");
        });

        it("a retry after a crash and a fresh refusal says the tender was reversed, not 'not payable'", async () => {
            const { ref } = await seed();
            await insertRow(ref, "authorized", { providerAskedBy: "old" });
            square.createModes = ["reject"];

            const res = await h.pay(ref);

            assert.equal(res.body.code, "provider_rejected");
        });

        it("two requests racing for a paying row: one finishes it and Square holds one payment", async () => {
            const { ref } = await seed();
            await insertRow(ref, "paying");

            const [a, b] = await Promise.all([h.pay(ref), h.pay(ref)]);

            assert.ok([a.status, b.status].includes(200));
            assert.equal(square.payments.size, 1);
            assert.deepEqual(h.reversed, []);
        });
    });

    describe("what blocks a payment", () => {
        const blocked = (res: { status: number; body: { code?: string } }) => {
            assert.equal(res.status, 409);
            assert.equal(res.body.code, "settlement_unresolved");
            assert.equal(
                h.authorizeCalls.length,
                0,
                "the plugin is not called",
            );
            assert.equal(square.createCalls.length, 0);
        };

        it("a paying row of another provider, whatever is active now, blocks the retry and names the provider", async () => {
            const { ref, squareId } = await seed();
            ours(squareId, ref);
            await insertRow(ref, "paying");
            await setActiveProvider("local");

            const res = await h.pay(ref);

            blocked(res);
            assert.match(res.body.message, /square/);
            assert.equal((await rows(ref))[0].state, "paying");
            assert.equal((await getOrderById(ref))?.state, "OPEN");
        });

        it("switching before the create cannot complete the order locally either", async () => {
            const { ref } = await seed();
            await insertRow(ref, "authorized");
            await setActiveProvider("local");

            blocked(await h.pay(ref));
            assert.notEqual((await rows(ref))[0].state, "completed");
        });

        it("a refund after a switch still refunds Square", async () => {
            const { ref } = await seed();
            assert.equal((await h.pay(ref)).status, 200);
            await setActiveProvider("local");
            assert.equal((await h.cancel(ref)).status, 200);
            assert.equal(square.refundCalls.length, 1);
        });

        for (const state of ["ambiguous", "compensating"]) {
            it(`a ${state} row (an uncertain reversal) is never healed from a Square payment`, async () => {
                const { ref, squareId } = await seed();
                ours(squareId, ref);
                await insertRow(ref, state);
                h.behaviour.authorize = async () => ({
                    ok: true,
                    reference: "new",
                });

                blocked(await h.pay(ref));
                assert.equal((await rows(ref))[0].state, state);
            });
        }

        it("an uncertain reversal blocks a fresh local charge after a switch", async () => {
            const { ref } = await seed();
            await insertRow(ref, "ambiguous");
            await setActiveProvider("local");

            blocked(await h.pay(ref));
        });

        it("a store on the local provider pays and refunds without asking Square", async () => {
            await setActiveProvider("local");
            const id = await h.createOrder();

            assert.equal((await h.pay(id)).status, 200);
            assert.equal((await h.cancel(id)).status, 200);

            assert.equal(square.callOptions.length, 0);
            assert.equal(square.createCalls.length, 0);
        });

        it("an uncertain reversal after a refusal cannot be mistaken for a charge to heal", async () => {
            const { ref, squareId } = await seed();
            h.behaviour.reverse = async () => {
                h.reversed.push("tab-42");
                throw Error("lost response");
            };
            square.createModes = ["reject"];
            await h.pay(ref);
            assert.equal((await rows(ref))[0].state, "ambiguous");
            ours(squareId, ref);

            const res = await h.pay(ref);

            assert.equal(res.status, 409);
            assert.equal((await rows(ref))[0].state, "ambiguous");
        });

        it("an older row cannot hide a newer one: several unresolved rows block", async () => {
            const { ref } = await seed();
            await insertRow(ref, "authorized", { createdAt: new Date(0) });
            await insertRow(ref, "ambiguous", {
                reference: "other",
                referenceHash: referenceHash("other"),
            });

            blocked(await h.pay(ref));
        });

        it("another tender's unresolved row blocks", async () => {
            const { ref } = await seed();
            await insertRow(ref, "paying", { tenderId: "other-tender" });

            blocked(await h.pay(ref));
        });

        it("an order total that changed since the approval blocks, so the old tab is not settled at the new price", async () => {
            const { ref, squareId } = await seed();
            await insertRow(ref, "authorized");
            await drizzleDB
                .update(ordersTable)
                .set({ totalMoney: { amount: "800", currency: "CAD" } })
                .where(eq(ordersTable.referenceId, ref));
            square.addOrder(squareId, 800n);

            blocked(await h.pay(ref));
            assert.equal(square.payments.size, 0);
        });

        it("a reused authorized row must match the provider and the amount", async () => {
            const { ref } = await seed();
            // Not visible to recovery: the row has no provider (older code).
            await insertRow(ref, "authorized", {
                provider: null,
                chargeAmount: null,
                chargeCurrency: null,
            });

            const res = await h.pay(ref);

            assert.equal(res.status, 409);
            assert.equal(square.createCalls.length, 0);
            assert.equal((await rows(ref))[0].state, "authorized");
        });

        it("an approval whose row cannot be written is not paid at Square", async () => {
            const { ref } = await seed();
            await pool.query(
                "ALTER TABLE \"tessellate-tender-settlements\" ADD CONSTRAINT nowrite CHECK (state <> 'authorized')",
            );
            try {
                const res = await h.pay(ref);
                assert.equal(res.status, 500);
            } finally {
                await pool.query(
                    'ALTER TABLE "tessellate-tender-settlements" DROP CONSTRAINT nowrite',
                );
            }
            assert.equal(square.createCalls.length, 0);
            assert.deepEqual(h.reversed, []);
        });

        it("a different order with the same plugin reference is not affected", async () => {
            const a = await seed();
            const b = await seed();
            await insertRow(a.ref, "paying");

            assert.equal((await h.pay(b.ref)).status, 200);
        });
    });

    describe("the stale report", () => {
        it("lists every row someone may have to act on, and nothing else", async () => {
            const o = async (
                state: string,
                extra: Partial<typeof tenderSettlementsTable.$inferInsert> = {},
            ) => {
                const { ref } = await seed();
                await insertRow(ref, state, {
                    updatedAt: new Date(0),
                    ...extra,
                });
                return ref;
            };
            const listed = [
                await o("paying"),
                await o("compensating"),
                await o("ambiguous"),
                await o("authorized"),
                await o("reversed", { providerPaymentId: "PAY-1" }),
                await o("reversed", {
                    providerPaymentId: "PAY-2",
                    providerRefundId: "R2",
                    providerRefundStatus: "PENDING",
                }),
            ];
            const notListed = [
                await o("authorized", { provider: null }),
                await o("completed", { providerPaymentId: "PAY-3" }),
                await o("reversed"),
                await o("reversed", {
                    providerPaymentId: "PAY-4",
                    providerRefundId: "R4",
                    providerRefundStatus: "COMPLETED",
                }),
            ];

            const stale = (await listStaleSettlements({ olderThanMs: 0 })).map(
                (s) => s.orderId,
            );

            for (const ref of listed) assert.ok(stale.includes(ref), ref);
            for (const ref of notListed) assert.ok(!stale.includes(ref), ref);
        });
    });

    describe("syncing Square's copy of an order", () => {
        const fromSquare = (
            ref: string,
            squareId: string,
            state: "OPEN" | "COMPLETED",
            tenders: { type: string }[],
        ) =>
            ({
                id: squareId,
                referenceId: ref,
                locationId: LOC,
                state,
                tenders,
                version: 3,
                totalMoney: { amount: 700n, currency: "CAD" },
            }) as unknown as Parameters<typeof syncOrderFromSquare>[0];

        it("holds the order row from its decision to its write, so a payment that completes in between cannot be erased", async () => {
            const { ref, squareId } = await seed();
            let read = false;
            let release: (() => void) | undefined;
            const gate = new Promise<void>((r) => (release = r));
            // The sync's transaction, with a real pause between its reads
            // (the decision) and its write.
            const slowWrite = {
                transaction: <T>(
                    run: (tx: unknown) => Promise<T>,
                ): Promise<T> =>
                    drizzleDB.transaction((tx) =>
                        run(
                            new Proxy(tx, {
                                get: (target, prop) =>
                                    prop === "update"
                                        ? (table: never) => ({
                                              set: (values: never) => ({
                                                  where: async (w: never) => {
                                                      read = true;
                                                      await gate;
                                                      return target
                                                          .update(table)
                                                          .set(values)
                                                          .where(w);
                                                  },
                                              }),
                                          })
                                        : Reflect.get(target, prop),
                            }),
                        ),
                    ),
            };
            // A stale snapshot: Square's copy, read before the tender existed.
            const syncing = syncOrderFromSquare(
                fromSquare(ref, squareId, "OPEN", []),
                slowWrite as never,
            );
            await until(() => read);

            const paid = h.pay(ref);
            await pause(400);
            release!();
            await syncing;
            const res = await paid;

            assert.equal(res.status, 200, JSON.stringify(res.body));
            const order = await getOrderById(ref);
            assert.equal(order?.state, "COMPLETED");
            assert.ok(
                (order?.tenders as { pluginTender?: unknown }[])[0]
                    ?.pluginTender,
                "the plugin tender survived",
            );
        });

        it("keeps our tender, state and version while a settlement is paying, so a sync between Square's payment and ours cannot turn a tab into OTHER", async () => {
            const { ref, squareId } = await seed();
            let release: (() => void) | undefined;
            square.afterApplied = async () => {
                await new Promise<void>((r) => (release = r));
            };
            const paid = h.pay(ref);
            await until(() => !!release);

            await syncOrderFromSquare(
                fromSquare(ref, squareId, "COMPLETED", [{ type: "OTHER" }]),
            );
            release!();
            const res = await paid;

            assert.equal(res.status, 200, JSON.stringify(res.body));
            const order = await getOrderById(ref);
            const tenders = order?.tenders as {
                type: string;
                pluginTender?: unknown;
            }[];
            assert.equal(tenders.length, 1);
            assert.equal(tenders[0].type, "ACCOUNT");
            assert.ok(tenders[0].pluginTender);
            assert.equal(order?.version, 1, "ours, not Square's 3");
        });
    });

    describe("refunds", () => {
        it("refuses, and reverses nothing, when the settlement has a provider but the tender has no payment", async () => {
            const { ref } = await seed();
            assert.equal((await h.pay(ref)).status, 200);
            const row = await getOrderById(ref);
            const tenders = (row?.tenders as Record<string, unknown>[]).map(
                (t) => {
                    const pt = { ...(t.pluginTender as object) } as {
                        providerPayment?: unknown;
                    };
                    delete pt.providerPayment;
                    return { ...t, pluginTender: pt };
                },
            );
            await drizzleDB
                .update(ordersTable)
                .set({ tenders })
                .where(eq(ordersTable.referenceId, ref));

            const res = await h.cancel(ref);

            assert.equal(res.status, 409);
            assert.equal(res.body.code, "provider_payment_missing");
            assert.deepEqual(h.reversed, []);
            assert.equal(square.refundCalls.length, 0);
        });

        it("refuses, and reverses nothing, when the payment was already refunded in Square", async () => {
            const { ref } = await seed();
            assert.equal((await h.pay(ref)).status, 200);
            square.payments.get("PAY-1")!.refundedMoney = {
                amount: 200n,
                currency: "CAD",
            };

            const res = await h.cancel(ref);

            assert.equal(res.status, 409);
            assert.equal(res.body.code, "provider_already_refunded");
            assert.deepEqual(h.reversed, []);
            assert.equal(square.refundCalls.length, 0);
            assert.equal((await getOrderById(ref))?.state, "COMPLETED");
        });

        it("refuses, and reverses nothing, when Square cannot be asked about the payment", async () => {
            const { ref } = await seed();
            assert.equal((await h.pay(ref)).status, 200);
            square.payments.delete("PAY-1");

            const res = await h.cancel(ref);

            assert.equal(res.status, 502);
            assert.deepEqual(h.reversed, []);
        });

        it("a PENDING refund keeps the order paid; a retry reads the refund by id and does not create another", async () => {
            const { ref } = await seed();
            assert.equal((await h.pay(ref)).status, 200);
            square.refundStatuses = ["PENDING"];

            const first = await h.cancel(ref);

            assert.equal(first.status, 502);
            assert.equal(first.body.code, "provider_refund_pending");
            assert.equal((await getOrderById(ref))?.state, "COMPLETED");
            const [row] = await rows(ref);
            assert.equal(row.state, "reversed");
            assert.equal(row.providerRefundId, "REF-2");
            assert.equal(row.providerRefundStatus, "PENDING");
            const stale = await listStaleSettlements({ olderThanMs: 0 });
            assert.ok(
                stale.some((s) => s.orderId === ref),
                "an owed refund is listed",
            );

            const again = await h.cancel(ref);
            assert.equal(again.body.code, "provider_refund_pending");
            assert.equal(square.refundCalls.length, 1, "no second refund");

            [...square.refunds.values()][0].status = "COMPLETED";
            const done = await h.cancel(ref);
            assert.equal(done.status, 200, JSON.stringify(done.body));
            assert.equal(square.refundCalls.length, 1);
            assert.equal(h.reversed.length, 1, "the plugin is reversed once");
            assert.equal((await getOrderById(ref))?.state, "CANCELED");
            assert.equal(
                (await rows(ref))[0].providerRefundStatus,
                "COMPLETED",
            );
        });

        /** Answers each read of a refund with the next status in the list. */
        const readsOfRefund = (statuses: (string | Error | null)[]) =>
            mock.method(
                squareClient.refunds,
                "get",
                async (req: { refundId: string }) => {
                    assert.equal(req.refundId, "REF-2");
                    const next = statuses.length ? statuses.shift() : "PENDING";
                    if (next instanceof Error) throw next;
                    return {
                        refund: { id: req.refundId, status: next ?? undefined },
                    };
                },
            );

        it("a PENDING refund that completes moments later finishes in one request", async () => {
            const { ref } = await seed();
            assert.equal((await h.pay(ref)).status, 200);
            square.refundStatuses = ["PENDING"];
            readsOfRefund(["PENDING", "COMPLETED"]);

            const res = await h.cancel(ref);

            assert.equal(res.status, 200, JSON.stringify(res.body));
            assert.equal((await getOrderById(ref))?.state, "CANCELED");
            assert.equal(square.refundCalls.length, 1);
            assert.equal(h.reversed.length, 1);
            const [row] = await rows(ref);
            assert.equal(row.providerRefundId, "REF-2");
            assert.equal(row.providerRefundStatus, "COMPLETED");
        });

        it("a PENDING refund that is then REJECTED is stored as failed", async () => {
            const { ref } = await seed();
            assert.equal((await h.pay(ref)).status, 200);
            square.refundStatuses = ["PENDING"];
            readsOfRefund(["REJECTED"]);

            const res = await h.cancel(ref);

            assert.equal(res.status, 502);
            assert.equal(res.body.code, "provider_refund_failed");
            assert.equal((await getOrderById(ref))?.state, "COMPLETED");
            assert.equal((await rows(ref))[0].providerRefundStatus, "REJECTED");
        });

        it("a refund that cannot be read again stays pending, not failed", async () => {
            const { ref } = await seed();
            assert.equal((await h.pay(ref)).status, 200);
            square.refundStatuses = ["PENDING"];
            const reads = readsOfRefund([new Error("unreachable")]);

            const res = await h.cancel(ref);

            assert.equal(res.body.code, "provider_refund_pending");
            assert.equal(reads.mock.callCount(), 1);
            assert.equal((await rows(ref))[0].providerRefundStatus, "PENDING");
        });

        it("a read without a status keeps the one already known", async () => {
            const { ref } = await seed();
            assert.equal((await h.pay(ref)).status, 200);
            square.refundStatuses = ["PENDING"];
            readsOfRefund(Array(50).fill(null));

            const res = await h.cancel(ref);

            assert.equal(res.body.code, "provider_refund_pending");
            assert.equal((await rows(ref))[0].providerRefundStatus, "PENDING");
        });

        it("a read that hangs cannot hold the order past the limit", async () => {
            const { ref } = await seed();
            assert.equal((await h.pay(ref)).status, 200);
            square.refundStatuses = ["PENDING"];
            mock.method(squareClient.refunds, "get", async () => {
                await pause(1_500);
                return { refund: { id: "REF-2", status: "COMPLETED" } };
            });
            const started = Date.now();

            const res = await h.cancel(ref);

            assert.equal(res.body.code, "provider_refund_pending");
            assert.ok(Date.now() - started < 1_000, "gave up at the limit");
            assert.equal((await rows(ref))[0].providerRefundStatus, "PENDING");
        });

        it("a refund that comes back without a status is not success", async () => {
            const { ref } = await seed();
            assert.equal((await h.pay(ref)).status, 200);
            mock.method(squareClient.refunds, "refundPayment", async () => ({
                refund: { id: "R-NO-STATUS" },
            }));
            try {
                const res = await h.cancel(ref);
                assert.equal(res.status, 502);
                assert.equal(res.body.code, "provider_refund_pending");
            } finally {
                mock.restoreAll();
                square.install();
            }
            assert.equal((await getOrderById(ref))?.state, "COMPLETED");
            const [row] = await rows(ref);
            assert.equal(row.providerRefundId, "R-NO-STATUS");
            assert.equal(row.providerRefundStatus, null);
        });

        for (const status of ["FAILED", "REJECTED"]) {
            it(`a ${status} refund is stored, listed, and the next attempt is a new request`, async () => {
                const { ref } = await seed();
                assert.equal((await h.pay(ref)).status, 200);
                square.refundStatuses = [status];

                const first = await h.cancel(ref);

                assert.equal(first.status, 502);
                assert.equal(first.body.code, "provider_refund_failed");
                const [row] = await rows(ref);
                assert.equal(row.providerRefundId, "REF-2");
                assert.equal(row.providerRefundStatus, status);
                assert.ok(
                    (await listStaleSettlements({ olderThanMs: 0 })).some(
                        (s) => s.orderId === ref,
                    ),
                );

                const second = await h.cancel(ref);

                assert.equal(second.status, 200, JSON.stringify(second.body));
                assert.equal(square.refundCalls.length, 2);
                assert.notEqual(
                    square.refundCalls[0].idempotencyKey,
                    square.refundCalls[1].idempotencyKey,
                );
                assert.equal(
                    h.reversed.length,
                    1,
                    "the plugin is reversed once",
                );
                assert.equal((await rows(ref))[0].providerRefundId, "REF-3");
            });
        }

        it("a refund that timed out has no id, so the retry uses the same key", async () => {
            const { ref } = await seed();
            assert.equal((await h.pay(ref)).status, 200);
            square.refundModes = ["timeout-applied"];

            assert.equal((await h.cancel(ref)).status, 502);
            assert.equal((await h.cancel(ref)).status, 200);

            assert.equal(square.refunds.size, 1);
            assert.equal(
                square.refundCalls[0].idempotencyKey,
                square.refundCalls[1].idempotencyKey,
            );
        });

        it("cuts the refund's reason to Square's limit of 192 characters", async () => {
            const { ref } = await seed();
            const tender = h.tenders.get("acme-tab")!;
            const label = tender.label;
            tender.label = "x".repeat(183);
            try {
                assert.equal((await h.pay(ref)).status, 200);
                assert.equal((await h.cancel(ref)).status, 200);
            } finally {
                tender.label = label;
            }
            assert.ok((square.refundCalls[0].reason as string).length <= 192);
        });
    });

    describe("a provider switch while the plugin works", () => {
        it("labels the payment with the provider that took it, so the refund goes to Square", async () => {
            const { ref } = await seed();
            h.behaviour.authorize = async () => {
                await setActiveProvider("local");
                return { ok: true, reference: "tab-42" };
            };

            const res = await h.pay(ref);

            assert.equal(res.status, 200, JSON.stringify(res.body));
            assert.equal(
                res.body.tenders[0].pluginTender.providerPayment.provider,
                "square",
            );
            const [row] = await rows(ref);
            assert.equal(row.provider, "square");

            assert.equal((await h.cancel(ref)).status, 200);
            assert.equal(square.refundCalls.length, 1);
        });
    });
});
