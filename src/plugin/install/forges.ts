/**
 * Git forge release adapters. An owner pastes a release URL; the adapter
 * works out which forge it is, then asks that forge's API what the tag
 * points at and which file the release ships.
 *
 * GitHub, GitLab, and Gitea-family forges (Gitea, Forgejo, Codeberg) are
 * supported. Self-hosted forges can't be told apart by hostname, so the
 * URL's shape decides, and the owner can name the forge explicitly.
 */
import { InstallError } from "@/plugin/install/errors";

export type ForgeKind = "github" | "gitlab" | "gitea";

export const FORGE_KINDS: readonly ForgeKind[] = ["github", "gitlab", "gitea"];

export interface ParsedReleaseUrl {
    forge: ForgeKind;
    /** URL host (with port), lowercased. Trust and tokens are keyed by it. */
    host: string;
    /** `owner/name`, or `group/subgroup/project` on GitLab. */
    repo: string;
    tag: string;
    /** Set when the URL named a file (`/releases/download/<tag>/<file>`). */
    assetName?: string;
}

export interface ReleaseAsset {
    name: string;
    url: string;
    size?: number;
}

export interface ResolvedRelease {
    forge: ForgeKind;
    host: string;
    repo: string;
    tag: string;
    /** The commit the tag pointed at when it was resolved. */
    commitSha: string;
    /** True/false when the forge says; null when the forge can't. */
    immutable: boolean | null;
    asset: ReleaseAsset;
    /** A `SHA256SUMS` file the publisher attached, if any. */
    checksumFile: ReleaseAsset | null;
    /** A sha256 the forge reports for the asset itself, if any. */
    assetDigest: string | null;
}

/** Fetches a forge API URL and parses the JSON. Injected so tests can stub it. */
export type GetJson = (
    url: string,
    headers?: Record<string, string>,
) => Promise<unknown>;

const NAME = /^[A-Za-z0-9._-]+$/;
const CHECKSUM_NAMES = new Set(["sha256sums", "sha256sums.txt"]);

const KNOWN_HOSTS: Record<string, ForgeKind> = {
    "github.com": "github",
    "gitlab.com": "gitlab",
    "codeberg.org": "gitea",
};

/**
 * Hosts a saved access token is sent to for a forge. GitHub serves its API
 * from a second host.
 */
export function tokenHosts(forge: ForgeKind, host: string): string[] {
    return forge === "github" ? ["github.com", "api.github.com"] : [host];
}

/**
 * The header that carries an access token on each forge.
 */
export function authHeaders(
    forge: ForgeKind,
    token: string,
): Record<string, string> {
    switch (forge) {
        case "github":
            return { authorization: `Bearer ${token}` };
        case "gitlab":
            return { "private-token": token };
        case "gitea":
            return { authorization: `token ${token}` };
    }
}

/**
 * Reads a release or release-asset URL.
 * @param input what the owner pasted
 * @param forge the forge, when the owner named it
 * @throws InstallError when it isn't an https release URL of a known shape
 */
