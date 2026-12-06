// The small part of Node's Buffer that the shared provider code uses, for the TV web view.
const encoder = new TextEncoder();
const decoder = new TextDecoder();

function fromBase64(text: string) {
  const binary = atob(text.replace(/-/g, "+").replace(/_/g, "/"));
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}
function toBase64(bytes: Uint8Array) {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000)
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

export class Buffer extends Uint8Array {
  static from(value: any, encoding?: string): Buffer {
    let bytes: Uint8Array;
    if (typeof value === "string") {
      if (encoding === "base64" || encoding === "base64url") bytes = fromBase64(value);
      else if (encoding === "latin1" || encoding === "binary") bytes = Uint8Array.from(value, (c) => c.charCodeAt(0) & 255);
      else if (encoding === "hex") bytes = Uint8Array.from(value.match(/../g) || [], (h) => parseInt(h, 16));
      else bytes = encoder.encode(value);
    } else bytes = value instanceof Uint8Array ? value : new Uint8Array(value);
    const copy = new Buffer(bytes.length);
    copy.set(bytes);
    return copy;
  }
  static byteLength(value: any) {
    return typeof value === "string" ? encoder.encode(value).length : (value.byteLength ?? value.length);
  }
  static concat(list: Uint8Array[]) {
    const out = new Buffer(list.reduce((n, b) => n + b.length, 0));
    let offset = 0;
    for (const part of list) { out.set(part, offset); offset += part.length; }
    return out;
  }
  static isBuffer(value: any) {
    return value instanceof Buffer;
  }
  toString(encoding?: string) {
    if (encoding === "base64") return toBase64(this);
    if (encoding === "base64url") return toBase64(this).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    if (encoding === "latin1" || encoding === "binary") return Array.from(this, (c) => String.fromCharCode(c)).join("");
    if (encoding === "hex") return Array.from(this, (b) => b.toString(16).padStart(2, "0")).join("");
    return decoder.decode(this);
  }
}
