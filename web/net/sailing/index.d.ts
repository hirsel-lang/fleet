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
export type Value0 = number;
export type Arg1_0 = bigint;
export type Arg1_1 = bigint;
export type Arg1_2Def0 = { "id": number; "x": number; "z": number; "heading": number; "speed": number };
export type Arg1_2 = Arg1_2Def0;
export type Arg1_3Def0 = { "turn": number; "throttle": number };
export type Arg1_3 = Arg1_3Def0;
export type Arg1_4Def0 = { "id": number; "x": number; "z": number; "heading": number; "speed": number };
export type Arg1_4 = Array<Arg1_4Def0>;
export type Value1Def0 = { "id": number; "x": number; "z": number; "heading": number; "speed": number };
export type Value1 = Value1Def0;
export type Arg2_0 = bigint;
export type Arg2_1 = bigint;
export type Value2Def0 = { "from": number; "strength": number };
export type Value2 = Value2Def0;
export interface Binding { readonly call: { "sailing": { "edge_turn": (hull: Arg0_0, limits: Limits) => Outcome<Value0>; "step": (seed: Arg1_0, tick: Arg1_1, hull: Arg1_2, helm: Arg1_3, neighbours: Arg1_4, limits: Limits) => Outcome<Value1>; "weather": (seed: Arg2_0, tick: Arg2_1, limits: Limits) => Outcome<Value2> } }; readonly rawInto: { "sailing": { "edge_turn": (dest: Uint8Array, encodedTuple: Uint8Array, limits: Limits) => IntoOutcome; "step": (dest: Uint8Array, encodedTuple: Uint8Array, limits: Limits) => IntoOutcome; "weather": (dest: Uint8Array, encodedTuple: Uint8Array, limits: Limits) => IntoOutcome } } }
