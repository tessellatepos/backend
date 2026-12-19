import { after, before, beforeEach } from "node:test";
import assert from "node:assert/strict";
import express from "express";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { eq } from "drizzle-orm";
import {
    defineTender,
    events,
    hooks,
    type TenderAuthorizeRequest,
    type TenderReverseRequest,
    type TenderAuthorizeResult,
} from "@tessellatepos/plugin-sdk/server";
import {
    PluginColumnType,
    type PluginManifest,
} from "@tessellatepos/plugin-sdk";
import { ordersv1Endpoint } from "@/endpoints/v1/orders";
import { paymentsv1Endpoint } from "@/endpoints/v1/payments";
import { tenderSettlementsv1Endpoint } from "@/endpoints/v1/tenderSettlements";
import { drizzleDB } from "@/services/db/postgres";
import { ordersTable } from "@/services/db/schema";
import { Plugin } from "@/plugin/plugin";
import { grantedPermissions } from "@/plugin/lifecycle/manifest";
import { PaymentProcessorRegistry } from "@/services/processors/registry";
import { PluginTenderRegistry } from "@/services/tenders/registry";
import { getRedisClient } from "@/services/redis";
import { closeTestDb, setupTestDb, truncate } from "@/test/db";
import { TessellatePluginRegistry } from "@/utils/registry/plugin/pluginRegistry";

export const LOC = "LOC-TENDER";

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

/** What the fake plugin tender does; tests change it per case. */
export interface TenderBehaviour {
    authorize: (req: TenderAuthorizeRequest) => Promise<TenderAuthorizeResult>;
    reverse: (reference: string) => Promise<void>;
}

/** The fake plugin, and what tests assert on (reset per test). */
export interface TenderHarness {
    registry: TessellatePluginRegistry;
    tenders: PluginTenderRegistry;
    authorizeCalls: TenderAuthorizeRequest[];
    reverseCalls: TenderReverseRequest[];
    reversed: string[];
    completedEvents: string[];
    completedContexts: { principal?: { id?: string } | null }[];
    gateMethods: string[];
    /** The scopes of the signed-in test cashier; all three unless a test narrows them. */
    scopes: string[];
    block: string | null;
    behaviour: TenderBehaviour;
    call(
        method: string,
        path: string,
        body?: unknown,
    ): Promise<{ status: number; body: any }>; // eslint-disable-line @typescript-eslint/no-explicit-any -- tests inspect arbitrary JSON
    createOrder(): Promise<string>;
    pay(id: string, body?: unknown): ReturnType<TenderHarness["call"]>;
    cancel(id: string): ReturnType<TenderHarness["call"]>;
}

const approve = async (): Promise<TenderAuthorizeResult> => ({
    ok: true,
    reference: "tab-42",
});

/**
 * Registers before/after/beforeEach hooks (call it inside a `describe`)
 * that serve the orders and payments routers over HTTP with a fake "acme"
 * plugin tender, "acme-tab" (ACCOUNT), against the test database.
 * @returns the live harness; its recordings are reset before each test
 */
export function useTenderHarness(): TenderHarness {
    let server: Server;
    let base: string;
    const h = {} as TenderHarness;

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
                scopes: h.scopes,
                location_ids: "all",
            } as typeof req.principal;
            next();
        });
        h.tenders = new PluginTenderRegistry();
        h.registry = new TessellatePluginRegistry(
            new PaymentProcessorRegistry(),
            h.tenders,
        );
        const manifest = {
            name: "acme",
            version: "1.0.0",
            engines: { tessellate: "0.0.3-alpha" },
            tessellate: { permissions: ["TENDER", "ORDER"] },
        } as unknown as PluginManifest;
        const plugin = new Plugin(manifest, grantedPermissions(manifest));
        plugin.register(
            "tender",
            defineTender({
                id: "acme-tab",
                label: "House tab",
                type: "ACCOUNT",
                authorize: (req) => {
                    h.authorizeCalls.push(req);
                    return h.behaviour.authorize(req);
                },
                reverse: async (req) => {
                    h.reverseCalls.push(req);
                    await h.behaviour.reverse(req.reference);
                },
            }),
        );
        plugin.register("database", {
            tables: [
                {
                    name: "ledger",
                    columns: [
                        {
                            name: "id",
                            type: PluginColumnType.INTEGER,
                            primaryKey: true,
                            autoIncrement: true,
                        },
                        { name: "memo", type: PluginColumnType.TEXT },
                    ],
                },
            ],
        });
        plugin.hook(hooks.beforePayment, (input) => {
            h.gateMethods.push(input.method);
            return h.block
                ? { ok: false, reason: h.block }
                : { ok: true, value: undefined };
        });
        plugin.on(events.paymentCompleted, (_order, method, ctx) => {
            h.completedEvents.push(method);
            h.completedContexts.push(ctx);
        });
        await h.registry.loadPlugin("acme", plugin);
        app.locals.pluginRegistry = h.registry;
        app.use("/orders", ordersv1Endpoint.router);
        app.use("/payments", paymentsv1Endpoint.router);
        app.use("/tender-settlements", tenderSettlementsv1Endpoint.router);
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
        await truncate("tessellate-orders", "tessellate-tender-settlements");
        h.authorizeCalls = [];
        h.reverseCalls = [];
        h.reversed = [];
        h.completedEvents = [];
        h.completedContexts = [];
        h.gateMethods = [];
        h.block = null;
        h.scopes = ["orders:read", "orders:write", "payments:write"];
        h.behaviour = {
            authorize: approve,
            reverse: async (reference) => {
                h.reversed.push(reference);
            },
        };
    });

    h.call = async (method, path, body) => {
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
    };

    h.createOrder = async () => {
        const res = await h.call("POST", "/orders/create", order);
        assert.equal(res.status, 200);
        // Set the customer directly: the create path checks the provider.
        await drizzleDB
            .update(ordersTable)
            .set({ customerId: "cust-1" })
            .where(eq(ordersTable.referenceId, res.body.id));
        return res.body.id as string;
    };

    h.pay = (id, body = { input: { pin: "1234" } }) =>
        h.call("POST", `/orders/${id}/pay-plugin/acme-tab`, body);

    h.cancel = (id) => h.call("POST", `/payments/orders/${id}/cancel`);

    return h;
}
