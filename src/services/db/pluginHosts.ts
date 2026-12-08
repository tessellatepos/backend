import { eq } from "drizzle-orm";
import { drizzleDB } from "@/services/db/postgres";
import { pluginHostsTable } from "@/services/db/schema";

export type PluginHostRow = typeof pluginHostsTable.$inferSelect;

/** @returns every host the owner has an entry for */
export async function listHostRows(): Promise<PluginHostRow[]> {
    return drizzleDB.select().from(pluginHostsTable);
}

/**
 * @param host a lowercased host (with port when not 443)
 * @returns the row, or null
 */
export async function getHostRow(host: string): Promise<PluginHostRow | null> {
    const [row] = await drizzleDB
        .select()
        .from(pluginHostsTable)
        .where(eq(pluginHostsTable.host, host))
        .limit(1);
    return row ?? null;
}

/**
 * Inserts a host, or updates only the fields given.
 * @param row the host and the fields to set
 */
export async function upsertHostRow(
    row: Partial<typeof pluginHostsTable.$inferInsert> & { host: string },
): Promise<void> {
    const { host, ...fields } = row;
    await drizzleDB
        .insert(pluginHostsTable)
        .values({ host, ...fields })
        .onConflictDoUpdate({
            target: pluginHostsTable.host,
            set: { ...fields, updated_at: new Date() },
        });
}

/** @param host the host to forget, with its token */
export async function deleteHostRow(host: string): Promise<void> {
    await drizzleDB
        .delete(pluginHostsTable)
        .where(eq(pluginHostsTable.host, host));
}
