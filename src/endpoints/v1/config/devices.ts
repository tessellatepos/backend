import express from "express";
import { Request, RequestHandler, Response, Router } from "express";
import { Logger } from "tslog";
import {
    createConfigDevice,
    createLocalDevice,
    getConfigDeviceByPairingCode,
    getLocalDeviceForLocation,
    generatePairingCode,
    updateConfigDevice,
    deleteConfigDevice,
    getConfigDeviceByID,
    getAllConfigDevices,
    withoutTokenHash,
} from "@/services/db/configDevice";
import { getLocationById } from "@/services/db/locations";
import { type IConfigDevice } from "@tessellatepos/sdk";
import { issueDeviceToken } from "@/auth/deviceToken";
import { getParamValue } from "@/utils/expressHelpers";
import { hasScope, requireScope } from "@/middleware/authenticate";
import { ITessellateApiRouter } from "@/utils/registry/api/apiRegistry";
import { FixedWindowLimiter, rateLimit } from "@/utils/rateLimiter";
import { deviceTypeEnum } from "@/services/db/schema";
import { getActiveProvider } from "@/services/providers";
import { checkAdminPin, isValidAdminPin } from "@/services/adminPin";

const DEVICE_TYPES = deviceTypeEnum.enumValues;
/** Types a hardware pairing may set. A LOCAL till has no hardware to pair. */
const PAIRABLE_TYPES = DEVICE_TYPES.filter((type) => type !== "LOCAL");

const configDeviceRouter: Router = express.Router();

const logger = new Logger();

/** Length of every pairing rate-limit window. */
export const PAIRING_WINDOW_MS = 15 * 60 * 1000;
/** Pairing codes a client IP may request (GET /pair-device/) per window. */
export const PAIR_REQUEST_MAX = 20;
/** Code refreshes a client IP may make (GET /pair-device/:code) per window. */
export const PAIR_REFRESH_MAX = 20;
/** Approvals a client IP may make (PUT /pair-device/:code) per window. */
export const PAIR_APPROVE_MAX = 30;

/**
 * The pairing limits count per client IP, so an e2e suite that pairs dozens of
 * tills from one address would trip them. PAIRING_RATE_LIMIT=off (read on every
 * request) turns them off; only test stacks set it.
 * @param limiter the limiter to count against
 * @returns a middleware that applies the limiter unless it is switched off
 */
function pairingRateLimit(limiter: FixedWindowLimiter): RequestHandler {
    const limited = rateLimit(limiter);
    return (req, res, next) =>
        process.env.PAIRING_RATE_LIMIT === "off" &&
        process.env.NODE_ENV !== "production"
            ? next()
            : limited(req, res, next);
}

// Limits are per process (see FixedWindowLimiter) and keyed by req.ip.
const requestLimiter = new FixedWindowLimiter(
    PAIR_REQUEST_MAX,
    PAIRING_WINDOW_MS,
);
const refreshLimiter = new FixedWindowLimiter(
    PAIR_REFRESH_MAX,
    PAIRING_WINDOW_MS,
);
const approveLimiter = new FixedWindowLimiter(
    PAIR_APPROVE_MAX,
    PAIRING_WINDOW_MS,
);
/** Wrong settings PINs a device may submit per window (keyed by device id). */
export const PIN_FAILURE_MAX = 5;
const pinLimiter = new FixedWindowLimiter(PIN_FAILURE_MAX, PAIRING_WINDOW_MS);

/** Clears the pairing rate limits (tests). */
export function resetPairingLimits(): void {
    requestLimiter.reset();
    refreshLimiter.reset();
    approveLimiter.reset();
    pinLimiter.reset();
}

// Pairing policy
//  - Requesting a code (GET /pair-device/) is public, because a device has no
//    credentials yet, and is rate limited per IP. So is refreshing a code
//    (GET /pair-device/:code), which also needs the current code.
//  - Completing a pairing (PUT /pair-device/:code) needs no login: the live
//    pairing code is the proof, a one-time secret that pairing clears. It is
//    rate limited per client IP too. Deleting a pairing and every other
//    device mutation need devices:admin.
//  - The token exchange (POST /auth/device-token) needs the device's live
//    pairing code or devices:admin, and failed attempts are rate limited.
// The pairing code is a one-time secret: it is never written to a log line.
export const configDevicev1Endpoint: ITessellateApiRouter = {
    route_path: "/config/devices",
    version: "v1",
    router: configDeviceRouter,
};

/** Whether a database error is a unique-index violation (drizzle wraps pg's). */
function isUniqueViolation(error: unknown): boolean {
    const code = (e: unknown) => (e as { code?: string } | null)?.code;
    return (
        code(error) === "23505" ||
        code((error as { cause?: unknown } | null)?.cause) === "23505"
    );
}

