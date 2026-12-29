process.env.SQUARE_APPLICATION_ID ??= "sq0idp-test";
process.env.SQUARE_APPLICATION_SECRET ??= "sq0csp-test-secret";
import { after, before, describe, it, mock } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { SquareClient } from "square";
import { issueDeviceToken } from "@/auth/deviceToken";
import { squarev1Endpoint } from "@/endpoints/v1/square";
import { encrypt } from "@/services/crypto";
import {
    createConfigDevice,
    deleteConfigDevice,
    updateConfigDevice,
} from "@/services/db/configDevice";
import {
    deleteConfigSystem,
    getConfigSystem,
    upsertConfigSystem,
} from "@/services/db/configSystem";
import { createLocalLocation, removeLocation } from "@/services/db/locations";
import { pool } from "@/services/db/postgres";
import { startTestApp, type TestApp } from "./helpers/app";
import { migrateTestDb } from "./helpers/db";

describe("POST /square/oauth/mobile-token currency", () => {
    let server: TestApp;
    let deviceId: string;
    let deviceToken: string;
    let created = false;
    const locationIds: string[] = [];

    before(async () => {
        await migrateTestDb();

        assert.equal(await getConfigSystem(), null);
        for (const currency of ["CAD", "USD"] as const) {
            const location = await createLocalLocation({
                name: `Store ${currency}`,
                currency,
                country: currency === "CAD" ? "CA" : "US",
            });
            locationIds.push(location.id);
        }
        await upsertConfigSystem({
            encryptedAccessToken: encrypt("access"),
            encryptedRefreshToken: encrypt("refresh"),
            locationId: locationIds[0],
        });
        created = true;
        const device = await createConfigDevice();
        deviceId = device.id;
        await updateConfigDevice(deviceId, { pairedAt: new Date() });
        deviceToken = (await issueDeviceToken(deviceId))!;
        // Square's side of the refresh: the only call that leaves the server.
        mock.method(
            Object.getPrototypeOf(new SquareClient({ token: "t" }).oAuth),
            "obtainToken",
            async () => ({ accessToken: "short-lived" }),
        );
        server = await startTestApp((app) => {
            app.use("/api/v1/square", squarev1Endpoint.router);
        });
    });

    after(async () => {
        mock.restoreAll();
        await server?.close();
        if (deviceId) await deleteConfigDevice(deviceId);
        if (created) await deleteConfigSystem();
        for (const id of locationIds) await removeLocation(id);
        await pool.end();
    });

    async function mobileToken() {
        const res = await fetch(
            `${server.url}/api/v1/square/oauth/mobile-token`,
            {
                method: "POST",
                headers: {
                    "Content-Type": "application/json",
                    Authorization: `Bearer ${deviceToken}`,
                },
                body: JSON.stringify({ deviceId }),
            },
        );
        assert.equal(res.status, 200);
        return (await res.json()) as Record<string, unknown>;
    }

    it("sends the default location's currency", async () => {
        const body = await mobileToken();
        assert.equal(body.accessToken, "short-lived");
        assert.equal(body.locationId, locationIds[0]);
        assert.equal(body.currency, "CAD");
    });

    it("sends the currency of the location the device is pinned to", async () => {
        await updateConfigDevice(deviceId, { squareLocation: locationIds[1] });
        const body = await mobileToken();
        assert.equal(body.locationId, locationIds[1]);
        assert.equal(body.currency, "USD");
    });

    it("sends null for a location that has not been synced", async () => {
        const unknown = `L${randomUUID().slice(0, 8)}`;
        await updateConfigDevice(deviceId, { squareLocation: unknown });
        const body = await mobileToken();
        assert.equal(body.locationId, unknown);
        assert.equal(body.currency, null);
    });
});
