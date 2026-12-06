// Signing in on a TV with a phone, through the device-link Edge Function.
//
// The TV asks for a short code, shows it with a QR code for LINK_PAGE and asks
// every few seconds whether a phone approved it. A signed-in phone opens that
// page, checks the code and approves it; the TV then receives a one-time
// sign-in token and gets its own session for the same account.
//
// The QR code also carries a public key the TV made for this code (in the
// address fragment, which browsers never send to a server). When the phone has
// the account's sync key, it encrypts the key to that public key, so the TV can
// read older encrypted connections too. The server only passes the sealed key on.
import type { BrowserCloud } from "./cloud";
import { base64, fromBase64, utf8, unutf8 } from "./vault";

export const LINK_PAGE = "https://www.oxapay.cc/web/link";
// What the TV shows for typing the address by hand (redirects to LINK_PAGE).
export const LINK_SHORT = "oxapay.cc/link";

const ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
// "abcd efgh" or "ABCD-EFGH" → "ABCD-EFGH"; "" when it cannot be a code.
export function normalizeCode(value: unknown) {
  const raw = String(value ?? "")
    .toUpperCase()
    .replace(/[\s-]/g, "");
  return raw.length === 8 && [...raw].every((c) => ALPHABET.includes(c))
    ? raw.slice(0, 4) + "-" + raw.slice(4)
    : "";
}

const b64url = (bytes: Uint8Array) =>
  base64(bytes).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const fromB64url = (value: string) => {
  if (!/^[A-Za-z0-9_-]*$/.test(value)) throw Error("Invalid key data.");
  return fromBase64(
    value.replace(/-/g, "+").replace(/_/g, "/") +
      "===".slice((value.length + 3) % 4),
  );
};
const P256 = { name: "ECDH", namedCurve: "P-256" } as const;
const context = (owner: string, code: string) =>
  utf8(`OxaLibrary:v1:${owner.toLowerCase()}:device-link:${code}`);
async function aesFor(
  secret: ArrayBuffer,
  sender: Uint8Array,
  receiver: Uint8Array,
  info: Uint8Array,
  usage: KeyUsage,
) {
  const salt = new Uint8Array(sender.length + receiver.length);
  salt.set(sender);
  salt.set(receiver, sender.length);
  const material = await crypto.subtle.importKey("raw", secret, "HKDF", false, [
    "deriveKey",
  ]);
  return crypto.subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt, info: info as BufferSource },
    material,
    { name: "AES-GCM", length: 256 },
    false,
    [usage],
  );
}
// Phone: encrypts the sync key to the TV's public key from the QR code.
export async function sealForTV(
  tvKey: string,
  code: string,
  owner: string,
  vault: { key: Uint8Array; generation: string },
) {
  const receiver = fromB64url(tvKey);
  if (receiver.length !== 65 || receiver[0] !== 4) throw Error("Invalid TV key.");
  const tv = await crypto.subtle.importKey("raw", receiver as BufferSource, P256, false, []);
  const own = await crypto.subtle.generateKey(P256, true, ["deriveBits"]);
  const sender = new Uint8Array(await crypto.subtle.exportKey("raw", own.publicKey));
  const info = context(owner, code);
  const aes = await aesFor(
    await crypto.subtle.deriveBits({ name: "ECDH", public: tv }, own.privateKey, 256),
    sender,
    receiver,
    info,
    "encrypt",
  );
  const nonce = crypto.getRandomValues(new Uint8Array(12));
  const box = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: "AES-GCM", iv: nonce, additionalData: info as BufferSource },
      aes,
      utf8(JSON.stringify({ key: base64(vault.key), generation: vault.generation.toUpperCase() })) as BufferSource,
    ),
  );
  const sealed = new Uint8Array(nonce.length + box.length);
  sealed.set(nonce);
  sealed.set(box, nonce.length);
  return b64url(sender) + "." + b64url(sealed);
}
// TV: opens what the phone sealed with its private key.
async function openOnTV(
  sealed: string,
  pair: CryptoKeyPair,
  receiver: Uint8Array,
  code: string,
  owner: string,
) {
  const [senderText, boxText] = sealed.split(".");
  const sender = fromB64url(senderText || ""),
    box = fromB64url(boxText || "");
  if (sender.length !== 65 || box.length < 12 + 16 + 2) throw Error("Invalid sealed key.");
  const phone = await crypto.subtle.importKey("raw", sender as BufferSource, P256, false, []);
  const info = context(owner, code);
  const aes = await aesFor(
    await crypto.subtle.deriveBits({ name: "ECDH", public: phone }, pair.privateKey, 256),
    sender,
    receiver,
    info,
    "decrypt",
  );
  const value = JSON.parse(
    unutf8(
      new Uint8Array(
        await crypto.subtle.decrypt(
          { name: "AES-GCM", iv: box.subarray(0, 12) as BufferSource, additionalData: info as BufferSource },
          aes,
          box.subarray(12) as BufferSource,
        ),
      ),
    ),
  );
  const key = fromBase64(value.key);
  if (key.length !== 32 || typeof value.generation !== "string") throw Error("Invalid sealed key.");
  return { key, generation: value.generation };
}