export function parseReleaseUrl(
    input: string,
    forge?: ForgeKind,
): ParsedReleaseUrl {
    let url: URL;
    try {
        url = new URL(input.trim());
    } catch {
        throw new InstallError(400, "That is not a valid URL", "bad_url");
    }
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
    const host = url.host.toLowerCase();

    const gitlab = /^\/(.+?)\/-\/releases\/([^/]+)(?:\/.*)?$/.exec(
        url.pathname,
    );
    const gitea =
        /^\/([^/]+\/[^/]+)\/releases\/(?:tag|download)\/([^/]+)(?:\/(.*))?$/.exec(
            url.pathname,
        );

    const kind: ForgeKind | undefined =
        forge ??
        KNOWN_HOSTS[host] ??
        (gitlab ? "gitlab" : gitea ? "gitea" : undefined);
    const match = kind === "gitlab" ? gitlab : gitea;
    if (!kind || !match) {
        throw new InstallError(
            400,
            "That doesn't look like a release URL (expected .../releases/tag/<tag> or .../-/releases/<tag>)",
            "bad_url",
        );
    }
    if (kind === "github" && host !== "github.com") {
        throw new InstallError(
            400,
            "GitHub Enterprise is not supported yet",
            "unsupported_forge",
        );
    }

    const repo = decodeURIComponent(match[1]);
    const segments = repo.split("/");
    if (
        !segments.every((s) => NAME.test(s)) ||
        (kind !== "gitlab" && segments.length !== 2)
    ) {
        throw new InstallError(400, "Unrecognised repository path", "bad_url");
    }
    const tag = decodeURIComponent(match[2]);
    const download = url.pathname.includes("/releases/download/");
    return {
        forge: kind,
        host,
        repo,
        tag,
        ...(download && match[3]
            ? { assetName: decodeURIComponent(match[3]) }
            : {}),
    };
}

const encodePath = (value: string) =>
    value.split("/").map(encodeURIComponent).join("/");

function object(value: unknown, what: string): Record<string, unknown> {
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
        throw new InstallError(
            502,
            `The forge returned an unexpected ${what}`,
            "bad_response",
        );
    }
    return value as Record<string, unknown>;
}

const text = (value: unknown): string | null =>
    typeof value === "string" && value.length > 0 ? value : null;

function pickAssets(
    assets: ReleaseAsset[],
    wanted: string | undefined,
): { asset: ReleaseAsset; checksumFile: ReleaseAsset | null } {
    const checksumFile =
        assets.find((a) => CHECKSUM_NAMES.has(a.name.toLowerCase())) ?? null;
    const zips = assets.filter((a) => a.name.toLowerCase().endsWith(".zip"));
    const picked = wanted ? zips.find((a) => a.name === wanted) : zips[0];
    if (zips.length === 0 || !picked) {
        throw new InstallError(
            400,
            wanted
                ? `The release has no asset named ${wanted}`
                : "The release has no .zip asset",
            "no_asset",
        );
    }
    if (!wanted && zips.length > 1) {
        throw new InstallError(
            400,
            "The release has several .zip assets; paste the link to the one to install",
            "ambiguous_asset",
        );
    }
    return { asset: picked, checksumFile };
}

function assetList(
    raw: unknown,
    map: (a: Record<string, unknown>) => ReleaseAsset | null,
): ReleaseAsset[] {
    if (!Array.isArray(raw)) return [];
    return raw
        .map((a) => map(object(a, "asset")))
        .filter((a): a is ReleaseAsset => a !== null);
}

async function resolveGithub(
    p: ParsedReleaseUrl,
    get: GetJson,
): Promise<ResolvedRelease> {
    const api = `https://api.github.com/repos/${p.repo}`;
    const release = object(
        await get(`${api}/releases/tags/${encodeURIComponent(p.tag)}`),
        "release",
    );
    if (release.draft === true) {
        throw new InstallError(400, "That release is a draft", "draft_release");
    }
    const assets = assetList(release.assets, (a) => {
        const name = text(a.name);
        const url = text(a.url); // the API URL works for private repos too
        return name && url
            ? {
                  name,
                  url,
                  size: typeof a.size === "number" ? a.size : undefined,
              }
            : null;
    });
    const { asset, checksumFile } = pickAssets(assets, p.assetName);
    const raw = (release.assets as Record<string, unknown>[]).find(
        (a) => a.name === asset.name,
    );
    const digest = text(raw?.digest);

    // A tag points at a commit, or at an annotated tag object that does.
    let ref = object(
        await get(`${api}/git/ref/tags/${encodePath(p.tag)}`),
        "tag ref",
    );
    for (let i = 0; i < 3; i++) {
        const target = object(ref.object, "tag ref");
        const sha = text(target.sha);
        if (!sha) break;
        if (target.type === "commit") {
            return {
                forge: "github",
                host: p.host,
                repo: p.repo,
                tag: p.tag,
                commitSha: sha,
                immutable: release.immutable === true,
                asset,
                checksumFile,
                assetDigest: digest?.startsWith("sha256:")
                    ? digest.slice("sha256:".length)
                    : null,
            };
        }
        ref = object(await get(`${api}/git/tags/${sha}`), "tag object");
    }
    throw new InstallError(
        502,
        "Could not resolve the tag to a commit",
        "bad_response",
    );
}

