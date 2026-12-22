import { runtime } from "./lib/runtime.mjs";

export async function onAttemptStart(event, ctx) {
  await runtime.onAttemptStart(event, ctx);
}

export async function onAttemptFinish(event, ctx) {
  await runtime.onAttemptFinish(event, ctx);
}
