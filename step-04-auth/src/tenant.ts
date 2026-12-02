import type { Identity } from "./identity";

/**
 * Every KV key starts with the company and then the user, built ONLY from
 * the verified identity (never from tool input):
 *
 *   org:<orgId>:user:<userId>:note:<noteId>
 *
 * Listing by this prefix can only ever return this user's notes in this company.
 */
export function notesPrefix(identity: Pick<Identity, "orgId" | "userId">): string {
  return `org:${identity.orgId}:user:${identity.userId}:note:`;
}
