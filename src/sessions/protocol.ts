import { Schema } from "effect";

export const ObjectFrame = Schema.Record(Schema.String, Schema.Unknown);
export type ObjectFrame = typeof ObjectFrame.Type;
const State = Schema.StructWithRest(
  Schema.Struct({
    cwd: Schema.optional(Schema.String),
    session_id: Schema.optional(Schema.String),
    running: Schema.optional(Schema.Boolean),
  }),
  [ObjectFrame],
);
const Result = Schema.StructWithRest(
  Schema.Struct({
    version: Schema.optional(Schema.Number),
    state: Schema.optional(State),
    has_more: Schema.optional(Schema.Boolean),
    cwd: Schema.optional(Schema.String),
    session_id: Schema.optional(Schema.String),
    running: Schema.optional(Schema.Boolean),
  }),
  [ObjectFrame],
);
export type RpcResult = typeof Result.Type;
export const RpcFrame = Schema.StructWithRest(
  Schema.Struct({
    id: Schema.optional(Schema.Number),
    method: Schema.optional(Schema.String),
    params: Schema.optional(ObjectFrame),
    result: Schema.optional(Result),
    error: Schema.optional(
      Schema.NullOr(
        Schema.Struct({ code: Schema.String, message: Schema.String }),
      ),
    ),
    type: Schema.optional(Schema.String),
    question_id: Schema.optional(Schema.String),
    request_id: Schema.optional(Schema.Union([Schema.String, Schema.Number])),
  }),
  [ObjectFrame],
);
export type RpcFrame = typeof RpcFrame.Type;
