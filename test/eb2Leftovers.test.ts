import "@/test/localProvider";
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createServer, request as httpRequest, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { WebSocket } from "ws";
import { pool } from "@/services/db/postgres";
import { getRedisClient } from "@/services/redis";
import { createAuth } from "@/services/auth";
import { createApp, mountApiRoutes } from "@/app";
import { urlConfig } from "@/config/urls";
import { TessellatePluginRegistry } from "@/utils/registry/plugin/pluginRegistry";
import { setupWebSocket } from "@/services/websocket/websocket";
import { createLocalLocation, removeLocation } from "@/services/db/locations";
import { processorRegistry } from "@/services/processors/registry";
import { getEnabledProcessorConfig } from "@/services/processors/settings";
import { createTestProcessor } from "./fixtures/testProcessor";
import { migrateTestDb } from "./helpers/db";

const execFileAsync = promisify(execFile);

interface Closed {
    code: number;
    reason: string;
}

function openSocket(url: string, headers: Record<string, string> = {}) {
    return new Promise<{ ws: WebSocket; closed: Promise<Closed> }>(
        (resolve, reject) => {
            const ws = new WebSocket(url, { headers });
            const closed = new Promise<Closed>((done) =>
                ws.once("close", (code, reason) =>
                    done({ code, reason: reason.toString() }),
                ),
            );
            ws.once("error", reject);
            ws.once("message", () => resolve({ ws, closed }));
        },
    );
}

const within = <T>(promise: Promise<T>, ms: number) =>
    Promise.race([
        promise,
        new Promise<"open">((resolve) => setTimeout(() => resolve("open"), ms)),
    ]);

