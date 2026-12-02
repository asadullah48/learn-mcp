import { env } from "cloudflare:workers";

/**
 * All reads and writes of notes go through this file, so the KV key layout
 * lives in one place. Step 4 changes only the prefix to add the company and user.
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

const PREFIX = "note:";
const noteKey = (id: string) => `${PREFIX}${id}`;

export async function createNote(input: { title: string; body: string; tags: string[] }): Promise<Note> {
  const note: Note = {
    id: crypto.randomUUID(),
    title: input.title,
    body: input.body,
    tags: input.tags,
    createdAt: new Date().toISOString(),
  };
  const metadata: NoteMetadata = { title: note.title, tags: note.tags, createdAt: note.createdAt };
  await env.NOTES.put(noteKey(note.id), JSON.stringify(note), { metadata });
  return note;
}

export async function getNote(id: string): Promise<Note | null> {
  return env.NOTES.get<Note>(noteKey(id), "json");
}

/** Returns true if the note existed. */
export async function deleteNote(id: string): Promise<boolean> {
  const existing = await env.NOTES.get(noteKey(id));
  if (existing === null) return false;
  await env.NOTES.delete(noteKey(id));
  return true;
}

export async function listNotes(options: { limit: number; cursor?: string; tag?: string }): Promise<{
  notes: NoteSummary[];
  nextCursor?: string;
}> {
  const page = await env.NOTES.list<NoteMetadata>({
    prefix: PREFIX,
    limit: options.limit,
    cursor: options.cursor,
  });
  let notes: NoteSummary[] = page.keys.map((k) => ({
    id: k.name.slice(PREFIX.length),
    title: k.metadata?.title ?? "(untitled)",
    tags: k.metadata?.tags ?? [],
    createdAt: k.metadata?.createdAt ?? "",
  }));
  // The tag filter runs on this page only. Fine for a notes demo; a database
  // with an index (step 5) is the right tool for real filtering.
  if (options.tag) notes = notes.filter((n) => n.tags.includes(options.tag!));
  return { notes, nextCursor: page.list_complete ? undefined : page.cursor };
}
