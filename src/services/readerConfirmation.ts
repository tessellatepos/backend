import { eq } from "drizzle-orm";
import type { Order } from "@tessellatepos/sdk";
import { drizzleDB } from "@/services/db/postgres";
import { ordersTable } from "@/services/db/schema";
import {
    getOrderById,
    rowToOrder,
    syncOrderFromSquare,
    updateOrder,
} from "@/services/db/orders";
import {
    localProvider,
    warnIfOnlineCheckoutLive,
} from "@/services/providers/local";
import type { PaymentProvider } from "@/services/providers/types";

type OrderRow = typeof ordersTable.$inferSelect;

type Result =
    | { status: 200; order: Order; replay: boolean }
    | { status: 400 | 404 | 409; message: string };

function paidBy(order: Order, paymentId: string) {
    return order.tenders?.some(
        (t) => t.type === "CARD" && t.paymentId === paymentId,
    );
}

type Confirmation = {
    provider: PaymentProvider;
    existing: Order;
    paymentId: string;
    deviceId: string | null;
    beforePayment: () => Promise<{ ok: boolean; reason?: string }>;
};

// Square may already show the charge before the till's first POST. Only
// the persisted completion says that this backend has accepted it.
//
// The payment hook and the Square lookup run before the order row is locked:
// a hook may write to the order itself, and a slow plugin or Square call must
// not hold a database connection. The row is checked again under the lock, so
// one of two racing confirmations completes the order and the other replays.
export async function confirmReader({
    provider,
    existing,
    paymentId,
    deviceId,
    beforePayment,
}: Confirmation): Promise<Result> {
    const verify = provider.confirmMobileReaderPayment;
    if (!verify)
        return {
            status: 400,
            message: "Mobile reader payment is not supported by this provider",
        };
    const local = provider === localProvider;
    const { referenceId: reference, id } = existing;
    if (!reference) return { status: 400, message: "Order has no reference" };
    const conflict = {
        status: 409,
        message: "Order is already paid with another payment",
    } as const;
    const unverified = {
        status: 400,
        message: "Mobile reader payment could not be verified",
    } as const;

    /** The answer the stored order already gives, or null if it is unpaid. */
    const settled = (row: OrderRow | null | undefined): Result | null => {
        if (!row || row.id !== id)
            return { status: 404, message: "Order not found" };
        const stored = rowToOrder(row);
        if (stored.state === "CANCELED" || existing.state === "CANCELED")
            return { status: 409, message: "Order is canceled" };
        if (stored.state !== "COMPLETED") return null;
        if (!paidBy(stored, paymentId)) return conflict;
        // Keep Square-only fields (such as taxes) on the response.
        const order =
            !local &&
            existing.state === "COMPLETED" &&
            paidBy(existing, paymentId)
                ? { ...existing, deviceId: stored.deviceId }
                : stored;
        return { status: 200, order, replay: true };
    };

    const answered = settled(await getOrderById(reference));
    if (answered) return answered;
    if (!local) {
        if (existing.state !== "COMPLETED")
            return {
                status: 400,
                message: "Square has not completed the order",
            };
        if (!paidBy(existing, paymentId)) return conflict;
    }
    const gate = await beforePayment();
    if (!gate.ok)
        return { status: 400, message: gate.reason ?? "Payment blocked" };
    if (!local && !(await verify(id!, paymentId))) return unverified;

    const result = await drizzleDB.transaction(async (tx): Promise<Result> => {
        const [row] = await tx
            .select()
            .from(ordersTable)
            .where(eq(ordersTable.referenceId, reference))
            .for("update");
        const raced = settled(row);
        if (raced) return raced;
        if (!local) {
            const order = {
                ...existing,
                deviceId: deviceId ?? rowToOrder(row).deviceId,
            };
            await syncOrderFromSquare(order, tx, deviceId);
            return { status: 200, order, replay: false };
        }
        // Local has no payment to look up; this records it on the order.
        if (!(await verify(id!, paymentId, tx))) return unverified;
        if (deviceId) await updateOrder(reference, { deviceId }, tx);
        const paid = await getOrderById(reference, tx);
        return { status: 200, order: rowToOrder(paid!), replay: false };
    });
    if (local && result.status === 200 && !result.replay)
        await warnIfOnlineCheckoutLive(reference);
    return result;
}
