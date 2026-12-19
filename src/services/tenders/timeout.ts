const DEFAULT_TENDER_TIMEOUT_MS = 10_000;

/**
 * How long the host waits for a plugin tender's `authorize` or `reverse`.
 * 10 seconds unless TENDER_TIMEOUT_MS (milliseconds) says otherwise.
 */
export const TENDER_TIMEOUT_MS =
    Number(process.env.TENDER_TIMEOUT_MS) > 0
        ? Number(process.env.TENDER_TIMEOUT_MS)
        : DEFAULT_TENDER_TIMEOUT_MS;

export type TimedCall<T> =
    | { status: "ok"; value: T }
    | { status: "error"; error: unknown }
    /** `late` settles when the call eventually does; it never rejects. */
    | { status: "timeout"; late: Promise<{ value: T } | { error: unknown }> };

/**
 * Calls plugin code (sync or async) and gives up after `ms`. Plugin code is
 * untrusted: a throw and a timeout are returned, never thrown.
 * @param fn the plugin call
 * @param ms the longest to wait
 * @returns how the call ended
 */
export async function callWithTimeout<T>(
    fn: () => T | Promise<T>,
    ms: number,
): Promise<TimedCall<T>> {
    const call = Promise.resolve()
        .then(fn)
        .then(
            (value) => ({ value }),
            (error: unknown) => ({ error }),
        );
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<"timeout">((resolve) => {
        timer = setTimeout(() => resolve("timeout"), ms);
    });
    const first = await Promise.race([call, timeout]);
    clearTimeout(timer);
    if (first === "timeout") return { status: "timeout", late: call };
    return "error" in first
        ? { status: "error", error: first.error }
        : { status: "ok", value: first.value };
}
