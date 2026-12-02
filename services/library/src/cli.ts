/**
 * Site operator commands (F01 FR1). Secrets print once to stdout and are never logged;
 * deliver them to the person through an approved separate channel.
 *
 *   library:cli provision <email> <display name>
 *   library:cli reset <email>
 *   library:cli disable <email> | enable <email>
 *   library:cli rename <email> <display name> | set-email <email> <new email>
 *   library:cli workspace <name> <admin email>
 *   library:cli purge-trash   (queue purges for documents past trash retention)
 */
import { assertEnvironment, createPool, env } from "../../../internal/platform/db.ts";
import * as revisions from "./revisions.ts";
import * as store from "./store.ts";

const [cmd, a, ...rest] = process.argv.slice(2);
const actor: store.Actor = { type: "operator", id: env("PD_OPERATOR", process.env.USER ?? "operator") };
const pool = createPool(env("PD_LIBRARY_DB_URL"));
const webOrigin = env("PD_WEB_ORIGIN", "http://localhost:3000");

try {
  await assertEnvironment(pool, { environment: env("PD_ENVIRONMENT"), installationId: env("PD_INSTALLATION_ID") });
  if (cmd === "provision" && a && rest.length) {
    const r = await store.provisionAccount(pool, { email: a, displayName: rest.join(" ") }, actor);
    console.log(`principal ${r.principalId}\nactivation link (72h): ${webOrigin}/activate#token=${r.activationToken}`);
  } else if (cmd === "reset" && a) {
    console.log(`reset link (1h): ${webOrigin}/activate#token=${await store.issueReset(pool, a, actor)}`);
  } else if ((cmd === "disable" || cmd === "enable") && a) {
    await store.setAccountDisabled(pool, a, cmd === "disable", actor);
    console.log(`${cmd}d ${a}`);
  } else if (cmd === "rename" && a && rest.length) {
    console.log(`principal ${await store.updateAccount(pool, a, { displayName: rest.join(" ") }, actor)} renamed`);
  } else if (cmd === "set-email" && a && rest[0]) {
    console.log(`principal ${await store.updateAccount(pool, a, { email: rest[0] }, actor)} now signs in as ${rest[0]}`);
  } else if (cmd === "purge-trash") {
    console.log(JSON.stringify(await revisions.queuePurges(pool, { type: "service", id: "operator-cli" })));
  } else if (cmd === "workspace" && a && rest[0]) {
    console.log(`workspace ${await store.createWorkspace(pool, a, rest[0], actor)}`);
  } else {
    console.error("usage: provision <email> <name> | reset <email> | disable|enable <email> | rename <email> <name> | set-email <email> <new> | workspace <name> <admin-email> | purge-trash");
    process.exitCode = 2;
  }
} catch (err) {
  console.error(`error: ${(err as Error).message}`);
  process.exitCode = 1;
} finally {
  await pool.end();
}
