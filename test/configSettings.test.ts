import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { pool } from "@/services/db/postgres";
import { createAuth } from "@/services/auth";
import {
    deleteConfigSystem,
    getConfigSystem,
    upsertConfigSystem,
} from "@/services/db/configSystem";
import { configSettingsv1Endpoint } from "@/endpoints/v1/config/settings";
import { startTestApp, type TestApp } from "./helpers/app";
import { migrateTestDb } from "./helpers/db";

const suffix = randomUUID().slice(0, 8);
const PASSWORD = "correct-horse-battery";

async function sessionCookie(role: "owner" | "manager") {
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

describe("POST /config/settings", () => {
    let server: TestApp;
    let owner: string;
    let manager: string;
    let hadRow = false;

    before(async () => {
        await migrateTestDb();
        owner = await sessionCookie("owner");
        manager = await sessionCookie("manager");
        hadRow = (await getConfigSystem()) !== null;
        if (!hadRow) {
            await upsertConfigSystem({
                encryptedAccessToken: "test-access",
                encryptedRefreshToken: "test-refresh",
            });
        }
        server = await startTestApp((app) => {
            app.use("/api/v1/config/settings", configSettingsv1Endpoint.router);
        });
    });

    after(async () => {
        await server.close();
        if (!hadRow) await deleteConfigSystem();
        await pool.query(
            `DELETE FROM "tessellate-auth-user" WHERE email LIKE $1`,
            [`%-${suffix}@example.test`],
        );
        await pool.end();
    });

    const post = (body: unknown, cookie?: string) =>
        fetch(`${server.url}/api/v1/config/settings`, {
            method: "POST",
            headers: {
                "content-type": "application/json",
                ...(cookie ? { cookie } : {}),
            },
            body: JSON.stringify(body),
        });

    it("is for the owner only", async () => {
        assert.equal((await post({ locationId: "L1" })).status, 401);
        assert.equal((await post({ locationId: "L1" }, manager)).status, 403);
    });

    it("refuses an empty or unusable body with 400 instead of a server error", async () => {
        for (const body of [
            {},
            [],
            { locationId: 5 },
            { nonsense: "x" },
            // Columns that must not be written by hand.
            { id: 2 },
            { encryptedAccessToken: "stolen" },
        ]) {
            const res = await post(body, owner);
            assert.equal(res.status, 400, JSON.stringify(body));
            const text = await res.text();
            assert.ok(
                !text.includes("node_modules"),
                `no stack trace: ${text}`,
            );
        }
    });

    it("updates the allowed fields and never returns the stored tokens", async () => {
        const res = await post(
            { locationId: `LOC-${suffix}`, merchantId: null },
            owner,
        );
        assert.equal(res.status, 200);
        const body = await res.json();
        assert.equal(body.locationId, `LOC-${suffix}`);
        assert.equal(body.merchantId, null);
        assert.ok(!("encryptedAccessToken" in body));
        assert.ok(!("encryptedRefreshToken" in body));
    });
});