configDeviceRouter.get("/", requireScope("devices:read"), async (req, res) => {
    logger.info("Received GET request for all device configurations");
    const configSystems = await getAllConfigDevices();
    res.json(configSystems.map(withoutTokenHash));
});

configDeviceRouter.get(
    "/pair-device/",
    pairingRateLimit(requestLimiter),
    async (req: Request, res: Response) => {
        logger.info(`Received GET request for a new pairing device`);
        const config = await createConfigDevice();
        res.json(config);
    },
);

configDeviceRouter.get(
    "/pair-device/:pairingCode",
    pairingRateLimit(refreshLimiter),
    async (req: Request, res: Response) => {
        const pairingCode = getParamValue(req.params.pairingCode);

        if (!pairingCode || pairingCode === "undefined") {
            res.status(400).json({
                message: "Invalid pairing code format",
            });
            return;
        }

        const config = await getConfigDeviceByPairingCode(pairingCode);

        if (config) {
            logger.info(`Refreshing the pairing code of device ${config.id}`);
            const newConfig = {
                id: config.id,
                createdAt: config.createdAt,
                pairingCode: generatePairingCode(),
                codeCreatedAt: new Date(),
                pairedAt: null,
                squareLocation: config.squareLocation,
                customerFacing: config.customerFacing,
                deviceHardwareId: config.deviceHardwareId,
                deviceType: config.deviceType,
            };
            await updateConfigDevice(config.id, newConfig);
            res.json(newConfig);
        } else {
            res.status(404).json({ message: "Pairing code not found" });
            return;
        }
    },
);

configDeviceRouter.delete(
    "/pair-device/:deviceId",
    requireScope("devices:admin"),
    async (req: Request, res: Response) => {
        const deviceId = getParamValue(req.params.deviceId);

        if (!deviceId || deviceId === "undefined") {
            res.status(400).json({
                message: "Invalid deviceID",
            });
            return;
        }

        logger.info(
            `Received DELETE request for the pairing of device ${deviceId}`,
        );
        await deleteConfigDevice(deviceId);
        const checkDeleteDevice = await getConfigDeviceByID(deviceId);

        if (!checkDeleteDevice) {
            res.status(200).json({
                message: "Pairing code deleted successfully",
            });
        } else {
            res.status(400).json({
                message: "Failed to delete pairing code",
            });
        }
    },
);

configDeviceRouter.put(
    "/pair-device/:pairingCode",
    pairingRateLimit(approveLimiter),
    async (req: Request, res: Response) => {
        const pairingCode = getParamValue(req.params.pairingCode);

        if (!pairingCode || pairingCode === "undefined") {
            res.status(400).json({
                message: "Invalid pairing code format",
            });
            return;
        }

        const updatedConfig = (
            req.body && typeof req.body === "object" ? req.body : {}
        ) as Partial<IConfigDevice>;

        if (
            typeof updatedConfig.deviceHardwareId !== "string" ||
            !updatedConfig.deviceHardwareId.trim()
        ) {
            res.status(400).json({
                message: "deviceHardwareId must be a non-empty string",
            });
            return;
        }
        if (
            updatedConfig.deviceType !== undefined &&
            updatedConfig.deviceType !== null &&
            !(PAIRABLE_TYPES as readonly unknown[]).includes(
                updatedConfig.deviceType,
            )
        ) {
            res.status(400).json({
                message: `deviceType must be one of ${PAIRABLE_TYPES.join(", ")}`,
            });
            return;
        }

        const dbConfig = await getConfigDeviceByPairingCode(pairingCode);
        if (dbConfig) {
            logger.info(`Received PUT request to pair device ${dbConfig.id}`);
        }

        if (dbConfig != undefined && !dbConfig.pairedAt) {
            const newConfig = {
                id: dbConfig.id,
                createdAt: dbConfig.createdAt,
                pairingCode: null,
                codeCreatedAt: null,
                pairedAt: new Date(),
                squareLocation: dbConfig.squareLocation,
                // Only a signed-in approver decides whether the device faces
                // customers; the device completing its own pairing (no login)
                // must not be able to set it.
                customerFacing:
                    typeof updatedConfig.customerFacing === "boolean" &&
                    req.principal &&
                    hasScope(req.principal, "devices:admin")
                        ? updatedConfig.customerFacing
                        : dbConfig.customerFacing,
                deviceHardwareId: updatedConfig.deviceHardwareId,
                deviceType: updatedConfig.deviceType ?? dbConfig.deviceType,
            };
            await updateConfigDevice(dbConfig.id, newConfig);
            // Keep any token already exchanged via /pair (POST /auth/device-token);
            // otherwise issue one now for the mobile app's direct pairing call.
            const token = dbConfig.deviceTokenHash
                ? undefined
                : await issueDeviceToken(dbConfig.id);
            res.json(token ? { ...newConfig, token } : newConfig);
        } else {
            res.status(400).json({
                message: "Invalid pairing code or device already paired",
            });
        }
    },
);

