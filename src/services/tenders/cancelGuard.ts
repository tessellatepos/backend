import { withRedisLock } from "@/gateway/createGuard";
import { findUnresolved } from "./settlement";

/** What {@link cancelUnlessUnsettled} did. */
export type GuardedCancel<T> =
    | { status: "done"; value: T }
    /** A payment on the order is not settled; nothing was canceled. */
    | { status: "unresolved" }
    /** A payment holds the order's tender lock; nothing was canceled. */
    | { status: "busy" };

/**
 * Runs `cancel` (the provider's cancel) only when no payment on the order is
 * unsettled, with the order's tender lock held for the whole call so a pay
 * cannot start in between. Take it inside `gw:checkout-lock`: pay and reverse
 * take only the tender lock, so the two cannot wait on each other.
 * @param referenceId the order's reference id (not the provider's id): it
 *   keys both the lock and the settlement rows
 * @param cancel cancels the order at the provider
 */
export async function cancelUnlessUnsettled<T>(
    referenceId: string,
    cancel: () => Promise<T>,
): Promise<GuardedCancel<T>> {
    const locked = await withRedisLock(
        `tender-lock:${referenceId}`,
        async (): Promise<GuardedCancel<T>> => {
            if ((await findUnresolved(referenceId)).length > 0) {
                return { status: "unresolved" };
            }
            return { status: "done", value: await cancel() };
        },
    );
    return locked?.value ?? { status: "busy" };
}
