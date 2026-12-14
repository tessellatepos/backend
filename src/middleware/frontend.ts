/**
 * Serves the built frontend (a static single-page app) from the backend, so
 * one process answers for the API, the WebSocket and the pages. It takes over
 * what the frontend's nginx config did: static files with long caching for
 * hashed assets, a fallback to the app's entry page, and plugin page
 * navigations that reach the app instead of the plugin dispatcher.
 *
 * Off unless FRONTEND_DIR names a directory containing index.html.
 */
import { existsSync } from "node:fs";
import path from "node:path";
import express, {
    type NextFunction,
    type Request,
    type RequestHandler,
    type Response,
} from "express";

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
const PLUGIN_PAGE = /^\/plugins\/[^/]+(?:\/(?!(?:api|assets)(?:\/|$))|\/?$)/;

/**
 * Reads FRONTEND_DIR.
 * @param env the environment to read
 * @returns the absolute directory when it holds an index.html, otherwise null
 */
export function resolveFrontendDir(
    env: NodeJS.ProcessEnv = process.env,
): string | null {
    const dir = env.FRONTEND_DIR?.trim();
    if (!dir) return null;
    const resolved = path.resolve(dir);
    return existsSync(path.join(resolved, "index.html")) ? resolved : null;
}

function isReadMethod(req: Request): boolean {
    return req.method === "GET" || req.method === "HEAD";
}

function wantsHtml(req: Request): boolean {
    return /text\/html/i.test(req.headers.accept ?? "");
}

function underBackendPrefix(requestPath: string): boolean {
    const p = requestPath.toLowerCase();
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
            (req.path === "/" || PLUGIN_PAGE.test(req.path))
        ) {
            sendIndex(dir, res, next);
            return;
        }
        next();
    };
}

/**
 * Static files, then the app's entry page for any other page path. Mount after
 * every API route so those win.
 * @param dir the frontend directory
 * @returns middleware to mount in order
 */
export function frontendFallback(dir: string): RequestHandler[] {
    const files = express.static(dir, {
        index: false,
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
    const entry: RequestHandler = (req, res, next) => {
        if (
            !isReadMethod(req) ||
            underBackendPrefix(req.path) ||
            req.path.toLowerCase().startsWith("/plugins/") ||
            ASSET_EXTENSION.test(req.path)
        ) {
            next();
            return;
        }
        sendIndex(dir, res, next);
    };
    return [files, entry];
}
