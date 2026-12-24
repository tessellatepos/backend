import express, { Request, Response, Router } from "express";
import { Logger } from "tslog";
import { requireScope } from "@/middleware/authenticate";
import { ITessellateApiRouter } from "@/utils/registry/api/apiRegistry";
import {
    listStaleSettlements,
    type SettlementState,
} from "@/services/tenders/settlement";

const settlementsRouter: Router = express.Router();

const logger = new Logger();

export const tenderSettlementsv1Endpoint: ITessellateApiRouter = {
    route_path: "/tender-settlements",
    version: "v1",
    router: settlementsRouter,
};

// Settlement rows name orders and plugin ledger references, and resolving
// one means reaching into a plugin's ledger: owner only (plugins:admin).
settlementsRouter.use(requireScope("plugins:admin"));

const STATES: SettlementState[] = [
    "authorized",
    "paying",
    "completed",
    "compensating",
    "reversed",
    "ambiguous",
];
const DEFAULT_OLDER_THAN_MINUTES = 15;
const MAX_LIMIT = 500;

function integer(value: unknown, fallback: number, max: number): number | null {
    if (value === undefined || value === "") return fallback;
    if (typeof value !== "string" || !/^\d+$/.test(value)) return null;
    const n = Number(value);
    return n <= max ? n : null;
}

/**
 * GET /api/v1/tender-settlements/stale
 *
 * Read-only. Lists plugin tender settlements someone may have to act on
 * (`paying`, `compensating`, `ambiguous`, `authorized` with a provider, and
 * `reversed` whose provider refund is not complete; or the `states` asked
 * for) for at least `olderThanMinutes`
 * (default 15), oldest first, at most `limit` (default 100, up to 500). A
 * stale row means a reverse that never finished or whose outcome is unknown:
 * check the plugin's ledger and resolve it by hand. Nothing is cleared here.
 */
settlementsRouter.get("/stale", async (req: Request, res: Response) => {
    const minutes = integer(
        req.query.olderThanMinutes,
        DEFAULT_OLDER_THAN_MINUTES,
        60 * 24 * 365,
    );
    const limit = integer(req.query.limit, 100, MAX_LIMIT);
    if (minutes === null || limit === null || limit === 0) {
        res.status(400).json({ message: "Invalid olderThanMinutes or limit" });
        return;
    }
    let states: SettlementState[] | undefined;
    if (req.query.states !== undefined) {
        const asked =
            typeof req.query.states === "string"
                ? req.query.states.split(",")
                : [];
        if (
            asked.length === 0 ||
            !asked.every((s): s is SettlementState =>
                (STATES as string[]).includes(s),
            )
        ) {
            res.status(400).json({
                message: `states must be a comma-separated list of: ${STATES.join(", ")}`,
            });
            return;
        }
        states = asked;
    }
    try {
        const rows = await listStaleSettlements({
            olderThanMs: minutes * 60_000,
            states,
            limit,
        });
        res.json({
            olderThanMinutes: minutes,
            settlements: rows.map((r) => ({
                ...r,
                createdAt: r.createdAt.toISOString(),
                updatedAt: r.updatedAt.toISOString(),
            })),
        });
    } catch (err) {
        logger.error("Failed to list stale tender settlements:", err);
        res.status(500).json({ message: "Failed to list settlements" });
    }
});
