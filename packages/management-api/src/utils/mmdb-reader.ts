import { statSync, readFileSync } from "node:fs";
import { isIP } from "node:net";

const METADATA_MARKER = Buffer.from("\xab\xcd\xefMaxMind.com", "latin1");
const DATA_SEPARATOR_BYTES = 16;

export interface MmdbMetadata {
  node_count: number;
  record_size: number;
  ip_version: number;
  database_type: string;
}

export interface MmdbLookupRecord {
  country_code: string | null;
  region: string | null;
  city: string | null;
  asn: string | null;
  raw: Record<string, unknown>;
}

function ipToBits(ip: string): number[] | null {
  const clean = ip.trim().toLowerCase();
  const family = isIP(clean);
  if (family === 4) {
    const parts = clean.split(".").map((p) => Number(p));
    if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
    const bits: number[] = [];
    for (const byte of parts) {
      for (let b = 7; b >= 0; b -= 1) bits.push((byte >> b) & 1);
    }
    return bits;
  }
  if (family === 6) {
    // Handle IPv4-mapped ::ffff:a.b.c.d
    let normalized = clean;
    const lastColon = normalized.lastIndexOf(":");
    if (lastColon !== -1 && normalized.slice(lastColon + 1).includes(".")) {
      const v4 = normalized.slice(lastColon + 1).split(".").map((n) => Number(n));
      if (v4.length === 4 && v4.every((n) => Number.isInteger(n) && n >= 0 && n <= 255)) {
        const hi = ((v4[0]! << 8) | v4[1]!).toString(16);
        const lo = ((v4[2]! << 8) | v4[3]!).toString(16);
        normalized = `${normalized.slice(0, lastColon)}:${hi}:${lo}`;
      }
    }
    const halves = normalized.split("::");
    if (halves.length > 2) return null;
    const left = halves[0] ? halves[0].split(":").filter(Boolean) : [];
    const right = halves.length === 2 && halves[1] ? halves[1].split(":").filter(Boolean) : [];
    const missing = halves.length === 2 ? 8 - (left.length + right.length) : 0;
    if (missing < 0 || (halves.length === 1 && left.length !== 8)) return null;
    const groups = [
      ...left,
      ...new Array<string>(missing).fill("0"),
      ...right,
    ];
    if (groups.length !== 8) return null;
    const bits: number[] = [];
    for (const g of groups) {
      const val = Number.parseInt(g, 16);
      if (!Number.isFinite(val) || val < 0 || val > 0xffff) return null;
      for (let b = 15; b >= 0; b -= 1) bits.push((val >> b) & 1);
    }
    return bits;
  }
  return null;
}

function readUint(buf: Uint8Array, offset: number, length: number): number {
  let acc = 0;
  for (let i = 0; i < length; i += 1) {
    if (offset + i >= buf.length) throw new RangeError("MMDB uint read out of bounds");
    acc = acc * 256 + buf[offset + i]!;
  }
  return acc;
}

export class MmdbReader {
  private readonly dataSectionStart: number;
  readonly metadata: MmdbMetadata;

  constructor(private readonly buffer: Buffer) {
    const markerIndex = buffer.lastIndexOf(METADATA_MARKER);
    if (markerIndex < 0) {
      throw new Error("Invalid MMDB buffer: metadata marker not found");
    }
    const metaStart = markerIndex + METADATA_MARKER.length;
    const { value: metaRaw } = this.decodeValue(metaStart, metaStart, 0);
    if (!metaRaw || typeof metaRaw !== "object" || Array.isArray(metaRaw)) {
      throw new Error("Invalid MMDB metadata object");
    }
    const meta = metaRaw as Record<string, unknown>;
    const nodeCount = Number(meta["node_count"] ?? 0);
    const recordSize = Number(meta["record_size"] ?? 24);
    const ipVersion = Number(meta["ip_version"] ?? 4);
    if (!Number.isInteger(nodeCount) || nodeCount <= 0 || ![24, 28, 32].includes(recordSize)) {
      throw new Error("Unsupported MMDB node_count or record_size");
    }

    const treeSize = (nodeCount * recordSize) / 4;
    if (treeSize + DATA_SEPARATOR_BYTES > buffer.length) {
      throw new Error("Truncated MMDB search tree");
    }

    this.metadata = {
      node_count: nodeCount,
      record_size: recordSize,
      ip_version: ipVersion,
      database_type: typeof meta["database_type"] === "string" ? meta["database_type"] : "SupaCloud-MMDB",
    };
    this.dataSectionStart = treeSize + DATA_SEPARATOR_BYTES;
  }

