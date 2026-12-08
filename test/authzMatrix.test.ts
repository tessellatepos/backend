import "@/test/localProvider";
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { Express } from "express";
import type { Scope } from "@tessellatepos/sdk";
import { eq } from "drizzle-orm";
import { drizzleDB, pool } from "@/services/db/postgres";
import { getRedisClient } from "@/services/redis";
import { apiCredentialsTable, setupStateTable } from "@/services/db/schema";
import { createAuth } from "@/services/auth";
import { createApp, mountApiRoutes } from "@/app";
import { routes } from "@/utils/registry/api/routes";
import { buildGatewayRegistry } from "@/gateway/registry";
import { TessellatePluginRegistry } from "@/utils/registry/plugin/pluginRegistry";
import {
    createConfigDevice,
    deleteConfigDevice,
    updateConfigDevice,
} from "@/services/db/configDevice";
import { createLocalLocation, removeLocation } from "@/services/db/locations";
import { issueDeviceToken } from "@/auth/deviceToken";
import { createCredential } from "@/services/credentials";
import { resetDeviceTokenLimits } from "@/endpoints/v1/auth";
import { resetPairingLimits } from "@/endpoints/v1/config/devices";
import { migrateTestDb } from "./helpers/db";

/**
 * Expected outcome for one caller against one route:
 * - "401": unauthenticated / credential not accepted on this surface
 * - "403": authenticated, but forbidden by scope, role, or principal kind
 * - "allow": passes authentication and authorization (status is neither 401
 *   nor 403, and not 5xx)
 */
type Expect = "401" | "403" | "allow";

interface MatrixRow {
    signedOut: Expect;
    owner: Expect;
    manager: Expect;
    cashier: Expect;
    viewer: Expect;
    device: Expect;
    gatewayOk: Expect;
    gatewayWrong: Expect;
    /** Optional HTTP method to send for `ALL` routes (defaults to GET). */
    probeMethod?: string;
    /** Optional concrete path override (e.g. for wildcard `*splat` routes). */
    probePath?: string | ((ctx: ProbeContext) => string);
    /** Optional JSON body to pass through pre-handler guards like requireLocation. */
    body?: (ctx: ProbeContext) => unknown;
    /** Allow 500 when an external integration (e.g. Square OAuth) is unconfigured. */
    allow500?: boolean;
}

interface ProbeContext {
    locationId: string;
    deviceId: string;
}

/**
 * Shorthand builders so every row in AUTHZ_MATRIX reads like a compact table.
 *
 * Columns: signedOut, owner, manager, cashier, viewer, device, gatewayOk, gatewayWrong.
 * Note: gateway credentials are never accepted on the internal `/api/v1/*`
 * surface (surfaceMiddleware + resolvePrincipal), so protected internal routes
 * always answer 401 to gateway credentials and public internal routes allow them.
 */
const row = (
    signedOut: Expect,
    owner: Expect,
    manager: Expect,
    cashier: Expect,
    viewer: Expect,
    device: Expect,
    gatewayOk: Expect,
    gatewayWrong: Expect,
    extra: Partial<
        Pick<MatrixRow, "probeMethod" | "probePath" | "body" | "allow500">
    > = {},
): MatrixRow => ({
    signedOut,
    owner,
    manager,
    cashier,
    viewer,
    device,
    gatewayOk,
    gatewayWrong,
    ...extra,
});

// Common internal-surface access patterns:
const PUBLIC_INTERNAL = (
    extra?: Partial<
        Pick<MatrixRow, "probeMethod" | "probePath" | "body" | "allow500">
    >,
) =>
    row(
        "allow",
        "allow",
        "allow",
        "allow",
        "allow",
        "allow",
        "allow",
        "allow",
        extra,
    );

const OWNER_ONLY = (
    extra?: Partial<
        Pick<MatrixRow, "probeMethod" | "probePath" | "body" | "allow500">
    >,
) => row("401", "allow", "403", "403", "403", "403", "401", "401", extra);

const OWNER_MANAGER = (
    extra?: Partial<
        Pick<MatrixRow, "probeMethod" | "probePath" | "body" | "allow500">
    >,
) => row("401", "allow", "allow", "403", "403", "403", "401", "401", extra);

