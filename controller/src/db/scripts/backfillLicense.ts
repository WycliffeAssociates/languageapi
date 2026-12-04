/**
 * One-off backfill for content.license.
 *
 * New renders carry the license on the RepoRendered message (SRP), but repos
 * that never render again after that ships keep license = null. This reads each
 * such repo's manifest.yaml `dublin_core.rights` from WACS and fills the column.
 *
 * Mirrors SRP's rule: a repo with metadata.json is a Scripture Burrito repo and
 * gets no license; rights are trimmed, and blank/missing means null.
 *
 * Only rows whose license is still null are written, so it never overwrites a
 * value a render already set, and it is safe to re-run.
 *
 * Usage:
 *   DATABASE_URL=... pnpm backfill-license            # dry run, prints changes
 *   DATABASE_URL=... pnpm backfill-license --apply    # writes
 *   options: --concurrency=4  --limit=50
 */
import {drizzle} from "drizzle-orm/postgres-js";
import {and, eq, isNull} from "drizzle-orm";
import postgres from "postgres";
import {parse as parseYaml} from "yaml";
import "dotenv/config";
import * as schema from "../schema/schema";

const NAMESPACE = "wacs";

type Target = {
  contentId: string;
  name: string;
  username: string;
  repoName: string;
  repoUrl: string;
};

type Outcome =
  | {kind: "license"; license: string}
  | {kind: "none"; reason: string}
  | {kind: "error"; reason: string};

const args = process.argv.slice(2);
const apply = args.includes("--apply");
const numArg = (flag: string, fallback: number) => {
  const raw = args.find((a) => a.startsWith(`--${flag}=`))?.split("=")[1];
  const n = raw ? Number(raw) : NaN;
  return Number.isInteger(n) && n > 0 ? n : fallback;
};
const concurrency = numArg("concurrency", 4);
const limit = numArg("limit", Number.MAX_SAFE_INTEGER);

// Gitea raw-file API; with no ref it reads the default branch, as SRP does.
async function fetchRaw(t: Target, path: string): Promise<string | null> {
  const origin = new URL(t.repoUrl).origin;
  const url = `${origin}/api/v1/repos/${encodeURIComponent(t.username)}/${encodeURIComponent(t.repoName)}/raw/${path}`;
  const res = await fetch(url);
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`${res.status} ${res.statusText} for ${url}`);
  return res.text();
}

async function resolveLicense(t: Target): Promise<Outcome> {
  try {
    if ((await fetchRaw(t, "metadata.json")) !== null) {
      return {kind: "none", reason: "Scripture Burrito repo (metadata.json)"};
    }
    const manifest = await fetchRaw(t, "manifest.yaml");
    if (manifest === null) return {kind: "none", reason: "no manifest.yaml"};
    const rights = parseYaml(manifest)?.dublin_core?.rights;
    if (typeof rights !== "string" || rights.trim() === "") {
      return {kind: "none", reason: "no dublin_core.rights"};
    }
    return {kind: "license", license: rights.trim()};
  } catch (e) {
    return {kind: "error", reason: e instanceof Error ? e.message : String(e)};
  }
}

async function run() {
  if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is not defined");
  const client = postgres(process.env.DATABASE_URL, {max: 1});
  const db = drizzle(client);

  const targets: Target[] = await db
    .select({
      contentId: schema.content.id,
      name: schema.content.name,
      username: schema.gitRepo.username,
      repoName: schema.gitRepo.repoName,
      repoUrl: schema.gitRepo.repoUrl,
    })
    .from(schema.content)
    .innerJoin(schema.gitRepo, eq(schema.gitRepo.contentId, schema.content.id))
    .where(and(eq(schema.content.namespace, NAMESPACE), isNull(schema.content.license)))
    .orderBy(schema.content.name)
    .limit(limit);

  console.log(`${apply ? "APPLY" : "DRY RUN"}: ${targets.length} content rows with no license`);

  const counts = {updated: 0, none: 0, error: 0};
  let next = 0;
  const worker = async () => {
    while (next < targets.length) {
      const t = targets[next++];
      const outcome = await resolveLicense(t);
      if (outcome.kind !== "license") {
        counts[outcome.kind]++;
        console.log(`${outcome.kind === "error" ? "ERROR" : "skip "} ${t.name}: ${outcome.reason}`);
        continue;
      }
      if (apply) {
        // Re-check null so a render that landed meanwhile wins.
        await db
          .update(schema.content)
          .set({license: outcome.license})
          .where(and(eq(schema.content.id, t.contentId), isNull(schema.content.license)));
      }
      counts.updated++;
      console.log(`${apply ? "set  " : "would"} ${t.name}: ${outcome.license}`);
    }
  };
  await Promise.all(Array.from({length: concurrency}, worker));

  console.log(
    `${apply ? "Updated" : "Would update"} ${counts.updated}, no license ${counts.none}, errors ${counts.error}`,
  );
  await client.end();
  process.exit(counts.error > 0 ? 1 : 0);
}

run().catch((err) => {
  console.error("Backfill failed");
  console.error(err);
  process.exit(1);
});
