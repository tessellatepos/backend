import { randomBytes, scrypt, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";
import { eq } from "drizzle-orm";
import { adminPinTable } from "@/services/db/schema";
import { drizzleDB } from "@/services/db/postgres";

const scryptAsync = promisify(scrypt) as (
    password: string,
    salt: Buffer,
    keylen: number,
) => Promise<Buffer>;

type TDrizzleDB = typeof drizzleDB;

/** Number of digits in the settings PIN; the mobile app asks for the same. */
export const ADMIN_PIN_LENGTH = 4;

const PIN_PATTERN = new RegExp(`^\\d{${ADMIN_PIN_LENGTH}}$`);
const KEY_LENGTH = 32;

/**
 * Whether a value is an acceptable PIN.
 * @param pin the candidate
 * @returns true for exactly ADMIN_PIN_LENGTH digits
 */
export function isValidAdminPin(pin: unknown): pin is string {
    return typeof pin === "string" && PIN_PATTERN.test(pin);
}

async function hashPin(pin: string): Promise<string> {
    const salt = randomBytes(16);
    const key = await scryptAsync(pin, salt, KEY_LENGTH);
    return `scrypt$${salt.toString("hex")}$${key.toString("hex")}`;
}

async function pinMatches(pin: string, stored: string): Promise<boolean> {
    const [scheme, saltHex, keyHex] = stored.split("$");
    if (scheme !== "scrypt" || !saltHex || !keyHex) return false;
    const expected = Buffer.from(keyHex, "hex");
    const actual = await scryptAsync(
        pin,
        Buffer.from(saltHex, "hex"),
        expected.length,
    );
    return (
        actual.length === expected.length && timingSafeEqual(actual, expected)
    );
}

/**
 * Sets (or replaces) the settings PIN.
 * @param pin ADMIN_PIN_LENGTH digits; the caller validates
 */
export async function setAdminPin(
    pin: string,
    db: TDrizzleDB = drizzleDB,
): Promise<void> {
    const pinHash = await hashPin(pin);
    await db
        .insert(adminPinTable)
        .values({ id: 1, pinHash })
        .onConflictDoUpdate({
            target: adminPinTable.id,
            set: { pinHash, updatedAt: new Date() },
        });
}

/** Removes the PIN; devices can no longer unlock settings until one is set. */
export async function clearAdminPin(db: TDrizzleDB = drizzleDB): Promise<void> {
    await db.delete(adminPinTable).where(eq(adminPinTable.id, 1));
}

export async function isAdminPinConfigured(
    db: TDrizzleDB = drizzleDB,
): Promise<boolean> {
    const rows = await db.select().from(adminPinTable).limit(1);
    return rows.length > 0;
}

/**
 * Checks a PIN against the stored hash.
 * @returns "unset" when no PIN has been configured, otherwise whether it matches
 */
export async function checkAdminPin(
    pin: string,
    db: TDrizzleDB = drizzleDB,
): Promise<"unset" | "match" | "mismatch"> {
    const rows = await db.select().from(adminPinTable).limit(1);
    if (rows.length === 0) return "unset";
    return (await pinMatches(pin, rows[0].pinHash)) ? "match" : "mismatch";
}
