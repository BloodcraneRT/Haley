import { buildApp } from "./app.js";
import { loadConfig } from "./config.js";

const config = loadConfig();
const { app, store, scheduler } = await buildApp({ config });
scheduler.start();

if (!config.apiToken) {
  console.warn("[haley] HALEY_API_TOKEN is not set; the API is open to anyone who can reach it. Set it before exposing Haley.");
}

if (config.sso && !config.recovery && store.linkedAdmins().length === 0) {
  console.warn("[haley] Microsoft sign-in is on, but no admin has a linked Microsoft account, so nobody can manage Haley. Restart with HALEY_RECOVERY=on to link one (see docs/SIGN_IN.md).");
}

await app.listen({ port: config.port, host: config.host });
console.log(`[haley] listening on http://${config.host === "0.0.0.0" ? "localhost" : config.host}:${config.port} (model ${config.model})`);

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    void app.close().then(() => process.exit(0));
  });
}
