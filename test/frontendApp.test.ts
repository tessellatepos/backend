import "@/test/localProvider";
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { pool } from "@/services/db/postgres";
import { createApp, mountApiRoutes } from "@/app";
import { TessellatePluginRegistry } from "@/utils/registry/plugin/pluginRegistry";

const HTML = { accept: "text/html" };

describe("the real app with FRONTEND_DIR set", () => {
    let dir: string;
    let server: Server;
    let url: string;

    before(async () => {
        dir = mkdtempSync(path.join(tmpdir(), "frontend-app-"));
        writeFileSync(path.join(dir, "index.html"), "<html>app</html>");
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
        rmSync(dir, { recursive: true, force: true });
        await pool.end();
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
