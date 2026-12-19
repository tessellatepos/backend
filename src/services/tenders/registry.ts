import type {
    PluginServerContext,
    Tender as PluginTender,
    TenderAuthorizeRequest,
    TenderReverseRequest,
} from "@tessellatepos/plugin-sdk/server";
import type { Principal } from "@tessellatepos/sdk";

/** Device id the plugin sees when no till is behind a call (automatic reversals, staff refunds). */
export const HOST_DEVICE_ID = "host";

/** Builds the plugin's server context for one call. */
export type TenderContextFactory = (
    principal: Principal | null,
    session: { deviceId: string; locationId: string },
) => PluginServerContext;

/**
 * What the host passes to `authorize`: the SDK request without `ctx`, which
 * the registry adds. `deviceId` is the till taking the payment.
 */
export type HostAuthorizeRequest = Omit<TenderAuthorizeRequest, "ctx"> & {
    deviceId?: string;
};

/**
 * What the host passes to `reverse`. `principal` is the staff caller; leave
 * it out for an automatic reversal, which then runs with a null principal.
 */
export type HostReverseRequest = Omit<TenderReverseRequest, "ctx"> & {
    principal?: Principal | null;
    deviceId?: string;
};

/** What the till is told about a registered tender. */
export interface PluginTenderInfo {
    id: string;
    label: string;
    type: PluginTender["type"];
    /** The plugin that registered it. */
    plugin: string;
}

/** A registered tender and the plugin that owns it. */
export interface RegisteredTender extends PluginTenderInfo {
    authorize(req: HostAuthorizeRequest): ReturnType<PluginTender["authorize"]>;
    reverse(req: HostReverseRequest): ReturnType<PluginTender["reverse"]>;
}

/** Holds the till tenders plugins contributed, keyed by tender id. */
export class PluginTenderRegistry {
    private readonly tenders = new Map<string, RegisteredTender>();

    /**
     * Adds a validated tender. The id, label and type are copied, so the
     * plugin cannot change them after registration.
     * @param pluginName the registering plugin
     * @param tender the tender the plugin passed to `register("tender", ...)`
     * @param makeContext builds the owning plugin's context for each call.
     *   The session is the till's device id (or HOST_DEVICE_ID when no till
     *   is behind the call) and the order's location.
     * @throws if a tender with the same id is already registered
     */
    register(
        pluginName: string,
        tender: PluginTender,
        makeContext: TenderContextFactory,
    ): void {
        if (this.tenders.has(tender.id)) {
            throw new Error(`Tender "${tender.id}" is already registered`);
        }
        this.tenders.set(tender.id, {
            id: tender.id,
            label: tender.label,
            type: tender.type,
            plugin: pluginName,
            authorize: ({ deviceId, ...req }) =>
                tender.authorize({
                    ...req,
                    ctx: makeContext(req.principal, {
                        deviceId: deviceId ?? HOST_DEVICE_ID,
                        locationId: req.order.locationId ?? "",
                    }),
                }),
            reverse: ({ deviceId, principal, ...req }) =>
                tender.reverse({
                    ...req,
                    ctx: makeContext(principal ?? null, {
                        deviceId: deviceId ?? HOST_DEVICE_ID,
                        locationId: req.order.locationId ?? "",
                    }),
                }),
        });
    }

    /**
     * @param id the tender id to remove
     * @returns true when a tender was removed
     */
    unregister(id: string): boolean {
        return this.tenders.delete(id);
    }

    /**
     * Removes every tender a plugin registered, by the owner recorded at
     * registration rather than by anything the plugin can still change.
     * @param pluginName the owning plugin
     */
    removePlugin(pluginName: string): void {
        for (const [id, t] of this.tenders) {
            if (t.plugin === pluginName) this.tenders.delete(id);
        }
    }

    /**
     * @param id a tender id
     * @returns the tender, or undefined
     */
    get(id: string): RegisteredTender | undefined {
        return this.tenders.get(id);
    }

    /** @returns every tender, in registration order, without its callbacks */
    list(): PluginTenderInfo[] {
        return [...this.tenders.values()].map((t) => ({
            id: t.id,
            label: t.label,
            type: t.type,
            plugin: t.plugin,
        }));
    }
}

/** The deployment's registry of plugin tenders. */
export const tenderRegistry = new PluginTenderRegistry();
