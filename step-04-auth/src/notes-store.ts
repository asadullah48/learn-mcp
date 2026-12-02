import { env } from "cloudflare:workers";

/**
 * All reads and writes of notes go through this file, so the KV key layout
 * lives in one place. From step 4 every function takes the caller's key
 * prefix (org:<orgId>:user:<userId>:note:, see tenant.ts), so one user can
 * never read or change another user's notes.
 *
 * Why KV and not a variable in memory: Cloudflare runs many copies of this
 * Worker and may start a new one for the next request, so memory is lost.
 * Every copy can read the same KV namespace.
 */

export interface Note {
  id: string;
  title: string;
  body: string;
  tags: string[];
  createdAt: string;
}

/** What we keep in KV metadata, so list_notes needs one call instead of one per note. */
export interface NoteSummary {
  id: string;
  title: string;
  tags: string[];
  createdAt: string;
}

type NoteMetadata = Omit<NoteSummary, "id">;


export async function createNote(prefix: string, input: { title: string; body: string; tags: string[] }): Promise<Note> {
  const note: Note = {
    id: crypto.randomUUID(),
    title: input.title,
    body: input.body,
    tags: input.tags,
    createdAt: new Date().toISOString(),
  };
  const metadata: NoteMetadata = { title: note.title, tags: note.tags, createdAt: note.createdAt };
  await env.NOTES.put(`${prefix}${note.id}`, JSON.stringify(note), { metadata });
  return note;
}

export async function getNote(prefix: string, id: string): Promise<Note | null> {
  return env.NOTES.get<Note>(`${prefix}${id}`, "json");
}

/** Returns true if the note existed. */
export async function deleteNote(prefix: string, id: string): Promise<boolean> {
  const existing = await env.NOTES.get(`${prefix}${id}`);
  if (existing === null) return false;
  await env.NOTES.delete(`${prefix}${id}`);
  return true;
}

export async function listNotes(prefix: string, options: { limit: number; cursor?: string; tag?: string }): Promise<{
  notes: NoteSummary[];
  nextCursor?: string;
}> {
  const page = await env.NOTES.list<NoteMetadata>({
    prefix,
    limit: options.limit,
    cursor: options.cursor,
  });
  let notes: NoteSummary[] = page.keys.map((k) => ({
    id: k.name.slice(prefix.length),
    title: k.metadata?.title ?? "(untitled)",
    tags: k.metadata?.tags ?? [],
    createdAt: k.metadata?.createdAt ?? "",
  }));
  // The tag filter runs on this page only. Fine for a notes demo; a database
  // with an index (step 5) is the right tool for real filtering.
  if (options.tag) notes = notes.filter((n) => n.tags.includes(options.tag!));
  return { notes, nextCursor: page.list_complete ? undefined : page.cursor };
}