const OWNER_MANAGER_CASHIER = (
    extra?: Partial<
        Pick<MatrixRow, "probeMethod" | "probePath" | "body" | "allow500">
    >,
) => row("401", "allow", "allow", "allow", "403", "403", "401", "401", extra);

const OWNER_MANAGER_CASHIER_DEVICE = (
    extra?: Partial<
        Pick<MatrixRow, "probeMethod" | "probePath" | "body" | "allow500">
    >,
) => row("401", "allow", "allow", "allow", "403", "allow", "401", "401", extra);

const ALL_STAFF_AND_DEVICE = (
    extra?: Partial<
        Pick<MatrixRow, "probeMethod" | "probePath" | "body" | "allow500">
    >,
) =>
    row(
        "401",
        "allow",
        "allow",
        "allow",
        "allow",
        "allow",
        "401",
        "401",
        extra,
    );

// Gateway-only internal endpoints (requireScope + gatewayCaller() -> 403 for
// non-gateway callers, 401 on internal surface for gateway credentials).
const GATEWAY_ONLY_INTERNAL = () =>
    row("401", "403", "403", "403", "403", "403", "401", "401");

// Gateway surface: staff sessions & device tokens are not resolved on the
// gateway surface (401), gatewayOk passes, gatewayWrong gets 403.
const GATEWAY_SCOPED = () =>
    row("401", "401", "401", "401", "401", "401", "allow", "403");

const GATEWAY_PUBLIC = () =>
    row("allow", "allow", "allow", "allow", "allow", "allow", "allow", "allow");

/**
 * Authoritative authorization matrix for every route under `/api/v1/**` and
 * `/gateway/v1/**`.
 *
 * Every registered route MUST appear here; adding a new endpoint without
 * declaring its access fails the test. Stale entries also fail the test.
 */
