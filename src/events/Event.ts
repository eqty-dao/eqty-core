import Binary from "../Binary";
import {
  IEventJSON,
  IEventData,
  IEventAttachment,
  IBinary,
  ISignData,
  ISigner,
  VerifyFn,
} from "../types";
import EventChain from "./EventChain";
import { isBinary } from "../utils/bytes";
import { EVENT_CHAIN_V3, EVENT_V4, EventJSONValue, IEventSignOptions, ITypedEventJSON, SignedEventPayload } from "../types/events";
import { deriveTypedEventData, parseTypedJSON, UnsupportedTypedData } from "./typedEventData";

// A valid legacy encoding has ASCII '0' at byte 32 (the start of the signer address).
const V4_BINARY_PREFIX = new Binary("EQTY Event V4".padEnd(32, " ") + "\n");
const hasOwn = (value: object, key: string) => Object.prototype.hasOwnProperty.call(value, key);
const isHash = (value: unknown): value is string => typeof value === "string" && /^0x[0-9a-f]{64}$/i.test(value);

export default class Event {
  private version: number = EVENT_CHAIN_V3;
  private signedDataHash?: string;

  /** EVM chain id */
  networkId = 0;

  /** Meta type of the data */
  mediaType!: string;

  /** Data of the event */
  data!: IBinary;

  /** Time when the event was signed */
  timestamp?: number;

  /** Hash to the previous event */
  previous?: IBinary;

  /** Ethereum address of the signer */
  signerAddress?: string;

  /** Signature of the event */
  signature?: IBinary;

  /** Hash (see dynamic property) */
  private _hash?: IBinary;

  /** Hash of attachments related to the event */
  readonly attachments: IEventAttachment[] = [];

  constructor(
    data: IEventData | EventJSONValue | Uint8Array,
    mediaType?: string,
    previous?: string | Uint8Array
  ) {
    this._setData(data, mediaType);
    if (previous) this.previous = typeof previous == "string" ? Binary.fromHex(previous) : new Binary(previous);
  }

  addAttachment(
    name: string,
    data: IEventData | string | Uint8Array,
    mediaType?: string
  ): void {
    const attachment = this._setData(data, mediaType, { name });
    this.attachments.push(attachment);
  }

  private _setData<
    T extends { mediaType?: string; data?: IBinary; name?: string },
  >(
    data: IEventData | EventJSONValue | Uint8Array,
    mediaType?: string,
    target: T = this as unknown as T
  ): { mediaType: string; data: IBinary } & T {
    if (isBinary(data)) {
      target.mediaType = mediaType ?? "application/octet-stream";
      target.data = data instanceof Binary ? data : new Binary(data);
    } else if (typeof data === "string") {
      target.mediaType = mediaType ?? "text/plain";
      target.data = new Binary(data);
    } else {
      if (mediaType && mediaType !== "application/json")
        throw new Error(`Unable to encode data as ${mediaType}`);

      target.mediaType = mediaType ?? "application/json";
      target.data = new Binary(JSON.stringify(data));
    }

    return target as { mediaType: string; data: IBinary } & T;
  }

  get hash(): IBinary {
    return this._hash ?? this.computeHash();
  }

  private computeHash(): IBinary {
    if (this.version === EVENT_V4) {
      // The signed commitment defines the event ID. Payload availability, signatures,
      // and attachments do not affect the ID or subsequent chain links.
      return Binary.concat(V4_BINARY_PREFIX, new Binary(JSON.stringify(this.v4Body()))).hash();
    }
    return new Binary(this.toBinary()).hash();
  }

  bindNetwork(networkId: number): void {
    if (this.version === EVENT_V4 && this.networkId !== networkId) {
      throw new Error("Event network does not match the chain");
    }
    this.networkId = networkId;
  }

  private v4Payload(): SignedEventPayload {
    if (this.signedDataHash !== undefined) return { dataHash: this.signedDataHash };
    return { data: deriveTypedEventData(parseTypedJSON(this.data)).data };
  }

  private v4Body() {
    return {
      version: EVENT_V4,
      networkId: this.networkId,
      mediaType: this.mediaType,
      previous: this.previous?.hex,
      signerAddress: this.signerAddress,
      timestamp: this.timestamp,
      ...this.v4Payload(),
    };
  }

  verifyPayload(): boolean | undefined {
    if (this.data === undefined) return undefined;
    return this.signedDataHash === undefined || new Binary(this.data).hash().hex === this.signedDataHash;
  }

  toBinary(): Uint8Array {
    if (this.version === EVENT_V4) {
      return Binary.concat(V4_BINARY_PREFIX, new Binary(JSON.stringify(this.toJSON())));
    }
    if (typeof this.data == "undefined")
      throw new Error("Event cannot be converted to binary: data unknown");
    if (!this.signerAddress)
      throw new Error(
        "Event cannot be converted to binary: signer address not set"
      );
    if (!this.previous)
      throw new Error(
        "Event cannot be converted to binary: event is not part of an event chain"
      );

    switch (this.version) {
      case EVENT_CHAIN_V3:
        return this.toBinaryV3();
      default:
        throw new Error(
          `Event cannot be converted to binary: version ${this.version} not supported`
        );
    }
  }

