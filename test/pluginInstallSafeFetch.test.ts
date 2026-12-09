import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { InstallError } from "@/plugin/install/errors";
import {
    classifyAddress,
    classifyHost,
    safeFetch,
    type Transport,
} from "@/plugin/install/safeFetch";

const PUBLIC = "93.184.216.34";

function respond(
    status: number,
    body = "",
    headers: Record<string, string> = {},
): ReturnType<Transport> {
    return Promise.resolve({
        status,
        headers,
        body: Readable.from([Buffer.from(body)]),
    });
}

/** A transport that records what it was asked and answers from a script. */
function scripted(answer: (url: URL) => ReturnType<Transport>) {
    const calls: {
        url: string;
        address: string;
        headers: Record<string, string>;
    }[] = [];
    const transport: Transport = (req) => {
        calls.push({
            url: req.url.href,
            address: req.address,
            headers: req.headers,
        });
        return answer(req.url);
    };
    return { calls, transport };
}

const resolvePublic = async () => [PUBLIC];

const resolveTo = (map: Record<string, string>) => async (host: string) => [
    map[host] ?? PUBLIC,
];

async function refusedWith(promise: Promise<unknown>, code: string) {
    await assert.rejects(promise, (err: unknown) => {
        assert.ok(err instanceof InstallError);
        assert.equal(err.code, code);
        return true;
    });
}

describe("plugin install network guard", () => {
    it("sorts addresses into public, private and never", () => {
        assert.equal(classifyAddress(PUBLIC), "public");
        for (const ip of ["10.0.0.5", "172.16.4.1", "192.168.1.9", "fd12::1"]) {
            assert.equal(classifyAddress(ip), "private", ip);
        }
        for (const ip of [
            "127.0.0.1",
            "169.254.169.254",
            "0.0.0.0",
            "::1",
            "fe80::1",
            "::ffff:127.0.0.1",
            "224.0.0.1",
        ]) {
            assert.equal(classifyAddress(ip), "never", ip);
        }
    });

    it("classifies a host by its least public address", async () => {
        assert.equal(
            await classifyHost("a.test", async () => [PUBLIC]),
            "public",
        );
        assert.equal(
            await classifyHost("a.test", async () => [PUBLIC, "10.0.0.1"]),
            "private",
        );
        assert.equal(
            await classifyHost("a.test", async () => ["10.0.0.1", "127.0.0.1"]),
            "never",
        );
        assert.equal(await classifyHost("a.test", async () => []), "never");
    });

    it("refuses anything but https", async () => {
        const { transport } = scripted(() => respond(200));
        await refusedWith(
            safeFetch("http://example.test/x", {
                allowPrivate: false,
                maxBytes: 100,
                transport,
            }),
            "https_required",
        );
    });

    it("refuses embedded credentials", async () => {
        const { transport } = scripted(() => respond(200));
        await refusedWith(
            safeFetch("https://user:pw@example.test/x", {
                allowPrivate: false,
                maxBytes: 100,
                transport,
            }),
            "bad_url",
        );
    });

    it("connects to the address it checked", async () => {
        const { calls, transport } = scripted(() => respond(200, "ok"));
        const res = await safeFetch("https://example.test/x", {
            allowPrivate: false,
            maxBytes: 100,
            transport,
            resolve: resolveTo({ "example.test": PUBLIC }),
        });
        assert.equal(res.body.toString(), "ok");
        assert.equal(calls[0].address, PUBLIC);
    });

    it("refuses private addresses unless the host was accepted", async () => {
        const { transport } = scripted(() => respond(200, "ok"));
        const resolve = resolveTo({ "git.internal.test": "10.0.0.5" });
        await refusedWith(
            safeFetch("https://git.internal.test/x", {
                allowPrivate: false,
                maxBytes: 100,
                transport,
                resolve,
            }),
            "blocked_address",
        );
        const res = await safeFetch("https://git.internal.test/x", {
            allowPrivate: true,
            maxBytes: 100,
            transport,
            resolve,
        });
        assert.equal(res.status, 200);
    });

    it("never reaches loopback or metadata addresses, accepted or not", async () => {
        const { transport } = scripted(() => respond(200));
        for (const ip of ["127.0.0.1", "169.254.169.254", "::1"]) {
            await refusedWith(
                safeFetch("https://evil.test/x", {
                    allowPrivate: true,
                    maxBytes: 100,
                    transport,
                    resolve: async () => [ip],
                }),
                "blocked_address",
            );
        }
        await refusedWith(
            safeFetch("https://169.254.169.254/latest", {
                allowPrivate: true,
                maxBytes: 100,
                transport,
            }),
            "blocked_address",
        );
    });

    it("checks every redirect hop", async () => {
        const { calls, transport } = scripted((url) =>
            url.hostname === "start.test"
                ? respond(302, "", { location: "https://internal.test/secret" })
                : respond(200, "leak"),
        );
        await refusedWith(
            safeFetch("https://start.test/x", {
                allowPrivate: false,
                maxBytes: 100,
                transport,
                resolve: resolveTo({ "internal.test": "10.0.0.9" }),
            }),
            "blocked_address",
        );
        assert.equal(calls.length, 1);
    });

    it("stops following redirects after a limit", async () => {
        const { transport } = scripted(() =>
            respond(302, "", { location: "https://example.test/again" }),
        );
        await refusedWith(
            safeFetch("https://example.test/x", {
                allowPrivate: false,
                maxBytes: 100,
                transport,
                resolve: resolvePublic,
                maxRedirects: 3,
            }),
            "too_many_redirects",
        );
    });

    it("sends the token to its hosts only, and drops it on a redirect elsewhere", async () => {
        const { calls, transport } = scripted((url) =>
            url.hostname === "api.github.com"
                ? respond(302, "", {
                      location: "https://objects.githubusercontent.com/f",
                  })
                : respond(200, "file"),
        );
        await safeFetch("https://api.github.com/asset", {
            allowPrivate: false,
            maxBytes: 100,
            transport,
            resolve: resolvePublic,
            auth: {
                hosts: ["github.com", "api.github.com"],
                headers: { authorization: "Bearer secret" },
            },
        });
        assert.equal(calls[0].headers.authorization, "Bearer secret");
        assert.equal(calls[1].url, "https://objects.githubusercontent.com/f");
        assert.equal(calls[1].headers.authorization, undefined);
    });

    it("stops reading at the size cap", async () => {
        const { transport } = scripted(() => respond(200, "x".repeat(500)));
        await refusedWith(
            safeFetch("https://example.test/x", {
                allowPrivate: false,
                maxBytes: 100,
                transport,
                resolve: resolvePublic,
            }),
            "too_large",
        );
    });

    it("explains a 404 as a possible token problem, without echoing the URL's query", async () => {
        const { transport } = scripted(() => respond(404));
        await assert.rejects(
            safeFetch("https://example.test/x?secret=1", {
                allowPrivate: false,
                maxBytes: 100,
                transport,
                resolve: resolvePublic,
            }),
            (err: unknown) => {
                assert.ok(err instanceof InstallError);
                assert.match(err.message, /access token/);
                assert.doesNotMatch(err.message, /secret=1/);
                return true;
            },
        );
    });
});
