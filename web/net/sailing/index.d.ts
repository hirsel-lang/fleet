export type Option<T> = {tag:'None'} | {tag:'Some'; value:T};
export type Result<T,E> = {tag:'Ok'; value:T} | {tag:'Error'; value:E};
export interface Limits {bytes:bigint; steps:bigint}
export type Cause = {site:number} & (
  {kind:'Overflow'|'Bounds'|'Division'|'Unwrap'|'Cancelled'|'Stack'} |
  {kind:'Fail'; message:string} | {kind:'Capacity'; requested:bigint; available:bigint} |
  {kind:'OutOfTime'; steps:bigint});
export type BoundaryError = {kind:'WireLimit'} |
  {kind:'Truncated'|'Invalid'|'Utf8'|'Duplicate'|'Trailing'|'Schema'|'Value'|'CountOverflow'; offset:bigint};
export type Outcome<T> = {tag:'Returned'; value:T} | {tag:'Failed'; causes:Cause[]} |
  {tag:'Refused'; error:BoundaryError} | {tag:'Stopped'; reason:'HostMemory'};
export interface LoadOptions {crypto?:Pick<Crypto,'subtle'|'getRandomValues'>}
export function load(source:Uint8Array|ArrayBuffer|Response, options?:LoadOptions):Promise<Binding>;
export type Arg0_0 = bigint;
export type Arg0_1 = bigint;
export type Arg0_2Def0 = { "id": number; "x": number; "z": number; "heading": number; "speed": number };
export type Arg0_2 = Arg0_2Def0;
export type Arg0_3Def0 = { "turn": number; "sheet": number; "anchored": boolean };
export type Arg0_3 = Arg0_3Def0;
export type Arg0_4 = Uint8Array;
export type Value0Def0 = { "id": number; "x": number; "z": number; "heading": number; "speed": number };
export type Value0 = Value0Def0;
export type Arg1_0Def0 = { "id": number; "x": number; "z": number; "heading": number; "speed": number };
export type Arg1_0 = Arg1_0Def0;
export type Arg1_1 = number;
export type Value1 = boolean;
export type Arg2_0Def0 = { "id": number; "x": number; "z": number; "heading": number; "speed": number };
export type Arg2_0 = Arg2_0Def0;
export type Arg2_1Def0 = { tag: "Line" } | { tag: "Vee" } | { tag: "Grid" };
export type Arg2_1 = Arg2_1Def0;
export type Arg2_2 = number;
export type Value2Def0 = { "x": number; "z": number };
export type Value2 = Value2Def0;
export type Arg3_0Def0 = { "id": number; "x": number; "z": number; "heading": number; "speed": number };
export type Arg3_0 = Arg3_0Def0;
export type Arg3_1Def0 = { "x": number; "z": number };
export type Arg3_1 = Arg3_1Def0;
export type Arg3_2 = number;
export type Value3Def0 = { "turn": number; "sheet": number; "anchored": boolean };
export type Value3 = Value3Def0;
export type Arg4_0 = bigint;
export type Arg4_1 = bigint;
export type Value4Def0 = { "from": number; "strength": number };
export type Value4 = Value4Def0;
export interface Binding { readonly call: { "browser": { "step": (arg0: Arg0_0, arg1: Arg0_1, arg2: Arg0_2, arg3: Arg0_3, arg4: Arg0_4, limits: Limits) => Outcome<Value0> }; "sailing": { "can_moor": (arg0: Arg1_0, arg1: Arg1_1, limits: Limits) => Outcome<Value1>; "slot": (arg0: Arg2_0, arg1: Arg2_1, arg2: Arg2_2, limits: Limits) => Outcome<Value2>; "steer_to": (arg0: Arg3_0, arg1: Arg3_1, arg2: Arg3_2, limits: Limits) => Outcome<Value3>; "weather": (arg0: Arg4_0, arg1: Arg4_1, limits: Limits) => Outcome<Value4> } }; readonly raw: { "browser": { "step": (encodedTuple: Uint8Array, limits: Limits) => Outcome<Uint8Array> }; "sailing": { "can_moor": (encodedTuple: Uint8Array, limits: Limits) => Outcome<Uint8Array>; "slot": (encodedTuple: Uint8Array, limits: Limits) => Outcome<Uint8Array>; "steer_to": (encodedTuple: Uint8Array, limits: Limits) => Outcome<Uint8Array>; "weather": (encodedTuple: Uint8Array, limits: Limits) => Outcome<Uint8Array> } } }