// Staff running a local till need their till's own record, but not the device
// list (it carries pairing codes), so locations:read alone may read a LOCAL
// device at one of the principal's locations.
configDeviceRouter.get(
    "/:deviceId",
    requireScope("devices:read", "locations:read"),
    async (req: Request, res: Response) => {
        const deviceId = getParamValue(req.params.deviceId);

        if (!deviceId || deviceId === "undefined") {
            res.status(400).json({
                message: "Invalid deviceID",
            });
            return;
        }

        logger.info(`Received GET request for device ID: ${deviceId}`);
        const config = await getConfigDeviceByID(deviceId);

        const principal = req.principal;
        if (principal && !hasScope(principal, "devices:read")) {
            const allowed = principal.location_ids;
            const visible =
                config?.deviceType === "LOCAL" &&
                (allowed === "all" ||
                    allowed.includes(config.squareLocation ?? ""));
            if (!visible) {
                res.status(403).json({ message: "Forbidden" });
                return;
            }
        }

        if (!config) {
            res.status(404).json({
                message: "Device configuration does not exist.",
            });
            return;
        }

        res.json(withoutTokenHash(config));
    },
);

// Creates the cash-only till for a location, or returns the one it already
// has. Any provider's location id works. Declared before "/:deviceId" so the
// word "local" is not taken for a device id.
configDeviceRouter.post(
    "/local",
    requireScope("devices:admin"),
    async (req: Request, res: Response) => {
        const locationId: unknown = req.body?.locationId;
        if (typeof locationId !== "string" || !locationId) {
            res.status(400).json({ message: "locationId is required" });
            return;
        }

        if (!(await getLocationById(locationId))) {
            res.status(404).json({ message: "Location not found" });
            return;
        }

        const existing = await getLocalDeviceForLocation(locationId);
        if (existing) {
            res.status(200).json(withoutTokenHash(existing));
            return;
        }

        const device = await createLocalDevice(locationId);
        logger.info(`Created LOCAL device ${device.id}`);
        res.status(201).json(withoutTokenHash(device));
    },
);

/** Fields an admin may change via POST /config/devices/:deviceId. */
const WRITABLE_DEVICE_FIELDS = ["squareLocation", "customerFacing"] as const;

/** Picks the writable device fields; null if unknown keys, bad types, or empty. */
function parseDeviceUpdate(
    body: unknown,
): { squareLocation?: string | null; customerFacing?: boolean } | null {
    if (!body || typeof body !== "object" || Array.isArray(body)) return null;
    const updates: {
        squareLocation?: string | null;
        customerFacing?: boolean;
    } = {};
    for (const [key, value] of Object.entries(body)) {
        if (key === "squareLocation") {
            if (value !== null && typeof value !== "string") return null;
            updates.squareLocation = value;
        } else if (key === "customerFacing") {
            if (typeof value !== "boolean") return null;
            updates.customerFacing = value;
        } else {
            return null;
        }
    }
    return Object.keys(updates).length > 0 ? updates : null;
}

configDeviceRouter.post(
    "/:deviceId",
    requireScope("devices:admin"),
    async (req: Request, res: Response) => {
        const deviceId = getParamValue(req.params.deviceId);

        if (!deviceId || deviceId === "undefined") {
            res.status(400).json({
                message: "Invalid deviceID",
            });
            return;
        }

        const updates = parseDeviceUpdate(req.body);
        if (!updates) {
            res.status(400).json({
                message: `Send one or more of: ${WRITABLE_DEVICE_FIELDS.join(", ")}`,
            });
            return;
        }

        logger.info(`Received POST request for device ID: ${deviceId}`);
        const existing = await getConfigDeviceByID(deviceId);
        if (!existing) {
            res.status(404).json({
                message: "Device configuration does not exist.",
            });
            return;
        }
        try {
            await updateConfigDevice(deviceId, updates);
        } catch (error) {
            // The unique index allows one LOCAL till per location.
            if (isUniqueViolation(error)) {
                res.status(409).json({
                    message:
                        "That location already has a local till; remove it first",
                });
                return;
            }
            throw error;
        }
        res.json(updates);
    },
);

configDeviceRouter.delete(
    "/:deviceId",
    requireScope("devices:admin"),
    async (req: Request, res: Response) => {
        const deviceId = getParamValue(req.params.deviceId);

        if (!deviceId || deviceId === "undefined") {
            res.status(400).json({
                message: "Invalid deviceID",
            });
            return;
        }

        logger.info(`Received DELETE request for device ID: ${deviceId}`);
        const config = await getConfigDeviceByID(deviceId);
        if (!config) {
            res.status(404).json({
                message: "Device configuration does not exist.",
            });
            return;
        } else {
            await deleteConfigDevice(deviceId);
            res.status(200).json({
                message: "Device configuration deleted successfully",
            });
        }
    },
);

