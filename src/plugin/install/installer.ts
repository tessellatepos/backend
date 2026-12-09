/**
 * Installing plugins from a zip or a release URL.
 *
 * An install is two steps. `stage*` fetches and unpacks into
 * `<plugins>/.staging/<id>/`, validates the manifest, and returns what the
 * owner is about to grant. Nothing the host loads changes. `confirm` then
 * moves the staged folder into place; the plugin loads on the next start,
 * because the host loads plugins only at startup.
 *
 * Release installs are pinned: the tag is resolved to a commit and the
 * asset's sha256 is recorded in `tessellate-plugin.json` beside the plugin.
 * A later install of the same tag that resolves differently is refused.
 */
import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import type { PluginManifest } from "@tessellatepos/plugin-sdk";
import { InstallError } from "@/plugin/install/errors";
import {
    authHeaders,
    checksumFor,
    parseReleaseUrl,
    resolveRelease,
    tokenHosts,
    type ForgeKind,
    type GetJson,
    type ResolvedRelease,
} from "@/plugin/install/forges";
import {
    classifyHost,
    safeFetch,
    type AddressClass,
    type FetchOptions,
} from "@/plugin/install/safeFetch";
import { extractZip } from "@/plugin/install/zipExtract";
import { isPluginManifest } from "@/plugin/lifecycle/manifest";
import {
    getHostToken,
    isDefaultHost,
    isHostTrusted,
    saveHostToken,
    trustHost,
} from "@/services/pluginHosts";

export const PROVENANCE_FILE = "tessellate-plugin.json";
const STAGE_TTL_MS = 30 * 60 * 1000;
const MAX_ZIP_BYTES = 50 * 1024 * 1024;
const MAX_API_BYTES = 2 * 1024 * 1024;
const SAFE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** Where a plugin came from. Written beside it; never holds a secret. */
export type Provenance =
    | { kind: "zip"; sha256: string; installedAt: string }
    | {
          kind: "release";
          forge: ForgeKind;
          host: string;
          repo: string;
          tag: string;
          commitSha: string;
          assetName: string;
          sha256: string;
          immutable: boolean | null;
          installedAt: string;
      };

export interface StageSummary {
    stageId: string;
    plugin: {
        name: string;
        version: string;
        description: string | null;
        author: string | null;
        license: string | null;
        permissions: string[];
    };
    source: Provenance extends infer P
        ? Omit<Extract<P, object>, "installedAt">
        : never;
    /** Things the owner should weigh before confirming. */
    warnings: string[];
    /** The version this install replaces, if the plugin is already installed. */
    replaces: { version: string } | null;
}

interface Staged {
    id: string;
    dir: string;
    manifest: PluginManifest;
    provenance: Provenance;
    createdBy: string;
    committing: boolean;
    timer: NodeJS.Timeout;
}

export interface InstallerDeps {
    pluginDir: string;
    fetchOptions?: Partial<FetchOptions>;
    /** Test seam: skips DNS for the host-class check. */
    classify?: (hostname: string) => Promise<AddressClass>;
}

export interface UrlInstallRequest {
    url: string;
    forge?: ForgeKind;
    token?: string;
    rememberToken?: boolean;
    /** "once" accepts the host for this install, "trust" remembers it. */
    acceptRisk?: "once" | "trust";
    /** Install an immutable-release-less GitHub release anyway. */
    allowMutable?: boolean;
}

const staged = new Map<string, Staged>();

/** The plugin folder the host loads from. */
export const defaultPluginDir = () => path.join(process.cwd(), "plugins");

const sha256 = (data: Buffer) =>
    createHash("sha256").update(data).digest("hex");

async function newStageDir(pluginDir: string, id: string): Promise<string> {
    const dir = path.join(pluginDir, ".staging", id);
    await mkdir(dir, { recursive: true });
    return dir;
}

function drop(id: string): Promise<void> {
    const s = staged.get(id);
    if (!s) return Promise.resolve();
    clearTimeout(s.timer);
    staged.delete(id);
    return rm(s.dir, { recursive: true, force: true });
}

