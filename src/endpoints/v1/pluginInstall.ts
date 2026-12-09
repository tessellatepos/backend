import express, { Request, Response, Router } from "express";
import { Logger } from "tslog";
import { requireScope } from "@/middleware/authenticate";
import { ITessellateApiRouter } from "@/utils/registry/api/apiRegistry";
import { InstallError } from "@/plugin/install/errors";
import { FORGE_KINDS, type ForgeKind } from "@/plugin/install/forges";
import {
    cancelInstall,
    confirmInstall,
    defaultPluginDir,
    stageFromUrl,
    stageZip,
    uninstallPlugin,
} from "@/plugin/install/installer";
import { forgetHost, listHosts } from "@/services/pluginHosts";

const installRouter: Router = express.Router();

const logger = new Logger();

export const pluginInstallv1Endpoint: ITessellateApiRouter = {
    route_path: "/plugins-install",
    version: "v1",
    router: installRouter,
};

// Installing code that runs inside the host is owner only (plugins:admin,
// which only the owner's wildcard satisfies).
installRouter.use(requireScope("plugins:admin"));

const deps = () => ({ pluginDir: defaultPluginDir() });
const who = (req: Request) => req.principal?.id ?? "unknown";

function body(req: Request): Record<string, unknown> {
    return req.body &&
        typeof req.body === "object" &&
        !Buffer.isBuffer(req.body)
        ? req.body
        : {};
}

function fail(res: Response, err: unknown, what: string) {
    if (err instanceof InstallError) {
        res.status(err.status).json({
            message: err.message,
            ...(err.code ? { code: err.code } : {}),
            ...(err.details ? { details: err.details } : {}),
        });
        return;
    }
    // Messages can carry URLs or tokens from upstream, so log only the type.
    logger.error(`${what} failed:`, err instanceof Error ? err.name : "error");
    res.status(500).json({ message: `${what} failed` });
}

const str = (value: unknown) => (typeof value === "string" ? value : undefined);

/** Upload a plugin zip as the raw request body. */
installRouter.post(
    "/zip",
    express.raw({ type: "application/zip", limit: "50mb" }),
    async (req: Request, res: Response) => {
        try {
            if (!Buffer.isBuffer(req.body) || req.body.length === 0) {
                throw new InstallError(
                    400,
                    "Send the zip as the request body with Content-Type: application/zip",
                    "bad_request",
                );
            }
            res.json(await stageZip(deps(), req.body, who(req)));
        } catch (err) {
            fail(res, err, "Staging the plugin");
        }
    },
);

/** Install from a git forge release URL. */
installRouter.post("/url", async (req: Request, res: Response) => {
    try {
        const b = body(req);
        const url = str(b.url);
        if (!url) throw new InstallError(400, "url is required", "bad_request");
        const forge = str(b.forge);
        if (forge !== undefined && !FORGE_KINDS.includes(forge as ForgeKind)) {
            throw new InstallError(400, "Unknown forge", "bad_request");
        }
        const acceptRisk = str(b.acceptRisk);
        if (
            acceptRisk !== undefined &&
            acceptRisk !== "once" &&
            acceptRisk !== "trust"
        ) {
            throw new InstallError(
                400,
                "acceptRisk must be once or trust",
                "bad_request",
            );
        }
        res.json(
            await stageFromUrl(
                deps(),
                {
                    url,
                    forge: forge as ForgeKind | undefined,
                    token: str(b.token) || undefined,
                    rememberToken: b.rememberToken === true,
                    acceptRisk,
                    allowMutable: b.allowMutable === true,
                },
                who(req),
            ),
        );
    } catch (err) {
        fail(res, err, "Staging the plugin");
    }
});

/** Apply a staged install, with the permissions the owner approved. */
installRouter.post("/:stageId/confirm", async (req: Request, res: Response) => {
    try {
        const permissions = body(req).permissions;
        if (
            !Array.isArray(permissions) ||
            !permissions.every((p) => typeof p === "string")
        ) {
            throw new InstallError(
                400,
                "permissions must be a list of strings",
                "bad_request",
            );
        }
        res.json(
            await confirmInstall(
                deps(),
                String(req.params.stageId),
                permissions,
                who(req),
            ),
        );
    } catch (err) {
        fail(res, err, "Installing the plugin");
    }
});

/** Cancel a staged install. */
installRouter.delete("/:stageId", async (req: Request, res: Response) => {
    try {
        await cancelInstall(String(req.params.stageId), who(req));
        res.status(204).end();
    } catch (err) {
        fail(res, err, "Cancelling the install");
    }
});

/** Remove an installed plugin; it stops loading on the next start. */
installRouter.delete("/plugins/:name", async (req: Request, res: Response) => {
    try {
        const removed = await uninstallPlugin(deps(), String(req.params.name));
        if (!removed) {
            throw new InstallError(404, "No such plugin", "not_found");
        }
        res.json({ restartRequired: true });
    } catch (err) {
        fail(res, err, "Uninstalling the plugin");
    }
});

/** Hosts installs have been accepted from, and whether a token is saved. */
installRouter.get("/hosts", async (_req: Request, res: Response) => {
    try {
        res.json({ hosts: await listHosts() });
    } catch (err) {
        fail(res, err, "Listing hosts");
    }
});

/** Forget a host: its acceptance and its saved token. */
installRouter.delete("/hosts/:host", async (req: Request, res: Response) => {
    try {
        await forgetHost(String(req.params.host).toLowerCase());
        res.status(204).end();
    } catch (err) {
        fail(res, err, "Forgetting the host");
    }
});
