import { after, before, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { pool } from "@/services/db/postgres";
import { createAuth } from "@/services/auth";
import { issueDeviceToken } from "@/auth/deviceToken";
import {
    createConfigDevice,
    deleteConfigDevice,
    updateConfigDevice,
} from "@/services/db/configDevice";
import {
    configDevicev1Endpoint,
    resetPairingLimits,
    PIN_FAILURE_MAX,
} from "@/endpoints/v1/config/devices";
import { configSettingsv1Endpoint } from "@/endpoints/v1/config/settings";
import { clearAdminPin } from "@/services/adminPin";
import { startTestApp, type TestApp } from "./helpers/app";
import { migrateTestDb } from "./helpers/db";

const suffix = randomUUID().slice(0, 8);
const PASSWORD = "correct-horse-battery";

async function sessionCookie(role: "owner" | "cashier") {
    const auth = createAuth();
    const email = `${role}-${suffix}@example.test`;
    await auth.api.createUser({
        body: { email, password: PASSWORD, name: role, role },
    });
    const { headers } = await auth.api.signInEmail({
        body: { email, password: PASSWORD },
        returnHeaders: true,
    });
    return (headers.get("set-cookie") ?? "").split(";")[0];
}

describe("admin PIN", () => {
    let server: TestApp;
    let owner: string;
    let cashier: string;
    const deviceIds: string[] = [];

    before(async () => {
        await migrateTestDb();
        owner = await sessionCookie("owner");
        cashier = await sessionCookie("cashier");
        server = await startTestApp((app) => {
            app.use("/api/v1/config/devices", configDevicev1Endpoint.router);
            app.use("/api/v1/config/settings", configSettingsv1Endpoint.router);
        });
    });

    after(async () => {
        await server.close();
        await clearAdminPin();
        for (const id of deviceIds) await deleteConfigDevice(id);
        await pool.query(
            `DELETE FROM "tessellate-auth-user" WHERE email LIKE $1`,
            [`%-${suffix}@example.test`],
        );
        await pool.end();
    });

    beforeEach(async () => {
        await clearAdminPin();
        resetPairingLimits();
    });

    async function pairedDevice() {
        const device = await createConfigDevice();
        deviceIds.push(device.id);
        await updateConfigDevice(device.id, {
            pairingCode: null,
            pairedAt: new Date(),
        });
        const token = (await issueDeviceToken(device.id))!;
        return { id: device.id, token };
    }

    const settings = (method: string, cookie: string, body?: unknown) =>
        fetch(`${server.url}/api/v1/config/settings/admin-pin`, {
            method,
            headers: { "content-type": "application/json", cookie },
            body: body === undefined ? undefined : JSON.stringify(body),
        });
    const verify = (
        deviceId: string,
        token: string,
        pin: unknown,
    ): Promise<Response> =>
        fetch(`${server.url}/api/v1/config/devices/${deviceId}/verify-pin`, {
            method: "POST",
            headers: {
                "content-type": "application/json",
                authorization: `Bearer ${token}`,
            },
            body: JSON.stringify({ pin }),
        });

    it("reports whether a PIN is set without ever returning it", async () => {
        const before = await settings("GET", owner);
        assert.deepEqual(await before.json(), { configured: false, length: 4 });
        assert.equal(
            (await settings("PUT", owner, { pin: "1234" })).status,
            200,
        );
        const res = await settings("GET", owner);
        const body = await res.json();
        assert.equal(body.configured, true);
        assert.ok(!JSON.stringify(body).includes("1234"));
    });

    it("lets only an admin set or clear it, and only as 4 digits", async () => {
        assert.equal(
            (await settings("PUT", cashier, { pin: "1234" })).status,
            403,
        );
        assert.equal((await settings("DELETE", cashier)).status, 403);
        for (const pin of ["123", "12345", "12a4", 1234, undefined]) {
            assert.equal((await settings("PUT", owner, { pin })).status, 400);
        }
        await settings("PUT", owner, { pin: "1234" });
        await settings("DELETE", owner);
        const res = await settings("GET", owner);
        assert.equal((await res.json()).configured, false);
    });

    it("accepts the right PIN and rejects a wrong one", async () => {
        const device = await pairedDevice();
        await settings("PUT", owner, { pin: "4821" });
        const ok = await verify(device.id, device.token, "4821");
        assert.deepEqual(await ok.json(), { valid: true, configured: true });
        const bad = await verify(device.id, device.token, "0000");
        assert.deepEqual(await bad.json(), { valid: false, configured: true });
    });

    it("says so when no PIN has been set", async () => {
        const device = await pairedDevice();
        const res = await verify(device.id, device.token, "1234");
        assert.deepEqual(await res.json(), { valid: false, configured: false });
    });

    it("only answers the device itself, and needs a well-formed PIN", async () => {
        const a = await pairedDevice();
        const b = await pairedDevice();
        await settings("PUT", owner, { pin: "4821" });
        assert.equal((await verify(b.id, a.token, "4821")).status, 403);
        assert.equal(
            (
                await fetch(
                    `${server.url}/api/v1/config/devices/${a.id}/verify-pin`,
                    {
                        method: "POST",
                        headers: {
                            "content-type": "application/json",
                            cookie: owner,
                        },
                        body: JSON.stringify({ pin: "4821" }),
                    },
                )
            ).status,
            403,
        );
        assert.equal((await verify(a.id, a.token, "12")).status, 400);
    });

    it("locks a device out after repeated wrong guesses", async () => {
        const device = await pairedDevice();
        await settings("PUT", owner, { pin: "4821" });
        for (let i = 0; i < PIN_FAILURE_MAX; i++) {
            assert.equal(
                (await verify(device.id, device.token, "0000")).status,
                200,
            );
        }
        const locked = await verify(device.id, device.token, "4821");
        assert.equal(locked.status, 429);
        assert.ok(locked.headers.get("retry-after"));
    });
});