const AUTHZ_MATRIX: Record<string, MatrixRow> = {
    // ── /api/v1/auth ────────────────────────────────────────────────────────
    // Exchanges a pairing code (or devices:admin) for a device token.
    // With an unknown deviceId and no pairingCode, only devices:admin (owner)
    // passes the proof check (404); everyone else gets 401.
    "POST /api/v1/auth/device-token": row(
        "401",
        "allow",
        "401",
        "401",
        "401",
        "401",
        "401",
        "401",
        { body: () => ({ deviceId: "nonexistent-device" }) },
    ),
    "DELETE /api/v1/auth/device-token/:deviceId": OWNER_ONLY(),
    // Better-Auth catch-all (sign-in, sign-out, session, etc.)
    "ALL /api/v1/auth/*splat": PUBLIC_INTERNAL({
        probeMethod: "GET",
        probePath: "/api/v1/auth/ok",
    }),

    // ── /api/v1/auth-providers ──────────────────────────────────────────────
    "GET /api/v1/auth-providers/public": PUBLIC_INTERNAL(),
    "GET /api/v1/auth-providers/": OWNER_ONLY(),
    "PUT /api/v1/auth-providers/:id": OWNER_ONLY(),

    // ── /api/v1/catalog ─────────────────────────────────────────────────────
    "GET /api/v1/catalog/online/categories": ALL_STAFF_AND_DEVICE(),
    "GET /api/v1/catalog/items": ALL_STAFF_AND_DEVICE(),
    "GET /api/v1/catalog/items/:id": ALL_STAFF_AND_DEVICE(),
    "POST /api/v1/catalog/items": OWNER_MANAGER(),
    "PUT /api/v1/catalog/items/:id": OWNER_MANAGER(),
    "PATCH /api/v1/catalog/items/:id": OWNER_MANAGER(),
    "PUT /api/v1/catalog/items/:id/channels": OWNER_MANAGER(),
    "DELETE /api/v1/catalog/items/:id": OWNER_MANAGER(),
    "GET /api/v1/catalog/categories": ALL_STAFF_AND_DEVICE(),
    "POST /api/v1/catalog/categories": OWNER_MANAGER(),
    "PUT /api/v1/catalog/categories/:id": OWNER_MANAGER(),
    "PATCH /api/v1/catalog/categories/:id": OWNER_MANAGER(),
    "DELETE /api/v1/catalog/categories/:id": OWNER_MANAGER(),
    "POST /api/v1/catalog/import": OWNER_MANAGER(),
    "GET /api/v1/catalog/export": ALL_STAFF_AND_DEVICE(),

    // ── /api/v1/config/devices ──────────────────────────────────────────────
    // DECISION: DEVICE_SCOPES includes `devices:read`, so a paired device token
    // can currently list all devices (including pending pairing codes). Confirm
    // whether devices should be restricted to GET /:deviceId only.
    "GET /api/v1/config/devices/": row(
        "401",
        "allow",
        "allow",
        "403",
        "403",
        "allow",
        "401",
        "401",
    ),
    "GET /api/v1/config/devices/pair-device/": PUBLIC_INTERNAL(),
    "GET /api/v1/config/devices/pair-device/:pairingCode": PUBLIC_INTERNAL(),
    "DELETE /api/v1/config/devices/pair-device/:deviceId": OWNER_ONLY(),
    "PUT /api/v1/config/devices/pair-device/:pairingCode": PUBLIC_INTERNAL(),
    // For a non-LOCAL / own device id: devices:read (owner, manager, device)
    // is allowed; cashier & viewer only have locations:read (LOCAL tills only).
    "GET /api/v1/config/devices/:deviceId": row(
        "401",
        "allow",
        "allow",
        "403",
        "403",
        "allow",
        "401",
        "401",
    ),
    "POST /api/v1/config/devices/local": OWNER_ONLY(),
    "POST /api/v1/config/devices/:deviceId": OWNER_ONLY(),
    "DELETE /api/v1/config/devices/:deviceId": OWNER_ONLY(),
    "POST /api/v1/config/devices/:deviceId/square-pairing": OWNER_ONLY(),
    "GET /api/v1/config/devices/:deviceId/square-pairing": OWNER_ONLY(),
    // Only the paired device itself (principal.kind === "device" && id === :deviceId)
    "POST /api/v1/config/devices/:deviceId/verify-pin": row(
        "401",
        "403",
        "403",
        "403",
        "403",
        "allow",
        "401",
        "401",
        {
            probePath: (ctx) =>
                `/api/v1/config/devices/${ctx.deviceId}/verify-pin`,
        },
    ),

    // ── /api/v1/config/provider ─────────────────────────────────────────────
    "GET /api/v1/config/provider/": OWNER_MANAGER(),
    "POST /api/v1/config/provider/": OWNER_ONLY(),

    // ── /api/v1/config/settings ─────────────────────────────────────────────
    "GET /api/v1/config/settings/": OWNER_MANAGER(),
    "POST /api/v1/config/settings/": OWNER_ONLY(),
    "GET /api/v1/config/settings/admin-pin": OWNER_MANAGER(),
    "PUT /api/v1/config/settings/admin-pin": OWNER_ONLY(),
    "DELETE /api/v1/config/settings/admin-pin": OWNER_ONLY(),

    // ── /api/v1/config/storefronts ──────────────────────────────────────────
    "GET /api/v1/config/storefronts/": OWNER_MANAGER(),
    "POST /api/v1/config/storefronts/": OWNER_ONLY(),
    "DELETE /api/v1/config/storefronts/:id": OWNER_ONLY(),

    // ── /api/v1/credentials ─────────────────────────────────────────────────
    "GET /api/v1/credentials/": OWNER_ONLY(),
    "GET /api/v1/credentials/scopes": OWNER_ONLY(),
    "POST /api/v1/credentials/": OWNER_ONLY(),
    "GET /api/v1/credentials/:id": OWNER_ONLY(),
    "PATCH /api/v1/credentials/:id": OWNER_ONLY(),
    "POST /api/v1/credentials/:id/rotate": OWNER_ONLY(),
    "POST /api/v1/credentials/:id/rotate-webhook-secret": OWNER_ONLY(),
    "POST /api/v1/credentials/:id/revoke": OWNER_ONLY(),
    "GET /api/v1/credentials/:id/deliveries": OWNER_ONLY(),
    "POST /api/v1/credentials/:id/deliveries/:deliveryId/replay": OWNER_ONLY(),

    // ── /api/v1/customers ───────────────────────────────────────────────────
    "GET /api/v1/customers/": ALL_STAFF_AND_DEVICE(),
    "GET /api/v1/customers/:id": ALL_STAFF_AND_DEVICE(),
    "POST /api/v1/customers/": OWNER_MANAGER_CASHIER_DEVICE(),
    "PUT /api/v1/customers/:id": OWNER_MANAGER_CASHIER_DEVICE(),
    "PATCH /api/v1/customers/:id": OWNER_MANAGER_CASHIER_DEVICE(),
    "DELETE /api/v1/customers/:id": OWNER_MANAGER_CASHIER_DEVICE(),
    "GET /api/v1/customers/:id/orders": ALL_STAFF_AND_DEVICE(),
    "GET /api/v1/customers/:id/export": ALL_STAFF_AND_DEVICE(),

    // ── /api/v1/dashboard ───────────────────────────────────────────────────
    // dashboard:read is held by owner, manager, viewer (not cashier or device)
    "GET /api/v1/dashboard/summary": row(
        "401",
        "allow",
        "allow",
        "403",
        "allow",
        "403",
        "401",
        "401",
    ),

    // ── /api/v1/items ───────────────────────────────────────────────────────
    "GET /api/v1/items/online/": ALL_STAFF_AND_DEVICE(),
    "GET /api/v1/items/online/search": ALL_STAFF_AND_DEVICE(),
    "GET /api/v1/items/online/by-id/:itemId": ALL_STAFF_AND_DEVICE(),
    "GET /api/v1/items/online/at/:locationId": ALL_STAFF_AND_DEVICE(),
    "GET /api/v1/items/by-device-id/:deviceId": ALL_STAFF_AND_DEVICE({
        probePath: (ctx) => `/api/v1/items/by-device-id/${ctx.deviceId}`,
    }),
    "GET /api/v1/items/by-location/": ALL_STAFF_AND_DEVICE(),
    "GET /api/v1/items/by-location/:locationId": ALL_STAFF_AND_DEVICE(),
    "GET /api/v1/items/update/": OWNER_MANAGER(),

    // ── /api/v1/locations ───────────────────────────────────────────────────
    "GET /api/v1/locations/": ALL_STAFF_AND_DEVICE(),
    "GET /api/v1/locations/:locationId": ALL_STAFF_AND_DEVICE(),

    // ── /api/v1/members ─────────────────────────────────────────────────────
    "GET /api/v1/members/": OWNER_MANAGER(),
    "GET /api/v1/members/sources": OWNER_ONLY(),
    "PUT /api/v1/members/sources/:plugin/:provider": OWNER_ONLY(),
    "GET /api/v1/members/:id": OWNER_MANAGER(),
    "PATCH /api/v1/members/:id": OWNER_MANAGER(),
    "DELETE /api/v1/members/:id": OWNER_ONLY(),
    "GET /api/v1/members/:id/export": OWNER_ONLY(),

    // ── /api/v1/orders ──────────────────────────────────────────────────────
    "GET /api/v1/orders/online": GATEWAY_ONLY_INTERNAL(),
    "GET /api/v1/orders/physical": ALL_STAFF_AND_DEVICE(),
    "GET /api/v1/orders/:orderId": ALL_STAFF_AND_DEVICE(),
    "POST /api/v1/orders/:orderId/online-checkout": GATEWAY_ONLY_INTERNAL(),
    "POST /api/v1/orders/:orderId/online-invoice": GATEWAY_ONLY_INTERNAL(),
    "POST /api/v1/orders/:orderId/online-invoice/cancel":
        GATEWAY_ONLY_INTERNAL(),
    "POST /api/v1/orders/:orderId/cancel": GATEWAY_ONLY_INTERNAL(),
    "POST /api/v1/orders/create": OWNER_MANAGER_CASHIER_DEVICE({
        body: (ctx) => ({ locationId: ctx.locationId }),
    }),
    "POST /api/v1/orders/:orderId/checkout": OWNER_MANAGER_CASHIER_DEVICE(),
    "GET /api/v1/orders/:orderId/checkout/:checkoutId":
        OWNER_MANAGER_CASHIER_DEVICE(),
    "POST /api/v1/orders/:orderId/pay-cash": OWNER_MANAGER_CASHIER_DEVICE(),
    "POST /api/v1/orders/:orderId/pay-mobile-reader":
        OWNER_MANAGER_CASHIER_DEVICE(),

    // ── /api/v1/payments ────────────────────────────────────────────────────
    "GET /api/v1/payments/status": OWNER_MANAGER(),
    "GET /api/v1/payments/processors": OWNER_MANAGER(),
    "PUT /api/v1/payments/processors/:processorId/locations/:locationId":
        OWNER_ONLY(),
    "GET /api/v1/payments/orders": OWNER_MANAGER(),
    "GET /api/v1/payments/orders/:orderId": OWNER_MANAGER(),
    // DECISION: payments:write is held by owner, manager, cashier (not viewer or
    // device), so cashiers can create/cancel invoices on orders. Confirm whether
    // invoicing should remain open to cashiers or require manager/owner.
    "POST /api/v1/payments/orders/:orderId/invoice": OWNER_MANAGER_CASHIER(),
    "POST /api/v1/payments/orders/:orderId/invoice/cancel":
        OWNER_MANAGER_CASHIER(),

    // ── /api/v1/plugins-discovery ───────────────────────────────────────────
    "GET /api/v1/plugins-discovery/": PUBLIC_INTERNAL(),

    // ── /api/v1/plugins-install ─────────────────────────────────────────────
    "POST /api/v1/plugins-install/zip": OWNER_ONLY(),
    "POST /api/v1/plugins-install/url": OWNER_ONLY(),
    "POST /api/v1/plugins-install/:stageId/confirm": OWNER_ONLY(),
    "DELETE /api/v1/plugins-install/:stageId": OWNER_ONLY(),
    "DELETE /api/v1/plugins-install/plugins/:name": OWNER_ONLY(),
    "GET /api/v1/plugins-install/hosts": OWNER_ONLY(),
    "DELETE /api/v1/plugins-install/hosts/:host": OWNER_ONLY(),

    // ── /api/v1/setup ───────────────────────────────────────────────────────
    "GET /api/v1/setup/status": PUBLIC_INTERNAL(),
    "POST /api/v1/setup/owner": PUBLIC_INTERNAL(),
    "POST /api/v1/setup/verify-token": PUBLIC_INTERNAL(),
    "POST /api/v1/setup/store": OWNER_ONLY(),
    "POST /api/v1/setup/complete": OWNER_ONLY(),

    // ── /api/v1/square ──────────────────────────────────────────────────────
    "GET /api/v1/square/locations": OWNER_ONLY(),
    "GET /api/v1/square/oauth/authorize": OWNER_ONLY({ allow500: true }),
    "GET /api/v1/square/oauth/callback": OWNER_ONLY(),
    "GET /api/v1/square/oauth/status": OWNER_MANAGER(),
    "POST /api/v1/square/oauth/revoke": OWNER_ONLY({ allow500: true }),
    // Body has no deviceId -> 400 (passes scope check for orders:write)
    "POST /api/v1/square/oauth/mobile-token": OWNER_MANAGER_CASHIER_DEVICE(),

    // ── /api/v1/users ───────────────────────────────────────────────────────
    // DECISION: ROLE_SCOPES.manager includes `users:read`, but usersRouter uses
    // router-level `requireScope("users:admin")` ("Owner only today"). Confirm
    // whether managers should be able to list users via GET /api/v1/users/.
    "GET /api/v1/users/": OWNER_ONLY(),
    "POST /api/v1/users/": OWNER_ONLY(),
    "PATCH /api/v1/users/:id": OWNER_ONLY(),
    "POST /api/v1/users/:id/password": OWNER_ONLY(),

    // ── /gateway/v1 ─────────────────────────────────────────────────────────
    "GET /gateway/v1/openapi.json": GATEWAY_PUBLIC(),
    "GET /gateway/v1/docs": GATEWAY_PUBLIC(),
    "GET /gateway/v1/catalog/categories": GATEWAY_SCOPED(),
    "GET /gateway/v1/customers": GATEWAY_SCOPED(),
    "GET /gateway/v1/customers/:id": GATEWAY_SCOPED(),
    "POST /gateway/v1/customers": GATEWAY_SCOPED(),
    "PATCH /gateway/v1/customers/:id": GATEWAY_SCOPED(),
    "GET /gateway/v1/items": GATEWAY_SCOPED(),
    "GET /gateway/v1/items/search": GATEWAY_SCOPED(),
    "GET /gateway/v1/items/by-id/:itemId": GATEWAY_SCOPED(),
    "GET /gateway/v1/items/:locationId": GATEWAY_SCOPED(),
    "GET /gateway/v1/locations": GATEWAY_SCOPED(),
    "GET /gateway/v1/locations/:locationId": GATEWAY_SCOPED(),
    "POST /gateway/v1/orders": GATEWAY_SCOPED(),
    "GET /gateway/v1/orders": GATEWAY_SCOPED(),
    "GET /gateway/v1/orders/:orderId": GATEWAY_SCOPED(),
    "POST /gateway/v1/orders/:orderId/checkout": GATEWAY_SCOPED(),
    "POST /gateway/v1/orders/:orderId/invoice": GATEWAY_SCOPED(),
    "POST /gateway/v1/orders/:orderId/invoice/cancel": GATEWAY_SCOPED(),
    "POST /gateway/v1/orders/:orderId/cancel": GATEWAY_SCOPED(),
};

