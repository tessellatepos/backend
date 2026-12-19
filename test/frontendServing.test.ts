import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import {
    mkdirSync,
    mkdtempSync,
    realpathSync,
    rmSync,
    symlinkSync,
    writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
    frontendAssets,
    frontendFallback,
    frontendPages,
    resolveFrontendDir,
} from "@/middleware/frontend";
import { startTestApp, type TestApp } from "./helpers/app";

const HTML = { accept: "text/html,application/xhtml+xml" };

describe("serving the built frontend", () => {
    let outside: string;
    let dir: string;
    let server: TestApp;

    before(async () => {
        // A secret beside the frontend directory, reachable only by symlink.
        outside = mkdtempSync(path.join(tmpdir(), "frontend-outside-"));
        writeFileSync(path.join(outside, "secret.txt"), "secret");
        mkdirSync(path.join(outside, "secret-dir"));
        writeFileSync(path.join(outside, "secret-dir", "a.txt"), "secret");
        dir = path.join(outside, "site");
        mkdirSync(dir);
        mkdirSync(path.join(dir, "assets"));
        symlinkSync(
            path.join(outside, "secret.txt"),
            path.join(dir, "link.txt"),
        );
        symlinkSync(
            path.join(outside, "secret.txt"),
            path.join(dir, "assets", "link.js"),
        );
        symlinkSync(
            path.join(outside, "secret-dir"),
            path.join(dir, "linkdir"),
        );
        writeFileSync(path.join(dir, "inside.txt"), "inside");
        symlinkSync(
            path.join(dir, "inside.txt"),
            path.join(dir, "ok-link.txt"),
        );
        writeFileSync(path.join(dir, "index.html"), "<html>app</html>");
        writeFileSync(path.join(dir, "vite.svg"), "<svg/>");
        writeFileSync(path.join(dir, "assets", "app-abc123.js"), "1;");

        server = await startTestApp((app) => {
            app.use("/assets", ...frontendAssets(dir));
            app.use(frontendPages(dir));
            app.get("/", (_req, res) => {
                res.json({ message: "welcome" });
            });
            app.get("/health", (_req, res) => {
                res.json({ status: "ok" });
            });
            // Stands in for the plugin dispatcher, which needs a login. A
            // signed-in request to an unknown plugin route falls through.
            app.use("/plugins/:name", (req, res, next) => {
                if (req.headers.authorization) return next();
                res.status(401).json({ message: "dispatcher" });
            });
            app.use(...frontendFallback(dir));
        });
    });

    after(async () => {
        await server.close();
        rmSync(outside, { recursive: true, force: true });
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

    it("never serves a file whose real path is outside the directory", async () => {
        for (const p of [
            "/link.txt",
            "/assets/link.js",
            "/linkdir/a.txt",
            "/../secret.txt",
            "/%2e%2e/secret.txt",
            "/assets/%2e%2e/%2e%2e/secret.txt",
            `/${encodeURIComponent(path.join(outside, "secret.txt"))}`,
        ]) {
            const res = await get(p, HTML);
            const body = await res.text();
            assert.notEqual(body, "secret", p);
        }
    });

    it("rejects a malformed URI with 400 before static serving", async () => {
        for (const p of ["/%E0%A4%A", "/assets/%zz.js", "/%"]) {
            const res = await get(p, HTML);
            assert.equal(res.status, 400, p);
        }
    });

    it("still serves a symlink that stays inside the directory", async () => {
        const res = await get("/ok-link.txt");
        assert.equal(res.status, 200);
        assert.equal(await res.text(), "inside");
    });

    it("does not redirect a directory path", async () => {
        const res = await get("/assets", { ...HTML });
        assert.equal(res.status, 404);
    });

    it("keeps explicit non-HTML requests for app routes with the backend", async () => {
        const res = await get("/pos/checkout", { accept: "application/json" });
        assert.equal(res.status, 404);
    });

    it("leaves backend paths with doubled leading slashes to the backend", async () => {
        for (const p of [
            "//api/v1/missing",
            "///gateway/v1/x",
            "//plugins/loyalty/api/summary",
        ]) {
            const res = await get(p, HTML);
            assert.equal(res.status, 404, p);
            assert.notEqual(await res.text(), "<html>app</html>", p);
        }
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

        it("keeps a plugin's api and assets with the backend in any case", async () => {
            for (const p of [
                "/plugins/loyalty/API/summary",
                "/plugins/loyalty/Api",
                "/plugins/loyalty/ASSETS/client.js",
            ]) {
                const res = await get(p, HTML);
                assert.equal(res.status, 401, p);
            }
        });

        it("answers an unknown signed-in plugin api route with 404, not the app", async () => {
            const res = await get("/plugins/loyalty/api/missing", {
                ...HTML,
                authorization: "Bearer test",
            });
            assert.equal(res.status, 404);
            assert.notEqual(await res.text(), "<html>app</html>");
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

    it("is off when the directory does not exist", () => {
        assert.equal(
            resolveFrontendDir({ FRONTEND_DIR: path.join(dir, "nope") }),
            null,
        );
    });

    it("is off when index.html is a directory", () => {
        const odd = path.join(dir, "odd");
        mkdirSync(path.join(odd, "index.html"), { recursive: true });
        assert.equal(resolveFrontendDir({ FRONTEND_DIR: odd }), null);
    });

    it("is off when index.html is a symlink out of the directory", () => {
        const linked = path.join(dir, "linked");
        mkdirSync(linked);
        writeFileSync(path.join(dir, "outside.html"), "x");
        symlinkSync(
            path.join(dir, "outside.html"),
            path.join(linked, "index.html"),
        );
        assert.equal(resolveFrontendDir({ FRONTEND_DIR: linked }), null);
    });

    it("returns the real directory when index.html exists", () => {
        writeFileSync(path.join(dir, "index.html"), "x");
        assert.equal(
            resolveFrontendDir({ FRONTEND_DIR: dir }),
            realpathSync(dir),
        );
    });
});
