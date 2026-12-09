import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { InstallError } from "@/plugin/install/errors";
import {
    extractZip,
    safeEntryPath,
    ZIP_LIMITS,
} from "@/plugin/install/zipExtract";
import { buildZip } from "./helpers/zip";

const dirs: string[] = [];
async function dest() {
    const dir = await mkdtemp(path.join(tmpdir(), "zip-test-"));
    dirs.push(dir);
    return dir;
}
after(() =>
    Promise.all(dirs.map((d) => rm(d, { recursive: true, force: true }))),
);

async function refused(zip: Buffer, pattern: RegExp) {
    await assert.rejects(extractZip(zip, await dest()), (err: unknown) => {
        assert.ok(err instanceof InstallError, String(err));
        assert.equal(err.status, 400);
        assert.match(err.message, pattern);
        return true;
    });
}

describe("plugin zip extraction", () => {
    it("unpacks files into the directory", async () => {
        const dir = await dest();
        const written = await extractZip(
            buildZip([
                { name: "package.json", data: "{}" },
                { name: "dist/", mode: 0o040755 },
                { name: "dist/index.js", data: "export default 1" },
            ]),
            dir,
        );
        assert.deepEqual(written.sort(), ["dist/index.js", "package.json"]);
        assert.equal(
            await readFile(path.join(dir, "dist/index.js"), "utf-8"),
            "export default 1",
        );
    });

    it("strips one wrapping folder when the manifest isn't at the top", async () => {
        const dir = await dest();
        await extractZip(
            buildZip([
                { name: "loyalty-1.0.0/package.json", data: "{}" },
                { name: "loyalty-1.0.0/dist/index.js", data: "x" },
            ]),
            dir,
        );
        assert.deepEqual((await readdir(dir)).sort(), ["dist", "package.json"]);
    });

    it("refuses paths that would escape the directory", async () => {
        for (const name of [
            "../evil.js",
            "dist/../../evil.js",
            "/etc/passwd",
            "C:/evil.js",
            "a\\b.js",
        ]) {
            await refused(buildZip([{ name, data: "x" }]), /./);
        }
        assert.throws(() => safeEntryPath("../x"), InstallError);
        assert.equal(safeEntryPath("dist/"), null);
        assert.equal(safeEntryPath("./dist/a.js"), "dist/a.js");
    });

    it("refuses symlinks", async () => {
        await refused(
            buildZip([{ name: "link", data: "/etc/passwd", mode: 0o120777 }]),
            /symlink/,
        );
    });

    it("refuses a zip with too many files", async () => {
        const many = Array.from(
            { length: ZIP_LIMITS.maxEntries + 1 },
            (_, i) => ({
                name: `f${i}`,
            }),
        );
        await refused(buildZip(many), /too many/);
    });

    it("refuses an entry that declares more than the limit", async () => {
        await refused(
            buildZip([
                {
                    name: "big.bin",
                    data: "x",
                    lieSize: ZIP_LIMITS.maxFileBytes + 1,
                },
            ]),
            /too large|readable zip/,
        );
    });

    it("refuses a compressed entry that inflates past its declared size", async () => {
        await refused(
            buildZip([
                {
                    name: "bomb.bin",
                    data: "0".repeat(100_000),
                    deflate: true,
                    lieSize: 10,
                },
            ]),
            /readable zip/,
        );
    });

    it("refuses something that isn't a zip, and an empty zip", async () => {
        await refused(Buffer.from("not a zip at all"), /readable zip/);
        await refused(buildZip([]), /empty|readable zip/);
    });
});