async function readManifest(dir: string): Promise<PluginManifest> {
    let pkg: unknown;
    try {
        pkg = JSON.parse(
            await readFile(path.join(dir, "package.json"), "utf-8"),
        );
    } catch {
        throw new InstallError(
            400,
            "The plugin has no readable package.json",
            "bad_plugin",
        );
    }
    if (!isPluginManifest(pkg)) {
        throw new InstallError(
            400,
            "The plugin's package.json is not a valid plugin manifest",
            "bad_plugin",
        );
    }
    if (!SAFE_NAME.test(pkg.name) || pkg.name.includes("..")) {
        throw new InstallError(
            400,
            `"${pkg.name}" is not a usable plugin name`,
            "bad_plugin",
        );
    }
    const main = path.resolve(dir, pkg.main);
    if (!main.startsWith(path.resolve(dir) + path.sep) || !existsSync(main)) {
        throw new InstallError(
            400,
            `The plugin's main file (${pkg.main}) is missing`,
            "bad_plugin",
        );
    }
    return pkg;
}

async function installedVersion(pluginDir: string, name: string) {
    try {
        const pkg = JSON.parse(
            await readFile(path.join(pluginDir, name, "package.json"), "utf-8"),
        ) as { version?: string };
        return pkg.version ? { version: pkg.version } : null;
    } catch {
        return null;
    }
}

async function readProvenance(
    pluginDir: string,
    name: string,
): Promise<Provenance | null> {
    try {
        return JSON.parse(
            await readFile(
                path.join(pluginDir, name, PROVENANCE_FILE),
                "utf-8",
            ),
        ) as Provenance;
    } catch {
        return null;
    }
}

async function stage(
    deps: InstallerDeps,
    zip: Buffer,
    provenance: Provenance,
    createdBy: string,
    warnings: string[],
): Promise<StageSummary> {
    const id = randomUUID();
    const dir = await newStageDir(deps.pluginDir, id);
    try {
        await extractZip(zip, dir);
        const manifest = await readManifest(dir);

        // A moved tag is the thing pinning exists to catch.
        const existing = await readProvenance(deps.pluginDir, manifest.name);
        if (
            provenance.kind === "release" &&
            existing?.kind === "release" &&
            existing.host === provenance.host &&
            existing.repo === provenance.repo &&
            existing.tag === provenance.tag &&
            (existing.commitSha !== provenance.commitSha ||
                existing.sha256 !== provenance.sha256)
        ) {
            throw new InstallError(
                409,
                `The tag ${provenance.tag} no longer points at what was installed before. Release tags should never move; refusing.`,
                "tag_moved",
            );
        }

        const timer = setTimeout(() => void drop(id), STAGE_TTL_MS);
        timer.unref();
        staged.set(id, {
            id,
            dir,
            manifest,
            provenance,
            createdBy,
            committing: false,
            timer,
        });

        const author =
            typeof manifest.author === "string"
                ? manifest.author
                : manifest.author?.name;
        const { installedAt: _at, ...source } = provenance;
        void _at;
        return {
            stageId: id,
            plugin: {
                name: manifest.name,
                version: manifest.version,
                description: manifest.description ?? null,
                author: author ?? null,
                license: manifest.license ?? null,
                permissions: [...manifest.tessellate.permissions],
            },
            source: source as StageSummary["source"],
            warnings,
            replaces: await installedVersion(deps.pluginDir, manifest.name),
        };
    } catch (err) {
        await rm(dir, { recursive: true, force: true });
        throw err;
    }
}

/**
 * Stages a plugin from an uploaded zip.
 * @param zip the file
 * @param createdBy the principal id doing the install
 */
export function stageZip(deps: InstallerDeps, zip: Buffer, createdBy: string) {
    return stage(
        deps,
        zip,
        {
            kind: "zip",
            sha256: sha256(zip),
            installedAt: new Date().toISOString(),
        },
        createdBy,
        ["Uploaded zips have no verified publisher."],
    );
}

