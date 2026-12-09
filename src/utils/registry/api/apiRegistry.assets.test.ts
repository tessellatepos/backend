import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import express from "express";
import { TessellatePluginDatabaseRegistry } from "@/utils/registry/database/pluginDatabaseRegistry";
import { TessellateApiRegistry } from "./apiRegistry";
import { TessellatePluginApiRegistry } from "./pluginApiRegistry";

describe("plugin client bundle route", () => {
    const originalCwd = process.cwd();
    let root: string;
    let server: Server;
    let base: string;

    before(async () => {
        // A hidden folder in the path (like ~/.local/share/...) must not hide the bundle.
        root = mkdtempSync(path.join(os.tmpdir(), "tess-assets-"));
        const dist = path.join(root, ".hidden", "plugins", "demo", "dist");
        mkdirSync(dist, { recursive: true });
        writeFileSync(path.join(dist, "client.js"), "export const x = 1;");
        process.chdir(path.join(root, ".hidden"));

        const app = express();
        new TessellateApiRegistry(
            app,
            new TessellatePluginApiRegistry(
                new TessellatePluginDatabaseRegistry(),
            ),
        ).loadRoutes();
        server = await new Promise<Server>((resolve) => {
            const s = app.listen(0, () => resolve(s));
        });
        base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    });

    after(() => {
        server.close();
        process.chdir(originalCwd);
        rmSync(root, { recursive: true, force: true });
    });

    it("serves dist/<file> when the plugins folder sits under a dot-directory", async () => {
        const res = await fetch(`${base}/plugins/demo/assets/client.js`);
        assert.equal(res.status, 200);
        assert.equal(await res.text(), "export const x = 1;");
    });

    it("refuses a name that tries to leave dist", async () => {
        const res = await fetch(
            `${base}/plugins/demo/assets/..%2Fpackage.json`,
        );
        assert.equal(res.status, 404);
    });
});
