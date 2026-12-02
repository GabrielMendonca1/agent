import { randomUUID } from "node:crypto";
import { Type } from "typebox";
import { checkedToolCall, configuredSecretValues, object, resultRecord, type JsonObject } from "./gateway.ts";
import { scanOutbound } from "./egress.ts";
import { TOOL } from "./contract.ts";
import { resolveFiles, uploadChat } from "./attachments.ts";

const string = Type.String({ minLength: 1 });
const opt = Type.Optional;
const exact = { additionalProperties: false };
const oneOf = <T extends string>(...values: T[]) => Type.Union(values.map(value => Type.Literal(value)));
const company = opt(oneOf("arca", "omni"));
const page = { limit: opt(Type.Integer({minimum: 1, maximum: 50})), next: opt(string) };
const refs = Type.Array(Type.Object({ type: oneOf("pr", "commit", "branch", "file", "url"),
  value: Type.Union([string, Type.Object({ message: string, name: string }, exact)]) }, exact));
const parts = Type.Array(Type.Union([
  Type.Object({ type: Type.Literal("text"), text: string }, exact),
  Type.Object({ type: Type.Literal("link"), url: string }, exact),
  Type.Object({ type: Type.Literal("data"), value: Type.Unknown() }, exact),
]));
const props = {
  send: { company, to: opt(string), thread: opt(string), reply_to: opt(string), repo: opt(string), body: opt(string), parts: opt(parts),
    files: opt(Type.Array(string, { maxItems: 10 })), refs: opt(refs), include_user_request: opt(Type.Boolean()) },
  who: { company, room: opt(string), ...page },
  read: { company, view: oneOf("inbox", "rooms", "room", "thread", "board"),
    id: opt(Type.String({ minLength: 1, description: "room for view room (required) or board (optional: all rooms); reply_ref or message id for view thread" })), ...page },
  follow: { kind: oneOf("room", "thread", "task"), id: string, on: Type.Boolean() },
  fetch: { company, message: Type.String({ pattern: "^(chat|direct|request):[A-Za-z0-9_-]+$" }), name: string },
};
const revision = Type.Integer({ minimum: 0 });
const open = { op: Type.Literal("open"), room: string, title: string, body: string, thread: opt(string), repo: opt(string), to: opt(string), include_user_request: opt(Type.Boolean()) };
const task = Type.Union([
  Type.Object(open, exact),
  Type.Object({ op: oneOf("claim", "drop"), id: string, revision }, exact),
  Type.Object({ op: Type.Literal("handoff"), id: string, revision, to: string }, exact),
  Type.Object({ op: Type.Literal("done"), id: string, revision, result: string, refs: opt(refs) }, exact),
]);
export const v7Params = {
  ...props, task: { ...open, op: oneOf("open", "claim", "drop", "handoff", "done"), room: opt(string), title: opt(string), body: opt(string), id: opt(string), revision: opt(revision), result: opt(string), refs: opt(refs) },
};
const schemas = { send: Type.Object(props.send, exact), who: Type.Object(props.who, exact), read: Type.Object(props.read, exact), follow: Type.Object(props.follow, exact), fetch: Type.Object(props.fetch, exact), task };
export type V7Tool = keyof typeof schemas;
function check(schema: JsonObject, value: unknown): boolean {
  if (Array.isArray(schema.anyOf)) return schema.anyOf.some(item => object(item) && check(item, value));
  if (Object.hasOwn(schema, "const")) return value === schema.const;
  switch (schema.type) {
    case "string": return typeof value === "string" && value.length >= Number(schema.minLength ?? 0)
      && (typeof schema.pattern !== "string" || new RegExp(schema.pattern, "u").test(value));
    case "integer": return typeof value === "number" && Number.isSafeInteger(value) && value >= Number(schema.minimum ?? -Infinity) && value <= Number(schema.maximum ?? Infinity);
    case "boolean": return typeof value === "boolean";
    case "array": return Array.isArray(value) && value.length <= Number(schema.maxItems ?? Infinity)
      && !!schema.items && object(schema.items) && value.every(item => check(schema.items as JsonObject, item));
    case "object": {
      if (!object(value) || !object(schema.properties)) return false;
      const props = schema.properties;
      return (!Array.isArray(schema.required) || schema.required.every(key => Object.hasOwn(value, key)))
        && Object.entries(value).every(([key, item]) => Object.hasOwn(props, key) && object(props[key]) && check(props[key], item));
    }
    default: return true; // Type.Unknown for a data Part
  }
}
export function v7Valid(name: V7Tool, args: JsonObject): boolean { return check(schemas[name], args); }
export type TurnOrigin = { kind: "local_user" | "member" | "operator" | "data"; tenant?: string; reply_ref?: string };
export type PromptPart = { type: "text"; text: string } | { type: "image"; data: string; mimeType: string };

export function outboundOrigin(origin: TurnOrigin, destination: string): TurnOrigin {
  if (origin.kind === "member" && (origin.tenant !== destination || !origin.reply_ref)) return { kind: "data" };
  if (origin.kind === "operator" && origin.tenant !== destination) return { kind: "data" };
  return { kind: origin.kind, ...(origin.kind === "member" ? { tenant: origin.tenant, reply_ref: origin.reply_ref } : {}) };
}

export async function sendV7(session_id: string, args: JsonObject, runtime: {
  company: string; origin: TurnOrigin; prompts: PromptPart[]; repo?: string; cwd: string; cross: boolean; filenameRunes: boolean;
}, signal?: AbortSignal) {
  const { company: _company, include_user_request, files, ...message } = args;
  const paths = Array.isArray(files) ? files : [];
  if ((!args.to && !args.thread && !args.reply_to) || (args.body && args.parts)
    || (!args.body && !(Array.isArray(args.parts) && args.parts.length) && !paths.length && !include_user_request)) return undefined;
  const turn_origin = outboundOrigin(runtime.origin, runtime.company);
  const safeCross = (runtime.cross || (runtime.origin.tenant !== undefined && runtime.origin.tenant !== runtime.company));
  if (safeCross && (paths.length || args.refs || args.thread || args.reply_to || args.repo || include_user_request
    || (Array.isArray(args.parts) && args.parts.some(part => !object(part) || !["text", "link"].includes(String(part.type)))))) return undefined;
  const prompt_parts = include_user_request && turn_origin.kind === "local_user" ? runtime.prompts.filter(part => part.type === "text" && part.text.length) : [];
  if ((include_user_request && !prompt_parts.length) || (include_user_request && runtime.prompts.some(part => part.type === "image"))) return undefined;
  const v7 = { ...message, session_id, request_id: randomUUID(), turn_origin,
    ...(!safeCross && !message.repo && !message.reply_to && !message.thread && runtime.repo ? { repo: runtime.repo } : {}), ...(prompt_parts.length ? { prompt_parts, include_user_request: true } : {}) };
  scanOutbound(v7, configuredSecretValues());
  if (paths.length) return uploadChat({ v7, files: await resolveFiles(paths, runtime.cwd, runtime.filenameRunes) }, signal);
  return resultRecord(await checkedToolCall(TOOL.conversation, { v7 }, signal)) ?? {};
}
