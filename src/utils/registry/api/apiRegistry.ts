import { existsSync } from "node:fs";
import { resolvePluginAsset } from "@/utils/pluginAssets";
import path from "node:path";
import type { Express, RequestHandler } from "express";
import { Logger } from "tslog";
import { createMemberRouter } from "@/members/memberRouter";
import { requireAuthenticated } from "@/middleware/authenticate";
import { TessellatePluginApiRegistry } from "@/utils/registry/api/pluginApiRegistry";
import type { CoreGatewayOperation } from "@/gateway/registry";

const logger = new Logger();

export interface ITessellateApiRouter<R = RequestHandler> {
    route_path: string;
    override_default?: boolean;
    version: string;
    router: R;
    /**
     * Operations the API gateway may expose. Omit it and the router is
     * internal only (deny by default).
     */
    gateway?: CoreGatewayOperation[];
}

export class TessellateApiRegistry {
    protected routers: ITessellateApiRouter[];
    protected pluginApiRegistry: TessellatePluginApiRegistry;
    protected app: Express;

    constructor(app: Express, pluginApiRegistry: TessellatePluginApiRegistry) {
        this.app = app;
        this.routers = [];
        this.pluginApiRegistry = pluginApiRegistry;
    }

    public loadRoutes() {
        logger.debug("Loading Tessellate API Routes");
        this.mountAll();

        // Serve plugin client bundles as static assets.
        // /plugins/:pluginName/assets/:filename → plugins/:pluginName/dist/:filename
        // Mounted before the API dispatcher so asset requests are served
        // directly without hitting the route matcher.
        const PLUGIN_DIR = path.join(process.cwd(), "plugins");
        this.app.get(
            "/plugins/:pluginName/assets/:filename",
            (req, res, next) => {
                const { pluginName, filename } = req.params;
                const filePath = resolvePluginAsset(
                    PLUGIN_DIR,
                    pluginName,
                    filename,
                );
                if (!filePath) {
                    res.status(404).end();
                    return;
                }
                if (!existsSync(filePath)) {
                    next();
                    return;
                }
                // With `root`, the dotfile check sees only the file name, so a
                // plugins folder under a hidden directory (~/.local/...) still works.
                res.sendFile(
                    path.basename(filePath),
                    { root: path.dirname(filePath) },
                    (err) => {
                        if (err) next();
                    },
                );
            },
        );

        logger.debug("Loading Plugin API dispatcher");
        // Scoped by pluginName so a plugin can only hit its own API mounts.
        // The client bundles above stay public; API calls need a principal
        // (the plugin handler receives it as ctx.principal).
        this.app.use(
            "/plugins/:pluginName",
            requireAuthenticated,
            this.pluginApiRegistry.dispatch,
        );

        // Member surface: sign-in for a plugin's own members, then the
        // plugin's routes declared with access: "member".
        this.app.use(
            "/member/:pluginName",
            createMemberRouter({ pluginApi: this.pluginApiRegistry }),
        );
    }

    private mountAll() {
        this.routers.forEach((r) => {
            if (r.override_default) {
                logger.debug(
                    `Loading API Router(overriden path): ${r.route_path}@${r.version}`,
                );
                this.app.use(`${r.route_path}`, r.router);
            } else {
                logger.debug(
                    `Loading API Router: ${r.route_path}@${r.version}`,
                );
                this.app.use(`/api/${r.version}${r.route_path}`, r.router);
            }
        });
    }

    public registerRouter(router: ITessellateApiRouter) {
        this.routers.push(router);
    }
}