async function resolveGitlab(
    p: ParsedReleaseUrl & { host: string },
    get: GetJson,
): Promise<ResolvedRelease> {
    const api = `https://${p.host}/api/v4/projects/${encodeURIComponent(p.repo)}`;
    const release = object(
        await get(`${api}/releases/${encodeURIComponent(p.tag)}`),
        "release",
    );
    const links = object(release.assets ?? {}, "release").links;
    const assets = assetList(links, (a) => {
        const name = text(a.name);
        const url = text(a.direct_asset_url) ?? text(a.url);
        return name && url ? { name, url } : null;
    });
    const { asset, checksumFile } = pickAssets(assets, p.assetName);
    const sha = text(object(release.commit ?? {}, "release").id);
    if (!sha) {
        throw new InstallError(
            502,
            "Could not resolve the tag to a commit",
            "bad_response",
        );
    }
    return {
        forge: "gitlab",
        host: p.host,
        repo: p.repo,
        tag: p.tag,
        commitSha: sha,
        immutable: null,
        asset,
        checksumFile,
        assetDigest: null,
    };
}

async function resolveGitea(
    p: ParsedReleaseUrl,
    get: GetJson,
): Promise<ResolvedRelease> {
    const api = `https://${p.host}/api/v1/repos/${p.repo}`;
    const release = object(
        await get(`${api}/releases/tags/${encodePath(p.tag)}`),
        "release",
    );
    if (release.draft === true) {
        throw new InstallError(400, "That release is a draft", "draft_release");
    }
    const assets = assetList(release.assets, (a) => {
        const name = text(a.name);
        const url = text(a.browser_download_url);
        return name && url
            ? {
                  name,
                  url,
                  size: typeof a.size === "number" ? a.size : undefined,
              }
            : null;
    });
    const { asset, checksumFile } = pickAssets(assets, p.assetName);
    const tag = object(await get(`${api}/tags/${encodePath(p.tag)}`), "tag");
    const sha = text(object(tag.commit ?? {}, "tag").sha);
    if (!sha) {
        throw new InstallError(
            502,
            "Could not resolve the tag to a commit",
            "bad_response",
        );
    }
    return {
        forge: "gitea",
        host: p.host,
        repo: p.repo,
        tag: p.tag,
        commitSha: sha,
        immutable: null,
        asset,
        checksumFile,
        assetDigest: null,
    };
}

/**
 * Asks the forge what a release holds and what its tag points at.
 * @param parsed the parsed URL
 * @param get fetches a forge API URL as JSON
 */
export function resolveRelease(
    parsed: ParsedReleaseUrl,
    get: GetJson,
): Promise<ResolvedRelease> {
    switch (parsed.forge) {
        case "github":
            return resolveGithub(parsed, get);
        case "gitlab":
            return resolveGitlab(parsed, get);
        case "gitea":
            return resolveGitea(parsed, get);
    }
}

/**
 * Finds a file's sha256 in a `SHA256SUMS` file (`<hex>  <name>` per line).
 * @returns the lowercase hex digest, or null when the file isn't listed
 */
export function checksumFor(sums: string, name: string): string | null {
    for (const line of sums.split(/\r?\n/)) {
        const m = /^([0-9a-fA-F]{64})\s+\*?(.+?)\s*$/.exec(line);
        if (m && m[2] === name) return m[1].toLowerCase();
    }
    return null;
}
