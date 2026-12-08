import "@/test/localProvider";
import { after, before, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import express from "express";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import type { Principal, Scope } from "@tessellatepos/sdk";
import { ordersv1Endpoint } from "@/endpoints/v1/orders";
import { pool } from "@/services/db/postgres";
import { closeTestDb, setupTestDb, truncate } from "@/test/db";
import { TessellatePluginRegistry } from "@/utils/registry/plugin/pluginRegistry";

interface HeaderAuth {
    scopes?: Scope[];
    locationIds?: string[] | "all";
    kind?: Principal["kind"];
    id?: string;
    unauthenticated?: boolean;
}

const makeOrderBody = (
    locationId: string,
    extra: Record<string, unknown> = {},
) => ({
    locationId,
    discounts: [],
    lineItems: [
        {
            name: "Coffee",
            quantity: 1,
            priceMoney: { amount: "450", currency: "CAD" },
        },
    ],
    ...extra,
});

describe("physical transactions (GET /orders/physical & device_id)", () => {
    let server: Server;
    let base: string;

    before(async () => {
        await setupTestDb();
        const app = express();
        app.use(express.json());
        app.use((req, _res, next) => {
            if (req.header("x-test-unauth") === "1") {
                req.principal = null;
                next();
                return;
            }
            const scopesHeader = req.header("x-test-scopes");
            const locHeader = req.header("x-test-locations");
            const kind =
                (req.header("x-test-kind") as Principal["kind"] | undefined) ??
                "user";
            const id = req.header("x-test-id") ?? "test-staff";
            req.principal = {
                kind,
                id,
                display_name: "Test Caller",
                roles: kind === "device" ? [] : ["manager"],
                scopes: scopesHeader
                    ? (scopesHeader.split(",").filter(Boolean) as Scope[])
                    : ["orders:read", "orders:write"],
                location_ids:
                    locHeader && locHeader !== "all"
                        ? locHeader.split(",").filter(Boolean)
                        : "all",
            };
            next();
        });
        app.locals.pluginRegistry = new TessellatePluginRegistry();
        app.use("/orders", ordersv1Endpoint.router);
        server = await new Promise((resolve) => {
            const s = app.listen(0, "127.0.0.1", () => resolve(s));
        });
        base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    });

    after(async () => {
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
        await closeTestDb();
    });

    beforeEach(async () => {
        await truncate("tessellate-online-payments", "tessellate-orders");
    });

    async function call(
        method: string,
        path: string,
        body?: unknown,
        auth: HeaderAuth = {},
    ) {
        const headers: Record<string, string> = {
            "content-type": "application/json",
        };
        if (auth.unauthenticated) headers["x-test-unauth"] = "1";
        if (auth.scopes) headers["x-test-scopes"] = auth.scopes.join(",");
        if (auth.locationIds) {
            headers["x-test-locations"] =
                auth.locationIds === "all" ? "all" : auth.locationIds.join(",");
        }
        if (auth.kind) headers["x-test-kind"] = auth.kind;
        if (auth.id) headers["x-test-id"] = auth.id;

        const res = await fetch(base + path, {
            method,
            headers,
            body: body === undefined ? undefined : JSON.stringify(body),
        });
        const text = await res.text();
        return {
            status: res.status,
            body: text ? JSON.parse(text) : undefined,
        };
    }

    async function seedOrderRow(row: {
        referenceId: string;
        locationId: string;
        deviceId?: string | null;
        sourceName?: string | null;
        createdByCredential?: string | null;
        state?: string;
        tenders?: unknown[] | null;
        createdAt: string;
    }) {
        await pool.query(
            `INSERT INTO "tessellate-orders" (
                id, location_id, reference_id, source_name, device_id,
                created_by_credential, discounts, tenders, state, created_at,
                updated_at, total_money
            ) VALUES (
                $1::text, $2, $1::varchar, $3, $4,
                $5, '[]'::jsonb, $6::jsonb, $7, $8::timestamptz,
                $8::timestamptz, '{"amount":"450","currency":"CAD"}'::jsonb
            )`,
            [
                row.referenceId,
                row.locationId,
                row.sourceName ?? null,
                row.deviceId ?? null,
                row.createdByCredential ?? null,
                row.tenders ? JSON.stringify(row.tenders) : null,
                row.state ?? "COMPLETED",
                row.createdAt,
            ],
        );
    }

    it("enforces authentication, orders:read scope, and location pinning", async () => {
        assert.equal(
            (
                await call("GET", "/orders/physical", undefined, {
                    unauthenticated: true,
                })
            ).status,
            401,
        );
        assert.equal(
            (
                await call("GET", "/orders/physical", undefined, {
                    scopes: ["catalog:read"],
                })
            ).status,
            403,
        );
        assert.equal(
            (
                await call(
                    "GET",
                    "/orders/physical?location_id=L2",
                    undefined,
                    {
                        scopes: ["orders:read"],
                        locationIds: ["L1"],
                    },
                )
            ).status,
            403,
        );

        await seedOrderRow({
            referenceId: "ord-l1",
            locationId: "L1",
            deviceId: "dev-1",
            createdAt: "2026-12-01T10:00:00.000Z",
        });
        await seedOrderRow({
            referenceId: "ord-l2",
            locationId: "L2",
            deviceId: "dev-2",
            createdAt: "2026-12-01T11:00:00.000Z",
        });

        const pinned = await call("GET", "/orders/physical", undefined, {
            scopes: ["orders:read"],
            locationIds: ["L1"],
        });
        assert.equal(pinned.status, 200);
        assert.deepEqual(
            pinned.body.orders.map(
                (o: { referenceId: string }) => o.referenceId,
            ),
            ["ord-l1"],
        );

        const allLocs = await call(
            "GET",
            "/orders/physical?location_id=all",
            undefined,
            { scopes: ["orders:read"], locationIds: "all" },
        );
        assert.equal(allLocs.status, 200);
        assert.deepEqual(
            allLocs.body.orders.map(
                (o: { referenceId: string }) => o.referenceId,
            ),
            ["ord-l2", "ord-l1"],
        );
    });

    it("excludes credential-created orders and orders with online payment attempts", async () => {
        await seedOrderRow({
            referenceId: "phys-1",
            locationId: "L1",
            deviceId: "dev-1",
            state: "COMPLETED",
            tenders: [
                {
                    id: "t1",
                    type: "CASH",
                    locationId: "L1",
                    transactionId: "phys-1",
                },
            ],
            createdAt: "2026-12-01T12:00:00.000Z",
        });
        await seedOrderRow({
            referenceId: "online-cred",
            locationId: "L1",
            createdByCredential: "cred-web",
            state: "COMPLETED",
            createdAt: "2026-12-01T12:01:00.000Z",
        });
        await seedOrderRow({
            referenceId: "invoiced-till",
            locationId: "L1",
            deviceId: "dev-1",
            state: "OPEN",
            createdAt: "2026-12-01T12:02:00.000Z",
        });
        await pool.query(
            `INSERT INTO "tessellate-online-payments" (
                id, order_reference, processor_id, kind, external_id, status, amount
            ) VALUES (
                'op-1', 'invoiced-till', 'square', 'invoice', 'ext-1', 'sent',
                '{"amount":"450","currency":"CAD"}'::jsonb
            )`,
        );

        const res = await call("GET", "/orders/physical");
        assert.equal(res.status, 200);
        assert.deepEqual(
            res.body.orders.map((o: { referenceId: string }) => o.referenceId),
            ["phys-1"],
        );
    });

    it("filters by location, device, tender_type, state, and date range", async () => {
        await seedOrderRow({
            referenceId: "o-cash-done",
            locationId: "L1",
            deviceId: "dev-a",
            state: "COMPLETED",
            tenders: [
                {
                    id: "t1",
                    type: "CASH",
                    locationId: "L1",
                    transactionId: "o-cash-done",
                },
            ],
            createdAt: "2026-12-01T10:00:00.000Z",
        });
        await seedOrderRow({
            referenceId: "o-card-done",
            locationId: "L1",
            deviceId: "dev-b",
            state: "COMPLETED",
            tenders: [
                {
                    id: "t2",
                    type: "CARD",
                    locationId: "L1",
                    transactionId: "o-card-done",
                    cardDetails: {
                        status: "CAPTURED",
                        card: {
                            cardBrand: "VISA",
                            last4: "4242",
                            expMonth: 12,
                            expYear: 2030,
                        },
                        entryMethod: "EMV",
                    },
                },
            ],
            createdAt: "2026-12-02T10:00:00.000Z",
        });
        await seedOrderRow({
            referenceId: "o-open",
            locationId: "L1",
            deviceId: "dev-a",
            state: "OPEN",
            tenders: null,
            createdAt: "2026-12-03T10:00:00.000Z",
        });
        await seedOrderRow({
            referenceId: "o-canceled",
            locationId: "L2",
            deviceId: "dev-b",
            state: "CANCELED",
            tenders: [],
            createdAt: "2026-12-04T10:00:00.000Z",
        });

        // Default returns every state across all locations
        const all = await call("GET", "/orders/physical");
        assert.equal(all.status, 200);
        assert.deepEqual(
            all.body.orders.map((o: { referenceId: string }) => o.referenceId),
            ["o-canceled", "o-open", "o-card-done", "o-cash-done"],
        );

        // Location filter
        const loc1 = await call("GET", "/orders/physical?location_id=L1");
        assert.deepEqual(
            loc1.body.orders.map((o: { referenceId: string }) => o.referenceId),
            ["o-open", "o-card-done", "o-cash-done"],
        );

        // Device filter
        const devA = await call("GET", "/orders/physical?device_id=dev-a");
        assert.deepEqual(
            devA.body.orders.map((o: { referenceId: string }) => o.referenceId),
            ["o-open", "o-cash-done"],
        );

        // Tender type filter
        const card = await call("GET", "/orders/physical?tender_type=CARD");
        assert.deepEqual(
            card.body.orders.map((o: { referenceId: string }) => o.referenceId),
            ["o-card-done"],
        );

        // State filter
        const canceled = await call("GET", "/orders/physical?state=CANCELED");
        assert.deepEqual(
            canceled.body.orders.map(
                (o: { referenceId: string }) => o.referenceId,
            ),
            ["o-canceled"],
        );

        // Date range filter
        const range = await call(
            "GET",
            "/orders/physical?from=2026-12-02T00:00:00.000Z&to=2026-12-03T23:59:59.000Z",
        );
        assert.deepEqual(
            range.body.orders.map(
                (o: { referenceId: string }) => o.referenceId,
            ),
            ["o-open", "o-card-done"],
        );

        // Validation errors
        assert.equal(
            (await call("GET", "/orders/physical?tender_type=CRYPTO")).status,
            400,
        );
        assert.equal(
            (await call("GET", "/orders/physical?state=UNKNOWN")).status,
            400,
        );
        assert.equal(
            (await call("GET", "/orders/physical?from=not-a-date")).status,
            400,
        );
        assert.equal(
            (await call("GET", "/orders/physical?to=not-a-date")).status,
            400,
        );
        assert.equal(
            (
                await call(
                    "GET",
                    "/orders/physical?location_id=L1&location_id=L2",
                )
            ).status,
            400,
        );
        assert.equal(
            (await call("GET", "/orders/physical?device_id=a&device_id=b"))
                .status,
            400,
        );
        assert.equal(
            (
                await call(
                    "GET",
                    "/orders/physical?tender_type=CASH&tender_type=CARD",
                )
            ).status,
            400,
        );
        assert.equal(
            (await call("GET", "/orders/physical?state=OPEN&state=COMPLETED"))
                .status,
            400,
        );
    });

    it("paginates newest first with keyset cursor", async () => {
        for (let i = 1; i <= 5; i++) {
            await seedOrderRow({
                referenceId: `p-${i}`,
                locationId: "L1",
                deviceId: "dev-1",
                createdAt: `2026-12-0${i}T10:00:00.000Z`,
            });
        }

        const p1 = await call("GET", "/orders/physical?limit=2");
        assert.equal(p1.status, 200);
        assert.deepEqual(
            p1.body.orders.map((o: { referenceId: string }) => o.referenceId),
            ["p-5", "p-4"],
        );
        assert.ok(p1.body.next_cursor);

        const p2 = await call(
            "GET",
            `/orders/physical?limit=2&cursor=${encodeURIComponent(p1.body.next_cursor)}`,
        );
        assert.deepEqual(
            p2.body.orders.map((o: { referenceId: string }) => o.referenceId),
            ["p-3", "p-2"],
        );
        assert.ok(p2.body.next_cursor);

        const p3 = await call(
            "GET",
            `/orders/physical?limit=2&cursor=${encodeURIComponent(p2.body.next_cursor)}`,
        );
        assert.deepEqual(
            p3.body.orders.map((o: { referenceId: string }) => o.referenceId),
            ["p-1"],
        );
        assert.equal(p3.body.next_cursor, null);

        assert.equal(
            (await call("GET", "/orders/physical?cursor=invalid")).status,
            400,
        );
    });

    it("writes device_id on create, pay-cash, and terminal checkout", async () => {
        // 1. Create with source_name fallback
        const createdFromSource = await call(
            "POST",
            "/orders/create",
            makeOrderBody("L1", {
                source: { name: "Tessellate POS - From Device:dev-src" },
            }),
        );
        assert.equal(createdFromSource.status, 200);
        assert.equal(createdFromSource.body.deviceId, "dev-src");

        // 2. Create as authenticated device principal
        const createdAsDevice = await call(
            "POST",
            "/orders/create",
            makeOrderBody("L1"),
            { kind: "device", id: "dev-auth", locationIds: ["L1"] },
        );
        assert.equal(createdAsDevice.status, 200);
        assert.equal(createdAsDevice.body.deviceId, "dev-auth");

        // 3. Create without device, then pay-cash with body.deviceId
        const cashOrder = await call(
            "POST",
            "/orders/create",
            makeOrderBody("L1"),
        );
        assert.equal(cashOrder.status, 200);
        assert.equal(cashOrder.body.deviceId, undefined);

        const paidCash = await call(
            "POST",
            `/orders/${cashOrder.body.referenceId}/pay-cash`,
            { amountTendered: "500", deviceId: "dev-cash" },
        );
        assert.equal(paidCash.status, 200);
        assert.equal(paidCash.body.order.deviceId, "dev-cash");

        // 4. Create without device, then terminal checkout with body.deviceId
        const termOrder = await call(
            "POST",
            "/orders/create",
            makeOrderBody("L1"),
        );
        assert.equal(termOrder.status, 200);
        const termCheckout = await call(
            "POST",
            `/orders/${termOrder.body.referenceId}/checkout`,
            { deviceId: "dev-term" },
        );
        assert.equal(termCheckout.status, 200);

        // 5. Create as device principal, then checkout without body.deviceId:
        // must preserve the originating till's device_id.
        const preserveOrder = await call(
            "POST",
            "/orders/create",
            makeOrderBody("L1"),
            { kind: "device", id: "dev-origin", locationIds: ["L1"] },
        );
        assert.equal(preserveOrder.status, 200);
        const preserveCheckout = await call(
            "POST",
            `/orders/${preserveOrder.body.referenceId}/checkout`,
            {},
        );
        assert.equal(preserveCheckout.status, 200);

        const list = await call("GET", "/orders/physical?location_id=L1");
        assert.equal(list.status, 200);
        const byRef = new Map(
            list.body.orders.map(
                (o: { referenceId: string; deviceId?: string }) => [
                    o.referenceId,
                    o.deviceId,
                ],
            ),
        );
        assert.equal(byRef.get(createdFromSource.body.referenceId), "dev-src");
        assert.equal(byRef.get(createdAsDevice.body.referenceId), "dev-auth");
        assert.equal(byRef.get(cashOrder.body.referenceId), "dev-cash");
        assert.equal(byRef.get(termOrder.body.referenceId), "dev-term");
        assert.equal(byRef.get(preserveOrder.body.referenceId), "dev-origin");
    });
});
