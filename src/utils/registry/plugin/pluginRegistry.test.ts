import type { Member, Principal } from "@tessellatepos/sdk";
import { memberEventsFor } from "@/members/memberRouter";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
    PluginApiMethod,
    type PluginManifest,
} from "@tessellatepos/plugin-sdk";
import { events, hooks } from "@tessellatepos/plugin-sdk/server";
import { isPluginManifest } from "@/plugin/lifecycle/manifest";
import { Plugin } from "@/plugin/plugin";
import { TessellatePluginRegistry } from "./pluginRegistry";

const manifest = { name: "t" } as unknown as PluginManifest;

const permissions = (customer: boolean) => ({
    cart: false,
    catalog: false,
    checkout: false,
    device: false,
    order: false,
    customer,
    auth: false,
    memberAuth: false,
    payment: false,
    tender: false,
});

/** Builds a registry holding one permitted and one unpermitted plugin. */
async function setup() {
    const calls: string[] = [];
    const registry = new TessellatePluginRegistry();
    for (const [name, allowed] of [
        ["allowed", true],
        ["denied", false],
    ] as const) {
        const plugin = new Plugin(manifest, permissions(allowed));
        plugin.hook(hooks.beforeCustomerSave, ({ customer }) => {
            calls.push(`${name}:hook`);
            return { ok: true, value: { ...customer, note: name } };
        });
        plugin.on(events.customerDeleted, () => {
            calls.push(`${name}:event`);
        });
        await registry.loadPlugin(name, plugin);
    }
    return { registry, calls };
}

describe("permission-filtered dispatch", () => {
    it("runHook with requires only calls permitted plugins", async () => {
        const { registry, calls } = await setup();
        const result = await registry.runHook(
            hooks.beforeCustomerSave,
            { customer: { given_name: "Ada" } as never },
            { requires: "customer" },
        );
        assert.deepEqual(calls, ["allowed:hook"]);
        assert.ok(result.ok);
        assert.equal(result.ok && result.value.note, "allowed");
    });

    it("runHook without requires calls every plugin", async () => {
        const { registry, calls } = await setup();
        await registry.runHook(hooks.beforeCustomerSave, {
            customer: { given_name: "Ada" } as never,
        });
        assert.deepEqual(calls, ["allowed:hook", "denied:hook"]);
    });

    it("emitTo with requires only calls permitted plugins", async () => {
        const { registry, calls } = await setup();
        registry.emitTo(
            { requires: "customer" },
            events.customerDeleted,
            "c1",
            { principal: null, source: null },
        );
        await new Promise((resolve) => setImmediate(resolve));
        assert.deepEqual(calls, ["allowed:event"]);
    });

    it("emit without a filter still reaches every plugin", async () => {
        const { registry, calls } = await setup();
        registry.emit(events.customerDeleted, "c1", {
            principal: null,
            source: null,
        });
        await new Promise((resolve) => setImmediate(resolve));
        assert.deepEqual(calls, ["allowed:event", "denied:event"]);
    });

    it("carry rebuilds each handler's input from the previous output", async () => {
        const registry = new TessellatePluginRegistry();
        const seenInputs: unknown[] = [];
        for (const name of ["a", "b"]) {
            const plugin = new Plugin(manifest, permissions(true));
            plugin.hook(hooks.beforeCustomerSave, (input) => {
                seenInputs.push(input);
                return {
                    ok: true,
                    value: { ...input.customer, note: `${name}` },
                };
            });
            await registry.loadPlugin(name, plugin);
        }
        const result = await registry.runHook(
            hooks.beforeCustomerSave,
            { customer: { given_name: "Ada" } as never, existingId: "x" },
            {
                carry: (output, input) => ({ ...input, customer: output }),
            },
        );
        assert.equal(result.ok && result.value.note, "b");
        assert.deepEqual(
            seenInputs.map((i) => Object.keys(i as object).sort()),
            [
                ["customer", "existingId"],
                ["customer", "existingId"],
            ],
        );
    });
});

