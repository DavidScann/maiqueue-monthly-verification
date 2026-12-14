import { database, handler } from "./service.ts";
const sql = database(Deno.env.get("SUPABASE_DB_URL")!);
Deno.serve(
  handler(
    sql,
    "https://maiqueue.saltcute.moe",
    undefined,
    fetch,
    Deno.env.get("MAIQUEUE_PROXY_TLS") === "true",
  ),
);
