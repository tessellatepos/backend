/**
 * HTTPS fetching for plugin installs, where the URL is chosen by the owner
 * and so can point anywhere. Every request:
 *
 * - is https only,
 * - resolves the hostname itself and connects to the address it checked, so
 *   a DNS answer can't change between the check and the connection,
 * - refuses loopback, link-local (cloud metadata) and other non-routable
 *   addresses always, and private-network addresses unless the owner
 *   accepted the host,
 * - follows a bounded number of redirects, checking each hop the same way,
 * - sends the access token only to the hosts it was entered for, never on
 *   to wherever a redirect leads,
 * - stops reading at a size cap.
 */
import { lookup } from "node:dns/promises";
import https from "node:https";
import type { IncomingHttpHeaders } from "node:http";
import { BlockList, isIP } from "node:net";
import type { Readable } from "node:stream";
import { isBlockedAddress } from "@/gateway/webhooks/ssrf";
import { InstallError } from "@/plugin/install/errors";

/** Resolves a hostname to its addresses. Tests inject a stub. */
export type ResolveAll = (host: string) => Promise<string[]>;

/** One request to an address that was already checked. Tests inject a stub. */
export type Transport = (request: {
    url: URL;
    address: string;
    headers: Record<string, string>;
    timeoutMs: number;
}) => Promise<{
    status: number;
    headers: IncomingHttpHeaders;
    body: Readable;
}>;

export interface FetchOptions {
    /** Whether a private-network address may be used (the host was accepted). */
    allowPrivate: boolean;
    maxBytes: number;
    headers?: Record<string, string>;
    /** Added to requests only for the listed hosts. */
    auth?: { hosts: string[]; headers: Record<string, string> };
    timeoutMs?: number;
    maxRedirects?: number;
    resolve?: ResolveAll;
    transport?: Transport;
}

export interface FetchResult {
    status: number;
    headers: IncomingHttpHeaders;
    body: Buffer;
    /** The URL the body came from, after redirects. */
    url: URL;
}

const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_REDIRECTS = 5;

const PRIVATE_RANGES = new BlockList();
PRIVATE_RANGES.addSubnet("10.0.0.0", 8, "ipv4");
PRIVATE_RANGES.addSubnet("172.16.0.0", 12, "ipv4");
PRIVATE_RANGES.addSubnet("192.168.0.0", 16, "ipv4");
PRIVATE_RANGES.addSubnet("100.64.0.0", 10, "ipv4");
PRIVATE_RANGES.addSubnet("fc00::", 7, "ipv6");

export type AddressClass = "public" | "private" | "never";

/**
 * Sorts an address. `never` covers loopback, link-local, unspecified,
 * multicast and anything else that is neither public nor an ordinary
 * private-network range.
 * @param address an IPv4 or IPv6 literal
 */
export function classifyAddress(address: string): AddressClass {
    if (!isBlockedAddress(address)) return "public";
    const family = isIP(address) === 6 ? "ipv6" : "ipv4";
    return PRIVATE_RANGES.check(address, family) ? "private" : "never";
}

const defaultResolve: ResolveAll = async (host) =>
    (await lookup(host, { all: true })).map((a) => a.address);

/**
 * Resolves a URL hostname and says what kind of network it is on. A name
 * that resolves to a mix is reported by its least public address.
 * @returns `public`, `private`, or `never` (never installable from)
 */
export async function classifyHost(
    hostname: string,
    resolve: ResolveAll = defaultResolve,
): Promise<AddressClass> {
    const host = hostname.replace(/^\[|\]$/g, "");
    const addresses = isIP(host) ? [host] : await resolve(host);
    if (addresses.length === 0) return "never";
    const classes = addresses.map(classifyAddress);
    if (classes.includes("never")) return "never";
    return classes.includes("private") ? "private" : "public";
}

