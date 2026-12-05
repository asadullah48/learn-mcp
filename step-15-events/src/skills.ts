import { skillEntry, SkillsExtension, type Skill, type SkillSource } from "@modelcontextprotocol/server/ext/skills";
import { forTenant } from "./db";
import { readPlaybook, renderPlaybookSkill } from "./playbook";
import { SHARED_SKILLS } from "./skills.generated";
import type { TenantContext } from "./tenant";

/**
 * Step 10: Skills over MCP (io.modelcontextprotocol/skills), served with the
 * SDK's own extension. It answers skills/list and skills/get and serves the
 * skill files through resources/read. We decide two things:
 *
 *  1. WHICH skills this caller sees. Everyone gets the shared
 *     monthly-sales-review skill (skills/ folder, no company data in it).
 *     Each company also gets its own company-playbook, built from ITS row in
 *     company_playbooks, found through the tenant context from the token.
 *     The playbook URI is the same for every company, but what it returns
 *     depends on who asks; nothing in a URI can choose another company.
 *  2. The CACHE scope: "private" with ttl 0 on everything, because the list
 *     and the playbook depend on the caller. A shared cache must never hand
 *     company A's playbook to company B.
 *
 * Built per request (like the McpServer itself), so the closure holds only
 * this request's tenant.
 */

const BASE = "skill://";
const PREFIX = "stockroom";
export const SKILL_URIS = {
  monthlyReview: `${BASE}${PREFIX}/monthly-sales-review/SKILL.md`,
  playbook: `${BASE}${PREFIX}/company-playbook/SKILL.md`,
} as const;

interface Built {
  skill: Skill;
  files: Record<string, string>; // full URI -> text
}

async function build(name: string, files: Record<string, string>): Promise<Built> {
  const skill = await skillEntry(`${PREFIX}/${name}`, files, { baseUri: BASE });
  const byUri: Record<string, string> = {};
  for (const [path, text] of Object.entries(files)) byUri[`${BASE}${PREFIX}/${name}/${path}`] = text;
  return { skill, files: byUri };
}

export function createSkills(env: Env, tenant: TenantContext): SkillsExtension {
  // Built at most once per request, on first use.
  let cache: Promise<Built[]> | undefined;
  const all = () =>
    (cache ??= (async () => {
      const shared = await Promise.all(Object.entries(SHARED_SKILLS).map(([name, files]) => build(name, files)));
      // If the database can't answer, still serve the shared skill: log it
      // (tagged with the company) and leave the playbook out this time.
      const playbook = await forTenant(env, tenant, (db) => readPlaybook(db, tenant.orgId)).catch((err: unknown) => {
        console.error(`org:${tenant.orgId} request:${tenant.requestId} playbook read failed:`, err instanceof Error ? err.message : String(err));
        return null;
      });
      // No playbook yet: the skill is not listed at all (nothing to approve).
      // The digest is a hash of the text, so it changes whenever an admin
      // changes the playbook, and the client asks for approval again.
      const own = playbook ? [await build("company-playbook", { "SKILL.md": renderPlaybookSkill(playbook) })] : [];
      return [...shared, ...own];
    })());

  const source: SkillSource = {
    async list() {
      return { skills: (await all()).map((b) => b.skill) };
    },
    async get(uri) {
      return (await all()).find((b) => b.skill.uri === uri)?.skill;
    },
    async read(uri) {
      for (const b of await all()) {
        const text = b.files[uri];
        if (text !== undefined) return { text, mimeType: "text/markdown" };
      }
      return undefined;
    },
  };
  return new SkillsExtension({ source, baseUri: BASE, cacheHint: { ttlMs: 0, cacheScope: "private" } });
}
