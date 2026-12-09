import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { decrypt, encrypt } from "./crypto";

describe("token encryption key (SYS-10)", () => {
    const original = process.env.TOKEN_ENCRYPTION_KEY;

    beforeEach(() => {
        process.env.TOKEN_ENCRYPTION_KEY = randomBytes(32).toString("base64");
    });

    afterEach(() => {
        if (original === undefined) delete process.env.TOKEN_ENCRYPTION_KEY;
        else process.env.TOKEN_ENCRYPTION_KEY = original;
    });

    it("accepts a 32-byte key as base64 and as hex", () => {
        const key = randomBytes(32);
        for (const form of [key.toString("base64"), key.toString("hex")]) {
            process.env.TOKEN_ENCRYPTION_KEY = form;
            assert.equal(decrypt(encrypt("sq0atp-secret")), "sq0atp-secret");
        }
    });

    it("refuses a 31-byte and a 33-byte key and says how long it was", () => {
        for (const bytes of [31, 33]) {
            process.env.TOKEN_ENCRYPTION_KEY =
                randomBytes(bytes).toString("base64");
            assert.throws(
                () => encrypt("x"),
                new RegExp(`must decode to 32 bytes, got ${bytes}`),
            );
        }
    });

    it("refuses to run without a key", () => {
        delete process.env.TOKEN_ENCRYPTION_KEY;
        assert.throws(() => encrypt("x"), /TOKEN_ENCRYPTION_KEY is not set/);
    });

    it("does not decrypt with another key or a tampered value", () => {
        const sealed = encrypt("secret");
        process.env.TOKEN_ENCRYPTION_KEY = randomBytes(32).toString("base64");
        assert.throws(() => decrypt(sealed));
        assert.throws(() => decrypt("not.a-valid-value"), /Malformed/);
    });
});