describe("E-B2 backend leftovers (AUTH-12, AUTH-13, SETT-9, SETT-11)", () => {
    const suffix = randomUUID().slice(0, 8);
    const password = "correct-horse-battery";
    let server: Server;
    let url: string;
    let wsUrl: string;
    let ownerCookie = "";
    let locationId = "";
    const sockets: WebSocket[] = [];

    async function createSignedInUser(role: "owner" | "viewer") {
        const auth = createAuth();
        const email = `eb2-${role}-${randomUUID().slice(0, 6)}-${suffix}@example.test`;
        const { user } = await auth.api.createUser({
            body: { email, password, name: role, role },
        });
        const { headers } = await auth.api.signInEmail({
            body: { email, password },
            returnHeaders: true,
        });
        const cookie = (headers.get("set-cookie") ?? "").split(";")[0];
        return { id: user.id, email, cookie };
    }

    before(async () => {
        await migrateTestDb();
        if (!processorRegistry.get("test")) {
            processorRegistry.register(createTestProcessor());
        }
        ownerCookie = (await createSignedInUser("owner")).cookie;
        locationId = (
            await createLocalLocation({
                name: `EB2 Store ${suffix}`,
                currency: "CAD",
                country: "CA",
            })
        ).id;

        const app = createApp();
        app.locals.pluginRegistry = new TessellatePluginRegistry();
        mountApiRoutes(app, app.locals.pluginRegistry.apiRegistry);
        server = createServer(app);
        // Fast revalidation interval so session revocation closes the socket quickly.
        setupWebSocket(server, 100);
        await new Promise<void>((resolve) =>
            server.listen(0, "127.0.0.1", resolve),
        );
        const { port } = server.address() as AddressInfo;
        url = `http://127.0.0.1:${port}`;
        wsUrl = `ws://127.0.0.1:${port}/ws`;
    });

    after(async () => {
        try {
            for (const ws of sockets) ws.terminate();
            // Restore provider to local so other suites are unaffected.
            await fetch(`${url}/api/v1/config/provider`, {
                method: "POST",
                headers: {
                    "content-type": "application/json",
                    cookie: ownerCookie,
                },
                body: JSON.stringify({ provider: "local" }),
            });
            server.closeAllConnections();
            await new Promise<void>((resolve) => server.close(() => resolve()));
            await pool.query(
                `DELETE FROM "tessellate-payment-processor-settings" WHERE location_id = $1`,
                [locationId],
            );
            if (locationId) await removeLocation(locationId);
            await pool.query(
                `DELETE FROM "tessellate-auth-user" WHERE email LIKE $1`,
                [`eb2-%-${suffix}@example.test`],
            );
        } finally {
            await pool.end();
            await (await getRedisClient())?.quit();
        }
    });

    it("AUTH-12: revoking a user session closes their open WebSocket with 4401", async () => {
        const target = await createSignedInUser("viewer");
        const bystander = await createSignedInUser("viewer");

        const targetConn = await openSocket(wsUrl, { cookie: target.cookie });
        const bystanderConn = await openSocket(wsUrl, {
            cookie: bystander.cookie,
        });
        sockets.push(targetConn.ws, bystanderConn.ws);

        // Revoke the user's session via sign-out (or session deletion).
        const signOutRes = await fetch(`${url}/api/v1/auth/sign-out`, {
            method: "POST",
            headers: {
                "content-type": "application/json",
                cookie: target.cookie,
                origin: url,
            },
            body: "{}",
        });
        assert.equal(signOutRes.status, 200);

        assert.deepEqual(await within(targetConn.closed, 1500), {
            code: 4401,
            reason: "session ended",
        });
        assert.equal(await within(bystanderConn.closed, 300), "open");
    });

    it("AUTH-13: PUBLIC_URL 404 mode hides admin routes on the public host while serving gateway, webhooks and health", async () => {
        const originalPublicUrl = urlConfig.publicUrl;
        const originalPublicHost = urlConfig.publicHost;
        try {
            urlConfig.publicUrl = "https://public.example.test";
            urlConfig.publicHost = "public.example.test";

            const { port } = server.address() as AddressInfo;
            const req = (path: string, method = "GET") =>
                new Promise<{ status: number }>((resolve, reject) => {
                    const r = httpRequest(
                        {
                            host: "127.0.0.1",
                            port,
                            path,
                            method,
                            headers: { Host: "public.example.test" },
                        },
                        (res) => {
                            res.resume();
                            res.on("end", () =>
                                resolve({ status: res.statusCode ?? 0 }),
                            );
                        },
                    );
                    r.on("error", reject);
                    r.end();
                });

            // Admin / internal routes answer 404 on the public host
            for (const path of [
                "/",
                "/api/v1/setup/status",
                "/api/v1/locations/",
                "/api/v1/config/settings/",
                "/api/v1/auth/ok",
            ]) {
                const res = await req(path);
                assert.equal(
                    res.status,
                    404,
                    `expected 404 on public host for ${path}, got ${res.status}`,
                );
            }

            // Public surfaces remain reachable on the public host
            assert.equal((await req("/health")).status, 200);
            assert.equal((await req("/gateway/v1/openapi.json")).status, 200);
            assert.equal((await req("/gateway/v1/docs")).status, 200);
            // Webhook route is reachable (401 unsigned, not 404 from hostGuard)
            const wh = await req("/webhooks/test", "POST");
            assert.notEqual(wh.status, 404);
        } finally {
            urlConfig.publicUrl = originalPublicUrl;
            urlConfig.publicHost = originalPublicHost;
        }
    });

    it("SETT-9: provider switch persists across a fresh process restart even when PROVIDER=local", async () => {
        const readAfterRestart = async () => {
            const { stdout } = await execFileAsync(
                process.execPath,
                [
                    "--import",
                    "tsx",
                    "--import",
                    "./test/helpers/env.ts",
                    "-e",
                    `import { initActiveProvider, getActiveProviderId } from "@/services/providers";
import { pool } from "@/services/db/postgres";
await initActiveProvider();
console.log("PROVIDER=" + getActiveProviderId());
await pool.end();`,
                ],
                {
                    cwd: process.cwd(),
                    env: { ...process.env, PROVIDER: "local" },
                },
            );
            const line = stdout
                .split(/\r?\n/)
                .find((l) => l.startsWith("PROVIDER="));
            return line?.slice("PROVIDER=".length);
        };

        const toSquare = await fetch(`${url}/api/v1/config/provider`, {
            method: "POST",
            headers: {
                "content-type": "application/json",
                cookie: ownerCookie,
            },
            body: JSON.stringify({ provider: "square" }),
        });
        assert.equal(toSquare.status, 200);
        assert.equal(await readAfterRestart(), "square");

        const toLocal = await fetch(`${url}/api/v1/config/provider`, {
            method: "POST",
            headers: {
                "content-type": "application/json",
                cookie: ownerCookie,
            },
            body: JSON.stringify({ provider: "local" }),
        });
        assert.equal(toLocal.status, 200);
        assert.equal(await readAfterRestart(), "local");
    });

    it("SETT-11: enabling, disabling, and re-enabling a payment processor preserves its encrypted config", async () => {
        const secret = `sk_eb2_${suffix}`;
        const put = (body: object) =>
            fetch(
                `${url}/api/v1/payments/processors/test/locations/${locationId}`,
                {
                    method: "PUT",
                    headers: {
                        "content-type": "application/json",
                        cookie: ownerCookie,
                    },
                    body: JSON.stringify(body),
                },
            );

        // Initially disabled
        const initialList = (await (
            await fetch(
                `${url}/api/v1/payments/processors?location_id=${locationId}`,
                { headers: { cookie: ownerCookie } },
            )
        ).json()) as { id: string; enabled: boolean; configured: boolean }[];
        const initial = initialList.find((p) => p.id === "test");
        assert.ok(initial);
        assert.equal(initial.enabled, false);
        assert.equal(await getEnabledProcessorConfig("test", locationId), null);

        // Enable with secret config
        const enableRes = await put({
            enabled: true,
            config: { apiKey: secret },
        });
        assert.equal(enableRes.status, 200);
        const enabled = (await enableRes.json()) as {
            enabled: boolean;
            configured: boolean;
            configured_keys: string[];
        };
        assert.equal(enabled.enabled, true);
        assert.equal(enabled.configured, true);
        assert.deepEqual(enabled.configured_keys, ["apiKey"]);
        assert.deepEqual(await getEnabledProcessorConfig("test", locationId), {
            apiKey: secret,
        });

        // Disable: processor is no longer returned as enabled
        const disableRes = await put({ enabled: false });
        assert.equal(disableRes.status, 200);
        assert.equal(await getEnabledProcessorConfig("test", locationId), null);

        // Re-enable without resending config: stored secret is preserved
        const reEnableRes = await put({ enabled: true });
        assert.equal(reEnableRes.status, 200);
        assert.deepEqual(await getEnabledProcessorConfig("test", locationId), {
            apiKey: secret,
        });
    });
});