  private toBinaryV3(): Uint8Array {
    const signerBytes = Binary.from(this.signerAddress!); // expected 42 ASCII chars for EVM address
    const mediaTypeBytes = Binary.from(this.mediaType);
    const dataBytes = new Binary(this.data);

    if (mediaTypeBytes.length > 0xffff)
      throw new Error("Media type too long: exceeds uint16");

    // Note: JS number max safe integer is >> 2^32-1, but buffer size will be a practical limit.
    if (dataBytes.length > 0xffffffff)
      throw new Error("Data too long: exceeds uint32");

    const mediaTypeLen = Binary.fromInt16(mediaTypeBytes.length); // uint16 BE
    const dataLen = Binary.fromInt32(dataBytes.length); // uint32 BE

    return Binary.concat(
      this.previous!,
      signerBytes,
      Binary.fromInt32(this.timestamp || 0),
      mediaTypeLen,
      mediaTypeBytes,
      dataLen,
      dataBytes
    );
  }

  private getSignData(payload = this.version === EVENT_V4 ? this.v4Payload() : undefined): ISignData {
    if (!payload && this.version !== EVENT_CHAIN_V3) {
      throw new Error(`version ${this.version} not supported`);
    }
    if (!this.previous) throw new Error("previous is required");
    if (!this.signerAddress) throw new Error("signer address is required");
    if (!this.timestamp) throw new Error("timestamp is required");

    const version = payload ? EVENT_V4 : EVENT_CHAIN_V3;
    const domain = { name: "EqtyEvent", version: String(version), chainId: this.networkId };
    const types: ISignData["types"] = {
      Event: [
        { name: "version", type: "uint256" },
        { name: "previous", type: "bytes32" },
        { name: "signer", type: "address" },
        { name: "timestamp", type: "uint256" },
        { name: "mediaType", type: "string" },
      ],
    };
    const value: ISignData["value"] = {
      version,
      previous: this.previous.hex,
      signer: this.signerAddress,
      timestamp: this.timestamp,
      mediaType: this.mediaType,
    };

    if (payload && hasOwn(payload, "data")) {
      const typed = deriveTypedEventData(payload.data!);
      types.Event.push({ name: "data", type: typed.type });
      Object.assign(types, typed.types);
      value.data = typed.value;
    } else {
      types.Event.push({ name: "dataHash", type: "bytes32" });
      value.dataHash = payload?.dataHash ?? new Binary(this.data).hash().hex;
    }

    return { domain, types, value };
  }

  private preparePayload(data: IBinary, options: IEventSignOptions): SignedEventPayload {
    if (options.payload !== "hash" && this.mediaType === "application/json") {
      try {
        return { data: deriveTypedEventData(parseTypedJSON(data), true).data };
      } catch (error) {
        if (!(error instanceof UnsupportedTypedData || error instanceof SyntaxError)) throw error;
      }
    }
    return { dataHash: new Binary(data).hash().hex };
  }

  async verifySignature(verify: VerifyFn): Promise<boolean> {
    if (!this.signature || !this.signerAddress) return false;

    try {
      const { domain, types, value } = this.getSignData();
      return await verify(this.signerAddress!, domain, types, value, this.signature.hex);
    } catch {
      return false;
    }
  }

  verifyHash(): boolean {
    try {
      const computedHash = this.computeHash();
      return this.hash.toString() === computedHash.toString();
    } catch {
      return false;
    }
  }

  async signWith(signer: ISigner, options: IEventSignOptions = {}): Promise<void> {
    if (!this.timestamp) this.timestamp = Date.now();
    if (!this.signerAddress) this.signerAddress = await signer.getAddress();

    const data = this.data === undefined ? undefined : new Binary(this.data);
    const payload = data === undefined ? this.v4Payload() : this.preparePayload(data, options);
    const { domain, types, value } = this.getSignData(payload);

    const signature = await signer.signTypedData(domain, types, value);
    this.signature = Binary.fromHex(signature);
    this.version = EVENT_V4;
    this.signedDataHash = payload.dataHash;
    this._hash = undefined;
    if (hasOwn(payload, "data")) this.data = new Binary(JSON.stringify(payload.data));
    else if (data !== undefined) this.data = data;
  }

  addTo(chain: EventChain): this {
    chain.add(this);
    return this;
  }

  isSigned(): boolean {
    return !!this.signature;
  }

  get parsedData() {
    if (this.data === undefined) throw new Error("Event payload bytes are unavailable");
    if (this.mediaType === "application/json") {
      try {
        return JSON.parse(this.data.toString());
      } catch { /* empty */ }
    }
    return this.data.toString();
  }

