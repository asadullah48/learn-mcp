// Run with: npm run role:create
//   (for another branch: npm run role:create -- --host <endpoint-id> --env-key <NAME>)
//   (step 7, also write a string for a dedicated database on the same branch:
//    --also-database stockroom_enterprise=CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE_ENTERPRISE)
// A Neon role belongs to the whole branch, so every database on the branch
// uses the same stockroom_app and the same password. Running this again gives
// the role a NEW password, so always write every string you need in one run.
//
// Creates the connector role stockroom_app WITH SQL, as the owner role, and
// writes its connection string into .env. The password is random and is never
// printed.
//
// Why not the Neon console? A role made in the console joins neon_superuser
// and gets BYPASSRLS, CREATEROLE and CREATEDB, so it would skip row-level
// security and could read every table. The owner can't remove those rights
// afterwards ("permission denied to alter role"). A role the owner creates
// with SQL starts with none of them, and the owner can manage it.
import { randomBytes } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import pg from "pg";

const ROLE = "stockroom_app";

function arg(name) {
  const i = process.argv.indexOf(`--${name}`);
  return i > -1 ? process.argv[i + 1] : undefined;
}

const ownerUrl = process.env.MIGRATION_DATABASE_URL;
if (!ownerUrl) {
  console.error("MIGRATION_DATABASE_URL is not set. Put the OWNER connection string in .env.");
  process.exit(1);
}

// Optional: point at another branch by swapping only the endpoint id in the host.
const target = new URL(ownerUrl);
const host = arg("host");
if (host) target.hostname = target.hostname.replace(/^[^.]+/, host);
const envKey = arg("env-key") ?? "CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE";
if (!/^[A-Z][A-Z0-9_]*$/.test(envKey)) {
  console.error("--env-key must look like MY_KEY_NAME.");
  process.exit(1);
}

// Optional second string: same role and password, another database on this branch.
const also = arg("also-database");
let alsoDb, alsoKey;
if (also) {
  [alsoDb, alsoKey] = also.split("=");
  if (!/^[a-z_][a-z0-9_]{0,62}$/.test(alsoDb ?? "") || !/^[A-Z][A-Z0-9_]*$/.test(alsoKey ?? "")) {
    console.error("--also-database must look like my_database=MY_KEY_NAME.");
    process.exit(1);
  }
}

// 32 random bytes, base64url: about 256 bits, no characters that need quoting.
const password = randomBytes(32).toString("base64url");

const client = new pg.Client({ connectionString: target.toString() });
try {
  await client.connect();
  const { rows } = await client.query(
    `select r.rolsuper or r.rolbypassrls or r.rolcreaterole or r.rolcreatedb
            or exists (select 1 from pg_auth_members m where m.member = r.oid) as unsafe
       from pg_roles r where r.rolname = $1`,
    [ROLE],
  );
  if (rows.length && rows[0].unsafe) {
    throw new Error(
      `${ROLE} already exists with extra rights (made in the Neon console?). ` +
        `Delete it in Neon (Roles, the ... menu, Delete) on this branch, then run this again.`,
    );
  }
  // DDL can't take $1 parameters, so quote the password as a literal.
  const pw = client.escapeLiteral(password);
  if (rows.length) {
    // A safe role from an earlier run: give it a new password.
    await client.query(`alter role ${ROLE} with password ${pw}`);
  } else {
    await client.query(
      `create role ${ROLE} with login nosuperuser nobypassrls nocreaterole nocreatedb noreplication password ${pw}`,
    );
  }
} catch (err) {
  console.error(`FAILED ${err.message}`);
  process.exit(1);
} finally {
  await client.end();
}

// Same host, database and options as the owner string, only the user and password change.
const appUrl = new URL(target.toString());
appUrl.username = ROLE;
appUrl.password = password; // base64url: nothing to escape

function writeEnvLine(key, value) {
  const env = readFileSync(".env", "utf8");
  const line = `${key}=${value}`;
  const re = new RegExp(`^${key}=.*$`, "m");
  writeFileSync(".env", re.test(env) ? env.replace(re, () => line) : `${env.replace(/\n?$/, "\n")}${line}\n`);
}

writeEnvLine(envKey, appUrl.toString());
const written = [envKey];
if (alsoDb) {
  const other = new URL(appUrl.toString());
  other.pathname = `/${alsoDb}`;
  writeEnvLine(alsoKey, other.toString());
  written.push(alsoKey);
}

console.log(`${ROLE} ready on ${target.hostname}. Wrote ${written.join(" and ")} to .env (password not shown).`);
