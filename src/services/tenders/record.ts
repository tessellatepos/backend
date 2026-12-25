import type { ProviderId, Tender } from "@tessellatepos/sdk";

/**
 * What the host stores on an order's tender for a plugin tender, next to the
 * ordinary tender fields. `type` is ACCOUNT or OTHER, never CASH, so no cash
 * total picks it up; `label` and `tenderId` let reports show its own line.
 */
export interface PluginTenderRecord {
    tenderId: string;
    pluginName: string;
    label: string;
    /** What `authorize` returned; `reverse` gets it back. */
    reference: string;
    /**
     * The provider that recorded this payment on its own books (Square), and
     * its payment id. A refund goes to this provider even if the store has
     * switched provider since. Absent for a tender the local provider settled.
     */
    providerPayment?: { provider: ProviderId; paymentId: string };
    /** Set once `reverse` succeeded. */
    reversedAt?: string;
}

/** An order tender as stored, with the plugin's record when it has one. */
export type StoredTender = Tender & { pluginTender?: PluginTenderRecord };

/**
 * @param tenders an order's tenders (the JSON column's value)
 * @returns the tenders a plugin authorized, whether reversed or not
 */
export function pluginTendersOf(tenders: unknown): StoredTender[] {
    if (!Array.isArray(tenders)) return [];
    return (tenders as StoredTender[]).filter(
        (t) => typeof t?.pluginTender?.tenderId === "string",
    );
}
