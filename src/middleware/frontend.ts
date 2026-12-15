/**
 * Serves the built frontend (a static single-page app) from the backend, so
 * one process answers for the API, the WebSocket and the pages. It takes over
 * what the frontend's nginx config did: static files with long caching for
 * hashed assets, a fallback to the app's entry page, and plugin page
 * navigations that reach the app instead of the plugin dispatcher.
 *
 * Off unless FRONTEND_DIR names a directory containing an index.html file.
 */
import { realpathSync, statSync } from "node:fs";
import path from "node:path";
import { Logger } from "tslog";
import express, {
    type NextFunction,
    type Request,
    type RequestHandler,
    type Response,
} from "express";

const logger = new Logger();

/** Path prefixes owned by the backend. An unknown path under one is a 404, never the app. */
const BACKEND_PREFIXES = [
    "/api",
    "/auth",
    "/gateway",
    "/webhooks",
    "/ws",
    "/member",
    "/health",
];

/** A missing file with one of these extensions is a 404, not the app. */
const ASSET_EXTENSION =
    /\.(js|css|map|png|jpe?g|gif|ico|svg|webp|woff2?|json|txt)$/i;

/** Hashed build output lives here and never changes under the same name. */
const IMMUTABLE_PREFIX = "/assets/";

/** `/plugins/<name>` and its sub-paths, except `<name>/api` and `<name>/assets`. */
const PLUGIN_PAGE = /^\/plugins\/[^/]+(?:\/(?!(?:api|assets)(?:\/|$))|\/?$)/i;

/**
 * Reads FRONTEND_DIR.
 * @param env the environment to read
 * @returns the directory's real path when it holds an index.html file,
 * otherwise null
 */
export function resolveFrontendDir(
    env: NodeJS.ProcessEnv = process.env,
): string | null {
    const dir = env.FRONTEND_DIR?.trim();
    if (!dir) {
        logger.debug("FRONTEND_DIR unset: not serving the frontend");
        return null;
    }
    let root: string;
    try {
        root = realpathSync(path.resolve(dir));
        // index.html must be a file inside the directory, not a symlink out.
        const index = realpathSync(path.join(root, "index.html"));
        if (!index.startsWith(root + path.sep) || !statSync(index).isFile())
            throw new Error();
    } catch {
        logger.warn(
            `FRONTEND_DIR=${dir} has no index.html file: not serving the frontend`,
        );
        return null;
    }
    logger.info(`Serving the frontend from ${root}`);
    return root;
}

/** Collapses repeated leading slashes, which Express leaves in req.path. */
function normalise(requestPath: string): string {
    return requestPath.replace(/^\/+/, "/");
}

function isReadMethod(req: Request): boolean {
    return req.method === "GET" || req.method === "HEAD";
}

function wantsHtml(req: Request): boolean {
    return /text\/html/i.test(req.headers.accept ?? "");
}

/** True unless the client names only non-HTML types, like application/json. */
function acceptsHtml(req: Request): boolean {
    const accept = req.headers.accept;
    return !accept || /text\/html|\*\/\*/i.test(accept);
}

function underBackendPrefix(requestPath: string): boolean {
    const p = normalise(requestPath).toLowerCase();
    return BACKEND_PREFIXES.some(
        (prefix) => p === prefix || p.startsWith(`${prefix}/`),
    );
}

function sendIndex(dir: string, res: Response, next: NextFunction) {
    res.setHeader("Cache-Control", "no-cache");
    res.sendFile("index.html", { root: dir }, (err) => {
        if (err) next(err);
    });
}

/**
 * HTML navigations to the root and to a plugin's page paths go to the app.
 * Mount before the routes: the base route answers `/` with JSON, and the
 * plugin dispatcher answers a signed-out page navigation with 401. Requests
 * that do not ask for HTML (API clients) still reach the backend.
 * @param dir the frontend directory
 * @returns an Express middleware
 */
export function frontendPages(dir: string): RequestHandler {
    return (req, res, next) => {
        if (
            isReadMethod(req) &&
            wantsHtml(req) &&
            (normalise(req.path) === "/" ||
                PLUGIN_PAGE.test(normalise(req.path)))
        ) {
            sendIndex(dir, res, next);
            return;
        }
        next();
    };
}

// The mounted directory is the containment boundary. Cache headers are
// relative to the whole build, even when Express strips the /assets prefix.
function staticFiles(dir: string, root: string): RequestHandler[] {
    // express.static refuses `..` but follows symlinks. Refuse any file whose
    // real path is outside the frontend directory.
    const contained: RequestHandler = (req, res, next) => {
        if (!isReadMethod(req)) return next();
        let decoded: string;
        try {
            decoded = decodeURIComponent(req.path);
        } catch {
            res.sendStatus(400);
            return;
        }
        let real: string;
        try {
            real = realpathSync(path.join(root, decoded));
        } catch {
            // Not on disk: static serving finds nothing and the entry page
            // or a 404 answers.
            return next();
        }
        if (real !== root && !real.startsWith(root + path.sep)) {
            res.sendStatus(404);
            return;
        }
        next();
    };
    const files = express.static(root, {
        index: false,
        redirect: false,
        setHeaders(res, filePath) {
            const relative = `/${path
                .relative(dir, filePath)
                .split(path.sep)
                .join("/")}`;
            res.setHeader(
                "Cache-Control",
                relative.startsWith(IMMUTABLE_PREFIX)
                    ? "public, max-age=31536000, immutable"
                    : "no-cache",
            );
        },
    });
    return [contained, files];
}

/**
 * Mount at /assets before authentication. Missing bundles and directory
 * requests end here so they cannot reach the API or the app entry page.
 * @param dir the canonical frontend directory from resolveFrontendDir
 * @returns the static handlers followed by a terminal 404
 */
export function frontendAssets(dir: string): RequestHandler[] {
    return [
        ...staticFiles(dir, path.join(dir, "assets")),
        (_req, res) => {
            res.sendStatus(404);
        },
    ];
}

/**
 * Static files, then the app's entry page for any other page path. Mount after
 * every API route so those win.
 * @param dir the frontend directory, as resolveFrontendDir returns it
 * @returns middleware to mount in order
 */
export function frontendFallback(dir: string): RequestHandler[] {
    const root = realpathSync(dir);
    const entry: RequestHandler = (req, res, next) => {
        if (
            !isReadMethod(req) ||
            !acceptsHtml(req) ||
            underBackendPrefix(req.path) ||
            normalise(req.path).toLowerCase().startsWith("/plugins/") ||
            ASSET_EXTENSION.test(req.path)
        ) {
            next();
            return;
        }
        sendIndex(root, res, next);
    };
    return [...staticFiles(root, root), entry];
}