const httpsTransport: Transport = ({ url, address, headers, timeoutMs }) =>
    new Promise((resolve, reject) => {
        const req = https.request(
            url,
            {
                method: "GET",
                headers,
                timeout: timeoutMs,
                // Connect to the address that was checked, not to a fresh
                // DNS answer.
                lookup: (_host, _options, callback) =>
                    callback(null, address, isIP(address)),
            },
            (res) =>
                resolve({
                    status: res.statusCode ?? 0,
                    headers: res.headers,
                    body: res,
                }),
        );
        req.on("timeout", () => req.destroy(new Error("request timed out")));
        req.on("error", reject);
        req.end();
    });

async function readCapped(body: Readable, maxBytes: number): Promise<Buffer> {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of body) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        size += buf.length;
        if (size > maxBytes) {
            body.destroy();
            throw new InstallError(
                413,
                `The download is larger than the ${Math.round(maxBytes / 1024 / 1024)} MB limit`,
                "too_large",
            );
        }
        chunks.push(buf);
    }
    return Buffer.concat(chunks);
}

/**
 * GETs an https URL under the rules in the file header.
 * @param input the URL
 * @param options limits, auth and test seams
 * @throws InstallError for a refused address, a bad scheme, too many
 * redirects, a failed request or an oversize body
 */
export async function safeFetch(
    input: string | URL,
    options: FetchOptions,
): Promise<FetchResult> {
    const resolve = options.resolve ?? defaultResolve;
    const transport = options.transport ?? httpsTransport;
    const maxRedirects = options.maxRedirects ?? DEFAULT_MAX_REDIRECTS;
    let url = new URL(input);

    for (let hop = 0; hop <= maxRedirects; hop++) {
        if (url.protocol !== "https:") {
            throw new InstallError(
                400,
                "Only https URLs can be installed from",
                "https_required",
            );
        }
        if (url.username || url.password) {
            throw new InstallError(
                400,
                "URLs with embedded credentials are not allowed",
                "bad_url",
            );
        }

        const hostname = url.hostname.replace(/^\[|\]$/g, "");
        const addresses = isIP(hostname)
            ? [hostname]
            : await resolve(hostname).catch(() => []);
        if (addresses.length === 0) {
            throw new InstallError(
                502,
                `Could not resolve ${hostname}`,
                "unresolved",
            );
        }
        for (const address of addresses) {
            const kind = classifyAddress(address);
            if (
                kind === "never" ||
                (kind === "private" && !options.allowPrivate)
            ) {
                throw new InstallError(
                    400,
                    `${hostname} is not a reachable public address`,
                    "blocked_address",
                );
            }
        }

        const headers: Record<string, string> = {
            "user-agent": "tessellate-plugin-installer",
            ...options.headers,
        };
        // The token follows the hosts it was entered for, not the redirect.
        if (options.auth?.hosts.includes(url.hostname.toLowerCase())) {
            Object.assign(headers, options.auth.headers);
        }

        const res = await transport({
            url,
            address: addresses[0],
            headers,
            timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
        }).catch((err: unknown) => {
            throw new InstallError(
                502,
                `Could not reach ${hostname}: ${err instanceof Error ? err.message : "request failed"}`,
                "unreachable",
            );
        });

        if (res.status >= 300 && res.status < 400 && res.headers.location) {
            res.body.destroy();
            url = new URL(res.headers.location, url);
            continue;
        }
        if (res.status < 200 || res.status >= 300) {
            res.body.destroy();
            throw new InstallError(
                502,
                res.status === 401 || res.status === 403 || res.status === 404
                    ? `${hostname} answered ${res.status}. A private repository needs an access token.`
                    : `${hostname} answered ${res.status}`,
                "upstream_status",
                { upstreamStatus: res.status },
            );
        }
        return {
            status: res.status,
            headers: res.headers,
            body: await readCapped(res.body, options.maxBytes),
            url,
        };
    }
    throw new InstallError(502, "Too many redirects", "too_many_redirects");
}
