import type { NextFunction, Request, Response } from "express";
import { Logger } from "tslog";
import {
    claimIdempotencyKey,
    hashBody,
    isValidIdempotencyKey,
} from "@/gateway/idempotency";

const logger = new Logger();

/**
 * Idempotency-Key support for staff and till requests, so a retried checkout
 * returns the first order instead of making a second. Same rules as the
 * gateway (24 hours, same body replays, a different body is refused), keyed
 * per signed-in principal. Requests without the header, and gateway requests
 * (which have their own guard), pass straight through.
 * @param req the request
 * @param res the response
 * @param next continues the chain
 */
export async function staffIdempotency(
    req: Request,
    res: Response,
    next: NextFunction,
): Promise<void> {
    const key = req.get("idempotency-key");
    const principal = req.principal;
    if (key === undefined || !principal || req.gatewayCredential) {
        next();
        return;
    }
    if (!isValidIdempotencyKey(key)) {
        res.status(400).json({
            message: "Idempotency-Key must be 1 to 255 printable characters",
            code: "invalid_idempotency_key",
        });
        return;
    }

    let claim;
    try {
        claim = await claimIdempotencyKey(
            `${principal.kind}:${principal.id}`,
            key,
            hashBody(req.body),
        );
    } catch (err) {
        // Without Redis the retry protection is gone, but the till still works.
        logger.error("Idempotency check unavailable", err);
        next();
        return;
    }

    if (claim.kind === "mismatch") {
        res.status(422).json({
            message: "This Idempotency-Key was used with a different request",
            code: "idempotency_key_reused",
        });
        return;
    }
    if (claim.kind === "in_progress") {
        res.status(409).json({
            message: "A request with this Idempotency-Key is still in progress",
            code: "idempotency_in_progress",
        });
        return;
    }
    if (claim.kind === "replay") {
        res.set("Idempotent-Replayed", "true");
        res.status(claim.response.status).json(claim.response.body);
        return;
    }

    // Remember the answer if it is a success; forget the key otherwise so the
    // retry may run again.
    let sent: unknown;
    const send = res.send.bind(res);
    res.send = (body?: unknown) => {
        sent = body;
        return send(body);
    };
    res.on("finish", () => {
        const parsed = (() => {
            try {
                return typeof sent === "string" ? JSON.parse(sent) : sent;
            } catch {
                return undefined;
            }
        })();
        const done =
            res.statusCode < 400 && parsed !== undefined
                ? claim.complete({
                      status: res.statusCode,
                      headers: {},
                      body: parsed,
                  })
                : claim.release();
        done.catch((err: unknown) => {
            logger.error("Could not settle idempotency key", err);
        });
    });
    next();
}
