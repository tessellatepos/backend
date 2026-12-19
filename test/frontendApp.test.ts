import "@/test/localProvider";
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import {
    mkdirSync,
    mkdtempSync,
    rmSync,
    symlinkSync,
    writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { createAuth } from "@/services/auth";
import { pool } from "@/services/db/postgres";
import { createApp, mountApiRoutes } from "@/app";
import { TessellatePluginRegistry } from "@/utils/registry/plugin/pluginRegistry";

const HTML = { accept: "text/html" };
const browser = { ...HTML, cookie: "better-auth.session_token=test-session" };

describe("the real app with FRONTEND_DIR set", () => {
    let fixture: string;
    let server: Server;
    let url: string;

    before(async () => {
        fixture = mkdtempSync(path.join(tmpdir(), "frontend-app-"));
        const dir = path.join(fixture, "site");
        mkdirSync(dir);
        writeFileSync(path.join(dir, "index.html"), "<html>app</html>");
        mkdirSync(path.join(dir, "assets"));
        writeFileSync(path.join(dir, "assets", "app-abc123.js"), "1;");
        const outside = path.join(fixture, "outside.js");
        writeFileSync(outside, "outside");
        symlinkSync(outside, path.join(dir, "assets", "link.js"));
        process.env.FRONTEND_DIR = dir;
        const app = createApp();
        mountApiRoutes(app, new TessellatePluginRegistry().apiRegistry);
        server = await new Promise((resolve) => {
            const s = app.listen(0, "127.0.0.1", () => resolve(s));
        });
        url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    });

    after(async () => {
        delete process.env.FRONTEND_DIR;
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
        rmSync(fixture, { recursive: true, force: true });
        await pool.end();
    });

    it("serves asset reads without a session lookup and authenticates page requests", async (t) => {
        const session = t.mock.method(
            createAuth().api,
            "getSession",
            async () => null,
        );
        for (const method of ["GET", "HEAD"]) {
            const res = await fetch(`${url}/assets/app-abc123.js`, {
                method,
                headers: browser,
            });
            assert.equal(res.status, 200);
            assert.equal(
                res.headers.get("cache-control"),
                "public, max-age=31536000, immutable",
            );
            assert.equal(await res.text(), method === "GET" ? "1;" : "");
        }
        assert.equal(session.mock.callCount(), 0);

        const page = await fetch(`${url}/assets-preview`, { headers: browser });
        assert.equal(await page.text(), "<html>app</html>");
        assert.equal(session.mock.callCount(), 1);
    });

    it("ends asset misses before session lookup or SPA fallback", async (t) => {
        const session = t.mock.method(
            createAuth().api,
            "getSession",
            async () => null,
        );
        for (const route of [
            "/assets",
            "/assets/",
            "/assets/missing",
            "/assets/missing.js",
            "/assets/link.js",
        ]) {
            const res = await fetch(url + route, {
                headers: browser,
                redirect: "manual",
            });
            assert.equal(res.status, 404, route);
            assert.equal(session.mock.callCount(), 0, route);
        }
    });

    it("serves the app at the root", async () => {
        const res = await fetch(`${url}/`, { headers: HTML });
        assert.equal(await res.text(), "<html>app</html>");
    });

    it("keeps the liveness probe", async () => {
        const res = await fetch(`${url}/health`, { headers: HTML });
        assert.deepEqual(await res.json(), { status: "ok" });
    });

    it("still guards the API: a protected route is not the app", async () => {
        const res = await fetch(`${url}/api/v1/config/settings`, {
            headers: HTML,
        });
        assert.equal(res.status, 401);
    });

    it("sends a signed-out plugin page navigation to the app, not a 401", async () => {
        const res = await fetch(`${url}/plugins/loyalty-sidebar/ledger`, {
            headers: HTML,
        });
        assert.equal(res.status, 200);
        assert.equal(await res.text(), "<html>app</html>");
    });

    it("still requires a login for a plugin's api", async () => {
        const res = await fetch(`${url}/plugins/loyalty-sidebar/api/summary`, {
            headers: HTML,
        });
        assert.equal(res.status, 401);
    });
});
