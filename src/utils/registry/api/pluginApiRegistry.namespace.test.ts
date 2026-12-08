import { describe, it, mock } from "node:test";
import assert from "node:assert/strict";
import {
    PluginApiMethod,
    type PluginApiMountDefinition,
    type PluginPermissionProvider,
} from "@tessellatepos/plugin-sdk";
import { TessellatePluginDatabaseRegistry } from "@/utils/registry/database/pluginDatabaseRegistry";
import { TessellatePluginApiRegistry } from "./pluginApiRegistry";

const noPermissions: PluginPermissionProvider = {
    cart: false,
    catalog: false,
    checkout: false,
    device: false,
    order: false,
    customer: false,
    auth: false,
    memberAuth: false,
    payment: false,
};

function route(path: string): PluginApiMountDefinition {
    return {
        route: path,
        method: PluginApiMethod.GET,
        handler: () => ({ body: {} }),
    };
}

describe("plugin API route namespace", () => {
    it("allows legacy API routes but warns once to recommend /api/", () => {
        const api = new TessellatePluginApiRegistry(
            new TessellatePluginDatabaseRegistry(),
        );
        const warn = mock.method(console, "warn");
        try {
            assert.doesNotThrow(() =>
                api.register("p", route("/who"), noPermissions, ["customers"]),
            );
            assert.equal(warn.mock.callCount(), 1);
            assert.match(
                String(warn.mock.calls[0].arguments[0]),
                /move it under \/api\//,
            );
        } finally {
            mock.restoreAll();
        }
    });

    it("rejects API routes that collide with declared pages", () => {
        const api = new TessellatePluginApiRegistry(
            new TessellatePluginDatabaseRegistry(),
        );

        assert.throws(
            () =>
                api.register("p", route("/customers/:id"), noPermissions, [
                    "customers/123",
                ]),
            /collides with its PAGE path "customers\/123"/,
        );
    });

    it("rejects API routes that collide with the reserved assets namespace", () => {
        const api = new TessellatePluginApiRegistry(
            new TessellatePluginDatabaseRegistry(),
        );

        assert.throws(
            () => api.register("p", route("/assets/:filename"), noPermissions),
            /collides with the reserved assets\/ namespace/,
        );
        assert.throws(
            () =>
                api.register("p", route("/:section/:filename"), noPermissions),
            /collides with the reserved assets\/ namespace/,
        );
    });
});
