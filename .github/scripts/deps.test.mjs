import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
    existsSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
    assertPackages,
    missingExports,
    overridesYaml,
    parseDeps,
    refsFor,
    resolveRef,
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
    assert.deepEqual(
        missingExports(
            `c.ts(1,1): error TS2614: Module '"@tessellatepos/plugin-sdk"' has no exported member 'Tender'. Did you mean to use 'import Tender from "@tessellatepos/plugin-sdk"' instead?`,
        ),
        ["plugin-sdk"],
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

const heads = [
    "1111111111111111111111111111111111111111\trefs/heads/main",
    "2222222222222222222222222222222222222222\trefs/heads/feat/plugin-sdk-gaps",
].join("\n");

test("a ref resolves to an exact commit: a remote branch or a full hash", () => {
    assert.deepEqual(resolveRef("feat/plugin-sdk-gaps", heads), {
        sha: "2".repeat(40),
        verify: false,
    });
    const sha = "abcdef0123456789abcdef0123456789abcdef01";
    assert.deepEqual(resolveRef(sha, heads), { sha, verify: true });
});

test("anything else is rejected, even if git would accept it", () => {
    for (const ref of [
        "README.md",
        "abcdef0",
        "v1.0.0",
        "feat",
        "HEAD",
        "refs/heads/main",
    ]) {
        assert.throws(
            () => resolveRef(ref, heads),
            /not a branch or a full commit hash/,
            ref,
        );
    }
});

test("only known packages may reach a URL or a path", () => {
    assert.doesNotThrow(() => assertPackages(["sdk", "plugin-sdk"]));
    assert.throws(() => assertPackages(["../x"]), /Unknown package/);
});

// Real git and pnpm against local repos, so the decisions above are exercised
// end to end: clone, detached checkout, build, pack, override, retry.
const script = new URL("./deps.mjs", import.meta.url).pathname;
const author = {
    GIT_AUTHOR_NAME: "t",
    GIT_AUTHOR_EMAIL: "t@t",
    GIT_COMMITTER_NAME: "t",
    GIT_COMMITTER_EMAIL: "t@t",
};

function git(cwd, ...args) {
    return execFileSync("git", args, {
        cwd,
        encoding: "utf8",
        env: { ...process.env, ...author },
    }).trim();
}

// A "plugin-sdk" repo: main has two commits; feat/merged is the first (already
// in main); feat/ahead has a commit main lacks. README.md is a real file.
function fakeSibling() {
    const root = mkdtempSync(join(tmpdir(), "sibling-"));
    const work = join(root, "work");
    mkdirSync(work);
    writeFileSync(
        join(work, "package.json"),
        JSON.stringify({
            name: "@tessellatepos/plugin-sdk",
            version: "1.0.0",
            files: ["lib"],
            scripts: {
                build: "node -e \"require('fs').mkdirSync('lib',{recursive:true});require('fs').writeFileSync('lib/i.js','1')\"",
            },
        }),
    );
    writeFileSync(join(work, "README.md"), "hi\n");
    execFileSync("pnpm", ["install", "--lockfile-only"], {
        cwd: work,
        stdio: "ignore",
    });
    git(work, "init", "-q", "-b", "main");
    git(work, "add", "-A");
    git(work, "commit", "-q", "-m", "one");
    const first = git(work, "rev-parse", "HEAD");
    git(work, "branch", "feat/merged");
    writeFileSync(join(work, "two.txt"), "2");
    git(work, "add", "-A");
    git(work, "commit", "-q", "-m", "two");
    git(work, "checkout", "-q", "-b", "feat/ahead");
    writeFileSync(join(work, "three.txt"), "3");
    git(work, "add", "-A");
    git(work, "commit", "-q", "-m", "three");
    const ahead = git(work, "rev-parse", "HEAD");
    execFileSync("git", [
        "clone",
        "-q",
        "--bare",
        work,
        join(root, "plugin-sdk.git"),
    ]);
    return { base: `file://${root}`, first, ahead };
}

function consumer(deps) {
    const dir = mkdtempSync(join(tmpdir(), "consumer-"));
    writeFileSync(
        join(dir, "package.json"),
        JSON.stringify({ name: "c", version: "1.0.0" }),
    );
    if (deps) {
        mkdirSync(join(dir, ".github"));
        writeFileSync(join(dir, ".github/ci-deps.json"), JSON.stringify(deps));
    }
    return dir;
}

function deps(cwd, base, args, extraEnv = {}) {
    return spawnSync(process.execPath, [script, ...args], {
        cwd,
        encoding: "utf8",
        env: {
            ...process.env,
            CI_DEPS_BASE: base,
            GITHUB_EVENT_NAME: pr,
            HUSKY: "0",
            CI: "true",
            ...extraEnv,
        },
    });
}

const sibling = fakeSibling();

test("apply builds a branch at its exact commit and overrides the package", () => {
    const dir = consumer({ "plugin-sdk": "feat/ahead" });
    const run = deps(dir, sibling.base, ["apply"]);
    assert.equal(run.status, 0, run.stderr);
    assert.match(
        run.stdout,
        new RegExp(`plugin-sdk@feat/ahead is ${sibling.ahead}`),
    );
    assert.doesNotMatch(run.stdout, /::warning::/);
    assert.match(
        readFileSync(join(dir, "pnpm-workspace.yaml"), "utf8"),
        /"@tessellatepos\/plugin-sdk": file:\.ci-deps\/tessellatepos-plugin-sdk-1\.0\.0\.tgz/,
    );
    assert.ok(
        existsSync(join(dir, ".ci-deps/tessellatepos-plugin-sdk-1.0.0.tgz")),
    );
});

test("a ref already in main prints the warning to delete the file", () => {
    const run = deps(consumer({ "plugin-sdk": "feat/merged" }), sibling.base, [
        "apply",
    ]);
    assert.equal(run.status, 0, run.stderr);
    assert.match(
        run.stdout,
        /::warning::plugin-sdk@feat\/merged is already in plugin-sdk main\. Delete \.github\/ci-deps\.json/,
    );
});

test("a full hash the remote has is accepted; refs that are not branches or hashes fail", () => {
    const ok = deps(consumer({ "plugin-sdk": sibling.first }), sibling.base, [
        "apply",
    ]);
    assert.equal(ok.status, 0, ok.stderr);
    for (const ref of [
        "README.md",
        sibling.first.slice(0, 7),
        "f".repeat(40),
    ]) {
        const run = deps(consumer({ "plugin-sdk": ref }), sibling.base, [
            "apply",
        ]);
        assert.notEqual(run.status, 0, ref);
        assert.match(
            run.stderr,
            /not a branch or a full commit hash|cat-file/,
            ref,
        );
    }
});

test("refs resolves deps-file branches to hashes for checkout steps", () => {
    const out = join(mkdtempSync(join(tmpdir(), "out-")), "output");
    writeFileSync(out, "");
    const run = deps(
        consumer({ "plugin-sdk": "feat/ahead" }),
        sibling.base,
        ["refs"],
        { GITHUB_OUTPUT: out },
    );
    assert.equal(run.status, 0, run.stderr);
    assert.equal(
        readFileSync(out, "utf8"),
        `sdk=main\nplugin_sdk=${sibling.ahead}\n`,
    );
});

test("a missing export from the published package retries once against main built from source", () => {
    const dir = consumer(null);
    // Fails the way tsc does until the override exists, as a real build would.
    const build = `const fs=require("fs");if(fs.existsSync("pnpm-workspace.yaml")&&fs.readFileSync("pnpm-workspace.yaml","utf8").includes("overrides:"))process.exit(0);console.error("a.ts(1,1): error TS2305: Module '\\"@tessellatepos/plugin-sdk/server\\"' has no exported member 'Tender'.");process.exit(2)`;
    const run = deps(dir, sibling.base, ["guard", "--", "node", "-e", build]);
    assert.equal(run.status, 0, run.stderr);
    assert.match(
        run.stdout,
        /Retrying against plugin-sdk main built from source/,
    );
    assert.match(
        readFileSync(join(dir, "pnpm-workspace.yaml"), "utf8"),
        /overrides:/,
    );
});

test("the registry token reaches installs, never the build command", () => {
    const run = deps(
        consumer(null),
        sibling.base,
        [
            "guard",
            "--",
            "node",
            "-e",
            "console.log('token=' + (process.env.NODE_AUTH_TOKEN ?? 'unset'))",
        ],
        {
            NODE_AUTH_TOKEN: "secret",
        },
    );
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stdout, /token=unset/);
});

test("the registry token never reaches git, including ls-remote and merge-base", () => {
    const shims = mkdtempSync(join(tmpdir(), "shims-"));
    const log = join(shims, "log");
    const realGit = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
    writeFileSync(
        join(shims, "git"),
        `#!/bin/sh\nfor a in "$@"; do case "$a" in ls-remote|merge-base|clone|checkout|cat-file) echo "$a token=\${NODE_AUTH_TOKEN-unset}" >> "${log}";; esac; done\nexec "${realGit}" "$@"\n`,
        { mode: 0o755 },
    );
    const run = deps(
        consumer({ "plugin-sdk": "feat/merged" }),
        sibling.base,
        ["apply"],
        { NODE_AUTH_TOKEN: "secret", PATH: `${shims}:${process.env.PATH}` },
    );
    assert.equal(run.status, 0, run.stderr);
    const lines = readFileSync(log, "utf8").trim().split("\n");
    for (const call of ["ls-remote", "clone", "checkout", "merge-base"]) {
        assert.ok(lines.includes(`${call} token=unset`), `${call}: ${lines}`);
    }
    assert.ok(
        lines.every((line) => line.endsWith("token=unset")),
        `${lines}`,
    );
});