  toJSON(): IEventJSON {
    const metadata = {
      signature: this.signature?.hex,
      hash: this.hash.hex,
      attachments: this.attachments.map((att) => ({
        name: att.name,
        mediaType: att.mediaType,
        data: att.data.base64,
      })),
    };
    if (this.version === EVENT_V4) {
      const payloadBytes = this.signedDataHash === undefined ? undefined : this.data?.base64;
      return {
        ...this.v4Body(),
        ...metadata,
        ...(payloadBytes === undefined ? {} : { payloadBytes }),
      } as ITypedEventJSON;
    }
    return {
      version: EVENT_CHAIN_V3,
      mediaType: this.mediaType,
      data: this.data.base64,
      timestamp: this.timestamp,
      previous: this.previous?.hex,
      signerAddress: this.signerAddress,
      ...metadata,
    };
  }

  static from(data: IEventJSON | Uint8Array): Event {
    return isBinary(data) ? Event.fromBinary(data) : Event.fromJson(data);
  }

  private static fromBinary(data: Uint8Array): Event {
    const bin = new Binary(data);
    if (V4_BINARY_PREFIX.every((byte, index) => byte === bin[index])) {
      const json = parseTypedJSON(bin.slice(V4_BINARY_PREFIX.length), 1) as unknown as ITypedEventJSON;
      if (json?.version !== EVENT_V4) throw new Error("Invalid V4 event binary version");
      return Event.fromJson(json);
    }
    if (bin.length < 32 + 42 + 4 + 2 + 4) {
      throw new Error("Invalid event binary: too short");
    }

    let offset = 0;

    const previous = bin.slice(offset, offset + 32);
    offset += 32;

    const signerAddress = bin.slice(offset, offset + 42).toString();
    offset += 42;

    const timestamp = bin.dataView.getInt32(offset, false);
    offset += 4;

    // mediaType length (uint16 BE)
    const mtLen = bin.dataView.getUint16(offset, false);
    offset += 2;
    if (offset + mtLen > bin.length) throw new Error("Invalid event binary: mediaType out of bounds");
    const mediaType = bin.slice(offset, offset + mtLen).toString();
    offset += mtLen;

    // data length (uint32 BE)
    const dLen = bin.dataView.getUint32(offset, false);
    offset += 4;
    if (offset + dLen > bin.length) throw new Error("Invalid event binary: data out of bounds");
    const payload = bin.slice(offset, offset + dLen);

    const event = new Event(payload, mediaType, previous.hex);
    event.version = EVENT_CHAIN_V3;
    event.signerAddress = signerAddress;
    event.timestamp = timestamp;

    // Hash of the full input for consistency with producers
    event._hash = bin.hash();

    return event;
  }

  private static fromV4Json(data: ITypedEventJSON): Event {
    if (!Number.isSafeInteger(data.networkId) || data.networkId < 0
      || typeof data.mediaType !== "string"
      || !Number.isSafeInteger(data.timestamp) || data.timestamp! <= 0
      || !isHash(data.previous)
      || typeof data.signerAddress !== "string" || !/^0x[0-9a-f]{40}$/i.test(data.signerAddress)) {
      throw new Error("Invalid V4 event fields");
    }
    const hasData = hasOwn(data, "data");
    if (hasData === hasOwn(data, "dataHash")) {
      throw new Error("V4 events require exactly one of data or dataHash");
    }

    const event = new Event(new Binary(), data.mediaType, data.previous);
    if (hasData) {
      if (data.mediaType !== "application/json" || hasOwn(data, "payloadBytes")) {
        throw new Error("Invalid typed event payload");
      }
      const typed = deriveTypedEventData(data.data!);
      event.data = new Binary(JSON.stringify(typed.data));
    } else {
      if (!isHash(data.dataHash)) throw new Error("Invalid dataHash");
      event.signedDataHash = data.dataHash.toLowerCase();
      if (hasOwn(data, "payloadBytes")) {
        if (typeof data.payloadBytes !== "string") throw new Error("Invalid payload bytes");
        event.data = Binary.fromBase64(data.payloadBytes);
      } else {
        Reflect.deleteProperty(event, "data");
      }
    }
    event.networkId = data.networkId;
    return event;
  }

  private static fromJson(data: IEventJSON): Event {
    try {
      const version: number = data.version;
      let event: Event;
      if (data.version === EVENT_V4) {
        event = Event.fromV4Json(data as ITypedEventJSON);
      } else if (data.version === EVENT_CHAIN_V3) {
        event = new Event(Binary.fromBase64(data.data), data.mediaType, data.previous);
      } else {
        throw new Error(`version ${version} not supported`);
      }
      event.version = data.version;
      event.timestamp = data.timestamp;
      event.signerAddress = data.signerAddress;
      event.signature = data.signature ? Binary.fromHex(data.signature) : undefined;
      event._hash = data.hash ? Binary.fromHex(data.hash) : undefined;

      if (data.attachments) {
        for (const att of data.attachments) {
          event.addAttachment(att.name, Binary.fromBase64(att.data), att.mediaType);
        }
      }

      return event;
    } catch (error) {
      throw new Error(
        `Failed to create event from JSON: ${error instanceof Error ? error.message : "Unknown error"}`
      );
    }
  }
}
