import "@/test/localProvider";
import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { sql } from "drizzle-orm";
import { drizzleDB } from "@/services/db/postgres";
import { getOrderById } from "@/services/db/orders";
import { getDashboardSummary } from "@/services/dashboard";
import { setActiveProvider } from "@/services/providers";
import { LOC, useTenderHarness } from "@/test/tenderHarness";

describe("plugin tenders: reversal, reports and provider support", () => {
    const h = useTenderHarness();

    describe("totals and reports", () => {
        it("keeps the tender out of cash: its own type and label line, no cash details", async () => {
            const a = await h.createOrder();
            const b = await h.createOrder();
            assert.equal((await h.pay(a)).status, 200);
            assert.equal(
                (
                    await h.call("POST", `/orders/${b}/pay-cash`, {
                        amountTendered: "1000",
                    })
                ).status,
                200,
            );

            const summary = await getDashboardSummary({
                from: new Date(Date.now() - 3600_000),
                to: new Date(Date.now() + 3600_000),
                locationIds: [LOC],
            });
            const lines = summary.paymentMethods.map((p) => [
                p.type,
                p.tenderId,
                p.label,
                p.count,
                p.total.amount,
            ]);
            assert.deepEqual(
                lines.sort((x, y) => String(x[0]).localeCompare(String(y[0]))),
                [
                    ["ACCOUNT", "acme-tab", "House tab", 1, "700"],
                    ["CASH", null, null, 1, "700"],
                ],
            );
            assert.equal(summary.totals?.salesTotal.amount, "1400");

            const listed = await h.call(
                "GET",
                `/orders/physical?location_id=${LOC}&tender_type=CASH`,
            );
            assert.equal(listed.status, 200);
            assert.deepEqual(
                listed.body.orders.map((o: { id: string }) => o.id),
                [b],
            );
        });
    });

    describe("dashboard grouping", () => {
        it("shows one line per tender id, with the newest label, when a label changed within the window", async () => {
            const a = await h.createOrder();
            const b = await h.createOrder();
            assert.equal((await h.pay(a)).status, 200);
            assert.equal((await h.pay(b)).status, 200);
            // The plugin renamed the tender between the two payments.
            await drizzleDB.execute(sql`
                UPDATE "tessellate-orders"
                SET tenders = jsonb_set(tenders, '{0,pluginTender,label}', '"Member tab"')
                WHERE reference_id = ${b}`);

            const summary = await getDashboardSummary({
                from: new Date(Date.now() - 3600_000),
                to: new Date(Date.now() + 3600_000),
                locationIds: [LOC],
            });
            const lines = summary.paymentMethods.filter(
                (p) => p.tenderId === "acme-tab",
            );
            assert.equal(lines.length, 1);
            assert.equal(lines[0].label, "Member tab");
            assert.equal(lines[0].count, 2);
            assert.equal(lines[0].total.amount, "1400");
        });
    });

    describe("cancel and refund", () => {
        it("calls reverse when staff cancel a paid order, and ends it CANCELED", async () => {
            const id = await h.createOrder();
            assert.equal((await h.pay(id)).status, 200);

            const res = await h.cancel(id);

            assert.equal(res.status, 200, JSON.stringify(res.body));
            assert.equal(res.body.state, "CANCELED");
            assert.deepEqual(h.reversed, ["tab-42"]);
            // The plugin sees the staff member who cancelled, not a null caller.
            const [call] = h.reverseCalls;
            assert.equal(call.ctx.principal?.id, "test-cashier");
            assert.equal(call.ctx.session.deviceId, "host");
            const row = await getOrderById(id);
            assert.equal(row?.state, "CANCELED");
            const tender = (
                row?.tenders as { pluginTender: { reversedAt?: string } }[]
            )[0];
            assert.ok(tender.pluginTender.reversedAt);

            // A second cancel does not reverse again.
            assert.equal((await h.cancel(id)).status, 200);
            assert.deepEqual(h.reversed, ["tab-42"]);
        });

        it("keeps the order paid when reverse fails, and a retry reverses it", async () => {
            const id = await h.createOrder();
            assert.equal((await h.pay(id)).status, 200);
            h.behaviour.reverse = async () => {
                throw new Error("ledger down");
            };

            const failed = await h.cancel(id);

            assert.equal(failed.status, 502);
            assert.equal(failed.body.code, "reverse_failed");
            assert.equal((await getOrderById(id))?.state, "COMPLETED");

            h.behaviour.reverse = async (reference) => {
                h.reversed.push(reference);
            };
            assert.equal((await h.cancel(id)).status, 200);
            assert.deepEqual(h.reversed, ["tab-42"]);
        });

        it("still refuses to cancel a cash-paid order", async () => {
            const id = await h.createOrder();
            await h.call("POST", `/orders/${id}/pay-cash`, {
                amountTendered: "1000",
            });
            const res = await h.cancel(id);
            assert.equal(res.status, 409);
            assert.equal(res.body.code, "order_not_cancellable");
            assert.deepEqual(h.reversed, []);
        });
    });

    describe("provider support", () => {
        afterEach(async () => {
            await setActiveProvider("local");
        });

        it("lists the tenders on Square, with only orders:write (see pluginTendersSquare.test.ts)", async () => {
            h.scopes = ["orders:write"];
            await setActiveProvider("square");
            const res = await h.call("GET", "/orders/tenders");
            assert.equal(res.status, 200);
            assert.equal(res.body.tenders.length, 1);
        });

        it("lists them again after switching back to the local provider", async () => {
            await setActiveProvider("square");
            await setActiveProvider("local");
            const res = await h.call("GET", "/orders/tenders");
            assert.equal(res.body.tenders.length, 1);
        });

        it("charges nothing on Square when Square cannot be reached to check the order", async () => {
            // Not connected to Square, so the check before the charge fails.
            const id = await h.createOrder();
            await setActiveProvider("square");
            const res = await h.pay(id);
            assert.equal(res.status, 502);
            assert.equal(res.body.code, "provider_unavailable");
            assert.equal(h.authorizeCalls.length, 0);
        });
    });
});
