import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { InstallError } from "@/plugin/install/errors";
import {
    authHeaders,
    checksumFor,
    parseReleaseUrl,
    resolveRelease,
    tokenHosts,
    type GetJson,
} from "@/plugin/install/forges";

const SHA = "a".repeat(40);

function stub(routes: Record<string, unknown>): GetJson {
    return async (url) => {
        if (!(url in routes)) throw new Error(`unexpected request: ${url}`);
        return routes[url];
    };
}

describe("release URL parsing", () => {
    it("reads GitHub, GitLab and Gitea-family release URLs", () => {
        assert.deepEqual(
            parseReleaseUrl(
                "https://github.com/acme/loyalty/releases/tag/v1.2.0",
            ),
            {
                forge: "github",
                host: "github.com",
                repo: "acme/loyalty",
                tag: "v1.2.0",
            },
        );
        assert.deepEqual(
            parseReleaseUrl(
                "https://gitlab.com/group/sub/proj/-/releases/v1.0.0",
            ),
            {
                forge: "gitlab",
                host: "gitlab.com",
                repo: "group/sub/proj",
                tag: "v1.0.0",
            },
        );
        assert.deepEqual(
            parseReleaseUrl(
                "https://codeberg.org/acme/loyalty/releases/tag/v1.0.0",
            ),
            {
                forge: "gitea",
                host: "codeberg.org",
                repo: "acme/loyalty",
                tag: "v1.0.0",
            },
        );
    });

    it("tells self-hosted forges apart by the URL's shape", () => {
        assert.equal(
            parseReleaseUrl("https://git.example.test/a/b/-/releases/v1").forge,
            "gitlab",
        );
        assert.equal(
            parseReleaseUrl("https://git.example.test/a/b/releases/tag/v1")
                .forge,
            "gitea",
        );
        assert.equal(
            parseReleaseUrl(
                "https://git.example.test/a/b/releases/tag/v1",
                "gitea",
            ).forge,
            "gitea",
        );
    });

    it("reads a direct asset URL as its release plus the file", () => {
        assert.deepEqual(
            parseReleaseUrl(
                "https://github.com/acme/loyalty/releases/download/v1.2.0/loyalty-1.2.0.zip",
            ),
            {
                forge: "github",
                host: "github.com",
                repo: "acme/loyalty",
                tag: "v1.2.0",
                assetName: "loyalty-1.2.0.zip",
            },
        );
    });

    it("keeps the port in the host, so trust is per port", () => {
        assert.equal(
            parseReleaseUrl("https://git.example.test:8443/a/b/releases/tag/v1")
                .host,
            "git.example.test:8443",
        );
    });

    it("refuses what isn't an https release URL", () => {
        for (const url of [
            "not a url",
            "http://github.com/a/b/releases/tag/v1",
            "https://user:pw@github.com/a/b/releases/tag/v1",
            "https://github.com/a/b",
            "https://github.com/a/b/releases/tag/",
            "https://example.test/just/a/page",
            "https://github.com/../b/releases/tag/v1",
        ]) {
            assert.throws(() => parseReleaseUrl(url), InstallError, url);
        }
    });

    it("refuses GitHub Enterprise rather than guess its API", () => {
        assert.throws(
            () =>
                parseReleaseUrl(
                    "https://ghe.example.test/a/b/releases/tag/v1",
                    "github",
                ),
            /Enterprise/,
        );
    });
});

describe("forge auth", () => {
    it("uses each forge's own header and sends it only to that forge's hosts", () => {
        assert.deepEqual(authHeaders("github", "t"), {
            authorization: "Bearer t",
        });
        assert.deepEqual(authHeaders("gitlab", "t"), { "private-token": "t" });
        assert.deepEqual(authHeaders("gitea", "t"), {
            authorization: "token t",
        });
        assert.deepEqual(tokenHosts("github", "github.com"), [
            "github.com",
            "api.github.com",
        ]);
        assert.deepEqual(tokenHosts("gitlab", "git.example.test"), [
            "git.example.test",
        ]);
    });
});