  private readNodeRecord(nodeIndex: number, side: 0 | 1): number {
    const { record_size: recordSize, node_count: nodeCount } = this.metadata;
    const nodeOffset = (nodeIndex * recordSize) / 4;
    if (recordSize === 24) {
      const off = nodeOffset + (side === 0 ? 0 : 3);
      return (this.buffer[off]! << 16) | (this.buffer[off + 1]! << 8) | this.buffer[off + 2]!;
    }
    if (recordSize === 28) {
      const mid = this.buffer[nodeOffset + 3]!;
      if (side === 0) {
        const hi = (mid >> 4) & 0x0f;
        return (hi << 24) | (this.buffer[nodeOffset]! << 16) | (this.buffer[nodeOffset + 1]! << 8) | this.buffer[nodeOffset + 2]!;
      }
      const hi = mid & 0x0f;
      return (hi << 24) | (this.buffer[nodeOffset + 4]! << 16) | (this.buffer[nodeOffset + 5]! << 8) | this.buffer[nodeOffset + 6]!;
    }
    // 32-bit records
    const off = nodeOffset + (side === 0 ? 0 : 4);
    const val = this.buffer.readUInt32BE(off);
    return val >= nodeCount ? val : val;
  }

  private decodeValue(
    offset: number,
    sectionBase: number,
    depth: number,
  ): { value: unknown; nextOffset: number } {
    if (depth > 16) throw new Error("MMDB max decode recursion depth exceeded");
    if (offset < 0 || offset >= this.buffer.length) throw new RangeError("MMDB decode offset out of bounds");

    const ctrl = this.buffer[offset]!;
    let cursor = offset + 1;
    let type = (ctrl >> 5) & 0x07;

    if (type === 1) {
      // Pointer
      const ptrSize = (ctrl >> 3) & 0x03;
      const valBits = ctrl & 0x07;
      let ptrOffset = 0;
      if (ptrSize === 0) {
        ptrOffset = ((valBits << 8) | this.buffer[cursor]!) + 0;
        cursor += 1;
      } else if (ptrSize === 1) {
        ptrOffset = ((valBits << 16) | readUint(this.buffer, cursor, 2)) + 2048;
        cursor += 2;
      } else if (ptrSize === 2) {
        ptrOffset = ((valBits << 24) | readUint(this.buffer, cursor, 3)) + 526336;
        cursor += 3;
      } else {
        ptrOffset = readUint(this.buffer, cursor, 4);
        cursor += 4;
      }
      const resolved = this.decodeValue(sectionBase + ptrOffset, sectionBase, depth + 1);
      return { value: resolved.value, nextOffset: cursor };
    }

    if (type === 0) {
      type = this.buffer[cursor]! + 7;
      cursor += 1;
    }

    let size = ctrl & 0x1f;
    if (size === 29) {
      size = 29 + this.buffer[cursor]!;
      cursor += 1;
    } else if (size === 30) {
      size = 285 + readUint(this.buffer, cursor, 2);
      cursor += 2;
    } else if (size === 31) {
      size = 65821 + readUint(this.buffer, cursor, 3);
      cursor += 3;
    }

    switch (type) {
      case 2: {
        // UTF-8 string
        if (cursor + size > this.buffer.length) throw new RangeError("MMDB string truncated");
        return {
          value: this.buffer.subarray(cursor, cursor + size).toString("utf8"),
          nextOffset: cursor + size,
        };
      }
      case 3: // IEEE-754 double
        return { value: this.buffer.readDoubleBE(cursor), nextOffset: cursor + 8 };
      case 4: // Bytes
        return { value: Buffer.from(this.buffer.subarray(cursor, cursor + size)), nextOffset: cursor + size };
      case 5: // uint16
      case 6: // uint32
      case 9: // uint64
        return { value: readUint(this.buffer, cursor, size), nextOffset: cursor + size };
      case 8: { // int32
        let v = 0;
        for (let i = 0; i < size; i += 1) v = (v << 8) | this.buffer[cursor + i]!;
        return { value: v | 0, nextOffset: cursor + size };
      }
      case 7: {
        // Map
        const out: Record<string, unknown> = {};
        let pos = cursor;
        for (let i = 0; i < size; i += 1) {
          const k = this.decodeValue(pos, sectionBase, depth + 1);
          const v = this.decodeValue(k.nextOffset, sectionBase, depth + 1);
          out[String(k.value)] = v.value;
          pos = v.nextOffset;
        }
        return { value: out, nextOffset: pos };
      }
      case 11: {
        // Array
        const arr: unknown[] = [];
        let pos = cursor;
        for (let i = 0; i < size; i += 1) {
          const item = this.decodeValue(pos, sectionBase, depth + 1);
          arr.push(item.value);
          pos = item.nextOffset;
        }
        return { value: arr, nextOffset: pos };
      }
      case 14: // Boolean
        return { value: size !== 0, nextOffset: cursor };
      case 15: // Float
        return { value: this.buffer.readFloatBE(cursor), nextOffset: cursor + 4 };
      default:
        return { value: null, nextOffset: cursor + size };
    }
  }

