import { IBinary } from "./binary";

export const EVENT_CHAIN_V3 = 0x42;
export const EVENT_V4 = 0x43;

export type EventJSONValue = string | number | boolean | null | EventJSONValue[] | { [key: string]: EventJSONValue };

export interface IEventSignOptions {
  payload?: "data" | "hash";
}

interface EventJSONHeader {
  version: number;
  mediaType: string;
  timestamp?: number;
  previous?: string;
  signerAddress?: string;
  signature?: string;
  hash?: string;
  attachments?: Array<{ name: string; mediaType: string; data: string }>;
}

export interface ILegacyEventJSON extends EventJSONHeader {
  version: typeof EVENT_CHAIN_V3;
  data: string;
}

export type SignedEventPayload =
  | { data: EventJSONValue; dataHash?: never; payloadBytes?: never }
  | { data?: never; dataHash: string; payloadBytes?: string };

export type ITypedEventJSON = EventJSONHeader & { version: typeof EVENT_V4; networkId: number } & SignedEventPayload;
export type IEventJSON = ILegacyEventJSON | ITypedEventJSON;

export interface IEventChainJSON extends Record<string, any> {
  id: string;
  events: Array<IEventJSON | { hash: string; state: string }>;
}

export interface IEventData {
  [key: string]: string | number | boolean | object | Array<any>;
}

export interface IEventAttachment {
  name: string;
  mediaType: string;
  data: IBinary;
}
