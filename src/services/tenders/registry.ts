import type { Tender as PluginTender } from "@tessellatepos/plugin-sdk/server";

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
    authorize: PluginTender["authorize"];
    reverse: PluginTender["reverse"];
}

/** Holds the till tenders plugins contributed, keyed by tender id. */
export class PluginTenderRegistry {
    private readonly tenders = new Map<string, RegisteredTender>();

    /**
     * Adds a validated tender. The id, label and type are copied, so the
     * plugin cannot change them after registration.
     * @param pluginName the registering plugin
     * @param tender the tender the plugin passed to `register("tender", ...)`
     * @throws if a tender with the same id is already registered
     */
    register(pluginName: string, tender: PluginTender): void {
        if (this.tenders.has(tender.id)) {
            throw new Error(`Tender "${tender.id}" is already registered`);
        }
        this.tenders.set(tender.id, {
            id: tender.id,
            label: tender.label,
            type: tender.type,
            plugin: pluginName,
            authorize: (req) => tender.authorize(req),
            reverse: (req) => tender.reverse(req),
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
