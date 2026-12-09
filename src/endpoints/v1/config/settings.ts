import express from "express";
import { Request, Response, Router } from "express";
import { Logger } from "tslog";
import {
    getConfigSystem,
    updateConfigSystem,
} from "@/services/db/configSystem";
import {
    ADMIN_PIN_LENGTH,
    clearAdminPin,
    isAdminPinConfigured,
    isValidAdminPin,
    setAdminPin,
} from "@/services/adminPin";
import { requireScope } from "@/middleware/authenticate";
import { ITessellateApiRouter } from "@/utils/registry/api/apiRegistry";

const configSettingRouter: Router = express.Router();

const logger = new Logger();

export const configSettingsv1Endpoint: ITessellateApiRouter = {
    route_path: "/config/settings",
    version: "v1",
    router: configSettingRouter,
};

configSettingRouter.get(
    "/",
    requireScope("settings:read"),
    async (req: Request, res: Response) => {
        logger.info(`Received GET request for system configuration`);
        const config = await getConfigSystem();
        // The encrypted Square tokens never leave the server, even to settings:read.
        const safe: Record<string, unknown> | null = config && { ...config };
        delete safe?.encryptedAccessToken;
        delete safe?.encryptedRefreshToken;
        res.json(safe);
    },
);

/** Columns an admin may change here. Tokens and ids are never written by hand. */
const WRITABLE_SETTINGS = [
    "applicationId",
    "locationId",
    "merchantId",
] as const;

/** Picks the writable string-or-null fields of a body; null when it has none. */
function parseSettingsBody(body: unknown) {
    if (!body || typeof body !== "object" || Array.isArray(body)) return null;
    const updates: Partial<
        Record<(typeof WRITABLE_SETTINGS)[number], string | null>
    > = {};
    for (const [key, value] of Object.entries(body)) {
        if (!(WRITABLE_SETTINGS as readonly string[]).includes(key)) {
            return null;
        }
        if (value !== null && typeof value !== "string") return null;
        updates[key as (typeof WRITABLE_SETTINGS)[number]] = value;
    }
    return Object.keys(updates).length > 0 ? updates : null;
}

configSettingRouter.post(
    "/",
    requireScope("settings:admin"),
    async (req: Request, res: Response) => {
        const updates = parseSettingsBody(req.body);
        if (!updates) {
            res.status(400).json({
                message: `Send one or more of: ${WRITABLE_SETTINGS.join(", ")} (text or null)`,
            });
            return;
        }
        logger.info("Received POST request for system configuration");
        await updateConfigSystem({ ...updates, updatedAt: new Date() });
        const config = await getConfigSystem();
        const safe: Record<string, unknown> | null = config && { ...config };
        delete safe?.encryptedAccessToken;
        delete safe?.encryptedRefreshToken;
        res.json(safe);
    },
);

// The PIN itself is write-only: the API only says whether one is set.
configSettingRouter.get(
    "/admin-pin",
    requireScope("settings:read"),
    async (req: Request, res: Response) => {
        res.json({
            configured: await isAdminPinConfigured(),
            length: ADMIN_PIN_LENGTH,
        });
    },
);

configSettingRouter.put(
    "/admin-pin",
    requireScope("settings:admin"),
    async (req: Request, res: Response) => {
        const pin: unknown = req.body?.pin;
        if (!isValidAdminPin(pin)) {
            res.status(400).json({
                message: `PIN must be exactly ${ADMIN_PIN_LENGTH} digits`,
            });
            return;
        }
        await setAdminPin(pin);
        logger.info("Admin PIN updated");
        res.json({ configured: true, length: ADMIN_PIN_LENGTH });
    },
);

configSettingRouter.delete(
    "/admin-pin",
    requireScope("settings:admin"),
    async (req: Request, res: Response) => {
        await clearAdminPin();
        logger.info("Admin PIN cleared");
        res.json({ configured: false, length: ADMIN_PIN_LENGTH });
    },
);