// Pairs a physical Square Terminal to this merchant account via Square's own
// Device Code flow — separate from the OTP flow above, which pairs our own
// app onto a phone. The returned code is entered on the terminal's screen.
configDeviceRouter.post(
    "/:deviceId/square-pairing",
    requireScope("devices:admin"),
    async (req: Request, res: Response) => {
        const provider = getActiveProvider();
        const deviceId = getParamValue(req.params.deviceId);
        if (!deviceId || deviceId === "undefined") {
            res.status(400).json({ message: "Invalid deviceID" });
            return;
        }

        if (!provider.createDeviceCode) {
            res.status(400).json({
                message: "Device pairing is not supported by this provider",
            });
            return;
        }

        const config = await getConfigDeviceByID(deviceId);
        if (!config) {
            res.status(404).json({
                message: "Device configuration does not exist.",
            });
            return;
        }

        // A LOCAL till has no card hardware; pairing would turn it into one.
        if (config.deviceType === "LOCAL") {
            res.status(400).json({
                message: "Local tills have no terminal to pair",
            });
            return;
        }

        const locationId = req.body?.locationId || config.squareLocation;
        if (!locationId) {
            res.status(400).json({
                message: "A Square location is required to pair a terminal",
            });
            return;
        }

        const name = req.body?.name || `Terminal ${deviceId}`;

        logger.info(`Requesting Square device code for device ID: ${deviceId}`);
        const deviceCode = await provider.createDeviceCode(locationId, name);

        if (!deviceCode) {
            res.status(500).json({
                message: "Failed to create Square device code",
            });
            return;
        }

        await updateConfigDevice(deviceId, {
            deviceType: "TERMINAL",
            squareLocation: locationId,
            squareDeviceCodeId: deviceCode.id,
            squarePairBy: deviceCode.pairBy
                ? new Date(deviceCode.pairBy)
                : null,
        });

        res.status(200).json({
            code: deviceCode.code,
            pairBy: deviceCode.pairBy,
        });
    },
);

// Polls the status of a pending Square Terminal pairing. Once Square reports
// the code as PAIRED, the terminal's real Square device_id is saved so
// order checkouts can be created against it.
configDeviceRouter.get(
    "/:deviceId/square-pairing",
    requireScope("devices:admin"),
    async (req: Request, res: Response) => {
        const provider = getActiveProvider();
        const deviceId = getParamValue(req.params.deviceId);
        if (!deviceId || deviceId === "undefined") {
            res.status(400).json({ message: "Invalid deviceID" });
            return;
        }

        if (!provider.getDeviceCode) {
            res.status(400).json({
                message: "Device pairing is not supported by this provider",
            });
            return;
        }

        const config = await getConfigDeviceByID(deviceId);
        if (!config?.squareDeviceCodeId) {
            res.status(404).json({
                message: "No pending Square pairing for this device",
            });
            return;
        }

        const deviceCode = await provider.getDeviceCode(
            config.squareDeviceCodeId,
        );
        if (!deviceCode) {
            res.status(404).json({ message: "Square pairing not found" });
            return;
        }

        if (deviceCode.status === "PAIRED" && deviceCode.deviceId) {
            await updateConfigDevice(deviceId, {
                squareDeviceId: deviceCode.deviceId,
                squareDeviceCodeId: null,
                squarePairBy: null,
                pairedAt: new Date(),
            });
        }

        res.status(200).json({ status: deviceCode.status });
    },
);

// A paired device checks the settings PIN an admin set in the admin panel.
// Only the device itself may ask, and only wrong guesses count against it:
// after PIN_FAILURE_MAX of them it gets 429 until the window passes.
configDeviceRouter.post(
    "/:deviceId/verify-pin",
    requireScope("devices:read"),
    async (req: Request, res: Response) => {
        const deviceId = getParamValue(req.params.deviceId);
        const principal = req.principal;
        if (principal?.kind !== "device" || principal.id !== deviceId) {
            res.status(403).json({ message: "Forbidden" });
            return;
        }
        if (pinLimiter.isLimited(principal.id)) {
            res.setHeader(
                "Retry-After",
                pinLimiter.retryAfterSeconds(principal.id),
            );
            res.status(429).json({ message: "Too many attempts" });
            return;
        }
        const pin: unknown = req.body?.pin;
        if (!isValidAdminPin(pin)) {
            res.status(400).json({ message: "Invalid PIN format" });
            return;
        }
        const result = await checkAdminPin(pin);
        if (result === "unset") {
            res.json({ valid: false, configured: false });
            return;
        }
        if (result === "mismatch") pinLimiter.record(principal.id);
        res.json({ valid: result === "match", configured: true });
    },
);