/**
 * Stages a plugin from a git forge release URL.
 * @param request the URL and the owner's choices about it
 * @param createdBy the principal id doing the install
 * @throws InstallError `risk_acceptance_required` (409) for an unknown host
 * the owner hasn't accepted, with the host and its network class in details
 */
export async function stageFromUrl(
    deps: InstallerDeps,
    request: UrlInstallRequest,
    createdBy: string,
): Promise<StageSummary> {
    const parsed = parseReleaseUrl(request.url, request.forge);
    const host = parsed.host;
    const hostname = host.replace(/:\d+$/, "");
    const warnings: string[] = [];

    const hostClass = await (deps.classify ?? classifyHost)(hostname);
    if (hostClass === "never") {
        throw new InstallError(
            400,
            `${hostname} is not a reachable public or private-network address`,
            "blocked_address",
        );
    }
    const trusted = await isHostTrusted(host);
    const accepted = trusted || request.acceptRisk !== undefined;
    // A built-in host never gets private-network access, even if DNS says so.
    const needsAcceptance = !isDefaultHost(host) && !accepted;
    if (needsAcceptance || (isDefaultHost(host) && hostClass !== "public")) {
        throw new InstallError(
            409,
            isDefaultHost(host)
                ? `${hostname} resolved to a non-public address`
                : `${hostname} is not a host you've installed from before`,
            isDefaultHost(host)
                ? "blocked_address"
                : "risk_acceptance_required",
            { host, hostClass },
        );
    }
    if (!isDefaultHost(host)) {
        warnings.push(
            `${host} is not a built-in host; you accepted installing from it${hostClass === "private" ? " (a private-network address)" : ""}.`,
        );
    }

    const token = request.token ?? (await getHostToken(host));
    const base: Partial<FetchOptions> = {
        ...deps.fetchOptions,
        allowPrivate: !isDefaultHost(host) && hostClass === "private",
        auth: token
            ? {
                  hosts: tokenHosts(parsed.forge, hostname),
                  headers: authHeaders(parsed.forge, token),
              }
            : undefined,
    };
    const get: GetJson = async (url, headers) => {
        const res = await safeFetch(url, {
            ...base,
            allowPrivate: base.allowPrivate ?? false,
            maxBytes: MAX_API_BYTES,
            headers: { accept: "application/json", ...headers },
        });
        try {
            return JSON.parse(res.body.toString("utf-8"));
        } catch {
            throw new InstallError(
                502,
                "The forge returned something that isn't JSON",
                "bad_response",
            );
        }
    };

    const release = await resolveRelease(parsed, get);
    if (
        release.forge === "github" &&
        release.immutable !== true &&
        !request.allowMutable
    ) {
        throw new InstallError(
            409,
            "This GitHub release isn't immutable, so its tag and files could still change. Enable immutable releases on the repository, or install it anyway.",
            "mutable_release",
        );
    }

    const download = await safeFetch(release.asset.url, {
        ...base,
        allowPrivate: base.allowPrivate ?? false,
        maxBytes: MAX_ZIP_BYTES,
        headers: { accept: "application/octet-stream" },
    });
    const digest = sha256(download.body);
    await verifyDigest(release, digest, base, warnings);

    if (release.immutable === null) {
        warnings.push(
            `${host} can't enforce immutable releases; this install is pinned to the commit and file hash seen now.`,
        );
    } else if (release.immutable === false) {
        warnings.push("This release is not immutable.");
    }

    const summary = await stage(
        deps,
        download.body,
        {
            kind: "release",
            forge: release.forge,
            host,
            repo: release.repo,
            tag: release.tag,
            commitSha: release.commitSha,
            assetName: release.asset.name,
            sha256: digest,
            immutable: release.immutable,
            installedAt: new Date().toISOString(),
        },
        createdBy,
        warnings,
    );

    // Saved only once the token and the host have been shown to work.
    if (request.acceptRisk === "trust" && !trusted)
        await trustHost(host, createdBy);
    if (request.token && request.rememberToken)
        await saveHostToken(host, request.token);
    return summary;
}