  lookup(ip: string): MmdbLookupRecord | null {
    const bits = ipToBits(ip);
    if (!bits) return null;

    const searchBits = this.metadata.ip_version === 6 && bits.length === 32
      ? [...new Array<number>(96).fill(0), ...bits]
      : bits;

    if (this.metadata.ip_version === 4 && searchBits.length !== 32) {
      return null;
    }

    let node = 0;
    const nodeCount = this.metadata.node_count;
    for (const bit of searchBits) {
      if (node >= nodeCount) break;
      node = this.readNodeRecord(node, bit === 0 ? 0 : 1);
    }

    if (node <= nodeCount) return null;
    const dataOffset = node - nodeCount - DATA_SEPARATOR_BYTES + this.dataSectionStart;
    if (dataOffset < this.dataSectionStart || dataOffset >= this.buffer.length) {
      return null;
    }

    const decoded = this.decodeValue(dataOffset, this.dataSectionStart, 0).value;
    if (!decoded || typeof decoded !== "object" || Array.isArray(decoded)) {
      return null;
    }
    const raw = decoded as Record<string, unknown>;
    return extractGeoFromMmdbRecord(raw);
  }
}

export function extractGeoFromMmdbRecord(raw: Record<string, unknown>): MmdbLookupRecord {
  const country = raw["country"] && typeof raw["country"] === "object" ? (raw["country"] as Record<string, unknown>) : undefined;
  const regCountry = raw["registered_country"] && typeof raw["registered_country"] === "object"
    ? (raw["registered_country"] as Record<string, unknown>)
    : undefined;
  const cityObj = raw["city"] && typeof raw["city"] === "object" ? (raw["city"] as Record<string, unknown>) : undefined;
  const subArr = Array.isArray(raw["subdivisions"]) ? (raw["subdivisions"] as Array<Record<string, unknown>>) : undefined;
  const subFirst = subArr?.[0];

  const pickName = (obj: Record<string, unknown> | undefined): string | null => {
    if (!obj) return null;
    const names = obj["names"];
    if (names && typeof names === "object") {
      const n = names as Record<string, unknown>;
      if (typeof n["en"] === "string") return n["en"];
      const first = Object.values(n).find((v) => typeof v === "string");
      if (typeof first === "string") return first;
    }
    return null;
  };

  const countryCode = (typeof country?.["iso_code"] === "string" ? country["iso_code"] : null)
    ?? (typeof regCountry?.["iso_code"] === "string" ? regCountry["iso_code"] : null)
    ?? (typeof raw["country_code"] === "string" ? raw["country_code"] : null);

  const region = (typeof subFirst?.["iso_code"] === "string" ? subFirst["iso_code"] : null)
    ?? pickName(subFirst)
    ?? (typeof raw["region"] === "string" ? raw["region"] : null);

  const city = pickName(cityObj) ?? (typeof raw["city"] === "string" ? raw["city"] : null);

  const asnNum = raw["autonomous_system_number"];
  const asnOrg = raw["autonomous_system_organization"];
  const asn = typeof asnNum === "number" || typeof asnNum === "string"
    ? `AS${String(asnNum)}${typeof asnOrg === "string" && asnOrg ? ` ${asnOrg}` : ""}`
    : typeof raw["asn"] === "string"
      ? raw["asn"]
      : null;

  return {
    country_code: countryCode,
    region,
    city,
    asn,
    raw,
  };
}

let cachedReader: { path: string; mtimeMs: number; reader: MmdbReader } | null = null;

export function getConfiguredMmdbReader(
  explicitPath = process.env.SUPACLOUD_GEOIP_MMDB_PATH?.trim(),
): MmdbReader | null {
  if (!explicitPath || explicitPath === "off") return null;
  try {
    const st = statSync(explicitPath);
    if (cachedReader && cachedReader.path === explicitPath && cachedReader.mtimeMs === st.mtimeMs) {
      return cachedReader.reader;
    }
    const reader = new MmdbReader(readFileSync(explicitPath));
    cachedReader = { path: explicitPath, mtimeMs: st.mtimeMs, reader };
    return reader;
  } catch {
    return null;
  }
}

export function clearCachedMmdbReaderForTest(): void {
  cachedReader = null;
}

// --- Encoder helpers for deterministic unit tests (spec-compliant 24-bit MMDB) ---
function encodeMmdbLengthAndCtrl(type: number, size: number): Buffer {
  const chunks: number[] = [];
  if (type <= 7) {
    if (size < 29) {
      chunks.push((type << 5) | size);
    } else {
      chunks.push((type << 5) | 29, size - 29);
    }
  } else {
    const ext = type - 7;
    if (size < 29) {
      chunks.push(size, ext);
    } else {
      chunks.push(29, ext, size - 29);
    }
  }
  return Buffer.from(chunks);
}

