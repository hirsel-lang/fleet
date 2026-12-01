export type Option<T> = {tag:'None'} | {tag:'Some'; value:T};
export type Result<T,E> = {tag:'Ok'; value:T} | {tag:'Error'; value:E};
export interface Limits {bytes:bigint; steps:bigint}
export type Cause = {site:number} & (
  {kind:'Overflow'|'Bounds'|'Division'|'Cancelled'|'Stack'} |
  {kind:'Unwrap'; message:string} | {kind:'Fail'; message:string} |
  {kind:'Capacity'; requested:bigint; available:bigint} |
  {kind:'OutOfTime'; steps:bigint});
export type BoundaryError = {kind:'WireLimit'} |
  {kind:'Truncated'|'Invalid'|'Utf8'|'Duplicate'|'Trailing'|'Schema'|'Value'|'CountOverflow'; offset:bigint};
export type Unreturned = {tag:'Failed'; causes:Cause[]} | {tag:'Refused'; error:BoundaryError} |
  {tag:'Stopped'; reason:'HostMemory'};
export type Outcome<T> = {tag:'Returned'; value:T} | Unreturned;
/** The result length written into the destination, or why nothing was written. */
export type IntoOutcome = number | Unreturned | {tag:'Refused'; error:{kind:'Destination'; required:number}};
/** A step or view whose byte budget is below the bytes its machine holds. Nothing ran. */
export type HeldRefusal = {tag:'Refused'; error:{kind:'Held'; required:bigint}};
export interface LoadOptions {crypto?:Pick<Crypto,'subtle'|'getRandomValues'>}
export function load(source:Uint8Array|ArrayBuffer|Response, options?:LoadOptions):Promise<Binding>;
export type Arg0_0Def0 = { "id": number; "x": number; "z": number; "heading": number; "speed": number };
export type Arg0_0 = Arg0_0Def0;
export type Arg0_1 = number;
export type Value0 = boolean;
export type Arg1_0Def0 = { "id": number; "x": number; "z": number; "heading": number; "speed": number };
export type Arg1_0 = Arg1_0Def0;
export type Arg1_1Def0 = { tag: "Line" } | { tag: "Vee" } | { tag: "Grid" };
export type Arg1_1 = Arg1_1Def0;
export type Arg1_2 = number;
export type Value1Def0 = { "x": number; "z": number };
export type Value1 = Value1Def0;
export type Arg2_0Def0 = { "id": number; "x": number; "z": number; "heading": number; "speed": number };
export type Arg2_0 = Arg2_0Def0;
export type Arg2_1Def0 = { "x": number; "z": number };
export type Arg2_1 = Arg2_1Def0;
export type Arg2_2 = number;
export type Value2Def0 = { "turn": number; "sheet": number; "anchored": boolean };
export type Value2 = Value2Def0;
export type Arg3_0 = bigint;
export type Arg3_1 = bigint;
export type Arg3_2Def0 = { "id": number; "x": number; "z": number; "heading": number; "speed": number };
export type Arg3_2 = Arg3_2Def0;
export type Arg3_3Def0 = { "turn": number; "sheet": number; "anchored": boolean };
export type Arg3_3 = Arg3_3Def0;
export type Arg3_4Def0 = { "id": number; "x": number; "z": number; "heading": number; "speed": number };
export type Arg3_4 = Array<Arg3_4Def0>;
export type Value3Def0 = { "id": number; "x": number; "z": number; "heading": number; "speed": number };
export type Value3 = Value3Def0;
export type Arg4_0 = bigint;
export type Arg4_1 = bigint;
export type Value4Def0 = { "from": number; "strength": number };
export type Value4 = Value4Def0;
export interface Binding { readonly call: { "sailing": { "can_moor": (hull: Arg0_0, ring: Arg0_1, limits: Limits) => Outcome<Value0>; "slot": (leader: Arg1_0, formation: Arg1_1, index: Arg1_2, limits: Limits) => Outcome<Value1>; "steer_to": (hull: Arg2_0, target: Arg2_1, sheet: Arg2_2, limits: Limits) => Outcome<Value2>; "step": (seed: Arg3_0, tick: Arg3_1, hull: Arg3_2, helm: Arg3_3, neighbours: Arg3_4, limits: Limits) => Outcome<Value3>; "weather": (seed: Arg4_0, tick: Arg4_1, limits: Limits) => Outcome<Value4> } }; readonly rawInto: { "sailing": { "can_moor": (dest: Uint8Array, encodedTuple: Uint8Array, limits: Limits) => IntoOutcome; "slot": (dest: Uint8Array, encodedTuple: Uint8Array, limits: Limits) => IntoOutcome; "steer_to": (dest: Uint8Array, encodedTuple: Uint8Array, limits: Limits) => IntoOutcome; "step": (dest: Uint8Array, encodedTuple: Uint8Array, limits: Limits) => IntoOutcome; "weather": (dest: Uint8Array, encodedTuple: Uint8Array, limits: Limits) => IntoOutcome } } }
