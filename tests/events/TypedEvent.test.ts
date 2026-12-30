import { describe, it, expect, vi } from "vitest";
import { Wallet, verifyTypedData } from "ethers";
import { verifyTypedData as viemVerifyTypedData } from "viem";
import Event from "../../src/events/Event";
import EventChain, { EVENT_CHAIN_V3 } from "../../src/events/EventChain";
import Binary from "../../src/Binary";
import { EVENT_V4, ITypedEventJSON } from "../../src/types/events";
import { VerifyFn } from "../../src/types";

const wallet = new Wallet("0x" + "11".repeat(32));
const networkId = 8453;
const timestamp = 1_767_225_600_000;

const verify: VerifyFn = async (address, domain, types, value, signature) =>
  verifyTypedData(domain, types, value, signature) === address;

function getChain() {
  return EventChain.create(wallet.address, networkId, "typed-event-fixture");
}

async function sign(event: Event, payload?: "data" | "hash") {
  event.timestamp = timestamp;
  await event.addTo(getChain()).signWith(wallet, { payload });
  return event.toJSON() as ITypedEventJSON;
}

describe("V4 events", () => {
  it("derives equivalent typed events from reordered Ownable data and verifies with viem", async () => {
    const recipient = wallet.address;
    const original = {
      "@context": "execute_msg.json",
      transfer: { recipient, amount: 0 },
      history: [{ count: -2 }, { count: 5 }],
      extra: null,
    };
    const first = await sign(new Event(original));
    const second = await sign(new Event({
      history: original.history,
      transfer: { amount: 0, recipient },
      "@context": original["@context"],
    }));

    expect(first.version).toBe(EVENT_V4);
    expect(first.networkId).toBe(networkId);
    expect(first.data).toEqual({ "@context": "execute_msg.json", transfer: { recipient, amount: 0 }, history: original.history });
    expect(first).not.toHaveProperty("dataHash");
    expect(first.signature).toBe(second.signature);
    expect(first.hash).toBe(second.hash);

    const decoded = Event.from(first);
    expect(await decoded.verifySignature(async (address, domain, types, value, signature) => {
      expect(value.transfer).toBeUndefined();
      expect(value.data["@context"]).toBe("execute_msg.json");
      expect(value.data.transfer.recipient).toBe(recipient);
      const eventDataType = types.Event.find(({ name }) => name === "data")!.type;
      const transferType = types[eventDataType].find(({ name }) => name === "transfer")!.type;
      expect(types[transferType]).toEqual([{ name: "amount", type: "int256" }, { name: "recipient", type: "string" }]);
      return viemVerifyTypedData({
        domain, types, primaryType: "Event", message: value,
        address: address as `0x${string}`, signature: signature as `0x${string}`,
      });
    })).toBe(true);
    const { dataHash, payloadBytes, ...fields } = first;
    expect(await Event.from({ ...fields, data: { ...original, extra: 1 } }).verifySignature(verify)).toBe(false);
  });

  it("keeps printable ASCII field names and escapes struct delimiters", async () => {
    const readable = Array.from({ length: 95 }, (_, index) => String.fromCharCode(32 + index))
      .filter((character) => !"(),".includes(character))
      .join("");
    const original = {
      [readable]: "literal",
      "item,count": 1,
      "item(label)": 2,
      "_eqty_6974656d2c636f756e74": 3,
      "café": 4,
    };
    const decoded = Event.from(await sign(new Event(original)));

    expect(decoded.parsedData).toEqual(original);
    expect(await decoded.verifySignature(async (address, domain, types, value, signature) => {
      expect(value.data[readable]).toBe("literal");
      expect(value.data).not.toHaveProperty("item,count");
      expect(value.data).not.toHaveProperty("item(label)");
      expect(Object.keys(value.data)).toHaveLength(Object.keys(original).length);
      expect(await verify(address, domain, types, value, signature)).toBe(true);
      return viemVerifyTypedData({
        domain, types, primaryType: "Event", message: value,
        address: address as `0x${string}`, signature: signature as `0x${string}`,
      });
    })).toBe(true);
  });

  it.each([false, 0, [], {}, ""])("signs a falsy or empty JSON payload (%j)", async (value) => {
    const json = await sign(new Event(JSON.stringify(value), "application/json"));
    expect(json.data).toEqual(value);
    expect(await Event.from(json).verifySignature(verify)).toBe(true);
  });

  it("preserves scalar type and element order in mixed arrays", async () => {
    const first = await sign(new Event([1, "1"]));
    expect(await Event.from(first).verifySignature(verify)).toBe(true);
    const { dataHash, payloadBytes, ...fields } = first;
    for (const data of [["1", 1], ["1", "1"], [1, 1]]) {
      const verifier = vi.fn(verify);
      expect(await Event.from({ ...fields, data }).verifySignature(verifier)).toBe(false);
      expect(verifier).toHaveBeenCalledTimes(1);
    }
  });

  it.each([
    '[{"a":1},{"b":1}]',
    '{"a":[null]}',
    '{"a":1,"a":2}',
    '{"a":1,"\\u0061":2}',
    '{"a":"\\ud800"}',
    '{"a":1.0000000000000001}',
    '{"a":9007199254740993}',
    'null',
  ])("hashes unsupported JSON bytes exactly (%s)", async (source) => {
    const original = new Binary(source);
    const json = await sign(new Event(original, "application/json"));
    expect(json).not.toHaveProperty("data");
    expect(json.dataHash).toBe(original.hash().hex);
    expect(json.payloadBytes).toBe(original.base64);
    const event = Event.from(json);
    expect(await event.verifySignature(verify)).toBe(true);
    expect(event.verifyPayload()).toBe(true);
    expect(event.verifyHash()).toBe(true);
  });

  it("checks signature and payload independently and keeps the event hash when the bytes are withheld", async () => {
    const json = await sign(new Event({ x: null }), "hash");
    expect(json.dataHash).toBe(new Binary('{"x":null}').hash().hex);
    if (!json.dataHash) throw new Error("Expected hash event");

    const { payloadBytes, hash, ...withoutBytes } = json;
    const detached = Event.from(withoutBytes);
    expect(detached.hash.hex).toBe(hash);
    expect(await detached.verifySignature(verify)).toBe(true);
    expect(detached.verifyPayload()).toBeUndefined();
    expect(() => detached.parsedData).toThrow(/payload bytes are unavailable/);

    const invalid = Event.from({ ...withoutBytes, payloadBytes: new Binary("{}").base64 });
    expect(await invalid.verifySignature(verify)).toBe(true);
    expect(invalid.verifyPayload()).toBe(false);
    expect(invalid.verifyHash()).toBe(true);
    const chain = EventChain.from({ id: getChain().id, events: [invalid.toJSON()] });
    await expect(chain.validate(verify)).rejects.toThrow("Invalid payload");
  });

  it("rejects malformed or ambiguous V4 JSON and a mismatched chain network", async () => {
    const json = await sign(new Event({ value: 1 }));
    const { data, dataHash, payloadBytes, ...header } = json;
    expect(() => Event.from(header as ITypedEventJSON)).toThrow(/exactly one/);
    expect(() => Event.from({ ...json, dataHash: new Binary(32).hex } as unknown as ITypedEventJSON)).toThrow(/exactly one/);
    expect(() => Event.from({ ...header, data: { value: null } })).toThrow(/Unsupported value/);
    expect(() => Event.from({ ...header, data: "x", payloadBytes: "" } as unknown as ITypedEventJSON)).toThrow(/Invalid typed event payload/);
    const altered = { ...json, networkId: 1 };
    expect(await Event.from(altered).verifySignature(verify)).toBe(false);
    expect(() => EventChain.from({ id: getChain().id, events: [altered] })).toThrow(/network does not match/);
  });

  it("preserves V3 verification and chain links when appending V4 events", async () => {
    const chain = getChain();
    const legacy = new Event(new Binary('{"b":2, "a":1}'), "application/json").addTo(chain);
    legacy.timestamp = timestamp;
    legacy.signerAddress = wallet.address;
    const dataHash = new Binary(legacy.data).hash().hex;
    legacy.signature = Binary.fromHex(await wallet.signTypedData(
      { name: "EqtyEvent", version: String(EVENT_CHAIN_V3), chainId: networkId },
      {
        Event: [
          { name: "version", type: "uint256" }, { name: "previous", type: "bytes32" },
          { name: "signer", type: "address" }, { name: "timestamp", type: "uint256" },
          { name: "mediaType", type: "string" }, { name: "dataHash", type: "bytes32" },
        ],
      },
      { version: EVENT_CHAIN_V3, previous: legacy.previous!.hex, signer: wallet.address, timestamp, mediaType: legacy.mediaType, dataHash },
    ));
    const originalBytes = chain.toBinary();
    const originalHash = legacy.hash.hex;
    expect(EventChain.from(originalBytes).toBinary()).toEqual(originalBytes);

    const restored = EventChain.from(chain.toJSON());
    await expect(restored.validate(verify)).resolves.toBeUndefined();
    const modern = new Event({ execution: true }).addTo(restored);
    modern.timestamp = timestamp + 1;
    await modern.signWith(wallet);
    expect(modern.previous!.hex).toBe(originalHash);
    const fromJson = EventChain.from(restored.toJSON());
    await expect(fromJson.validate(verify)).resolves.toBeUndefined();
    expect(fromJson.state.hex).toBe(restored.state.hex);

    const fromBinary = EventChain.from(restored.toBinary());
    expect(fromBinary.events[0].toBinary()).toEqual(legacy.toBinary());
    expect(fromBinary.events[0].hash.hex).toBe(originalHash);
    expect(fromBinary.events[1].hash.hex).toBe(modern.hash.hex);
    expect(await fromBinary.events[1].verifySignature(verify)).toBe(true);
  });
});
