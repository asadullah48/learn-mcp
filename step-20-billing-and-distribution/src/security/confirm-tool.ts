/**
 * Step 16: the confirmation step shared by every destructive tool.
 *
 * A destructive tool calls confirmBeforeActing() first. It returns
 * { proceed: true } only when the user has confirmed THIS exact call;
 * otherwise it returns the result the tool must send back instead:
 *
 *   1. Client supports elicitation (form mode): the first call returns
 *      input_required with a form ("type <word> to confirm") and a sealed
 *      requestState. The client asks the user and retries with the answer
 *      and the state. The SDK's requestState.verify hook (see server.ts) has
 *      already checked signature, expiry, company and user before we get
 *      here; we check purpose, tool, arguments and the typed word.
 *   2. Client without elicitation (the two-call fallback): the first call
 *      returns a summary, the word to type and a sealed confirmationToken.
 *      The model shows the summary, the user types the word, and the second
 *      call sends confirmationToken and confirmWord back.
 *
 * Never ask for a password, token or payment details in a form.
 */
import { acceptedContent, CLIENT_CAPABILITIES_META_KEY, inputRequired, type ServerContext } from "@modelcontextprotocol/server";
import type { RequestStateCodec } from "@modelcontextprotocol/server";
import * as z from "zod";
import {
  checkPayload,
  mintConfirmation,
  openTwoCallToken,
  refuse,
  TTL_SECONDS,
  typedConfirmationMatches,
  type ConfirmationCall,
  type ConfirmationPayload,
  type ConfirmationRefusal,
} from "./confirmation";

/** The answer the elicitation form collects: one short typed word. */
export const ConfirmForm = z.object({
  typed: z.string().max(200).describe("Type the word shown above, exactly, to confirm."),
});

/** The two optional fields every destructive tool accepts for the fallback. */
export const confirmationFields = {
  confirmationToken: z
    .string()
    .max(4096)
    .optional()
    .describe("Only for the second call of a confirmation: the confirmationToken the first call returned, unchanged."),
  confirmWord: z
    .string()
    .max(200)
    .optional()
    .describe("Only for the second call of a confirmation: exactly what the USER typed. Never fill this in yourself."),
};

/** Extra output fields of the fallback's first call. */
export const confirmationOutput = {
  confirmationRequired: z.boolean().optional(),
  summary: z.string().optional(),
  confirmWord: z.string().optional(),
  confirmationToken: z.string().optional(),
  expiresInSeconds: z.number().optional(),
};

export function clientSupportsElicitation(envelope: unknown): boolean {
  const caps = (envelope as Record<string, unknown> | undefined)?.[CLIENT_CAPABILITIES_META_KEY] as
    | { elicitation?: unknown }
    | undefined;
  return Boolean(caps && typeof caps === "object" && caps.elicitation);
}

export interface ConfirmRequest {
  codec: RequestStateCodec<ConfirmationPayload> | null;
  ctx: ServerContext;
  call: ConfirmationCall;
  /** What the user must type. */
  word: string;
  /** Exactly what will happen, in plain words. */
  summary: string;
  /** From the tool's input (two-call fallback only). */
  confirmationToken?: string;
  confirmWord?: string;
  /** Fields the tool's outputSchema requires, for the fallback's first call. */
  previewOutput: Record<string, unknown>;
}

type ToolReturn = Record<string, unknown>;

function refusal(reason: ConfirmationRefusal): { proceed: false; result: ToolReturn } {
  const r = refuse(reason);
  return {
    proceed: false,
    result: { isError: true, content: [{ type: "text", text: r.message }], structuredContent: { refused: reason } },
  };
}

export async function confirmBeforeActing(req: ConfirmRequest): Promise<{ proceed: true } | { proceed: false; result: ToolReturn }> {
  const { codec, ctx, call, word } = req;
  if (!codec) return refusal("not_configured");

  // Round 2 of the elicitation flow: the hook has verified the state already.
  const state = ctx.mcpReq.requestState<unknown>();
  if (state !== undefined) {
    const checked = await checkPayload(state, "elicitation", call);
    if (!checked.ok) return refusal(checked.reason);
    const answer = acceptedContent(ctx.mcpReq.inputResponses, "confirm", ConfirmForm);
    if (!answer) return refusal("declined");
    const expected = (state as ConfirmationPayload).word;
    if (!typedConfirmationMatches(expected, answer.typed)) return refusal("word_mismatch");
    return { proceed: true };
  }

  // Second call of the two-call fallback.
  if (req.confirmationToken !== undefined || req.confirmWord !== undefined) {
    const opened = await openTwoCallToken(codec, ctx, req.confirmationToken, call);
    if (!opened.ok) return refusal(opened.reason);
    if (!typedConfirmationMatches(opened.payload.word, req.confirmWord)) return refusal("word_mismatch");
    return { proceed: true };
  }

  // First call: ask.
  if (clientSupportsElicitation(ctx.mcpReq.envelope)) {
    const requestState = await mintConfirmation(codec, ctx, "elicitation", call, word);
    return {
      proceed: false,
      result: inputRequired({
        inputRequests: {
          confirm: inputRequired.elicit({
            message: `${req.summary} To confirm, type ${word}`,
            requestedSchema: ConfirmForm,
          }),
        },
        requestState,
      }) as unknown as ToolReturn,
    };
  }

  return { proceed: false, result: await twoCallFirstCall(req, codec) };
}

