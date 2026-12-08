/**
 * Unpacks a plugin zip into a directory the caller just created. The zip is
 * untrusted, so entries are checked before anything is written: no paths that
 * leave the directory, no symlinks, and caps on entry count and size. The
 * reader verifies each entry's real size against the one it declares, so the
 * caps hold against a zip that lies about its sizes.
 */
import { createWriteStream } from "node:fs";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import yauzl from "yauzl";
import { InstallError } from "@/plugin/install/errors";

export const ZIP_LIMITS = {
    maxEntries: 2_000,
    maxFileBytes: 50 * 1024 * 1024,
    maxTotalBytes: 100 * 1024 * 1024,
} as const;

const bad = (message: string) => new InstallError(400, message, "bad_zip");

/**
 * Turns an entry name into a safe relative path, or null for a directory.
 * @throws InstallError for names that could escape the directory
 */
export function safeEntryPath(name: string): string | null {
    if (name.includes("\0") || name.includes("\\")) {
        throw bad(`The zip contains an unsafe path: ${JSON.stringify(name)}`);
    }
    if (name.startsWith("/") || /^[A-Za-z]:/.test(name)) {
        throw bad(`The zip contains an absolute path: ${name}`);
    }
    const parts = name.split("/").filter((p) => p !== "" && p !== ".");
    if (parts.includes("..")) {
        throw bad(`The zip contains a path that leaves its folder: ${name}`);
    }
    return name.endsWith("/") ? null : parts.join("/");
}

interface Entry {
    entry: yauzl.Entry;
    rel: string;
}

function open(buffer: Buffer): Promise<yauzl.ZipFile> {
    return new Promise((resolve, reject) =>
        yauzl.fromBuffer(
            buffer,
            {
                lazyEntries: true,
                validateEntrySizes: true,
                strictFileNames: true,
            },
            (err, zip) =>
                err || !zip
                    ? reject(
                          bad(
                              `The file is not a readable zip: ${err?.message ?? ""}`,
                          ),
                      )
                    : resolve(zip),
        ),
    );
}

async function listEntries(zip: yauzl.ZipFile): Promise<Entry[]> {
    const entries: Entry[] = [];
    let total = 0;
    return new Promise((resolve, reject) => {
        zip.on("error", reject);
        zip.on("end", () => resolve(entries));
        zip.on("entry", (entry: yauzl.Entry) => {
            try {
                if (entries.length >= ZIP_LIMITS.maxEntries) {
                    throw bad("The zip has too many files");
                }
                const mode = (entry.externalFileAttributes >>> 16) & 0o170000;
                if (mode === 0o120000) {
                    throw bad(`The zip contains a symlink: ${entry.fileName}`);
                }
                const rel = safeEntryPath(entry.fileName);
                if (rel !== null) {
                    if (entry.uncompressedSize > ZIP_LIMITS.maxFileBytes) {
                        throw bad(`${entry.fileName} is too large`);
                    }
                    total += entry.uncompressedSize;
                    if (total > ZIP_LIMITS.maxTotalBytes) {
                        throw bad(
                            "The zip unpacks to more than the size limit",
                        );
                    }
                    entries.push({ entry, rel });
                }
                zip.readEntry();
            } catch (err) {
                reject(err);
            }
        });
        zip.readEntry();
    });
}

/** The folder every file sits in, when the zip wraps everything in one. */
function wrapper(entries: Entry[]): string | null {
    if (entries.some((e) => e.rel === "package.json")) return null;
    const tops = new Set(entries.map((e) => e.rel.split("/")[0]));
    return tops.size === 1 && entries.every((e) => e.rel.includes("/"))
        ? [...tops][0]
        : null;
}

/** Reader failures (bad sizes, bad names) are the zip's fault, not ours. */
function unreadable(err: unknown): never {
    throw err instanceof InstallError
        ? err
        : bad(
              `The file is not a readable zip: ${err instanceof Error ? err.message : ""}`,
          );
}

function openStream(zip: yauzl.ZipFile, entry: yauzl.Entry) {
    return new Promise<NodeJS.ReadableStream>((resolve, reject) =>
        zip.openReadStream(entry, (err, stream) =>
            err || !stream
                ? reject(err ?? bad("Could not read the zip"))
                : resolve(stream),
        ),
    );
}

/**
 * Extracts a zip into `dest`. A single wrapping folder is stripped when the
 * manifest isn't at the top.
 * @param buffer the zip file
 * @param dest an existing, empty directory
 * @returns the relative paths written
 */
export async function extractZip(
    buffer: Buffer,
    dest: string,
): Promise<string[]> {
    const zip = await open(buffer);
    try {
        const entries = await listEntries(zip).catch(unreadable);
        if (entries.length === 0) throw bad("The zip is empty");
        const strip = wrapper(entries);
        const root = path.resolve(dest);
        const written: string[] = [];
        let total = 0;

        for (const { entry, rel } of entries) {
            const relative = strip ? rel.slice(strip.length + 1) : rel;
            const target = path.resolve(root, relative);
            if (!target.startsWith(root + path.sep)) {
                throw bad(
                    `The zip contains a path that leaves its folder: ${rel}`,
                );
            }
            await mkdir(path.dirname(target), { recursive: true });
            const counter = new Transform({
                transform(chunk: Buffer, _enc, done) {
                    total += chunk.length;
                    done(
                        total > ZIP_LIMITS.maxTotalBytes
                            ? bad("The zip unpacks to more than the size limit")
                            : null,
                        chunk,
                    );
                },
            });
            await pipeline(
                await openStream(zip, entry),
                counter,
                createWriteStream(target, { flags: "wx", mode: 0o644 }),
            ).catch(unreadable);
            written.push(relative);
        }
        return written;
    } finally {
        zip.close();
    }
}
