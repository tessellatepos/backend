import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { test } from "node:test";
import {
    missingExports,
    overridesYaml,
    parseDeps,
    refsFor,
    retryPackages,
} from "./deps.mjs";

const pr = "pull_request";
const tender = `src/plugin/plugin.ts(12,5): error TS2305: Module '"@tessellatepos/plugin-sdk/server"' has no exported member 'Tender'.
src/plugin/lifecycle/manifest.ts(141,48): error TS2339: Property 'TENDER' does not exist on type 'typeof PluginPermission'.`;

test("no deps file means no overrides", () => {
    assert.deepEqual(parseDeps(null, pr), {});
    assert.deepEqual(parseDeps("{}", "push"), {});
});

test("a deps file names refs for known packages on a pull request", () => {
    assert.deepEqual(
        parseDeps('{"plugin-sdk":"feat/plugin-sdk-gaps","sdk":"abc1234"}', pr),
        { "plugin-sdk": "feat/plugin-sdk-gaps", sdk: "abc1234" },
    );
});

test("a deps file is rejected on main, with unknown packages or odd refs", () => {
    assert.throws(
        () => parseDeps('{"sdk":"x"}', "push"),
        /before it reaches main/,
    );
    assert.throws(() => parseDeps('{"backend":"x"}', pr), /unknown package/);
    assert.throws(
        () => parseDeps('{"sdk":"--upload-pack=x"}', pr),
        /invalid ref/,
    );
    assert.throws(() => parseDeps('{"sdk":7}', pr), /invalid ref/);
    assert.throws(() => parseDeps("[]", pr), /JSON object/);
});

test("only missing-export errors from our packages count", () => {
    assert.deepEqual(missingExports(tender), ["plugin-sdk"]);
    assert.deepEqual(
        missingExports(
            `a.ts(1,1): error TS2724: '"@tessellatepos/sdk"' has no exported member named 'X'. Did you mean 'Y'?
b.ts(1,1): error TS2305: Module '"@tessellatepos/plugin-sdk"' has no exported member 'Z'.`,
        ),
        ["sdk", "plugin-sdk"],
    );
    for (const log of [
        "a.ts(1,1): error TS2322: Type 'string' is not assignable to type 'number'.",
        "a.ts(1,1): error TS2305: Module '\"./local\"' has no exported member 'Tender'.",
        "a.ts(1,1): error TS2305: Module '\"@other/plugin-sdk\"' has no exported member 'T'.",
        "a.ts(1,1): error TS2339: Property 'TENDER' does not exist on type 'typeof PluginPermission'.",
        "",
    ]) {
        assert.deepEqual(missingExports(log), [], log);
    }
});

test("retry from main only on a pull request with no deps file", () => {
    assert.deepEqual(retryPackages({ deps: {}, event: pr, log: tender }), [
        "plugin-sdk",
    ]);
    const other = "a.ts(1,1): error TS2322: bad";
    assert.deepEqual(retryPackages({ deps: {}, event: pr, log: other }), []);
    const deps = { "plugin-sdk": "feat/x" };
    assert.deepEqual(retryPackages({ deps, event: pr, log: tender }), []);
    assert.deepEqual(
        retryPackages({ deps: {}, event: "push", log: tender }),
        [],
    );
});

test("overrides point each package at its tarball", () => {
    assert.equal(overridesYaml({}), "");
    assert.equal(
        overridesYaml({
            "plugin-sdk": ".ci-deps/p.tgz",
            sdk: ".ci-deps/s.tgz",
        }),
        'overrides:\n    "@tessellatepos/plugin-sdk": file:.ci-deps/p.tgz\n    "@tessellatepos/sdk": file:.ci-deps/s.tgz\n',
    );
});

function guard(env, ...command) {
    return spawnSync(
        process.execPath,
        [
            new URL("./deps.mjs", import.meta.url).pathname,
            "guard",
            "--",
            ...command,
        ],
        {
            cwd: mkdtempSync(`${tmpdir()}/guard-`),
            encoding: "utf8",
            env: { ...process.env, GITHUB_EVENT_NAME: pr, ...env },
        },
    );
}

test("guard passes a command's exit code through when there is nothing to retry", () => {
    assert.equal(guard({}, "node", "-e", "0").status, 0);
    const failed = guard(
        {},
        "node",
        "-e",
        "console.error('error TS2322: bad');process.exit(3)",
    );
    assert.equal(failed.status, 3);
    assert.match(failed.stderr, /TS2322/);
});

test("checkout refs default to main and follow the deps file", () => {
    assert.deepEqual(refsFor({}), { sdk: "main", plugin_sdk: "main" });
    assert.deepEqual(refsFor({ "plugin-sdk": "feat/plugin-sdk-gaps" }), {
        sdk: "main",
        plugin_sdk: "feat/plugin-sdk-gaps",
    });
});
