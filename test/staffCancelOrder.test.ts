import "@/test/localProvider";
import { after, before, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import express from "express";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { ordersv1Endpoint } from "@/endpoints/v1/orders";
import { paymentsv1Endpoint } from "@/endpoints/v1/payments";
import { getOrderById } from "@/services/db/orders";
import { getRedisClient } from "@/services/redis";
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

describe("staff cancel of an unpaid till order", () => {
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
                scopes: ["orders:write", "payments:write"],
                location_ids: "all",
            } as typeof req.principal;
            next();
        });
        app.locals.pluginRegistry = new TessellatePluginRegistry();
        app.use("/orders", ordersv1Endpoint.router);
        app.use("/payments", paymentsv1Endpoint.router);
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

    async function call(method: string, path: string, body?: unknown) {
        const res = await fetch(base + path, {
            method,
            headers: { "content-type": "application/json" },
            body: body === undefined ? undefined : JSON.stringify(body),
        });
        const text = await res.text();
        return {
            status: res.status,
            body: text ? JSON.parse(text) : undefined,
        };
    }

    async function createOrder(): Promise<string> {
        const res = await call("POST", "/orders/create", order);
        assert.equal(res.status, 200);
        return res.body.id as string;
    }

    const cancel = (id: string) =>
        call("POST", `/payments/orders/${id}/cancel`);

    it("cancels an unpaid open order for staff, without a gateway credential", async () => {
        const id = await createOrder();

        const res = await cancel(id);

        assert.equal(res.status, 200, JSON.stringify(res.body));
        assert.equal(res.body.state, "CANCELED");
        assert.equal((await getOrderById(id))?.state, "CANCELED");
    });

    it("refuses to cancel a paid order with 409", async () => {
        const id = await createOrder();
        await call("POST", `/orders/${id}/pay-cash`, {
            amountTendered: "1000",
        });

        const res = await cancel(id);

        assert.equal(res.status, 409, JSON.stringify(res.body));
        assert.equal((await getOrderById(id))?.state, "COMPLETED");
    });

    it("answers 404 for an unknown order", async () => {
        assert.equal((await cancel("nope")).status, 404);
    });
});
