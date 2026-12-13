import type { A2AInboxRequest } from "../continuity/mesh-ingress";

/** Only the registered gateway service may stamp a verified sender into a forwarded item. */
const MESH_SERVICE = "mesh-service@local";
const MESH_FROM = /^\[mesh from ([^\]\s]+)\]\n/;

const verifiedSenders = new WeakMap<A2AInboxRequest, string>();

/** A parsed display name, copied object, or claim in the body cannot carry gateway provenance. */
export function verifiedMeshSender(request: A2AInboxRequest): string | undefined {
  return verifiedSenders.get(request);
}

export function parseInboxItem(item: { cursor?: number; conversationId: string; sender: string; content: string; replyTo?: string }): A2AInboxRequest {
  const header = item.sender === MESH_SERVICE ? MESH_FROM.exec(item.content) : null;
  const request: A2AInboxRequest = {
    conversationId: item.conversationId,
    sender: header ? header[1]! : item.sender,
    body: header ? item.content.slice(header[0].length) : item.content,
    ...(item.replyTo ? { replyTo: item.replyTo } : {}),
  };
  if (header && !item.replyTo) verifiedSenders.set(request, header[1]!);
  return request;
}
