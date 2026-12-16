// Build @tessellatepos/sdk or plugin-sdk from source when the published
// package lacks what a PR needs.
//
//   deps.mjs apply              build the packages named in the deps file, pack them
//                               into .ci-deps/ and install them through an override
//   deps.mjs guard -- <cmd>     run cmd; on a missing-export error, build main and rerun
//   deps.mjs refs               write sdk=<sha> and plugin_sdk=<sha> to GITHUB_OUTPUT
//                               (main unless the deps file says otherwise), for workflows
//                               that check the repos out themselves
//
// .github/ci-deps.json, e.g. { "plugin-sdk": "feat/plugin-sdk-gaps" }, names a
// branch or a full commit hash to build instead of the published package. It is
// temporary: delete it once that change is published. Only pull requests may
// use it. Refs are resolved once to an exact SHA and checked out detached.
//
// NODE_AUTH_TOKEN reaches registry installs only, never builds, packs or the
// command passed to guard.
import { spawn, spawnSync } from "node:child_process";
import {
    appendFileSync,
    existsSync,
    mkdirSync,
    mkdtempSync,
    readdirSync,
    readFileSync,
    writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

export const PACKAGES = ["sdk", "plugin-sdk"];
export const DEPS_FILE = ".github/ci-deps.json";
export const OUT_DIR = ".ci-deps";
const BASE = process.env.CI_DEPS_BASE || "https://github.com/tessellatepos";

const SHA = /^[0-9a-f]{40}$/;

export function assertPackages(names) {
    for (const name of names) {
        if (!PACKAGES.includes(name)) {
            throw new Error(`Unknown package "${name}"`);
        }
    }
}

// Turn a deps-file ref into a commit hash. `lsRemote` is the output of
// `git ls-remote --heads`. A branch must exist on the remote; a hash is
// accepted here and must then exist in the clone. Anything else (a file
// name, a tag, a short hash) is an error.
export function resolveRef(ref, lsRemote) {
    if (SHA.test(ref)) return { sha: ref, verify: true };
    for (const line of lsRemote.split("\n")) {
        const [sha, name] = line.split("\t");
        if (name === `refs/heads/${ref}` && SHA.test(sha)) {
            return { sha, verify: false };
        }
    }
    throw new Error(`"${ref}" is not a branch or a full commit hash`);
}

export function parseDeps(text, event) {
    if (text == null) return {};
    const deps = JSON.parse(text);
    if (!deps || typeof deps !== "object" || Array.isArray(deps)) {
        throw new Error(`${DEPS_FILE} must be a JSON object`);
    }
    for (const [name, ref] of Object.entries(deps)) {
        if (!PACKAGES.includes(name)) {
            throw new Error(`${DEPS_FILE}: unknown package "${name}"`);
        }
        if (typeof ref !== "string" || !/^[\w][\w./-]*$/.test(ref)) {
            throw new Error(`${DEPS_FILE}: invalid ref for ${name}`);
        }
    }
    if (Object.keys(deps).length && event !== "pull_request") {
        throw new Error(`Delete ${DEPS_FILE} before it reaches main`);
    }
    return deps;
}

// TS2305, TS2724 and TS2614 are "module has no exported member". The module
// name is in the message, so another package's errors never match.
export function missingExports(log) {
    const found = new Set();
    const pattern =
        /error TS(?:2305|2724|2614): [^\n]*"@tessellatepos\/(sdk|plugin-sdk)(?:\/[\w-]+)?"/g;
    for (const match of log.matchAll(pattern)) found.add(match[1]);
    return [...found];
}

// A deps file is an explicit choice: never second-guess it. Main and release
// runs must fail loudly instead of publishing a source build.
export function retryPackages({ deps, event, log }) {
    if (Object.keys(deps).length || event !== "pull_request") return [];
    return missingExports(log);
}

export function refsFor(deps) {
    return {
        sdk: deps.sdk ?? "main",
        plugin_sdk: deps["plugin-sdk"] ?? "main",
    };
}

export function overridesYaml(tarballs) {
    const lines = Object.entries(tarballs).map(
        ([name, file]) => `    "@tessellatepos/${name}": file:${file}`,
    );
    return lines.length ? `overrides:\n${lines.join("\n")}\n` : "";
}

function childEnv(registry) {
    const env = { ...process.env, HUSKY: "0" };
    if (!registry) delete env.NODE_AUTH_TOKEN;
    return env;
}

function run(cmd, args, cwd, { registry = false } = {}) {
    const result = spawnSync(cmd, args, {
        cwd,
        stdio: "inherit",
        env: childEnv(registry),
    });
    if (result.status !== 0) {
        throw new Error(`${cmd} ${args.join(" ")} failed in ${cwd ?? "."}`);
    }
}

function lsRemote(name) {
    const listed = spawnSync(
        "git",
        ["ls-remote", "--heads", `${BASE}/${name}.git`],
        {
            encoding: "utf8",
        },
    );
    if (listed.status !== 0) throw new Error(`Cannot list ${name} branches`);
    return listed.stdout;
}

// Clone a sibling repo at an exact commit, build it and pack it into OUT_DIR.
// Returns the tarball path relative to the working directory.
export function buildFromSource(name, ref, { fromFile = false } = {}) {
    assertPackages([name]);
    const { sha, verify } = resolveRef(ref, lsRemote(name));
    const root = mkdtempSync(join(process.env.RUNNER_TEMP || tmpdir(), "dep-"));
    const dir = join(root, name);
    run("git", ["clone", "--quiet", `${BASE}/${name}.git`, dir]);
    if (verify) run("git", ["-C", dir, "cat-file", "-e", `${sha}^{commit}`]);
    run("git", ["-C", dir, "checkout", "--quiet", "--detach", sha]);
    console.log(`${name}@${ref} is ${sha}`);
    if (fromFile && ref !== "main") {
        const merged = spawnSync("git", [
            "-C",
            dir,
            "merge-base",
            "--is-ancestor",
            "HEAD",
            "origin/main",
        ]);
        if (merged.status === 0) {
            console.log(
                `::warning::${name}@${ref} is already in ${name} main. Delete ${DEPS_FILE}.`,
            );
        }
    }
    run("pnpm", ["install", "--frozen-lockfile"], dir, { registry: true });
    run("pnpm", ["build"], dir);
    mkdirSync(OUT_DIR, { recursive: true });
    run("pnpm", ["pack", "--pack-destination", resolve(OUT_DIR)], dir);
    const file = readdirSync(OUT_DIR).find(
        (f) => f.startsWith(`tessellatepos-${name}-`) && f.endsWith(".tgz"),
    );
    if (!file) throw new Error(`pnpm pack produced no tarball for ${name}`);
    return `${OUT_DIR}/${file}`;
}

function summary(lines) {
    for (const line of lines) console.log(line);
    if (process.env.GITHUB_STEP_SUMMARY) {
        appendFileSync(
            process.env.GITHUB_STEP_SUMMARY,
            lines.join("\n") + "\n",
        );
    }
}

function readDeps() {
    const text = existsSync(DEPS_FILE) ? readFileSync(DEPS_FILE, "utf8") : null;
    return parseDeps(text, process.env.GITHUB_EVENT_NAME);
}

// Sources to build: the deps file, plus the names in `extra` built from main.
export function prepare(extra = []) {
    assertPackages(extra);
    const wanted = {};
    for (const name of extra) wanted[name] = "main";
    const fromFile = readDeps();
    Object.assign(wanted, fromFile);
    const tarballs = {};
    for (const [name, ref] of Object.entries(wanted)) {
        tarballs[name] = buildFromSource(name, ref, {
            fromFile: name in fromFile,
        });
        summary([
            `Built @tessellatepos/${name} from source (${ref}) instead of the published package.`,
        ]);
    }
    const yaml = overridesYaml(tarballs);
    if (yaml) writeFileSync(`${OUT_DIR}/overrides.yaml`, yaml);
    return yaml;
}

export function apply(extra) {
    const yaml = prepare(extra);
    if (!yaml) return;
    const file = "pnpm-workspace.yaml";
    const current = existsSync(file) ? readFileSync(file, "utf8") : "";
    if (/^overrides:/m.test(current)) {
        throw new Error(`${file} already has overrides; merge them by hand`);
    }
    // CI workspace only: this file is never committed.
    writeFileSync(
        file,
        current + (current.endsWith("\n") || !current ? "" : "\n") + yaml,
    );
    run(
        "pnpm",
        [
            "install",
            "--no-frozen-lockfile",
            "--ignore-scripts",
            "--config.minimumReleaseAgeExclude=@tessellatepos/*",
        ],
        undefined,
        { registry: true },
    );
}

function capture(cmd, args) {
    return new Promise((done) => {
        const child = spawn(cmd, args, {
            stdio: ["inherit", "pipe", "pipe"],
            env: childEnv(false),
        });
        let log = "";
        for (const [stream, out] of [
            [child.stdout, process.stdout],
            [child.stderr, process.stderr],
        ]) {
            stream.on("data", (chunk) => {
                log += chunk;
                out.write(chunk);
            });
        }
        child.on("error", (error) => done({ code: 127, log: String(error) }));
        child.on("close", (code) => done({ code: code ?? 1, log }));
    });
}

async function guard(command) {
    const first = await capture(command[0], command.slice(1));
    if (first.code === 0) return 0;
    const names = retryPackages({
        deps: readDeps(),
        event: process.env.GITHUB_EVENT_NAME,
        log: first.log,
    });
    if (!names.length) return first.code;
    summary([
        `### Built from source`,
        `\`${command.join(" ")}\` failed with a missing export from ${names.map((n) => `@tessellatepos/${n}`).join(", ")}.`,
        `Retrying against ${names.join(", ")} main built from source. Publish a newer package or add ${DEPS_FILE} to silence this.`,
    ]);
    apply(names);
    return (await capture(command[0], command.slice(1))).code;
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
    const [command, ...rest] = process.argv.slice(2);
    if (command === "apply") apply();
    else if (command === "refs") {
        const deps = readDeps();
        for (const name of Object.keys(deps)) {
            deps[name] = resolveRef(deps[name], lsRemote(name)).sha;
        }
        const out = Object.entries(refsFor(deps))
            .map(([name, ref]) => `${name}=${ref}\n`)
            .join("");
        appendFileSync(process.env.GITHUB_OUTPUT || "/dev/stdout", out);
    } else if (command === "guard" && rest[0] === "--" && rest.length > 1) {
        process.exitCode = await guard(rest.slice(1));
    } else {
        console.error("usage: deps.mjs apply | refs | guard -- <command>");
        process.exitCode = 2;
    }
}
