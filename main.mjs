import { runtime } from "./lib/runtime.mjs";
import { startService, servicePort } from "./lib/service.mjs";

export default async function usageReporting(input, options) {
  runtime.configure(input, options);
  await startService(runtime, servicePort(options));
  return {};
}
