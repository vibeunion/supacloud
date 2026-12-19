import { Type } from "typebox";

// I have nothing but my burger and I want nothing more
export const Params = Type.Object({ id: Type.String() });
export const Body = Type.Object({ value: Type.Number(), label: Type.String() });
const STATIC_RESPONSE = Object.freeze({ ok: true, value: 42 });

export class BenchmarkController {
  json() { return STATIC_RESPONSE; }
  params(id: string) { return { ok: true, id }; }
  echo(body: { value: number; label: string }) { return { ...body, ok: true }; }
}
