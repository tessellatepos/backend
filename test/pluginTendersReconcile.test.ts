import "@/test/localProvider";
import { describe, it, mock } from "node:test";
import { Logger } from "tslog";
import assert from "node:assert/strict";
import { and, eq } from "drizzle-orm";
import { drizzleDB } from "@/services/db/postgres";
import { tenderSettlementsTable as table } from "@/services/db/schema";
import { getOrderById } from "@/services/db/orders";
import { refundPluginTenderOrder } from "@/services/tenders/reverse";
import {
    claimRefund,
    listStaleSettlements,
    referenceHash,
    type SettlementState,
} from "@/services/tenders/settlement";
import { PaymentProcessorRegistry } from "@/services/processors/registry";
import { PluginTenderRegistry } from "@/services/tenders/registry";
import { TessellatePluginRegistry } from "@/utils/registry/plugin/pluginRegistry";
import { useTenderHarness } from "@/test/tenderHarness";

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const MINUTE = 60_000;

describe("stale settlements and staff refund claims", () => {
    const h = useTenderHarness();

    const put = (
        orderId: string,
        reference: string,
        state: SettlementState,
        ageMinutes: number,
    ) =>
        drizzleDB.insert(table).values({
            orderId,
            tenderId: "acme-tab",
            reference,
            referenceHash: referenceHash(reference),
            state,
            updatedAt: new Date(Date.now() - ageMinutes * MINUTE),
        });

    const stateOf = async (orderId: string, reference: string) =>
        (
            await drizzleDB
                .select({ state: table.state })
                .from(table)
                .where(
                    and(
                        eq(table.orderId, orderId),
                        eq(table.referenceHash, referenceHash(reference)),
                    ),
                )
        )[0]?.state;

    describe("listing stale settlements", () => {
        const seed = async () => {
            await put("o-old-comp", "r1", "compensating", 60);
            await put("o-older-amb", "r2", "ambiguous", 120);
            await put("o-new-comp", "r3", "compensating", 1);
            await put("o-old-done", "r4", "completed", 600);
            await put("o-old-rev", "r5", "reversed", 600);
            await put("o-old-auth", "r6", "authorized", 600);
        };

        it("lists compensating and ambiguous rows older than the threshold, oldest first, and nothing else", async () => {
            await seed();
            const rows = await listStaleSettlements({
                olderThanMs: 15 * MINUTE,
            });
            assert.deepEqual(
                rows.map((r) => [r.orderId, r.state]),
                [
                    ["o-older-amb", "ambiguous"],
                    ["o-old-comp", "compensating"],
                ],
            );
            assert.equal(rows[0].reference, "r2");
        });

        it("can list other states, honours the limit and never changes a row", async () => {
            await seed();
            const all = await listStaleSettlements({
                olderThanMs: 15 * MINUTE,
                states: ["authorized", "completed"],
                limit: 1,
            });
            assert.deepEqual(
                all.map((r) => r.orderId),
                ["o-old-done"],
            );
            await listStaleSettlements({ olderThanMs: 0 });
            const after = await drizzleDB.select().from(table);
            assert.equal(after.length, 6);
            assert.equal(await stateOf("o-old-comp", "r1"), "compensating");
        });

        it("serves the list to an owner over HTTP and refuses everyone else", async () => {
            await seed();
            const denied = await h.call(
                "GET",
                "/tender-settlements/stale?olderThanMinutes=15",
            );
            assert.equal(denied.status, 403);

            h.scopes = ["plugins:admin"];
            const res = await h.call(
                "GET",
                "/tender-settlements/stale?olderThanMinutes=15",
            );
            assert.equal(res.status, 200);
            assert.equal(res.body.settlements.length, 2);
            assert.equal(res.body.settlements[0].orderId, "o-older-amb");
            assert.equal(res.body.settlements[0].state, "ambiguous");

            const asked = await h.call(
                "GET",
                "/tender-settlements/stale?states=authorized&olderThanMinutes=15",
            );
            assert.deepEqual(
                asked.body.settlements.map(
                    (s: { orderId: string }) => s.orderId,
                ),
                ["o-old-auth"],
            );
            for (const bad of [
                "olderThanMinutes=x",
                "limit=0",
                "states=nope",
            ]) {
                const r = await h.call(
                    "GET",
                    `/tender-settlements/stale?${bad}`,
                );
                assert.equal(r.status, 400, bad);
            }
        });
    });

    describe("staff refund claims", () => {
        /** A host where the paying plugin has been unloaded. */
        const unloaded = () =>
            new TessellatePluginRegistry(
                new PaymentProcessorRegistry(),
                new PluginTenderRegistry(),
            );

        const caller = {
            principal: {
                kind: "user",
                id: "test-cashier",
                display_name: "Test Cashier",
                roles: ["cashier"],
                scopes: [],
                location_ids: "all",
            },
        } as never;

        it("does not call reverse twice when the first reverse answers after the deadline", async () => {
            const id = await h.createOrder();
            assert.equal((await h.pay(id)).status, 200);
            const calls: string[] = [];
            h.behaviour.reverse = async (reference) => {
                calls.push(reference);
                await wait(150);
                h.reversed.push(reference);
            };

            const first = await refundPluginTenderOrder(
                id,
                h.registry,
                caller,
                40,
            );
            assert.equal(first.ok, false);
            assert.equal(!first.ok && first.code, "reverse_failed");
            assert.equal(await stateOf(id, "tab-42"), "ambiguous");

            // Still running: a second refund must not reach the plugin.
            const during = await refundPluginTenderOrder(
                id,
                h.registry,
                caller,
                40,
            );
            assert.equal(!during.ok && during.code, "refund_in_progress");
            assert.deepEqual(calls, ["tab-42"]);

            await wait(220);
            assert.equal(await stateOf(id, "tab-42"), "reversed");
            assert.deepEqual(h.reversed, ["tab-42"]);

            // The retry reconciles the marker and the cancellation, without
            // asking the plugin again.
            const retry = await refundPluginTenderOrder(
                id,
                h.registry,
                caller,
                40,
            );
            assert.equal(retry.ok, true);
            assert.equal((await getOrderById(id))?.state, "CANCELED");
            assert.deepEqual(calls, ["tab-42"]);
            assert.deepEqual(h.reversed, ["tab-42"]);
        });

        it("refuses a second refund while the first reverse is unresolved, and gives up the claim when the plugin says it cannot undo", async () => {
            const id = await h.createOrder();
            assert.equal((await h.pay(id)).status, 200);
            h.behaviour.reverse = async () => {
                throw new Error("ledger offline");
            };
            const failed = await refundPluginTenderOrder(
                id,
                h.registry,
                caller,
                200,
            );
            assert.equal(!failed.ok && failed.code, "reverse_failed");
            // An explicit failure releases the claim: the order is still paid.
            assert.equal(await stateOf(id, "tab-42"), "completed");
            assert.equal((await getOrderById(id))?.state, "COMPLETED");

            h.behaviour.reverse = async (reference) => {
                h.reversed.push(reference);
            };
            const retry = await refundPluginTenderOrder(
                id,
                h.registry,
                caller,
                200,
            );
            assert.equal(retry.ok, true);
            assert.deepEqual(h.reversed, ["tab-42"]);
            assert.equal(await stateOf(id, "tab-42"), "reversed");
        });

        it("logs a reverse that rejects after it timed out and leaves the refund unresolved", async () => {
            const id = await h.createOrder();
            assert.equal((await h.pay(id)).status, 200);
            h.behaviour.reverse = async () => {
                await wait(120);
                throw new Error("ledger went away");
            };
            const logged = mock.method(Logger.prototype, "error");
            try {
                const first = await refundPluginTenderOrder(
                    id,
                    h.registry,
                    caller,
                    30,
                );
                assert.equal(!first.ok && first.code, "reverse_failed");
                await wait(250);
                const late = logged.mock.calls.find((c) =>
                    String(c.arguments[0]).includes(
                        "failed after it timed out",
                    ),
                );
                assert.ok(late, "the late failure is logged");
                assert.match(
                    String((late.arguments[1] as Error).message),
                    /ledger went away/,
                );
            } finally {
                logged.mock.restore();
            }
            assert.equal(await stateOf(id, "tab-42"), "ambiguous");
            assert.equal((await getOrderById(id))?.state, "COMPLETED");
        });

        it("finishes an already reversed refund after the plugin is unloaded, without calling it", async () => {
            const id = await h.createOrder();
            assert.equal((await h.pay(id)).status, 200);
            await drizzleDB
                .update(table)
                .set({ state: "reversed" })
                .where(eq(table.orderId, id));

            const res = await refundPluginTenderOrder(
                id,
                unloaded(),
                caller,
                200,
            );

            assert.equal(res.ok, true);
            assert.equal((await getOrderById(id))?.state, "CANCELED");
            assert.deepEqual(h.reversed, []);
        });

        it("refuses with tender_unavailable and releases the claim when the plugin is unloaded and must reverse", async () => {
            const id = await h.createOrder();
            assert.equal((await h.pay(id)).status, 200);

            const res = await refundPluginTenderOrder(
                id,
                unloaded(),
                caller,
                200,
            );

            assert.equal(!res.ok && res.code, "tender_unavailable");
            assert.equal(await stateOf(id, "tab-42"), "completed");
            assert.equal((await getOrderById(id))?.state, "COMPLETED");
        });

        it("claims a refund once, and also for an order paid before settlements were recorded", async () => {
            const key = {
                orderId: "legacy",
                tenderId: "acme-tab",
                reference: "old",
            };
            assert.equal(await claimRefund(key), "claimed");
            assert.equal(await claimRefund(key), "busy");
            await put("o-2", "done", "reversed", 0);
            assert.equal(
                await claimRefund({
                    orderId: "o-2",
                    tenderId: "acme-tab",
                    reference: "done",
                }),
                "reversed",
            );
        });
    });
});