interface RouteEntry {
    method: string;
    path: string;
}

type Layer = {
    route?: { path: string; methods: Record<string, boolean> };
    handle: { stack?: Layer[] };
};

function methodsOf(route: NonNullable<Layer["route"]>): string[] {
    return route.methods._all
        ? ["ALL"]
        : Object.keys(route.methods).map((m) => m.toUpperCase());
}

/** Enumerates every (method, path) mounted under /api/v1 or /gateway/v1. */
function enumerateV1AndGatewayRoutes(app: Express): RouteEntry[] {
    const found: RouteEntry[] = [];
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
            for (const method of methodsOf(inner.route)) {
                found.push({
                    method,
                    path: `${prefix}/${inner.route.path}`.replace(
                        /\/{2,}/g,
                        "/",
                    ),
                });
            }
        }
    }
    return found;
}

function basicHeader(clientId: string, clientSecret: string): string {
    return `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString("base64")}`;
}

function fillParams(path: string, ctx: ProbeContext): string {
    return path
        .replace(/:locationId\b/g, ctx.locationId)
        .replace(/[:*]\w+/g, "nonexistent");
}

function assertOutcome(
    actual: number,
    expected: Expect,
    label: string,
    allow500 = false,
): void {
    if (expected === "401") {
        assert.equal(actual, 401, `${label}: expected 401, got ${actual}`);
    } else if (expected === "403") {
        assert.equal(actual, 403, `${label}: expected 403, got ${actual}`);
    } else {
        assert.notEqual(actual, 401, `${label}: expected allowed, got 401`);
        assert.notEqual(actual, 403, `${label}: expected allowed, got 403`);
        if (!allow500) {
            assert.ok(
                actual < 500,
                `${label}: expected non-5xx when allowed, got ${actual}`,
            );
        }
    }
}

