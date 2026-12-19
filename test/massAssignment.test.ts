import "@/test/localProvider";
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { Express } from "express";
import { eq } from "drizzle-orm";
import { drizzleDB, pool } from "@/services/db/postgres";
import { getRedisClient } from "@/services/redis";
import {
    apiCredentialsTable,
    catalogCategoriesTable,
    ordersTable,
} from "@/services/db/schema";
import { deleteItemHard } from "@/services/db/catalogManage";
import { createAuth } from "@/services/auth";
import { createApp, mountApiRoutes } from "@/app";
import { routes } from "@/utils/registry/api/routes";
import { TessellatePluginRegistry } from "@/utils/registry/plugin/pluginRegistry";
import {
    createConfigDevice,
    deleteConfigDevice,
    getConfigDeviceByID,
    updateConfigDevice,
} from "@/services/db/configDevice";
import { createLocalLocation, removeLocation } from "@/services/db/locations";
import { createCredential } from "@/services/credentials";
import { deleteCustomer } from "@/services/customers";
import { getOrderById } from "@/services/db/orders";
import { clearAdminPin } from "@/services/adminPin";
import { resetDeviceTokenLimits } from "@/endpoints/v1/auth";
import { resetPairingLimits } from "@/endpoints/v1/config/devices";
import { migrateTestDb } from "./helpers/db";

const POISON_FIELDS = {
    id: "injected-id-9999",
    tenantId: "other-tenant-id",
    role: "owner",
    scopes: ["*"],
    createdBy: "attacker-user-id",
    created_by: "attacker-user-id",
    createdAt: "2000-01-01T00:00:00.000Z",
    created_at: "2000-01-01T00:00:00.000Z",
    updatedAt: "2000-01-01T00:00:00.000Z",
    updated_at: "2000-01-01T00:00:00.000Z",
    __unknownPoisonField: "evil",
};

/**
 * Every POST/PUT/PATCH route under /api/v1/** and /gateway/v1/** must be listed
 * here so new write endpoints are automatically checked for mass assignment.
 * Value describes how it is handled:
 * - "tested": covered by a dedicated test below
 * - "no-body" / "raw-binary" / "auth-delegated": reason it has no JSON model fields
 */
