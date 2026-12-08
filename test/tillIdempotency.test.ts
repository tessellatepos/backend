import "@/test/localProvider";
import { after, before, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import express from "express";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { ordersv1Endpoint } from "@/endpoints/v1/orders";
import { drizzleDB } from "@/services/db/postgres";
import { getRedisClient } from "@/services/redis";
import { ordersTable } from "@/services/db/schema";
import { closeTestDb, setupTestDb, truncate } from "@/test/db";
import { TessellatePluginRegistry } from "@/utils/registry/plugin/pluginRegistry";

const LOC = "LOC-CASH";

// Shape of an order as a local till sends it to POST /orders/create.
const order = {
    locationId: LOC,
    discounts: [],
    lineItems: [
        {
            name: "Tea",
            quantity: 2,
            priceMoney: { amount: "350", currency: "CAD" },
        },
    ],
};

describe("Idempotency-Key on the till order create", () => {
    let server: Server;
    let base: string;

    before(async () => {
        await setupTestDb();
        const app = express();
        app.use(express.json());
        app.use((req, _res, next) => {
            req.principal = {
                kind: "user",
                id: "test-cashier",
                display_name: "Test Cashier",
                roles: ["cashier"],
                scopes: ["orders:write"],
                location_ids: "all",
            } as typeof req.principal;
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
        await (await getRedisClient())?.quit();
    });

    beforeEach(async () => {
        await truncate("tessellate-orders");
    });

    async function call(
        method: string,
        path: string,
        body?: unknown,
        key?: string,
    ) {
        const res = await fetch(base + path, {
            method,
            headers: {
                "content-type": "application/json",
                ...(key ? { "idempotency-key": key } : {}),
            },
            body: body === undefined ? undefined : JSON.stringify(body),
        });
        const text = await res.text();
        return {
            status: res.status,
            replayed: res.headers.get("idempotent-replayed"),
            body: text ? JSON.parse(text) : undefined,
        };
    }

    const newKey = () => `k-${crypto.randomUUID()}`;

    it("returns the first order for a retry with the same key and body", async () => {
        const key = newKey();

        const first = await call("POST", "/orders/create", order, key);
        const retry = await call("POST", "/orders/create", order, key);

        assert.equal(first.status, 200, JSON.stringify(first.body));
        assert.equal(retry.status, 200);
        assert.equal(retry.replayed, "true");
        assert.equal(retry.body.id, first.body.id);
        const count = await drizzleDB.select().from(ordersTable);
        assert.equal(count.length, 1, "the retry must not make a second order");
    });

    it("refuses the same key with a different body (422)", async () => {
        const key = newKey();
        await call("POST", "/orders/create", order, key);

        const other = await call(
            "POST",
            "/orders/create",
            { ...order, lineItems: [{ ...order.lineItems[0], quantity: 3 }] },
            key,
        );

        assert.equal(other.status, 422, JSON.stringify(other.body));
    });

    it("makes separate orders without a key or with different keys", async () => {
        const a = await call("POST", "/orders/create", order);
        const b = await call("POST", "/orders/create", order);
        const c = await call("POST", "/orders/create", order, newKey());

        assert.notEqual(a.body.id, b.body.id);
        assert.notEqual(b.body.id, c.body.id);
    });

    it("rejects a malformed key with 400", async () => {
        const res = await call("POST", "/orders/create", order, "bad key");
        assert.equal(res.status, 400);
    });
});
