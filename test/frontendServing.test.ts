import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
    frontendFallback,
    frontendPages,
    resolveFrontendDir,
} from "@/middleware/frontend";
import { startTestApp, type TestApp } from "./helpers/app";

const HTML = { accept: "text/html,application/xhtml+xml" };

describe("serving the built frontend", () => {
    let dir: string;
    let server: TestApp;

    before(async () => {
        dir = mkdtempSync(path.join(tmpdir(), "frontend-"));
        mkdirSync(path.join(dir, "assets"));
        writeFileSync(path.join(dir, "index.html"), "<html>app</html>");
        writeFileSync(path.join(dir, "vite.svg"), "<svg/>");
        writeFileSync(path.join(dir, "assets", "app-abc123.js"), "1;");

        server = await startTestApp((app) => {
            app.use(frontendPages(dir));
            app.get("/", (_req, res) => {
                res.json({ message: "welcome" });
            });
            app.get("/health", (_req, res) => {
                res.json({ status: "ok" });
            });
            // Stands in for the plugin dispatcher, which needs a login.
            app.use("/plugins/:name", (_req, res) => {
                res.status(401).json({ message: "dispatcher" });
            });
            app.use(...frontendFallback(dir));
        });
    });

    after(async () => {
        await server.close();
        rmSync(dir, { recursive: true, force: true });
    });

    const get = (p: string, headers: Record<string, string> = {}) =>
        fetch(`${server.url}${p}`, { headers });

    it("serves the entry page at the root without caching it", async () => {
        const res = await get("/", HTML);
        assert.equal(res.status, 200);
        assert.equal(await res.text(), "<html>app</html>");
        assert.equal(res.headers.get("cache-control"), "no-cache");
    });

    it("keeps the backend's own answer at the root for API clients", async () => {
        const res = await get("/", { accept: "application/json" });
        assert.deepEqual(await res.json(), { message: "welcome" });
    });

    it("serves hashed assets with long immutable caching", async () => {
        const res = await get("/assets/app-abc123.js");
        assert.equal(res.status, 200);
        assert.equal(
            res.headers.get("cache-control"),
            "public, max-age=31536000, immutable",
        );
    });

    it("does not cache other static files for a year", async () => {
        const res = await get("/vite.svg");
        assert.equal(res.status, 200);
        assert.equal(res.headers.get("cache-control"), "no-cache");
    });

    it("answers a missing asset with 404, not the app", async () => {
        const res = await get("/assets/gone-zzz.js", HTML);
        assert.equal(res.status, 404);
    });

    it("falls back to the entry page for application routes", async () => {
        const res = await get("/pos/checkout");
        assert.equal(res.status, 200);
        assert.equal(await res.text(), "<html>app</html>");
    });

    it("leaves backend paths to the backend", async () => {
        for (const p of ["/api/v1/nothing", "/gateway/v1/nothing", "/ws"]) {
            const res = await get(p, HTML);
            assert.equal(res.status, 404, p);
            assert.notEqual(await res.text(), "<html>app</html>", p);
        }
    });

    it("lets API routes win over the entry page", async () => {
        const res = await get("/health");
        assert.deepEqual(await res.json(), { status: "ok" });
    });

    it("only falls back for GET and HEAD", async () => {
        const res = await fetch(`${server.url}/pos/checkout`, {
            method: "POST",
        });
        assert.equal(res.status, 404);
    });

    describe("plugin pages", () => {
        it("sends an HTML navigation to a plugin page to the app", async () => {
            for (const p of [
                "/plugins/loyalty",
                "/plugins/loyalty/",
                "/plugins/loyalty/customers",
            ]) {
                const res = await get(p, HTML);
                assert.equal(res.status, 200, p);
                assert.equal(await res.text(), "<html>app</html>", p);
            }
        });

        it("keeps a plugin's api and assets with the backend", async () => {
            for (const p of [
                "/plugins/loyalty/api/summary",
                "/plugins/loyalty/api",
                "/plugins/loyalty/assets/client.js",
            ]) {
                const res = await get(p, HTML);
                assert.equal(res.status, 401, p);
            }
        });

        it("keeps non-HTML requests under a plugin with the backend", async () => {
            const res = await get("/plugins/loyalty/customers", {
                accept: "application/json",
            });
            assert.equal(res.status, 401);
        });

        it("treats a page named like api as a page", async () => {
            const res = await get("/plugins/loyalty/apiary", HTML);
            assert.equal(res.status, 200);
            assert.equal(await res.text(), "<html>app</html>");
        });
    });
});

describe("resolveFrontendDir", () => {
    let dir: string;
    before(() => {
        dir = mkdtempSync(path.join(tmpdir(), "frontend-dir-"));
    });
    after(() => rmSync(dir, { recursive: true, force: true }));

    it("is off when FRONTEND_DIR is unset or blank", () => {
        assert.equal(resolveFrontendDir({}), null);
        assert.equal(resolveFrontendDir({ FRONTEND_DIR: "  " }), null);
    });

    it("is off when the directory has no index.html", () => {
        assert.equal(resolveFrontendDir({ FRONTEND_DIR: dir }), null);
    });

    it("returns the resolved directory when index.html exists", () => {
        writeFileSync(path.join(dir, "index.html"), "x");
        assert.equal(resolveFrontendDir({ FRONTEND_DIR: dir }), dir);
    });
});
