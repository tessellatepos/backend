/**
 * Thrown for an install the host refuses. The message is safe to show to the
 * owner; `code` is a stable value the UI can branch on.
 */
export class InstallError extends Error {
    readonly status: number;
    readonly code?: string;
    readonly details?: Record<string, unknown>;

    constructor(
        status: number,
        message: string,
        code?: string,
        details?: Record<string, unknown>,
    ) {
        super(message);
        this.name = "InstallError";
        this.status = status;
        this.code = code;
        this.details = details;
    }
}
