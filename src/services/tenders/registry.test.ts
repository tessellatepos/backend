import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { PluginManifest } from "@tessellatepos/plugin-sdk";
import {
    defineTender,
    type PluginServerContext,
} from "@tessellatepos/plugin-sdk/server";
import { grantedPermissions } from "@/plugin/lifecycle/manifest";
import { Plugin } from "@/plugin/plugin";
import { PaymentProcessorRegistry } from "@/services/processors/registry";
import { TessellatePluginRegistry } from "@/utils/registry/plugin/pluginRegistry";
import { HOST_DEVICE_ID, PluginTenderRegistry } from "./registry";

const manifest = (permissions: string[]) =>
    ({
        name: "acme",
        version: "1.0.0",
        engines: { tessellate: "0.0.3-alpha" },
        tessellate: { permissions },
    }) as unknown as PluginManifest;

const tender = (id = "acme-tab") =>
    defineTender({
        id,
        label: "House tab",
        type: "ACCOUNT",
        authorize: () => ({ ok: true, reference: "ref-1" }),
        reverse: () => {},
    });

const pluginWith = (permissions: string[]) => {
    const m = manifest(permissions);
    return new Plugin(m, grantedPermissions(m));
};

describe("plugin tender registration", () => {
    it("fails to register a tender without the TENDER permission", () => {
        const plugin = pluginWith(["ORDER"]);
        assert.throws(
            () => plugin.register("tender", tender()),
            /does not declare the TENDER permission/,
        );
        assert.equal(plugin.get("tender").length, 0);
    });

    it("refuses a tender id longer than 100 characters, and accepts exactly 100", () => {
        const plugin = pluginWith(["TENDER"]);
        const fits = `acme-${"a".repeat(95)}`;
        const tooLong = `acme-${"a".repeat(96)}`;
        assert.throws(
            () => plugin.register("tender", tender(tooLong)),
            /101 characters; the longest allowed is 100/,
        );
        assert.equal(plugin.get("tender").length, 0);
        plugin.register("tender", tender(fits));
        assert.equal(plugin.get("tender").length, 1);
    });

    it("accepts a tender with the permission and lists it for the till", async () => {
        const tenders = new PluginTenderRegistry();
        const registry = new TessellatePluginRegistry(
            new PaymentProcessorRegistry(),
            tenders,
        );
        const plugin = pluginWith(["TENDER"]);
        plugin.register("tender", tender());
        await registry.loadPlugin("acme", plugin);

        assert.deepEqual(tenders.list(), [
            {
                id: "acme-tab",
                label: "House tab",
                type: "ACCOUNT",
                plugin: "acme",
            },
        ]);
    });

    it("refuses an id outside the plugin's namespace and a cash-like type", () => {
        const plugin = pluginWith(["TENDER"]);
        assert.throws(
            () => plugin.register("tender", tender("other")),
            /must be "acme" or start with "acme-"/,
        );
        assert.throws(
            () =>
                plugin.register("tender", {
                    ...tender(),
                    type: "CASH",
                } as never),
            /must be "ACCOUNT" or "OTHER"/,
        );
    });

    it("refuses a tender without authorize or reverse", () => {
        const plugin = pluginWith(["TENDER"]);
        assert.throws(
            () =>
                plugin.register("tender", {
                    ...tender(),
                    reverse: undefined,
                } as never),
            /needs a label, authorize and reverse/,
        );
    });

    it("refuses a duplicate tender id and registers nothing of that plugin", async () => {
        const tenders = new PluginTenderRegistry();
        const registry = new TessellatePluginRegistry(
            new PaymentProcessorRegistry(),
            tenders,
        );
        const first = pluginWith(["TENDER"]);
        first.register("tender", tender());
        await registry.loadPlugin("acme", first);

        const second = pluginWith(["TENDER"]);
        second.register("tender", tender());
        await assert.rejects(
            () => registry.loadPlugin("acme2", second),
            /already registered/,
        );
        assert.equal(tenders.list().length, 1);
        assert.equal(registry.getPlugins().has("acme2"), false);
    });

    it("removes a plugin's tenders when it unloads", async () => {
        const tenders = new PluginTenderRegistry();
        const registry = new TessellatePluginRegistry(
            new PaymentProcessorRegistry(),
            tenders,
        );
        const plugin = pluginWith(["TENDER"]);
        plugin.register("tender", tender());
        await registry.loadPlugin("acme", plugin);
        registry.unloadPlugin("acme");
        assert.equal(tenders.get("acme-tab"), undefined);
    });

    it("leaves no plugin or tender behind when provisioning rejects, and a reload works", async () => {
        const tenders = new PluginTenderRegistry();
        const registry = new TessellatePluginRegistry(
            new PaymentProcessorRegistry(),
            tenders,
        );
        const db = (
            registry as unknown as { databaseRegistry: { register: unknown } }
        ).databaseRegistry;
        const original = db.register;
        db.register = async () => {
            throw new Error("provisioning failed");
        };
        const plugin = pluginWith(["TENDER"]);
        plugin.register("tender", tender());
        plugin.get("database").push({} as never);
        await assert.rejects(
            () => registry.loadPlugin("acme", plugin),
            /provisioning failed/,
        );
        assert.equal(registry.getPlugins().has("acme"), false);
        assert.deepEqual(tenders.list(), []);

        db.register = original;
        const again = pluginWith(["TENDER"]);
        again.register("tender", tender());
        await registry.loadPlugin("acme", again);
        assert.equal(tenders.list().length, 1);
    });

    it("unloads by the recorded owner when the mount is edited after load", async () => {
        const tenders = new PluginTenderRegistry();
        const registry = new TessellatePluginRegistry(
            new PaymentProcessorRegistry(),
            tenders,
        );
        const plugin = pluginWith(["TENDER"]);
        const mount = tender();
        plugin.register("tender", mount);
        await registry.loadPlugin("acme", plugin);
        (mount as { id: string }).id = "acme-new";
        registry.unloadPlugin("acme");
        assert.deepEqual(tenders.list(), []);
    });

    it("gives authorize and reverse the owning plugin's context, with a defined session on every path", async () => {
        const seen: { op: string; ctx: PluginServerContext }[] = [];
        const tenders = new PluginTenderRegistry();
        const registry = new TessellatePluginRegistry(
            new PaymentProcessorRegistry(),
            tenders,
        );
        const plugin = pluginWith(["TENDER"]);
        plugin.register(
            "tender",
            defineTender({
                ...tender(),
                authorize: (req) => {
                    seen.push({ op: "authorize", ctx: req.ctx });
                    return { ok: true, reference: "r" };
                },
                reverse: (req) => {
                    seen.push({ op: "reverse", ctx: req.ctx });
                },
            }),
        );
        await registry.loadPlugin("acme", plugin);

        const order = { id: "o1", locationId: "loc-9" } as never;
        const cashier = { kind: "user", id: "cashier-1" } as never;
        const t = tenders.get("acme-tab")!;
        await t.authorize({
            order,
            principal: cashier,
            input: {},
            deviceId: "till-3",
        });
        await t.reverse({ order, reference: "r", principal: cashier });
        await t.reverse({ order, reference: "r" });

        assert.deepEqual(
            seen.map((s) => [s.op, s.ctx.principal, s.ctx.session]),
            [
                [
                    "authorize",
                    cashier,
                    { deviceId: "till-3", locationId: "loc-9" },
                ],
                [
                    "reverse",
                    cashier,
                    { deviceId: HOST_DEVICE_ID, locationId: "loc-9" },
                ],
                [
                    "reverse",
                    null,
                    { deviceId: HOST_DEVICE_ID, locationId: "loc-9" },
                ],
            ],
        );
        // It is the owning plugin's repository, not another plugin's.
        assert.throws(
            () => seen[0].ctx.db.table("ledger"),
            /Plugin "acme" has no registered table named "ledger"/,
        );
    });
});
