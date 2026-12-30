import Binary from "../Binary";
import { ITypedDataField } from "../types";
import { EventJSONValue } from "../types/events";

export class UnsupportedTypedData extends Error {}

type TypedValue = { type: string; value: unknown; data: EventJSONValue };

const scalarTypes = new Set(["string", "bool", "int256"]);
const escapedPrefix = "_eqty_";
const reservedFieldNames = new Set([
  "__defineGetter__", "__defineSetter__", "__lookupGetter__", "__lookupSetter__",
  "__proto__", "constructor", "hasOwnProperty", "isPrototypeOf", "propertyIsEnumerable",
  "toLocaleString", "toString", "valueOf",
]);
const maxDepth = 64;

function unsupported(reason: string): never {
  throw new UnsupportedTypedData(reason);
}

function checkUnicode(value: string): void {
  if (/[\uD800-\uDFFF]/u.test(value)) unsupported("Invalid Unicode in typed event data");
}

function fieldName(key: string): string {
  checkUnicode(key);
  // EIP-712 uses these delimiters to serialize the struct definition.
  if (/^[ -~]+$/.test(key) && !/[(),]/.test(key) && !key.startsWith(escapedPrefix)
    && !reservedFieldNames.has(key)) {
    return key;
  }
  return escapedPrefix + new Binary(key).hexRaw;
}

// Inspect the original tokens before using JSON.parse's values. JSON.parse alone
// discards duplicate names and can round a number before the type is inferred.
export function parseTypedJSON(bytes: Uint8Array, envelopeDepth = 0): EventJSONValue {
  let source: string;
  try {
    source = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return unsupported("Invalid UTF-8 in typed event data");
  }
  const parsed = JSON.parse(source) as EventJSONValue;
  const tokens = source.matchAll(/"(?:[^"\\]|\\[\s\S])*"|-?[0-9][0-9.eE+\-]*|true|false|null|[{}\[\]:,]/g);
  let token = tokens.next().value?.[0];

  function take(): string | undefined {
    const current = token;
    token = tokens.next().value?.[0];
    return current;
  }

  function scan(depth: number): void {
    if (depth > maxDepth + envelopeDepth) unsupported("Typed event data is nested too deeply");

    const current = take();
    if (current === "{") {
      const keys = new Set<string>();
      while (token !== "}") {
        const key: string = JSON.parse(take()!);
        if (keys.has(key)) unsupported("Duplicate JSON property in typed event data");
        keys.add(key);
        take(); // colon
        scan(depth + 1);
        if (token === ",") take();
      }
      take();
    } else if (current === "[") {
      while (token !== "]") {
        scan(depth + 1);
        if (token === ",") take();
      }
      take();
    } else if (current && /^-?[0-9]/.test(current)) {
      if (!/^-?[0-9]+$/.test(current) || !Number.isSafeInteger(Number(current))) {
        unsupported("Only safe JSON integers can be signed as typed event data");
      }
    }
  }

  scan(0);
  return parsed;
}

export function deriveTypedEventData(data: EventJSONValue, omitNullFields = false) {
  const types: Record<string, ITypedDataField[]> = {};

  function derive(value: EventJSONValue, depth: number): TypedValue {
    if (depth > maxDepth) unsupported("Typed event data is nested too deeply");
    if (typeof value === "string") {
      checkUnicode(value);
      return { type: "string", value, data: value };
    }
    if (typeof value === "boolean") return { type: "bool", value, data: value };
    if (typeof value === "number" && Number.isSafeInteger(value)) {
      const integer = Object.is(value, -0) ? 0 : value;
      return { type: "int256", value: integer, data: integer };
    }
    if (Array.isArray(value)) {
      const items = Array.from(value, (item) => derive(item, depth + 1));
      const firstType = items[0]?.type ?? "string";
      if (items.every((item) => item.type === firstType)) {
        return { type: firstType + "[]", value: items.map((item) => item.value), data: items.map((item) => item.data) };
      }
      if (items.every((item) => scalarTypes.has(item.type))) {
        types.MixedScalars = [{ name: "values", type: "string[]" }];
        const data = items.map((item) => item.data);
        return { type: "MixedScalars", value: { values: data.map((item) => JSON.stringify(item)) }, data };
      }
      return unsupported("Incompatible types in typed event array");
    }
    if (value !== null && typeof value === "object"
      && [Object.prototype, null].includes(Object.getPrototypeOf(value))) {
      const fields: ITypedDataField[] = [];
      const encoded: Array<[string, unknown]> = [];
      const data: Array<[string, EventJSONValue]> = [];

      // Default string sorting compares raw UTF-16 code units, as in RFC 8785.
      for (const key of Object.keys(value).sort()) {
        const name = fieldName(key);
        if (omitNullFields && value[key] === null) continue;
        const field = derive(value[key], depth + 1);
        fields.push({ name, type: field.type });
        encoded.push([name, field.value]);
        data.push([key, field.data]);
      }
      const shape = JSON.stringify(fields.map(({ name, type }) => [name, type]));
      const type = "Data_" + new Binary(shape).hash().hexRaw;
      types[type] = fields;
      return { type, value: Object.fromEntries(encoded), data: Object.fromEntries(data) };
    }
    return unsupported("Unsupported value in typed event data");
  }

  return { ...derive(data, 0), types };
}