describe("release resolution", () => {
    const api = "https://api.github.com/repos/acme/loyalty";
    const release = {
        draft: false,
        immutable: true,
        assets: [
            {
                name: "loyalty-1.2.0.zip",
                url: `${api}/releases/assets/1`,
                size: 10,
                digest: `sha256:${"b".repeat(64)}`,
            },
            { name: "SHA256SUMS", url: `${api}/releases/assets/2` },
        ],
    };

    it("resolves a GitHub tag to its commit and reads immutability and the checksum", async () => {
        const out = await resolveRelease(
            parseReleaseUrl(
                "https://github.com/acme/loyalty/releases/tag/v1.2.0",
            ),
            stub({
                [`${api}/releases/tags/v1.2.0`]: release,
                [`${api}/git/ref/tags/v1.2.0`]: {
                    object: { type: "commit", sha: SHA },
                },
            }),
        );
        assert.equal(out.commitSha, SHA);
        assert.equal(out.immutable, true);
        assert.equal(out.asset.name, "loyalty-1.2.0.zip");
        assert.equal(out.checksumFile?.name, "SHA256SUMS");
        assert.equal(out.assetDigest, "b".repeat(64));
    });

    it("follows an annotated tag to the commit", async () => {
        const out = await resolveRelease(
            parseReleaseUrl(
                "https://github.com/acme/loyalty/releases/tag/v1.2.0",
            ),
            stub({
                [`${api}/releases/tags/v1.2.0`]: release,
                [`${api}/git/ref/tags/v1.2.0`]: {
                    object: { type: "tag", sha: "t".repeat(40) },
                },
                [`${api}/git/tags/${"t".repeat(40)}`]: {
                    object: { type: "commit", sha: SHA },
                },
            }),
        );
        assert.equal(out.commitSha, SHA);
    });

    it("treats a release without the immutable flag as mutable", async () => {
        const { immutable: _drop, ...mutable } = release;
        void _drop;
        const out = await resolveRelease(
            parseReleaseUrl(
                "https://github.com/acme/loyalty/releases/tag/v1.2.0",
            ),
            stub({
                [`${api}/releases/tags/v1.2.0`]: mutable,
                [`${api}/git/ref/tags/v1.2.0`]: {
                    object: { type: "commit", sha: SHA },
                },
            }),
        );
        assert.equal(out.immutable, false);
    });

    it("refuses drafts, a missing zip, and several zips with no file named", async () => {
        const get = (assets: unknown[], draft = false) =>
            stub({
                [`${api}/releases/tags/v1`]: { draft, assets },
                [`${api}/git/ref/tags/v1`]: {
                    object: { type: "commit", sha: SHA },
                },
            });
        const parsed = parseReleaseUrl(
            "https://github.com/acme/loyalty/releases/tag/v1",
        );
        await assert.rejects(resolveRelease(parsed, get([], true)), /draft/);
        await assert.rejects(
            resolveRelease(
                parsed,
                get([{ name: "notes.txt", url: "https://x.test/n" }]),
            ),
            /no \.zip/,
        );
        const two = [
            { name: "a.zip", url: "https://x.test/a" },
            { name: "b.zip", url: "https://x.test/b" },
        ];
        await assert.rejects(resolveRelease(parsed, get(two)), /several/);
        const picked = await resolveRelease(
            parseReleaseUrl(
                "https://github.com/acme/loyalty/releases/download/v1/b.zip",
            ),
            get(two),
        );
        assert.equal(picked.asset.name, "b.zip");
    });

    it("resolves GitLab and Gitea releases, which can't enforce immutability", async () => {
        const gl = await resolveRelease(
            parseReleaseUrl("https://gitlab.com/g/p/-/releases/v1"),
            stub({
                "https://gitlab.com/api/v4/projects/g%2Fp/releases/v1": {
                    commit: { id: SHA },
                    assets: {
                        links: [
                            {
                                name: "p-1.zip",
                                direct_asset_url:
                                    "https://gitlab.com/g/p/-/releases/v1/downloads/p-1.zip",
                            },
                        ],
                    },
                },
            }),
        );
        assert.equal(gl.commitSha, SHA);
        assert.equal(gl.immutable, null);

        const gt = await resolveRelease(
            parseReleaseUrl("https://codeberg.org/a/b/releases/tag/v1"),
            stub({
                "https://codeberg.org/api/v1/repos/a/b/releases/tags/v1": {
                    assets: [
                        {
                            name: "b-1.zip",
                            browser_download_url:
                                "https://codeberg.org/a/b/releases/download/v1/b-1.zip",
                        },
                    ],
                },
                "https://codeberg.org/api/v1/repos/a/b/tags/v1": {
                    commit: { sha: SHA },
                },
            }),
        );
        assert.equal(gt.commitSha, SHA);
        assert.equal(gt.immutable, null);
    });
});

describe("checksums", () => {
    it("finds a file's digest in SHA256SUMS", () => {
        const sums = `${"a".repeat(64)}  one.zip\n${"B".repeat(64)} *two.zip\n`;
        assert.equal(checksumFor(sums, "one.zip"), "a".repeat(64));
        assert.equal(checksumFor(sums, "two.zip"), "b".repeat(64));
        assert.equal(checksumFor(sums, "three.zip"), null);
    });
});