describe("manifest pagePaths collision checks", () => {
    const baseManifest = {
        name: "loyalty",
        version: "1.0.0",
        main: "dist/index.js",
        engines: { tessellate: "0.0.3-alpha" },
        tessellate: {
            permissions: [],
            pagePaths: ["", "customers"],
        },
    } satisfies PluginManifest;

    it("rejects a plugin whose legacy API route collides with a manifest pagePath even with no server ui mounts", async () => {
        const registry = new TessellatePluginRegistry();
        const plugin = new Plugin(baseManifest, permissions(false));
        plugin.register("api", {
            route: "/customers",
            method: PluginApiMethod.GET,
            handler: () => ({ body: {} }),
        });

        await assert.rejects(
            () => registry.loadPlugin("loyalty", plugin),
            /collides with its PAGE path "customers"/,
        );
        assert.equal(registry.getPlugins().has("loyalty"), false);
    });

    it("rejects a root legacy API route colliding with an empty-string manifest pagePath", async () => {
        const registry = new TessellatePluginRegistry();
        const plugin = new Plugin(baseManifest, permissions(false));
        plugin.register("api", {
            route: "/",
            method: PluginApiMethod.GET,
            handler: () => ({ body: {} }),
        });

        await assert.rejects(
            () => registry.loadPlugin("loyalty", plugin),
            /collides with its PAGE path ""/,
        );
    });

    it("allows /api/ routes alongside declared manifest pagePaths", async () => {
        const registry = new TessellatePluginRegistry();
        const plugin = new Plugin(baseManifest, permissions(false));
        plugin.register("api", {
            route: "/api/customers",
            method: PluginApiMethod.GET,
            handler: () => ({ body: {} }),
        });

        await registry.loadPlugin("loyalty", plugin);
        assert.equal(registry.getPlugins().has("loyalty"), true);
    });

    it("validates tessellate.pagePaths in isPluginManifest", () => {
        assert.equal(isPluginManifest(baseManifest), true);
        assert.equal(
            isPluginManifest({
                ...baseManifest,
                tessellate: { permissions: [], pagePaths: "customers" },
            }),
            false,
        );
        assert.equal(
            isPluginManifest({
                ...baseManifest,
                tessellate: { permissions: [], pagePaths: [123] },
            }),
            false,
        );
    });
});

it("sends member changes and their caller only to the owning plugin", async () => {
    const registry = new TessellatePluginRegistry();
    const calls: unknown[][] = [];
    for (const name of ["owner", "other"]) {
        const plugin = new Plugin(manifest, {
            ...permissions(false),
            memberAuth: true,
        });
        plugin.on(events.memberCreated, (member, ctx) =>
            calls.push([name, member, ctx]),
        );
        plugin.on(events.memberUpdated, (member, prev, ctx) =>
            calls.push([name, member, prev, ctx]),
        );
        plugin.on(events.memberDeleted, (id, ctx) =>
            calls.push([name, id, ctx]),
        );
        await registry.loadPlugin(name, plugin);
    }
    const member: Member = {
        id: "m1",
        plugin: "owner",
        provider: "login",
        external_id: "external",
        display_name: "Ada",
        email: "ada@example.test",
        status: "pending",
        customer_id: null,
        created_at: "2026-01-01",
        updated_at: "2026-01-01",
        last_login_at: null,
    };
    const active: Member = { ...member, status: "active" };
    memberEventsFor(registry, { principal: null }).created(member);
    const principal: Principal = {
        kind: "user",
        id: "staff",
        display_name: "Staff",
        roles: ["owner"],
        scopes: ["*"],
        location_ids: "all",
    };
    const staff = memberEventsFor(registry, { principal });
    staff.updated(active, member);
    staff.deleted(active);
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(calls, [
        ["owner", member, { principal: null, source: null }],
        ["owner", active, member, { principal, source: null }],
        ["owner", member.id, { principal, source: null }],
    ]);
});