function encodeMmdbValue(val: unknown): Buffer {
  if (typeof val === "string") {
    const utf = Buffer.from(val, "utf8");
    return Buffer.concat([encodeMmdbLengthAndCtrl(2, utf.length), utf]);
  }
  if (typeof val === "number" && Number.isInteger(val) && val >= 0) {
    const bytes: number[] = [];
    let tmp = val;
    while (tmp > 0) {
      bytes.unshift(tmp & 0xff);
      tmp = Math.floor(tmp / 256);
    }
    return Buffer.concat([encodeMmdbLengthAndCtrl(6, bytes.length), Buffer.from(bytes)]);
  }
  if (typeof val === "boolean") {
    return encodeMmdbLengthAndCtrl(14, val ? 1 : 0);
  }
  if (Array.isArray(val)) {
    const parts = val.map((item) => encodeMmdbValue(item));
    return Buffer.concat([encodeMmdbLengthAndCtrl(11, val.length), ...parts]);
  }
  if (val && typeof val === "object") {
    const entries = Object.entries(val as Record<string, unknown>);
    const parts: Buffer[] = [];
    for (const [k, v] of entries) {
      parts.push(encodeMmdbValue(k), encodeMmdbValue(v));
    }
    return Buffer.concat([encodeMmdbLengthAndCtrl(7, entries.length), ...parts]);
  }
  return Buffer.alloc(0);
}

export function buildSyntheticMmdbForTest(
  records: ReadonlyArray<{ cidr: string; data: Record<string, unknown> }>,
): Buffer {
  interface TrieNode {
    left: TrieNode | number | null;
    right: TrieNode | number | null;
    dataIndex: number | null;
    nodeIndex: number;
  }

  const root: TrieNode = { left: null, right: null, dataIndex: null, nodeIndex: 0 };
  const dataChunks: Buffer[] = [];
  const dataOffsets: number[] = [];
  let cursor = 0;

  for (const rec of records) {
    const [ipStr, prefixRaw] = rec.cidr.split("/");
    const bits = ipStr ? ipToBits(ipStr) : null;
    const prefix = Number(prefixRaw);
    if (!bits || !Number.isInteger(prefix)) {
      throw new Error(`Invalid CIDR for synthetic MMDB: ${rec.cidr}`);
    }
    const encoded = encodeMmdbValue(rec.data);
    dataOffsets.push(cursor);
    dataChunks.push(encoded);
    cursor += encoded.length;
    const dataIdx = dataOffsets.length - 1;

    let cur = root;
    for (let i = 0; i < prefix; i += 1) {
      const bit = bits[i]!;
      const branch = bit === 0 ? "left" : "right";
      if (i === prefix - 1) {
        cur[branch] = dataIdx;
      } else {
        const next = cur[branch];
        if (!next || typeof next === "number") {
          const created: TrieNode = { left: null, right: null, dataIndex: null, nodeIndex: 0 };
          cur[branch] = created;
          cur = created;
        } else {
          cur = next;
        }
      }
    }
  }

  const nodes: TrieNode[] = [];
  const assignIdx = (n: TrieNode) => {
    n.nodeIndex = nodes.length;
    nodes.push(n);
    if (n.left && typeof n.left === "object") assignIdx(n.left);
    if (n.right && typeof n.right === "object") assignIdx(n.right);
  };
  assignIdx(root);

  const nodeCount = nodes.length;
  const treeBuf = Buffer.alloc(nodeCount * 6);
  const encodeRef = (ref: TrieNode | number | null): number => {
    if (ref === null) return nodeCount;
    if (typeof ref === "number") return nodeCount + DATA_SEPARATOR_BYTES + dataOffsets[ref]!;
    return ref.nodeIndex;
  };

  for (const n of nodes) {
    const off = n.nodeIndex * 6;
    const leftVal = encodeRef(n.left);
    const rightVal = encodeRef(n.right);
    treeBuf[off] = (leftVal >> 16) & 0xff;
    treeBuf[off + 1] = (leftVal >> 8) & 0xff;
    treeBuf[off + 2] = leftVal & 0xff;
    treeBuf[off + 3] = (rightVal >> 16) & 0xff;
    treeBuf[off + 4] = (rightVal >> 8) & 0xff;
    treeBuf[off + 5] = rightVal & 0xff;
  }

  const metadataBuf = encodeMmdbValue({
    node_count: nodeCount,
    record_size: 24,
    ip_version: 4,
    database_type: "SupaCloud-Test-MMDB",
  });

  return Buffer.concat([
    treeBuf,
    Buffer.alloc(DATA_SEPARATOR_BYTES),
    ...dataChunks,
    METADATA_MARKER,
    metadataBuf,
  ]);
}
