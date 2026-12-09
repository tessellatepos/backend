import { crc32, deflateRawSync } from "node:zlib";

export interface ZipFileSpec {
    name: string;
    data?: string | Buffer;
    /** Unix mode in the entry's attributes, e.g. 0o120777 for a symlink. */
    mode?: number;
    /** Declares this size in the headers instead of the real one. */
    lieSize?: number;
    /** Compress the data, so a lying size is a decompression bomb. */
    deflate?: boolean;
}

/** Builds a stored (uncompressed) zip, which is all the tests need. */
export function buildZip(files: ZipFileSpec[]): Buffer {
    const locals: Buffer[] = [];
    const centrals: Buffer[] = [];
    let offset = 0;

    for (const file of files) {
        const name = Buffer.from(file.name);
        const raw = Buffer.from(file.data ?? "");
        const crc = crc32(raw);
        const data = file.deflate ? deflateRawSync(raw) : raw;
        const method = file.deflate ? 8 : 0;
        const size = file.lieSize ?? raw.length;

        const local = Buffer.alloc(30);
        local.writeUInt32LE(0x04034b50, 0);
        local.writeUInt16LE(20, 4);
        local.writeUInt16LE(method, 8);
        local.writeUInt16LE(0x21, 12); // date: 1980-01-01
        local.writeUInt32LE(crc, 14);
        local.writeUInt32LE(data.length, 18);
        local.writeUInt32LE(size, 22);
        local.writeUInt16LE(name.length, 26);
        locals.push(local, name, data);

        const central = Buffer.alloc(46);
        central.writeUInt32LE(0x02014b50, 0);
        central.writeUInt16LE((3 << 8) | 20, 4); // made by: unix
        central.writeUInt16LE(20, 6);
        central.writeUInt16LE(method, 10);
        central.writeUInt16LE(0x21, 14);
        central.writeUInt32LE(crc, 16);
        central.writeUInt32LE(data.length, 20);
        central.writeUInt32LE(size, 24);
        central.writeUInt16LE(name.length, 28);
        central.writeUInt32LE(((file.mode ?? 0o100644) << 16) >>> 0, 38);
        central.writeUInt32LE(offset, 42);
        centrals.push(central, name);

        offset += local.length + name.length + data.length;
    }

    const cd = Buffer.concat(centrals);
    const end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50, 0);
    end.writeUInt16LE(files.length, 8);
    end.writeUInt16LE(files.length, 10);
    end.writeUInt32LE(cd.length, 12);
    end.writeUInt32LE(offset, 16);
    return Buffer.concat([...locals, cd, end]);
}