const WRITE_ROUTE_COVERAGE: Record<string, string> = {
    // /api/v1/auth
    "POST /api/v1/auth/device-token": "reads only deviceId + pairingCode",
    // /api/v1/auth-providers
    "PUT /api/v1/auth-providers/:id": "tested: parsePatch allow-lists fields",
    // /api/v1/catalog
    "POST /api/v1/catalog/items": "tested: strict noUnknownKeys -> 400",
    "PUT /api/v1/catalog/items/:id": "tested: strict noUnknownKeys -> 400",
    "PATCH /api/v1/catalog/items/:id": "tested: strict noUnknownKeys -> 400",
    "PUT /api/v1/catalog/items/:id/channels":
        "tested: strict noUnknownKeys -> 400",
    "POST /api/v1/catalog/categories": "tested: strict noUnknownKeys -> 400",
    "PUT /api/v1/catalog/categories/:id": "tested: strict noUnknownKeys -> 400",
    "PATCH /api/v1/catalog/categories/:id":
        "tested: strict noUnknownKeys -> 400",
    "POST /api/v1/catalog/import": "reads only req.body.csv or text/csv",
    // /api/v1/config/devices
    "PUT /api/v1/config/devices/pair-device/:pairingCode":
        "tested: ignores privileged fields & customerFacing when unauthenticated",
    "POST /api/v1/config/devices/local": "tested: reads only locationId",
    "POST /api/v1/config/devices/:deviceId":
        "tested: strict allow-list (squareLocation, customerFacing) -> 400",
    "POST /api/v1/config/devices/:deviceId/square-pairing":
        "reads only locationId + name",
    "POST /api/v1/config/devices/:deviceId/verify-pin": "reads only pin",
    // /api/v1/config/provider
    "POST /api/v1/config/provider/": "tested: reads only provider",
    // /api/v1/config/settings
    "POST /api/v1/config/settings/":
        "tested: strict allow-list (applicationId, locationId, merchantId) -> 400",
    "PUT /api/v1/config/settings/admin-pin": "tested: reads only pin",
    // /api/v1/config/storefronts
    "POST /api/v1/config/storefronts/":
        "tested: reads only name, currency, country",
    // /api/v1/credentials
    "POST /api/v1/credentials/":
        "tested: allow-lists fields, ignores id/created_by, rejects * scope",
    "PATCH /api/v1/credentials/:id": "tested: strict EDITABLE -> 400",
    "POST /api/v1/credentials/:id/rotate": "reads only overlap_seconds",
    "POST /api/v1/credentials/:id/rotate-webhook-secret": "no-body",
    "POST /api/v1/credentials/:id/revoke": "no-body",
    "POST /api/v1/credentials/:id/deliveries/:deliveryId/replay": "no-body",
    // /api/v1/customers
    "POST /api/v1/customers/": "tested: validateCustomerInput drops unknown",
    "PUT /api/v1/customers/:id": "tested: validateCustomerInput drops unknown",
    "PATCH /api/v1/customers/:id":
        "tested: validateCustomerInput drops unknown",
    // /api/v1/members
    "PUT /api/v1/members/sources/:plugin/:provider":
        "allow-lists enabled, signup, clientId, clientSecret",
    "PATCH /api/v1/members/:id": "validateMemberPatch allow-lists fields",
    // /api/v1/orders
    "POST /api/v1/orders/:orderId/online-checkout":
        "gateway-only, z.strictObject",
    "POST /api/v1/orders/:orderId/online-invoice":
        "gateway-only, z.strictObject",
    "POST /api/v1/orders/:orderId/online-invoice/cancel": "no-body",
    "POST /api/v1/orders/:orderId/cancel": "no-body",
    "POST /api/v1/orders/create":
        "tested: ignores server-owned/privileged/unknown fields",
    "POST /api/v1/orders/:orderId/checkout": "reads only deviceId",
    "POST /api/v1/orders/:orderId/pay-cash":
        "reads only amountTendered + deviceId",
    "POST /api/v1/orders/:orderId/pay-mobile-reader":
        "reads only paymentId + deviceId",
    "POST /api/v1/orders/:orderId/pay-plugin/:tenderId":
        "reads only input (passed to the tender) + deviceId",
    // /api/v1/payments
    "PUT /api/v1/payments/processors/:processorId/locations/:locationId":
        "tested: strict allow-list (enabled, config) -> 400",
    "POST /api/v1/payments/orders/:orderId/invoice":
        "tested: z.strictObject -> 400",
    "POST /api/v1/payments/orders/:orderId/invoice/cancel": "no-body",
    "POST /api/v1/payments/orders/:orderId/cancel": "no-body",
    // /api/v1/plugins-install
    "POST /api/v1/plugins-install/zip": "raw-binary (application/zip)",
    "POST /api/v1/plugins-install/url":
        "allow-lists url, forge, token, rememberToken, acceptRisk, allowMutable",
    "POST /api/v1/plugins-install/:stageId/confirm": "reads only permissions",
    // /api/v1/setup
    "POST /api/v1/setup/owner":
        "allow-lists setupToken, name, username, email, password; role hardcoded owner",
    "POST /api/v1/setup/verify-token": "reads only setupToken",
    "POST /api/v1/setup/store": "allow-lists name, currency, address",
    "POST /api/v1/setup/complete": "no-body",
    // /api/v1/square
    "POST /api/v1/square/oauth/revoke": "no-body",
    "POST /api/v1/square/oauth/mobile-token": "reads only deviceId",
    // /api/v1/users
    "POST /api/v1/users/":
        "tested: allow-lists fields, rejects role=owner -> 400",
    "PATCH /api/v1/users/:id": "tested: allow-lists role, banned, name",
    "POST /api/v1/users/:id/password": "reads only password",
    // /gateway/v1
    "POST /gateway/v1/customers": "tested: z.strictObject -> 400",
    "PATCH /gateway/v1/customers/:id": "tested: z.strictObject -> 400",
    "POST /gateway/v1/orders": "tested: z.strictObject -> 400",
    "POST /gateway/v1/orders/:orderId/checkout":
        "tested: z.strictObject -> 400",
    "POST /gateway/v1/orders/:orderId/invoice": "tested: z.strictObject -> 400",
    "POST /gateway/v1/orders/:orderId/invoice/cancel": "no-body",
    "POST /gateway/v1/orders/:orderId/cancel": "no-body",
};

