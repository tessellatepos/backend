/**
 * Which hosts plugins may be installed from, and the access tokens saved for
 * them. A few well-known forges are allowed by default; any other host needs
 * the owner's acceptance, once or remembered. Tokens are encrypted at rest and
 * never returned.
 */
import { decrypt, encrypt } from "@/services/crypto";
import {
    deleteHostRow,
    getHostRow,
    listHostRows,
    upsertHostRow,
} from "@/services/db/pluginHosts";

export const DEFAULT_PLUGIN_HOSTS: readonly string[] = [
    "github.com",
    "gitlab.com",
    "codeberg.org",
];

export interface PluginHostSummary {
    host: string;
    trusted: boolean;
    hasToken: boolean;
    acceptedBy: string | null;
    acceptedAt: string | null;
}

/** @returns whether a host is on the built-in allowlist */
export const isDefaultHost = (host: string) =>
    DEFAULT_PLUGIN_HOSTS.includes(host);

/**
 * @param host a lowercased host
 * @returns whether installs from it need no acceptance
 */
export async function isHostTrusted(host: string): Promise<boolean> {
    if (isDefaultHost(host)) return true;
    return (await getHostRow(host))?.trusted === true;
}

/**
 * Remembers that the owner accepted a host.
 * @param host a lowercased host
 * @param acceptedBy the principal id that accepted it
 */
export async function trustHost(
    host: string,
    acceptedBy: string,
): Promise<void> {
    await upsertHostRow({
        host,
        trusted: true,
        accepted_by: acceptedBy,
        accepted_at: new Date(),
    });
}

/**
 * Saves an access token for a host, replacing any earlier one.
 * @param host a lowercased host
 * @param token the plaintext token; stored encrypted
 */
export async function saveHostToken(
    host: string,
    token: string,
): Promise<void> {
    await upsertHostRow({ host, token_encrypted: encrypt(token) });
}

/**
 * @param host a lowercased host
 * @returns the saved token, or null
 */
export async function getHostToken(host: string): Promise<string | null> {
    const row = await getHostRow(host);
    return row?.token_encrypted ? decrypt(row.token_encrypted) : null;
}

/** Forgets a host: its trust and its token. */
export async function forgetHost(host: string): Promise<void> {
    await deleteHostRow(host);
}

/** @returns the hosts with an entry, without any token */
export async function listHosts(): Promise<PluginHostSummary[]> {
    return (await listHostRows()).map((row) => ({
        host: row.host,
        trusted: row.trusted,
        hasToken: row.token_encrypted !== null,
        acceptedBy: row.accepted_by,
        acceptedAt: row.accepted_at?.toISOString() ?? null,
    }));
}