describe("authorization matrix (/api/v1/** and /gateway/v1/**)", () => {
    const suffix = randomUUID().slice(0, 8);
    let server: Server;
    let url: string;
    let enumerated: RouteEntry[];
    let gatewayScopesByRoute: Map<string, Scope>;
    const cookies: Record<string, string> = {};
    let ownerId = "";
    let locationId = "";
    let deviceId = "";
    let deviceToken = "";
    const createdDeviceIds: string[] = [];
    const createdCredentialIds: string[] = [];
    let gwAllAuth = "";
    let gwCatalogOnlyAuth = "";
    let gwLocationsOnlyAuth = "";
    let hadSetupComplete = false;

    before(async () => {
        await migrateTestDb();
        resetPairingLimits();
        resetDeviceTokenLimits();

        const [setupRow] = await drizzleDB
            .select()
            .from(setupStateTable)
            .where(eq(setupStateTable.id, 1))
            .limit(1);
        hadSetupComplete = Boolean(setupRow);

        const auth = createAuth();
        for (const role of ["owner", "manager", "cashier", "viewer"] as const) {
            const email = `authz-${role}-${suffix}@example.test`;
            const { user } = await auth.api.createUser({
                body: {
                    email,
                    password: "correct-horse-battery",
                    name: role,
                    role,
                },
            });
            if (role === "owner") ownerId = user.id;
            const { headers } = await auth.api.signInEmail({
                body: { email, password: "correct-horse-battery" },
                returnHeaders: true,
            });
            cookies[role] = (headers.get("set-cookie") ?? "").split(";")[0];
        }

        const location = await createLocalLocation({
            name: `Authz Store ${suffix}`,
            currency: "CAD",
            country: "CA",
        });
        locationId = location.id;

        const device = await createConfigDevice();
        deviceId = device.id;
        createdDeviceIds.push(device.id);
        await updateConfigDevice(device.id, {
            pairingCode: null,
            pairedAt: new Date(),
            squareLocation: locationId,
            deviceHardwareId: `hw-${suffix}`,
            deviceType: "MOBILE_READER",
            customerFacing: false,
        });
        deviceToken = (await issueDeviceToken(device.id))!;

        const allGw = await createCredential(
            {
                name: `authz-all-${suffix}`,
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
        createdCredentialIds.push(allGw.credential.id);
        gwAllAuth = basicHeader(allGw.credential.id, allGw.client_secret);

        const catGw = await createCredential(
            {
                name: `authz-cat-${suffix}`,
                scopes: ["catalog:read"],
                location_ids: [locationId],
                rate_limit_per_minute: 1000,
            },
            ownerId,
        );
        createdCredentialIds.push(catGw.credential.id);
        gwCatalogOnlyAuth = basicHeader(
            catGw.credential.id,
            catGw.client_secret,
        );

        const locGw = await createCredential(
            {
                name: `authz-loc-${suffix}`,
                scopes: ["locations:read"],
                location_ids: [locationId],
                rate_limit_per_minute: 1000,
            },
            ownerId,
        );
        createdCredentialIds.push(locGw.credential.id);
        gwLocationsOnlyAuth = basicHeader(
            locGw.credential.id,
            locGw.client_secret,
        );

        const app = createApp();
        app.locals.pluginRegistry = new TessellatePluginRegistry();
        mountApiRoutes(app, app.locals.pluginRegistry.apiRegistry);
        enumerated = enumerateV1AndGatewayRoutes(app);

        const gwRegistry = buildGatewayRegistry(routes);
        gatewayScopesByRoute = new Map(
            gwRegistry
                .list()
                .map((e) => [
                    `${e.operation.method} ${e.publicPath}`,
                    e.operation.scope,
                ]),
        );

        server = await new Promise((resolve) => {
            const s = app.listen(0, "127.0.0.1", () => resolve(s));
        });
        url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    });

    after(async () => {
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
        for (const id of createdDeviceIds) await deleteConfigDevice(id);
        for (const id of createdCredentialIds) {
            await drizzleDB
                .delete(apiCredentialsTable)
                .where(eq(apiCredentialsTable.id, id));
        }
        if (locationId) await removeLocation(locationId);
        if (!hadSetupComplete) {
            await drizzleDB
                .delete(setupStateTable)
                .where(eq(setupStateTable.id, 1));
        }
        await pool.query(
            `DELETE FROM "tessellate-auth-user" WHERE email LIKE $1`,
            [`authz-%-${suffix}@example.test`],
        );
        await pool.end();
        await (await getRedisClient())?.quit();
    });

    const call = async (
        method: string,
        path: string,
        opts: { cookie?: string; auth?: string; body?: unknown } = {},
    ) => {
        const hasBody =
            method !== "GET" && method !== "HEAD" && opts.body !== undefined;
        const res = await fetch(url + path, {
            method,
            redirect: "manual",
            headers: {
                ...(hasBody ? { "content-type": "application/json" } : {}),
                ...(opts.cookie ? { cookie: opts.cookie } : {}),
                ...(opts.auth ? { authorization: opts.auth } : {}),
            },
            body: hasBody ? JSON.stringify(opts.body) : undefined,
        });
        // Track any device rows created by GET /pair-device/ so we clean them up.
        if (
            path === "/api/v1/config/devices/pair-device/" &&
            res.status === 200
        ) {
            try {
                const json = (await res.json()) as { id?: string };
                if (json?.id) createdDeviceIds.push(json.id);
            } catch {
                // ignore
            }
        }
        return res;
    };

    it("every registered /api/v1/** and /gateway/v1/** route is declared in AUTHZ_MATRIX", () => {
        assert.ok(
            enumerated.length > 70,
            `expected >70 enumerated routes, got ${enumerated.length}`,
        );
        const registered = new Set(
            enumerated.map((r) => `${r.method} ${r.path}`),
        );
        const declared = new Set(Object.keys(AUTHZ_MATRIX));

        const missing = [...registered].filter((k) => !declared.has(k));
        const stale = [...declared].filter((k) => !registered.has(k));

        assert.deepEqual(
            missing,
            [],
            `New route(s) missing from AUTHZ_MATRIX — declare their access in test/authzMatrix.test.ts:\n  ${missing.join("\n  ")}`,
        );
        assert.deepEqual(
            stale,
            [],
            `Stale route(s) in AUTHZ_MATRIX no longer registered in the app:\n  ${stale.join("\n  ")}`,
        );
    });

    it("enforces the authorization matrix for every caller across every route", async () => {
        const ctx: ProbeContext = { locationId, deviceId };
        const failures: string[] = [];

        for (const entry of enumerated) {
            const key = `${entry.method} ${entry.path}`;
            const spec = AUTHZ_MATRIX[key];
            if (!spec) continue;

            const method = spec.probeMethod ?? entry.method;
            const path =
                typeof spec.probePath === "function"
                    ? spec.probePath(ctx)
                    : (spec.probePath ?? fillParams(entry.path, ctx));
            const body =
                spec.body !== undefined
                    ? spec.body(ctx)
                    : method === "POST" ||
                        method === "PUT" ||
                        method === "PATCH"
                      ? {}
                      : undefined;

            // Choose a gateway credential that lacks the route's required scope.
            const normalizedGatewayKey = `${entry.method} ${entry.path.replace(/\/$/, "")}`;
            const requiredScope =
                gatewayScopesByRoute.get(key) ??
                gatewayScopesByRoute.get(normalizedGatewayKey);
            const wrongGwAuth =
                requiredScope === "locations:read"
                    ? gwCatalogOnlyAuth
                    : gwLocationsOnlyAuth;

            const callers: {
                name: keyof Pick<
                    MatrixRow,
                    | "signedOut"
                    | "owner"
                    | "manager"
                    | "cashier"
                    | "viewer"
                    | "device"
                    | "gatewayOk"
                    | "gatewayWrong"
                >;
                opts: { cookie?: string; auth?: string; body?: unknown };
            }[] = [
                { name: "signedOut", opts: { body } },
                { name: "owner", opts: { cookie: cookies.owner, body } },
                { name: "manager", opts: { cookie: cookies.manager, body } },
                { name: "cashier", opts: { cookie: cookies.cashier, body } },
                { name: "viewer", opts: { cookie: cookies.viewer, body } },
                {
                    name: "device",
                    opts: { auth: `Bearer ${deviceToken}`, body },
                },
                { name: "gatewayOk", opts: { auth: gwAllAuth, body } },
                { name: "gatewayWrong", opts: { auth: wrongGwAuth, body } },
            ];

            for (const caller of callers) {
                const res = await call(method, path, caller.opts);
                try {
                    assertOutcome(
                        res.status,
                        spec[caller.name],
                        `${key} [${caller.name}]`,
                        spec.allow500,
                    );
                } catch (err) {
                    failures.push((err as Error).message);
                }
            }
        }

        assert.deepEqual(
            failures,
            [],
            `Authorization matrix violations (${failures.length}):\n${failures.join("\n")}`,
        );
    });
});