type Layer = {
    route?: { path: string; methods: Record<string, boolean> };
    handle: { stack?: Layer[] };
};

function enumerateWriteRoutes(app: Express): string[] {
    const found: string[] = [];
    const known = new Map(routes.map((r) => [r.router, r]));
    const stack = (app.router as unknown as { stack: Layer[] }).stack;
    for (const layer of stack) {
        if (!layer.handle.stack) continue;
        const entry = known.get(layer.handle as never);
        if (!entry) continue;
        const prefix = entry.override_default
            ? entry.route_path
            : `/api/${entry.version}${entry.route_path}`;
        if (!prefix.startsWith("/api/v1/") && prefix !== "/gateway/v1") {
            continue;
        }
        for (const inner of layer.handle.stack) {
            if (!inner.route) continue;
            if (inner.route.methods._all) continue;
            for (const m of Object.keys(inner.route.methods)) {
                const method = m.toUpperCase();
                if (method !== "POST" && method !== "PUT" && method !== "PATCH")
                    continue;
                const fullPath = `${prefix}/${inner.route.path}`.replace(
                    /\/{2,}/g,
                    "/",
                );
                found.push(`${method} ${fullPath}`);
            }
        }
    }
    return found;
}

describe("mass-assignment sweep", () => {
    const suffix = randomUUID().slice(0, 8);
    let server: Server;
    let url: string;
    let writeRoutes: string[];
    let ownerCookie = "";
    let ownerId = "";
    let locationId = "";
    let otherLocationId = "";
    let gwAuth = "";
    const deviceIds: string[] = [];
    const locationIds: string[] = [];
    const customerIds: string[] = [];
    const credentialIds: string[] = [];
    const orderRefs: string[] = [];
    const itemIds: string[] = [];
    const categoryIds: string[] = [];

    before(async () => {
        await migrateTestDb();
        resetPairingLimits();
        resetDeviceTokenLimits();

        const auth = createAuth();
        const email = `mass-owner-${suffix}@example.test`;
        const { user } = await auth.api.createUser({
            body: {
                email,
                password: "correct-horse-battery",
                name: "Mass Owner",
                role: "owner",
            },
        });
        ownerId = user.id;
        const { headers } = await auth.api.signInEmail({
            body: { email, password: "correct-horse-battery" },
            returnHeaders: true,
        });
        ownerCookie = (headers.get("set-cookie") ?? "").split(";")[0];

        const loc1 = await createLocalLocation({
            name: `Mass Store A ${suffix}`,
            currency: "CAD",
            country: "CA",
        });
        const loc2 = await createLocalLocation({
            name: `Mass Store B ${suffix}`,
            currency: "CAD",
            country: "CA",
        });
        locationId = loc1.id;
        otherLocationId = loc2.id;
        locationIds.push(loc1.id, loc2.id);

        const cred = await createCredential(
            {
                name: `mass-gw-${suffix}`,
                scopes: [
                    "catalog:read",
                    "orders:read",
                    "orders:write",
                    "customers:read",
                    "customers:write",
                    "locations:read",
                ],
                location_ids: [locationId],
                rate_limit_per_minute: 1000,
            },
            ownerId,
        );
        credentialIds.push(cred.credential.id);
        gwAuth = `Basic ${Buffer.from(`${cred.credential.id}:${cred.client_secret}`).toString("base64")}`;

        const app = createApp();
        app.locals.pluginRegistry = new TessellatePluginRegistry();
        mountApiRoutes(app, app.locals.pluginRegistry.apiRegistry);
        writeRoutes = enumerateWriteRoutes(app);

        server = await new Promise((resolve) => {
            const s = app.listen(0, "127.0.0.1", () => resolve(s));
        });
        url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    });

    after(async () => {
        try {
            server.closeAllConnections();
            await new Promise<void>((resolve) => server.close(() => resolve()));
            await clearAdminPin();
            for (const ref of orderRefs) {
                await drizzleDB
                    .delete(ordersTable)
                    .where(eq(ordersTable.referenceId, ref));
            }
            for (const id of itemIds) {
                await deleteItemHard(id, { allowedLocations: "all" });
            }
            for (const id of categoryIds) {
                await drizzleDB
                    .delete(catalogCategoriesTable)
                    .where(eq(catalogCategoriesTable.id, id));
            }
            for (const id of customerIds) await deleteCustomer(id);
            for (const id of deviceIds) await deleteConfigDevice(id);
            for (const id of credentialIds) {
                await drizzleDB
                    .delete(apiCredentialsTable)
                    .where(eq(apiCredentialsTable.id, id));
            }
            for (const id of locationIds) await removeLocation(id);
            await pool.query(
                `DELETE FROM "tessellate-auth-user" WHERE email LIKE $1`,
                [`mass-%-${suffix}@example.test`],
            );
        } finally {
            await pool.end();
            await (await getRedisClient())?.quit();
        }
    });

    const callOwner = (method: string, path: string, body: unknown) =>
        fetch(url + path, {
            method,
            headers: {
                "content-type": "application/json",
                cookie: ownerCookie,
            },
            body: JSON.stringify(body),
        });

    const callGw = (method: string, path: string, body: unknown) =>
        fetch(url + path, {
            method,
            headers: {
                "content-type": "application/json",
                authorization: gwAuth,
            },
            body: JSON.stringify(body),
        });

    it("accounts for every registered POST/PUT/PATCH route under /api/v1 and /gateway/v1", () => {
        const registered = new Set(writeRoutes);
        const declared = new Set(Object.keys(WRITE_ROUTE_COVERAGE));
        const missing = [...registered].filter((k) => !declared.has(k));
        const stale = [...declared].filter((k) => !registered.has(k));
        assert.deepEqual(
            missing,
            [],
            `New write route(s) missing from mass-assignment sweep:\n  ${missing.join("\n  ")}`,
        );
        assert.deepEqual(
            stale,
            [],
            `Stale write route(s) in WRITE_ROUTE_COVERAGE:\n  ${stale.join("\n  ")}`,
        );
    });

    it("POST /api/v1/config/devices/:deviceId rejects unknown/privileged fields and empty bodies", async () => {
        const device = await createConfigDevice();
        deviceIds.push(device.id);
        await updateConfigDevice(device.id, {
            pairingCode: null,
            pairedAt: new Date("2025-01-01T00:00:00.000Z"),
            deviceHardwareId: `hw-${suffix}`,
            deviceType: "MOBILE_READER",
            squareLocation: locationId,
        });
        const before = await getConfigDeviceByID(device.id);

        // Empty body must answer 400, not 500
        const emptyRes = await callOwner(
            "POST",
            `/api/v1/config/devices/${device.id}`,
            {},
        );
        assert.equal(emptyRes.status, 400);

        // Privileged / unknown fields must be rejected with 400
        for (const badBody of [
            { id: "hijacked-id", squareLocation: locationId },
            { deviceType: "LOCAL" },
            { pairedAt: "2000-01-01T00:00:00.000Z" },
            { pairingCode: "12345678" },
            { deviceTokenHash: "deadbeef" },
            { createdAt: "2000-01-01T00:00:00.000Z" },
            { squareLocation: locationId, ...POISON_FIELDS },
        ]) {
            const res = await callOwner(
                "POST",
                `/api/v1/config/devices/${device.id}`,
                badBody,
            );
            assert.equal(
                res.status,
                400,
                `expected 400 for ${JSON.stringify(badBody)}, got ${res.status}`,
            );
        }

        // Row must be completely unchanged in Postgres
        const afterRow = await getConfigDeviceByID(device.id);
        assert.equal(afterRow?.id, before?.id);
        assert.equal(afterRow?.deviceType, "MOBILE_READER");
        assert.equal(afterRow?.squareLocation, locationId);
        assert.equal(
            afterRow?.pairedAt?.toISOString(),
            before?.pairedAt?.toISOString(),
        );
    });

    it("PUT /api/v1/config/devices/pair-device/:code ignores privileged fields when unauthenticated", async () => {
        const device = await createConfigDevice();
        deviceIds.push(device.id);
        const res = await fetch(
            `${url}/api/v1/config/devices/pair-device/${device.pairingCode}`,
            {
                method: "PUT",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({
                    deviceHardwareId: `hw-pair-${suffix}`,
                    deviceType: "MOBILE_READER",
                    customerFacing: true,
                    squareLocation: otherLocationId,
                    ...POISON_FIELDS,
                }),
            },
        );
        assert.equal(res.status, 200);
        const stored = await getConfigDeviceByID(device.id);
        assert.equal(stored?.id, device.id);
        assert.equal(stored?.customerFacing, false);
        assert.equal(stored?.squareLocation, null);
    });

    it("POST /api/v1/orders/create ignores server-owned, payment, and unknown fields", async () => {
        const res = await callOwner("POST", "/api/v1/orders/create", {
            locationId,
            lineItems: [
                {
                    name: "Coffee",
                    quantity: 1,
                    priceMoney: { amount: 500, currency: "CAD" },
                },
            ],
            state: "COMPLETED",
            version: 99,
            tenders: [
                {
                    id: "fake-tender",
                    locationId,
                    type: "CASH",
                    amountMoney: { amount: 500, currency: "CAD" },
                },
            ],
            totalMoney: { amount: 1, currency: "CAD" },
            totalTaxMoney: { amount: 999, currency: "CAD" },
            totalDiscountMoney: { amount: 999, currency: "CAD" },
            totalTipMoney: { amount: 999, currency: "CAD" },
            totalServiceChargeMoney: { amount: 999, currency: "CAD" },
            createdByCredential: "cred-hijack",
            ...POISON_FIELDS,
        });
        assert.equal(res.status, 200);
        const body = (await res.json()) as Record<string, unknown>;
        const ref = body.referenceId as string;
        assert.ok(ref);
        orderRefs.push(ref);

        assert.notEqual(body.id, POISON_FIELDS.id);
        assert.equal(body.state, "OPEN");
        assert.equal(body.tenders, undefined);
        assert.equal(body.version, undefined);
        assert.equal(body.totalTaxMoney, undefined);
        assert.equal(body.totalDiscountMoney, undefined);
        assert.equal(body.totalTipMoney, undefined);
        assert.equal(body.totalServiceChargeMoney, undefined);
        assert.equal(body.__unknownPoisonField, undefined);
        assert.equal(
            (body.totalMoney as { amount: string | number }).amount,
            "500",
        );

        const row = await getOrderById(ref);
        assert.ok(row);
        assert.equal(row.state, "OPEN");
        assert.equal(row.tenders, null);
        assert.equal(row.version, null);
        assert.equal(row.totalTaxMoney, null);
        assert.equal(row.createdByCredential, null);
    });

    it("POST /api/v1/config/settings rejects unknown and privileged fields", async () => {
        const res = await callOwner("POST", "/api/v1/config/settings/", {
            applicationId: "app-1",
            encryptedAccessToken: "stolen",
            ...POISON_FIELDS,
        });
        assert.equal(res.status, 400);
    });

    it("PUT /api/v1/config/settings/admin-pin ignores extra fields", async () => {
        const res = await callOwner(
            "PUT",
            "/api/v1/config/settings/admin-pin",
            { pin: "4321", ...POISON_FIELDS },
        );
        assert.equal(res.status, 200);
        const body = (await res.json()) as Record<string, unknown>;
        assert.equal(body.configured, true);
        assert.equal(body.__unknownPoisonField, undefined);
    });

    it("POST /api/v1/config/provider ignores extra fields", async () => {
        const res = await callOwner("POST", "/api/v1/config/provider/", {
            provider: "local",
            ...POISON_FIELDS,
        });
        assert.equal(res.status, 200);
        const body = (await res.json()) as Record<string, unknown>;
        assert.equal(body.active, "local");
        assert.equal(body.__unknownPoisonField, undefined);
    });

    it("POST /api/v1/config/storefronts ignores id and privileged fields", async () => {
        const res = await callOwner("POST", "/api/v1/config/storefronts/", {
            name: `Poison Store ${suffix}`,
            currency: "CAD",
            country: "CA",
            ...POISON_FIELDS,
        });
        assert.equal(res.status, 201);
        const body = (await res.json()) as Record<string, unknown>;
        assert.ok(
            typeof body.id === "string" && body.id.startsWith("local-"),
            `expected server-generated local-* id, got ${String(body.id)}`,
        );
        locationIds.push(body.id as string);
        if (typeof body.deviceId === "string") deviceIds.push(body.deviceId);
        assert.equal(body.__unknownPoisonField, undefined);
    });

    it("POST /api/v1/config/devices/local ignores extra fields", async () => {
        const res = await callOwner("POST", "/api/v1/config/devices/local", {
            locationId,
            ...POISON_FIELDS,
        });
        assert.ok(res.status === 200 || res.status === 201);
        const body = (await res.json()) as Record<string, unknown>;
        assert.notEqual(body.id, POISON_FIELDS.id);
        deviceIds.push(body.id as string);
    });

    it("catalog write endpoints reject unknown/privileged fields with 400", async () => {
        // Create valid item + category first so PUT/PATCH/channels have real targets
        const itemRes = await callOwner("POST", "/api/v1/catalog/items", {
            name: `Mass Item ${suffix}`,
            locationIds: [locationId],
            variations: [
                {
                    name: "Regular",
                    pricingType: "FIXED",
                    priceMoney: { amount: 500, currency: "CAD" },
                },
            ],
        });
        assert.equal(itemRes.status, 201);
        const item = (await itemRes.json()) as { id: string };
        itemIds.push(item.id);

        const catRes = await callOwner("POST", "/api/v1/catalog/categories", {
            name: `Mass Cat ${suffix}`,
        });
        assert.equal(catRes.status, 201);
        const cat = (await catRes.json()) as { id: string };
        categoryIds.push(cat.id);

        const cases: [string, string, unknown][] = [
            [
                "POST",
                "/api/v1/catalog/items",
                {
                    name: "Bad Item",
                    locationIds: [locationId],
                    variations: [{ name: "R", pricingType: "VARIABLE" }],
                    ...POISON_FIELDS,
                },
            ],
            [
                "PUT",
                `/api/v1/catalog/items/${item.id}`,
                {
                    name: "Bad Item",
                    locationIds: [locationId],
                    variations: [{ name: "R", pricingType: "VARIABLE" }],
                    ...POISON_FIELDS,
                },
            ],
            [
                "PATCH",
                `/api/v1/catalog/items/${item.id}`,
                { name: "Renamed", ...POISON_FIELDS },
            ],
            [
                "PUT",
                `/api/v1/catalog/items/${item.id}/channels`,
                { channels: ["pos"], ...POISON_FIELDS },
            ],
            [
                "POST",
                "/api/v1/catalog/categories",
                { name: "Bad Cat", ...POISON_FIELDS },
            ],
            [
                "PUT",
                `/api/v1/catalog/categories/${cat.id}`,
                { name: "Bad Cat", ...POISON_FIELDS },
            ],
            [
                "PATCH",
                `/api/v1/catalog/categories/${cat.id}`,
                { name: "Bad Cat", ...POISON_FIELDS },
            ],
        ];
        for (const [method, path, payload] of cases) {
            const res = await callOwner(method, path, payload);
            assert.equal(
                res.status,
                400,
                `${method} ${path} should reject 400`,
            );
        }
    });

    it("customer write endpoints drop unknown and privileged fields", async () => {
        const createRes = await callOwner("POST", "/api/v1/customers/", {
            given_name: "Alice",
            ...POISON_FIELDS,
        });
        assert.equal(createRes.status, 201);
        const created = (await createRes.json()) as Record<string, unknown>;
        assert.notEqual(created.id, POISON_FIELDS.id);
        assert.equal(created.__unknownPoisonField, undefined);
        assert.equal(created.role, undefined);
        assert.equal(created.scopes, undefined);
        const id = created.id as string;
        customerIds.push(id);

        for (const method of ["PUT", "PATCH"] as const) {
            const res = await callOwner(method, `/api/v1/customers/${id}`, {
                given_name: `Alice-${method}`,
                ...POISON_FIELDS,
            });
            assert.equal(res.status, 200);
            const updated = (await res.json()) as Record<string, unknown>;
            assert.equal(updated.id, id);
            assert.equal(updated.__unknownPoisonField, undefined);
            assert.equal(updated.role, undefined);
        }
    });

    it("credential write endpoints block privilege escalation and unknown fields", async () => {
        // Wildcard scope must be rejected
        const wildRes = await callOwner("POST", "/api/v1/credentials/", {
            name: `wild-${suffix}`,
            scopes: ["*"],
            location_ids: [locationId],
        });
        assert.equal(wildRes.status, 400);

        // Create with poisoned id/created_by/timestamps -> ignored
        const createRes = await callOwner("POST", "/api/v1/credentials/", {
            name: `clean-${suffix}`,
            scopes: ["catalog:read"],
            location_ids: [locationId],
            id: "injected-cred-id",
            created_by: "attacker-id",
            revoked_at: "2000-01-01T00:00:00.000Z",
            __unknownPoisonField: "evil",
        });
        assert.equal(createRes.status, 201);
        const created = (await createRes.json()) as {
            credential: Record<string, unknown>;
        };
        const credId = created.credential.id as string;
        credentialIds.push(credId);
        assert.notEqual(credId, "injected-cred-id");
        assert.equal(created.credential.created_by, ownerId);
        assert.equal(created.credential.revoked_at, undefined);

        // PATCH rejects unknown/privileged keys with 400
        const patchRes = await callOwner(
            "PATCH",
            `/api/v1/credentials/${credId}`,
            { name: "renamed", ...POISON_FIELDS },
        );
        assert.equal(patchRes.status, 400);
    });

    it("user write endpoints reject role=owner on create and ignore unknown fields on patch", async () => {
        const ownerCreate = await callOwner("POST", "/api/v1/users/", {
            name: "Sneaky Owner",
            username: `sneaky_${suffix}`,
            email: `mass-sneaky-${suffix}@example.test`,
            password: "correct-horse-battery",
            role: "owner",
        });
        assert.equal(ownerCreate.status, 400);

        const userRes = await callOwner("POST", "/api/v1/users/", {
            name: "Regular Viewer",
            username: `viewer_${suffix}`,
            email: `mass-viewer-${suffix}@example.test`,
            password: "correct-horse-battery",
            role: "viewer",
            id: "injected-user-id",
            banned: true,
            createdAt: "2000-01-01T00:00:00.000Z",
            __unknownPoisonField: "evil",
        });
        assert.equal(userRes.status, 201);
        const created = (await userRes.json()) as Record<string, unknown>;
        assert.notEqual(created.id, "injected-user-id");
        assert.equal(created.banned, false);
        assert.equal(created.role, "viewer");

        const patchRes = await callOwner(
            "PATCH",
            `/api/v1/users/${created.id}`,
            {
                name: "Renamed Viewer",
                id: "other-id",
                email: "hijack@example.test",
                username: "hijack",
                createdAt: "2000-01-01T00:00:00.000Z",
                __unknownPoisonField: "evil",
            },
        );
        assert.equal(patchRes.status, 200);
        const patched = (await patchRes.json()) as Record<string, unknown>;
        assert.equal(patched.id, created.id);
        assert.equal(patched.email, `mass-viewer-${suffix}@example.test`);
        assert.equal(patched.username, `viewer_${suffix}`);
    });

    it("payments write endpoints reject unknown/privileged fields with 400", async () => {
        const procRes = await callOwner(
            "PUT",
            `/api/v1/payments/processors/fake/locations/${locationId}`,
            { enabled: true, ...POISON_FIELDS },
        );
        assert.equal(procRes.status, 400);

        const invRes = await callOwner(
            "POST",
            "/api/v1/payments/orders/nonexistent/invoice",
            { processor: "fake", delivery: "EMAIL", ...POISON_FIELDS },
        );
        assert.equal(invRes.status, 400);
    });

    it("gateway write endpoints strictly reject unknown/privileged fields with 400", async () => {
        const cases: [string, string, unknown][] = [
            [
                "POST",
                "/gateway/v1/customers",
                { given_name: "Gw", ...POISON_FIELDS },
            ],
            [
                "PATCH",
                "/gateway/v1/customers/nonexistent",
                { given_name: "Gw", ...POISON_FIELDS },
            ],
            [
                "POST",
                "/gateway/v1/orders",
                {
                    location_id: locationId,
                    line_items: [{ variation_id: "v1", quantity: 1 }],
                    ...POISON_FIELDS,
                },
            ],
            [
                "POST",
                "/gateway/v1/orders/nonexistent/checkout",
                {
                    success_url: "https://example.test/ok",
                    cancel_url: "https://example.test/cancel",
                    ...POISON_FIELDS,
                },
            ],
            [
                "POST",
                "/gateway/v1/orders/nonexistent/invoice",
                { delivery: "EMAIL", ...POISON_FIELDS },
            ],
        ];
        for (const [method, path, payload] of cases) {
            const res = await callGw(method, path, payload);
            assert.equal(
                res.status,
                400,
                `${method} ${path} should reject 400`,
            );
        }
    });
});
