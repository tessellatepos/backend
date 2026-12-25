import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { pool } from "@/services/db/postgres";

const sqlOf = (file: string) =>
    readFileSync(path.resolve(process.cwd(), "drizzle", file), "utf8")
        .split("--> statement-breakpoint")
        .map((s) => s.trim())
        .filter(Boolean);

describe("migration 0022_tender_settlement_provider", () => {
    const statements = sqlOf("0022_tender_settlement_provider.sql");

    it("only adds nullable columns, so rows that exist already stay valid", () => {
        assert.equal(statements.length, 7);
        for (const statement of statements) {
            assert.match(
                statement,
                /^ALTER TABLE "tessellate-tender-settlements" ADD COLUMN "\w+" (varchar\(\d+\)|text);?$/,
            );
            assert.doesNotMatch(statement, /NOT NULL|DEFAULT/i);
        }
    });

    it("applies over a table that holds settlements and leaves them intact", async () => {
        const client = await pool.connect();
        try {
            await client.query("CREATE SCHEMA mig0022");
            await client.query("SET search_path TO mig0022");
            for (const s of sqlOf("0021_tender_settlements.sql")) {
                await client.query(s);
            }
            await client.query(
                `INSERT INTO "tessellate-tender-settlements" (order_id, tender_id, reference, reference_hash, state)
                 VALUES ('o1', 't1', 'r1', 'h1', 'completed'), ('o1', 't1', 'r2', 'h2', 'authorized')`,
            );
            for (const s of statements) await client.query(s);
            const { rows } = await client.query(
                `SELECT * FROM "tessellate-tender-settlements" ORDER BY reference`,
            );
            assert.equal(rows.length, 2);
            assert.deepEqual(
                rows.map((r) => r.state),
                ["completed", "authorized"],
            );
            for (const r of rows) {
                for (const column of [
                    "provider",
                    "charge_amount",
                    "charge_currency",
                    "provider_asked_by",
                    "provider_payment_id",
                    "provider_refund_id",
                    "provider_refund_status",
                ]) {
                    assert.equal(r[column], null, column);
                }
            }
        } finally {
            await client.query("SET search_path TO public");
            await client.query("DROP SCHEMA mig0022 CASCADE");
            client.release();
        }
    });
});
