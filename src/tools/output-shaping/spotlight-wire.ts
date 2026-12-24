/**
 * Spotlight-compatible wire contract for local tool-output reranking (rfcclub/anima#1090).
 *
 * Request: POST /v1/spotlight, plain JSON or zstd. Response: one finite [0,1] score per original item per question,
 * in input order, duplicates included. Scores are only comparable inside one request.
 */
import { zstdDecompressSync } from "node:zlib";

export const MAX_DECODED_BYTES = 8 * 1024 * 1024;
export const MAX_ITEMS = 50_000;
export const MAX_QUESTIONS = 16;

export interface SpotlightRequest {
  model: string;
  state: { task?: string; commands?: string[]; said?: string; intent?: string };
  source: string;
  items: string[];
  questions: Record<string, { probe: string }>;
  thinking?: string;
}

export interface SpotlightResponse {
  answers: Record<string, { scores: number[] }>;
  usage?: { input_tokens: number };
}

export class SpotlightWireError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SpotlightWireError";
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Decode a request body. zstd is detected by the content-encoding header or by the zstd frame magic number. */
export function decodeSpotlightBody(body: Uint8Array, contentEncoding?: string | null): string {
  const magic = body.length >= 4 && body[0] === 0x28 && body[1] === 0xb5 && body[2] === 0x2f && body[3] === 0xfd;
  const zstd = contentEncoding?.trim().toLowerCase() === "zstd" || magic;
  try {
    if (zstd) {
      return new TextDecoder("utf-8", { fatal: true }).decode(zstdDecompressSync(body, { maxOutputLength: MAX_DECODED_BYTES }));
    }
    if (body.length > MAX_DECODED_BYTES) throw new SpotlightWireError("request body is too large");
    return new TextDecoder("utf-8", { fatal: true }).decode(body);
  } catch (error) {
    if (error instanceof SpotlightWireError) throw error;
    throw new SpotlightWireError(zstd ? "request body is not valid bounded zstd" : "request body is not valid UTF-8");
  }
}

export function parseSpotlightRequest(body: Uint8Array, contentEncoding?: string | null): SpotlightRequest {
  let value: unknown;
  try {
    value = JSON.parse(decodeSpotlightBody(body, contentEncoding));
  } catch (error) {
    if (error instanceof SpotlightWireError) throw error;
    throw new SpotlightWireError("request body is not valid JSON");
  }
  if (!isRecord(value)) throw new SpotlightWireError("request must be an object");
  const { model, state, source, items, questions, thinking } = value;
  if (typeof model !== "string" || model === "") throw new SpotlightWireError("model must be a non-empty string");
  if (!isRecord(state)) throw new SpotlightWireError("state must be an object");
  if (typeof source !== "string") throw new SpotlightWireError("source must be a string");
  if (!Array.isArray(items) || items.length > MAX_ITEMS || !items.every((item) => typeof item === "string")) {
    throw new SpotlightWireError("items must be an array of strings");
  }
  if (!isRecord(questions)) throw new SpotlightWireError("questions must be an object");
  const ids = Object.keys(questions);
  if (ids.length === 0 || ids.length > MAX_QUESTIONS) throw new SpotlightWireError("questions must hold 1..16 entries");
  const parsedQuestions: Record<string, { probe: string }> = {};
  for (const id of ids) {
    const q = questions[id];
    if (!isRecord(q) || typeof q.probe !== "string") throw new SpotlightWireError(`question ${id} needs a string probe`);
    parsedQuestions[id] = { probe: q.probe };
  }
  if (thinking !== undefined && typeof thinking !== "string") throw new SpotlightWireError("thinking must be a string");
  return {
    model,
    state: state as SpotlightRequest["state"],
    source,
    items: items as string[],
    questions: parsedQuestions,
    ...(thinking === undefined ? {} : { thinking }),
  };
}

export function isUnitScore(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1;
}

/** Map a signed diagnostic delta to a bounded (0,1) score. Signed values stay in diagnostics, never on the wire. */
export function boundedScore(delta: number): number {
  if (!Number.isFinite(delta)) return 0;
  return 1 / (1 + Math.exp(-delta));
}

/** Check a response against the request: every question answered, one in-range score per item, in order. */
export function validateSpotlightResponse(request: Pick<SpotlightRequest, "items" | "questions">, value: unknown): SpotlightResponse {
  if (!isRecord(value) || !isRecord(value.answers)) throw new SpotlightWireError("response has no answers");
  const answers: Record<string, { scores: number[] }> = {};
  for (const id of Object.keys(request.questions)) {
    const answer = value.answers[id];
    if (!isRecord(answer) || !Array.isArray(answer.scores)) throw new SpotlightWireError(`missing scores for ${id}`);
    if (answer.scores.length !== request.items.length) throw new SpotlightWireError(`score count mismatch for ${id}`);
    if (!answer.scores.every(isUnitScore)) throw new SpotlightWireError(`invalid score for ${id}`);
    answers[id] = { scores: answer.scores as number[] };
  }
  const usage = isRecord(value.usage) && typeof value.usage.input_tokens === "number" && Number.isFinite(value.usage.input_tokens)
    ? { input_tokens: value.usage.input_tokens }
    : undefined;
  return { answers, ...(usage ? { usage } : {}) };
}