const offline =
  "Could not reach your Oxa account. Check the internet connection and try again.";
export class DeviceLink {
  // The TV's current code: its secret and key pair never leave this object.
  private pending?: {
    code: string;
    secret: string;
    pair?: CryptoKeyPair;
    publicKey?: Uint8Array;
  };
  constructor(private cloud: BrowserCloud) {}

  private async call(body: Record<string, unknown>) {
    const { data, error } = await (
      await this.cloud.api()
    ).functions.invoke("device-link", { body });
    if (!error) return data;
    let detail: any;
    try {
      detail = await error.context?.json();
    } catch {
      /* No JSON body: a network or server failure. */
    }
    const failure: any = Error(
      typeof detail?.error === "string" ? detail.error : offline,
    );
    failure.status = error.context?.status;
    failure.detail = detail;
    throw failure;
  }
  private configured() {
    if (!this.cloud.configured)
      throw Error("Account services are not configured in this build.");
  }

  // TV: a new code, its QR address and how long it lasts. Replaces any earlier code.
  async start(device: string) {
    this.configured();
    await this.cancel();
    let pair: CryptoKeyPair | undefined, publicKey: Uint8Array | undefined;
    try {
      pair = await crypto.subtle.generateKey(P256, false, ["deriveBits"]);
      publicKey = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));
    } catch {
      /* Without Web Crypto the TV still signs in; only older encrypted connections need the key. */
      pair = publicKey = undefined;
    }
    const result = await this.call({ action: "start", device: String(device || "TV").slice(0, 60) });
    const code = normalizeCode(result?.code);
    if (!code || typeof result.secret !== "string") throw Error(offline);
    this.pending = { code, secret: result.secret, pair, publicKey };
    return {
      code,
      url: `${LINK_PAGE}?code=${code}${publicKey ? "#k=" + b64url(publicKey) : ""}`,
      short: LINK_SHORT,
      expiresIn: Number(result.expires_in) || 600,
      interval: Math.max(3, Number(result.interval) || 5),
    };
  }
  // TV: asks once whether the phone approved; signs in when it has.
  async poll(includeGuest: boolean) {
    const pending = this.pending;
    if (!pending) return { status: "expired" };
    let result: any;
    try {
      result = await this.call({ action: "poll", secret: pending.secret });
    } catch (error: any) {
      if (error.status === 429) return { status: "pending" };
      throw error;
    }
    if (this.pending !== pending) return { status: "expired" };
    if (result?.status !== "approved") {
      if (result?.status !== "pending") this.pending = undefined;
      return { status: String(result?.status || "expired"), expiresIn: result?.expires_in };
    }
    this.pending = undefined;
    if (typeof result.token_hash !== "string") throw Error(offline);
    const unseal =
      typeof result.sealed === "string" && pending.pair && pending.publicKey
        ? (owner: string) =>
            openOnTV(result.sealed, pending.pair!, pending.publicKey!, pending.code, owner)
        : undefined;
    try {
      const signedIn = await this.cloud.linkSignIn(result.token_hash, includeGuest, unseal);
      return { status: "signedIn", message: signedIn?.message };
    } catch (error: any) {
      // The approval is used up either way; the TV needs a new code.
      return { status: "failed", message: error?.message || offline };
    }
  }
  // TV: ends the current code, for example when the sign-in screen closes.
  async cancel() {
    const pending = this.pending;
    this.pending = undefined;
    if (!pending) return;
    try {
      await this.call({ action: "cancel", secret: pending.secret });
    } catch {
      /* The code expires on its own. */
    }
  }

  // Phone: the TV waiting for this code.
  async lookup(rawCode: unknown) {
    this.configured();
    const code = normalizeCode(rawCode);
    if (!code) throw Error("Enter the 8-character code shown on your TV.");
    if (!this.cloud.identity) throw Error("Sign in on this device first.");
    const result = await this.call({ action: "lookup", code });
    return {
      code,
      device: String(result?.device || "TV"),
      email: this.cloud.identity?.email,
      expiresIn: Number(result?.expires_in) || 0,
    };
  }
  // Phone: signs the TV in to this account.
  async approve(rawCode: unknown, tvKey?: unknown) {
    this.configured();
    const code = normalizeCode(rawCode);
    if (!code) throw Error("Enter the 8-character code shown on your TV.");
    const owner = this.cloud.identity?.id;
    if (!owner) throw Error("Sign in on this device first.");
    let sealed: string | undefined;
    if (typeof tvKey === "string" && tvKey && this.cloud.key && this.cloud.settings?.generation) {
      try {
        sealed = await sealForTV(tvKey, code, owner, {
          key: this.cloud.key,
          generation: this.cloud.settings.generation,
        });
      } catch {
        /* The TV still signs in; it just cannot read older encrypted connections. */
      }
    }
    await this.call({ action: "approve", code, ...(sealed ? { sealed } : {}) });
    return { ok: true };
  }
  async decline(rawCode: unknown) {
    const code = normalizeCode(rawCode);
    if (!code) return { ok: true };
    await this.call({ action: "decline", code });
    return { ok: true };
  }
}