async function verifyDigest(
    release: ResolvedRelease,
    digest: string,
    base: Partial<FetchOptions>,
    warnings: string[],
): Promise<void> {
    let verified = false;
    if (release.assetDigest) {
        if (release.assetDigest !== digest) {
            throw new InstallError(
                400,
                "The downloaded file doesn't match the hash the forge reports for it",
                "checksum_mismatch",
            );
        }
        verified = true;
    }
    if (release.checksumFile) {
        const sums = await safeFetch(release.checksumFile.url, {
            ...base,
            allowPrivate: base.allowPrivate ?? false,
            maxBytes: MAX_API_BYTES,
            headers: { accept: "application/octet-stream" },
        });
        const expected = checksumFor(
            sums.body.toString("utf-8"),
            release.asset.name,
        );
        if (expected !== null) {
            if (expected !== digest) {
                throw new InstallError(
                    400,
                    "The downloaded file doesn't match the release's SHA256SUMS",
                    "checksum_mismatch",
                );
            }
            verified = true;
        }
    }
    if (!verified) {
        warnings.push(
            "The release publishes no checksum for this file, so it couldn't be verified against one.",
        );
    }
}

/**
 * Moves a staged plugin into place. The previous version, if any, is kept
 * under `.trash`.
 * @param stageId from a stage call
 * @param permissions the permissions the owner approved; must match the manifest
 * @returns the installed plugin; it loads on the next start
 */
export async function confirmInstall(
    deps: InstallerDeps,
    stageId: string,
    permissions: string[],
    createdBy: string,
): Promise<{ name: string; version: string; restartRequired: true }> {
    const s = staged.get(stageId);
    if (!s || s.createdBy !== createdBy) {
        throw new InstallError(
            404,
            "That install has expired or doesn't exist",
            "unknown_stage",
        );
    }
    const wanted = [...s.manifest.tessellate.permissions].sort();
    if (JSON.stringify([...permissions].sort()) !== JSON.stringify(wanted)) {
        throw new InstallError(
            409,
            "The approved permissions don't match the plugin's",
            "permissions_mismatch",
        );
    }
    if (s.committing) {
        throw new InstallError(
            409,
            "That install is already being applied",
            "in_progress",
        );
    }
    s.committing = true;

    const name = s.manifest.name;
    const target = path.join(deps.pluginDir, name);
    try {
        await writeFile(
            path.join(s.dir, PROVENANCE_FILE),
            JSON.stringify(s.provenance, null, 2) + "\n",
        );
        if (existsSync(target)) {
            const trash = path.join(deps.pluginDir, ".trash");
            await mkdir(trash, { recursive: true });
            await rename(target, path.join(trash, `${name}-${Date.now()}`));
        }
        await rename(s.dir, target);
    } catch (err) {
        s.committing = false;
        throw err;
    }
    clearTimeout(s.timer);
    staged.delete(stageId);
    return { name, version: s.manifest.version, restartRequired: true };
}

/** Discards a staged install. */
export async function cancelInstall(
    stageId: string,
    createdBy: string,
): Promise<void> {
    const s = staged.get(stageId);
    if (s && s.createdBy === createdBy) await drop(stageId);
}

/**
 * Removes an installed plugin; the running host drops it on the next start.
 * The folder is kept under `.trash`, and the plugin's database tables are
 * left alone.
 * @returns false when no such plugin folder exists
 */
export async function uninstallPlugin(
    deps: InstallerDeps,
    name: string,
): Promise<boolean> {
    if (!SAFE_NAME.test(name) || name.includes("..")) return false;
    const target = path.join(deps.pluginDir, name);
    if (!existsSync(target)) return false;
    const trash = path.join(deps.pluginDir, ".trash");
    await mkdir(trash, { recursive: true });
    await rename(target, path.join(trash, `${name}-${Date.now()}`));
    return true;
}

/** Clears staging leftovers from a previous run. Call at startup. */
export async function clearStaging(pluginDir: string): Promise<void> {
    await rm(path.join(pluginDir, ".staging"), {
        recursive: true,
        force: true,
    });
}
