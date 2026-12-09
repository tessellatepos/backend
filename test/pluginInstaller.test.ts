import { after, afterEach, before, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { pool } from "@/services/db/postgres";
import { InstallError } from "@/plugin/install/errors";
import {
    cancelInstall,
    confirmInstall,
    PROVENANCE_FILE,
    stageFromUrl,
    stageZip,
    uninstallPlugin,
    type InstallerDeps,
} from "@/plugin/install/installer";
import type { Transport } from "@/plugin/install/safeFetch";
import {
    forgetHost,
    getHostToken,
    isHostTrusted,
} from "@/services/pluginHosts";
import { migrateTestDb } from "./helpers/db";
import { buildZip } from "./helpers/zip";

const OWNER = "owner-1";
const SHA = "c".repeat(40);

const manifest = (over: Record<string, unknown> = {}) =>
    JSON.stringify({
        name: "demo-plugin",
        version: "1.0.0",
        main: "dist/index.js",
        engines: { tessellate: "0.1.0-alpha" },
        tessellate: { permissions: ["CART"] },
        ...over,
    });

const pluginZip = (over: Record<string, unknown> = {}) =>
    buildZip([
        { name: "package.json", data: manifest(over) },
        { name: "dist/index.js", data: "export default () => {}" },
    ]);

const sha256 = (b: Buffer) => createHash("sha256").update(b).digest("hex");

let pluginDir: string;
let deps: InstallerDeps;

interface Hit {
    url: string;
    address: string;
    headers: Record<string, string>;
}

/** Serves forge API answers and files by URL; records what was asked. */
function forge(files: Record<string, unknown>, address = "93.184.216.34") {
    const hits: Hit[] = [];
    const transport: Transport = async (req) => {
        hits.push({
            url: req.url.href,
            address: req.address,
            headers: req.headers,
        });
        const hit = files[req.url.href];
        if (hit === undefined) {
            return { status: 404, headers: {}, body: Readable.from([]) };
        }
        const body = Buffer.isBuffer(hit)
            ? hit
            : Buffer.from(JSON.stringify(hit));
        return { status: 200, headers: {}, body: Readable.from([body]) };
    };
    return {
        hits,
        deps: {
            pluginDir,
            classify: async () => "public" as const,
            fetchOptions: { transport, resolve: async () => [address] },
        } satisfies InstallerDeps,
    };
}

const API = "https://api.github.com/repos/acme/demo";
const RELEASE_URL = "https://github.com/acme/demo/releases/tag/v1.0.0";

/** A GitHub release serving `zip`, optionally with a SHA256SUMS file. */
function githubRelease(
    zip: Buffer,
    over: { immutable?: boolean; sums?: string | null; commit?: string } = {},
) {
    const assets: Record<string, unknown>[] = [
        { name: "demo-1.0.0.zip", url: `${API}/releases/assets/1` },
    ];
    const files: Record<string, unknown> = {
        [`${API}/releases/assets/1`]: zip,
        [`${API}/git/ref/tags/v1.0.0`]: {
            object: { type: "commit", sha: over.commit ?? SHA },
        },
    };
    if (over.sums !== null) {
        assets.push({ name: "SHA256SUMS", url: `${API}/releases/assets/2` });
        files[`${API}/releases/assets/2`] = Buffer.from(
            over.sums ?? `${sha256(zip)}  demo-1.0.0.zip\n`,
        );
    }
    files[`${API}/releases/tags/v1.0.0`] = {
        draft: false,
        immutable: over.immutable ?? true,
        assets,
    };
    return files;
}

async function refused(
    promise: Promise<unknown>,
    code: string,
    status?: number,
) {
    await assert.rejects(promise, (err: unknown) => {
        assert.ok(err instanceof InstallError, String(err));
        assert.equal(err.code, code, err.message);
        if (status) assert.equal(err.status, status);
        return true;
    });
}

before(migrateTestDb);
after(() => pool.end());
beforeEach(async () => {
    pluginDir = await mkdtemp(path.join(tmpdir(), "plugins-test-"));
    deps = { pluginDir };
});
afterEach(async () => {
    await rm(pluginDir, { recursive: true, force: true });
    for (const host of [
        "github.com",
        "git.example.test",
        "git.internal.test",
    ]) {
        await forgetHost(host);
    }
});

describe("installing from a zip", () => {
    it("stages without touching the loadable plugins, then installs on confirm", async () => {
        const staged = await stageZip(deps, pluginZip(), OWNER);
        assert.equal(staged.plugin.name, "demo-plugin");
        assert.deepEqual(staged.plugin.permissions, ["CART"]);
        assert.equal(staged.source.kind, "zip");
        assert.equal(staged.replaces, null);
        assert.equal(existsSync(path.join(pluginDir, "demo-plugin")), false);

        const done = await confirmInstall(
            deps,
            staged.stageId,
            ["CART"],
            OWNER,
        );
        assert.deepEqual(done, {
            name: "demo-plugin",
            version: "1.0.0",
            restartRequired: true,
        });
        const dir = path.join(pluginDir, "demo-plugin");
        assert.equal(existsSync(path.join(dir, "dist/index.js")), true);
        const provenance = JSON.parse(
            await readFile(path.join(dir, PROVENANCE_FILE), "utf-8"),
        );
        assert.equal(provenance.kind, "zip");
    });

    it("rejects an invalid manifest and cleans up its staging folder", async () => {
        await refused(
            stageZip(
                deps,
                pluginZip({ tessellate: { permissions: ["NOT_REAL"] } }),
                OWNER,
            ),
            "bad_plugin",
        );
        await refused(
            stageZip(deps, pluginZip({ name: "../escape" }), OWNER),
            "bad_plugin",
        );
        await refused(
            stageZip(
                deps,
                buildZip([{ name: "package.json", data: manifest() }]),
                OWNER,
            ),
            "bad_plugin",
        );
        assert.deepEqual(await readdir(path.join(pluginDir, ".staging")), []);
    });

    it("makes the owner approve exactly the permissions the plugin asks for", async () => {
        const staged = await stageZip(deps, pluginZip(), OWNER);
        await refused(
            confirmInstall(deps, staged.stageId, [], OWNER),
            "permissions_mismatch",
            409,
        );
        await refused(
            confirmInstall(deps, staged.stageId, ["CART", "ORDER"], OWNER),
            "permissions_mismatch",
        );
        await confirmInstall(deps, staged.stageId, ["CART"], OWNER);
    });

    it("keeps a staged install private to the person who started it", async () => {
        const staged = await stageZip(deps, pluginZip(), OWNER);
        await refused(
            confirmInstall(deps, staged.stageId, ["CART"], "someone-else"),
            "unknown_stage",
            404,
        );
        await cancelInstall(staged.stageId, "someone-else");
        await confirmInstall(deps, staged.stageId, ["CART"], OWNER);
    });

    it("discards a cancelled install", async () => {
        const staged = await stageZip(deps, pluginZip(), OWNER);
        await cancelInstall(staged.stageId, OWNER);
        await refused(
            confirmInstall(deps, staged.stageId, ["CART"], OWNER),
            "unknown_stage",
        );
        assert.deepEqual(await readdir(path.join(pluginDir, ".staging")), []);
    });

    it("replaces an installed plugin, keeping the old one in .trash", async () => {
        const first = await stageZip(deps, pluginZip(), OWNER);
        await confirmInstall(deps, first.stageId, ["CART"], OWNER);
        const second = await stageZip(
            deps,
            pluginZip({ version: "1.1.0" }),
            OWNER,
        );
        assert.deepEqual(second.replaces, { version: "1.0.0" });
        await confirmInstall(deps, second.stageId, ["CART"], OWNER);

        const pkg = JSON.parse(
            await readFile(
                path.join(pluginDir, "demo-plugin/package.json"),
                "utf-8",
            ),
        );
        assert.equal(pkg.version, "1.1.0");
        assert.equal((await readdir(path.join(pluginDir, ".trash"))).length, 1);
    });

    it("uninstalls into .trash, and refuses names that aren't plugins", async () => {
        const staged = await stageZip(deps, pluginZip(), OWNER);
        await confirmInstall(deps, staged.stageId, ["CART"], OWNER);
        assert.equal(await uninstallPlugin(deps, "demo-plugin"), true);
        assert.equal(existsSync(path.join(pluginDir, "demo-plugin")), false);
        assert.equal(await uninstallPlugin(deps, "demo-plugin"), false);
        await mkdir(path.join(pluginDir, ".trash"), { recursive: true });
        assert.equal(await uninstallPlugin(deps, ".trash"), false);
        assert.equal(await uninstallPlugin(deps, "../etc"), false);
    });
});

describe("installing from a release URL", () => {
    it("pins an immutable GitHub release to its commit and verified hash", async () => {
        const zip = pluginZip();
        const { deps: d } = forge(githubRelease(zip));
        const staged = await stageFromUrl(d, { url: RELEASE_URL }, OWNER);
        assert.deepEqual(staged.warnings, []);
        assert.equal(staged.source.kind, "release");
        if (staged.source.kind !== "release") return;
        assert.equal(staged.source.commitSha, SHA);
        assert.equal(staged.source.sha256, sha256(zip));
        assert.equal(staged.source.immutable, true);

        await confirmInstall(d, staged.stageId, ["CART"], OWNER);
        const saved = JSON.parse(
            await readFile(
                path.join(pluginDir, "demo-plugin", PROVENANCE_FILE),
                "utf-8",
            ),
        );
        assert.equal(saved.commitSha, SHA);
        assert.equal(saved.tag, "v1.0.0");
    });

    it("refuses a GitHub release that isn't immutable unless told to", async () => {
        const { deps: d } = forge(
            githubRelease(pluginZip(), { immutable: false }),
        );
        await refused(
            stageFromUrl(d, { url: RELEASE_URL }, OWNER),
            "mutable_release",
            409,
        );
        const staged = await stageFromUrl(
            d,
            { url: RELEASE_URL, allowMutable: true },
            OWNER,
        );
        assert.match(staged.warnings.join(" "), /not immutable/);
    });

    it("refuses a file that doesn't match the published checksum", async () => {
        const { deps: d } = forge(
            githubRelease(pluginZip(), {
                sums: `${"0".repeat(64)}  demo-1.0.0.zip\n`,
            }),
        );
        await refused(
            stageFromUrl(d, { url: RELEASE_URL }, OWNER),
            "checksum_mismatch",
        );
        assert.deepEqual(await readdir(pluginDir), []);
    });

    it("warns when the release publishes no checksum", async () => {
        const { deps: d } = forge(githubRelease(pluginZip(), { sums: null }));
        const staged = await stageFromUrl(d, { url: RELEASE_URL }, OWNER);
        assert.match(staged.warnings.join(" "), /no checksum/);
    });

    it("refuses a tag that now points somewhere else than what was installed", async () => {
        const zip = pluginZip();
        const first = forge(githubRelease(zip));
        const staged = await stageFromUrl(
            first.deps,
            { url: RELEASE_URL },
            OWNER,
        );
        await confirmInstall(first.deps, staged.stageId, ["CART"], OWNER);

        const moved = forge(githubRelease(zip, { commit: "d".repeat(40) }));
        await refused(
            stageFromUrl(moved.deps, { url: RELEASE_URL }, OWNER),
            "tag_moved",
            409,
        );

        // Same commit but a different file is just as much a moved tag.
        const swapped = pluginZip({ description: "swapped" });
        const other = forge(githubRelease(swapped));
        await refused(
            stageFromUrl(other.deps, { url: RELEASE_URL }, OWNER),
            "tag_moved",
        );
    });

    it("needs the owner to accept a host that isn't built in, before fetching anything", async () => {
        const url = "https://git.example.test/acme/demo/releases/tag/v1.0.0";
        const { deps: d, hits } = forge({});
        await assert.rejects(
            stageFromUrl(d, { url }, OWNER),
            (err: unknown) => {
                assert.ok(err instanceof InstallError);
                assert.equal(err.code, "risk_acceptance_required");
                assert.equal(err.status, 409);
                assert.deepEqual(err.details, {
                    host: "git.example.test",
                    hostClass: "public",
                });
                return true;
            },
        );
        assert.equal(hits.length, 0);
    });

    const giteaFiles = (zip: Buffer, host: string) => ({
        [`https://${host}/api/v1/repos/acme/demo/releases/tags/v1.0.0`]: {
            assets: [
                {
                    name: "demo-1.0.0.zip",
                    browser_download_url: `https://${host}/dl/demo-1.0.0.zip`,
                },
            ],
        },
        [`https://${host}/api/v1/repos/acme/demo/tags/v1.0.0`]: {
            commit: { sha: SHA },
        },
        [`https://${host}/dl/demo-1.0.0.zip`]: zip,
    });

    it("installs from an accepted host once, then asks again next time", async () => {
        const host = "git.example.test";
        const url = `https://${host}/acme/demo/releases/tag/v1.0.0`;
        const { deps: d } = forge(giteaFiles(pluginZip(), host));
        const staged = await stageFromUrl(
            d,
            { url, acceptRisk: "once" },
            OWNER,
        );
        assert.match(staged.warnings.join(" "), /not a built-in host/);
        assert.match(staged.warnings.join(" "), /can't enforce immutable/);
        assert.equal(await isHostTrusted(host), false);
        await refused(
            stageFromUrl(d, { url }, OWNER),
            "risk_acceptance_required",
        );
    });

    it("remembers a host the owner chose to trust", async () => {
        const host = "git.example.test";
        const url = `https://${host}/acme/demo/releases/tag/v1.0.0`;
        const { deps: d } = forge(giteaFiles(pluginZip(), host));
        await stageFromUrl(d, { url, acceptRisk: "trust" }, OWNER);
        assert.equal(await isHostTrusted(host), true);
        await stageFromUrl(d, { url }, OWNER);
    });

    it("lets an accepted host on a private network be installed from, but still warns", async () => {
        const host = "git.internal.test";
        const url = `https://${host}/acme/demo/releases/tag/v1.0.0`;
        const { deps: d, hits } = forge(
            giteaFiles(pluginZip(), host),
            "10.0.0.5",
        );
        d.classify = async () => "private";
        await assert.rejects(
            stageFromUrl(d, { url }, OWNER),
            (err: unknown) => {
                assert.ok(err instanceof InstallError);
                assert.deepEqual(err.details, { host, hostClass: "private" });
                return true;
            },
        );
        const staged = await stageFromUrl(
            d,
            { url, acceptRisk: "once" },
            OWNER,
        );
        assert.match(staged.warnings.join(" "), /private-network/);
        assert.ok(hits.every((h) => h.address === "10.0.0.5"));
    });

    it("never installs from a built-in host that resolves to a private address", async () => {
        const { deps: d } = forge(githubRelease(pluginZip()), "10.0.0.5");
        d.classify = async () => "private";
        await refused(
            stageFromUrl(d, { url: RELEASE_URL, acceptRisk: "once" }, OWNER),
            "blocked_address",
        );
    });

    it("never installs from loopback or metadata addresses, even if accepted", async () => {
        const { deps: d } = forge({}, "169.254.169.254");
        d.classify = async () => "never";
        await refused(
            stageFromUrl(
                d,
                {
                    url: "https://git.example.test/a/b/releases/tag/v1",
                    acceptRisk: "trust",
                },
                OWNER,
            ),
            "blocked_address",
        );
        assert.equal(await isHostTrusted("git.example.test"), false);
    });
});

describe("access tokens", () => {
    it("sends the token to the forge and not on to the file host", async () => {
        const zip = pluginZip();
        const files = githubRelease(zip);
        // The asset redirects to a CDN, as GitHub's do.
        const hits: Hit[] = [];
        const transport: Transport = async (req) => {
            hits.push({
                url: req.url.href,
                address: req.address,
                headers: req.headers,
            });
            if (req.url.href === `${API}/releases/assets/1`) {
                return {
                    status: 302,
                    headers: {
                        location: "https://objects.githubusercontent.com/f",
                    },
                    body: Readable.from([]),
                };
            }
            const hit =
                req.url.hostname === "objects.githubusercontent.com"
                    ? zip
                    : files[req.url.href];
            const body = Buffer.isBuffer(hit)
                ? hit
                : Buffer.from(JSON.stringify(hit ?? {}));
            return {
                status: hit ? 200 : 404,
                headers: {},
                body: Readable.from([body]),
            };
        };
        const d: InstallerDeps = {
            pluginDir,
            classify: async () => "public",
            fetchOptions: { transport, resolve: async () => ["93.184.216.34"] },
        };
        await stageFromUrl(d, { url: RELEASE_URL, token: "ghp_secret" }, OWNER);
        const api = hits.filter((h) =>
            h.url.startsWith("https://api.github.com"),
        );
        assert.ok(api.length >= 3);
        assert.ok(
            api.every((h) => h.headers.authorization === "Bearer ghp_secret"),
        );
        const cdn = hits.find((h) =>
            h.url.startsWith("https://objects.githubusercontent.com"),
        );
        assert.equal(cdn?.headers.authorization, undefined);
    });

    it("saves a token encrypted only when asked, and uses it later", async () => {
        const { deps: d, hits } = forge(githubRelease(pluginZip()));
        await stageFromUrl(
            d,
            { url: RELEASE_URL, token: "ghp_forgotten" },
            OWNER,
        );
        assert.equal(await getHostToken("github.com"), null);

        await stageFromUrl(
            d,
            { url: RELEASE_URL, token: "ghp_kept", rememberToken: true },
            OWNER,
        );
        assert.equal(await getHostToken("github.com"), "ghp_kept");
        const { rows } = await pool.query(
            `SELECT token_encrypted FROM "tessellate-plugin-hosts" WHERE host = 'github.com'`,
        );
        assert.doesNotMatch(rows[0].token_encrypted, /ghp_kept/);

        hits.length = 0;
        await stageFromUrl(d, { url: RELEASE_URL }, OWNER);
        assert.ok(
            hits.some((h) => h.headers.authorization === "Bearer ghp_kept"),
        );
    });

    it("doesn't save a token for an install that failed", async () => {
        const { deps: d } = forge(
            githubRelease(pluginZip(), { immutable: false }),
        );
        await refused(
            stageFromUrl(
                d,
                { url: RELEASE_URL, token: "ghp_bad", rememberToken: true },
                OWNER,
            ),
            "mutable_release",
        );
        assert.equal(await getHostToken("github.com"), null);
    });

    it("never puts a token in the staged summary or the provenance file", async () => {
        const { deps: d } = forge(githubRelease(pluginZip()));
        const staged = await stageFromUrl(
            d,
            { url: RELEASE_URL, token: "ghp_leakcheck" },
            OWNER,
        );
        assert.doesNotMatch(JSON.stringify(staged), /ghp_leakcheck/);
        await confirmInstall(d, staged.stageId, ["CART"], OWNER);
        const saved = await readFile(
            path.join(pluginDir, "demo-plugin", PROVENANCE_FILE),
            "utf-8",
        );
        assert.doesNotMatch(saved, /ghp_leakcheck/);
    });
});