/** The fallback's first call: a summary, the word to type and a sealed token. */
async function twoCallFirstCall(req: ConfirmRequest, codec: RequestStateCodec<ConfirmationPayload>): Promise<ToolReturn> {
  const { ctx, call, word } = req;
  const confirmationToken = await mintConfirmation(codec, ctx, "two-call", call, word);
  return {
    content: [
      {
        type: "text",
        text:
          `${req.summary} Nothing has been changed yet. Show this to the user and ask them to type ${word} to confirm. ` +
          `Only if they do, call this tool again with the same arguments plus confirmationToken (unchanged) and confirmWord (exactly what they typed). ` +
          `The confirmation expires in ${TTL_SECONDS / 60} minutes.`,
      },
    ],
    structuredContent: {
      ...req.previewOutput,
      confirmationRequired: true,
      summary: req.summary,
      confirmWord: word,
      confirmationToken,
      expiresInSeconds: TTL_SECONDS,
    },
  };
}

// ---------- step 20: URL mode (payment and anything sensitive) ----------

export function clientSupportsUrlElicitation(envelope: unknown): boolean {
  const caps = (envelope as Record<string, unknown> | undefined)?.[CLIENT_CAPABILITIES_META_KEY] as
    | { elicitation?: { url?: unknown } }
    | undefined;
  return Boolean(caps?.elicitation && typeof caps.elicitation === "object" && caps.elicitation.url);
}

export interface UrlConfirmRequest extends ConfirmRequest {
  /** Builds the page to open (for example a Stripe Checkout link). Called only when needed. */
  openUrl: () => Promise<string>;
}

/**
 * Like confirmBeforeActing, but the user acts on a page OUTSIDE the chat,
 * because card details must never pass through the model:
 *
 *   1. Client supports URL-mode elicitation: the first call returns
 *      input_required with the page's URL and a sealed requestState (purpose
 *      "url-elicitation", bound to company, user, tool and arguments). The
 *      client asks the user before opening it. The retry says whether the user
 *      agreed: "opened". The payment itself is confirmed later by Stripe's
 *      webhook, never by anything the client sends back.
 *   2. Client without it: the same two-call fallback as every destructive
 *      tool. After the user types the word, "two-call" tells the tool to
 *      build the page and return it as a plain link.
 */
export async function confirmByUrl(
  req: UrlConfirmRequest,
): Promise<{ proceed: "opened" } | { proceed: "two-call" } | { proceed: false; result: ToolReturn }> {
  const { codec, ctx, call } = req;
  if (!codec) return refusal("not_configured");

  const state = ctx.mcpReq.requestState<unknown>();
  if (state !== undefined) {
    const checked = await checkPayload(state, "url-elicitation", call);
    if (!checked.ok) return refusal(checked.reason);
    const answer = (ctx.mcpReq.inputResponses as Record<string, { action?: unknown }> | undefined)?.checkout;
    return answer?.action === "accept" ? { proceed: "opened" } : refusal("declined");
  }

  if (req.confirmationToken !== undefined || req.confirmWord !== undefined) {
    const opened = await openTwoCallToken(codec, ctx, req.confirmationToken, call);
    if (!opened.ok) return refusal(opened.reason);
    if (!typedConfirmationMatches(opened.payload.word, req.confirmWord)) return refusal("word_mismatch");
    return { proceed: "two-call" };
  }

  if (clientSupportsUrlElicitation(ctx.mcpReq.envelope)) {
    const url = await req.openUrl();
    const requestState = await mintConfirmation(codec, ctx, "url-elicitation", call, req.word);
    return {
      proceed: false,
      result: inputRequired({
        inputRequests: { checkout: inputRequired.elicitUrl({ message: req.summary, url }) },
        requestState,
      }) as unknown as ToolReturn,
    };
  }
  return { proceed: false, result: await twoCallFirstCall(req, codec) };
}
