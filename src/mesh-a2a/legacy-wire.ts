// Legacy Mesh delivery wire contract used by ANIMA ingress.
export const PATTERNS = ["work", "investigate", "debate", "direct"] as const;
export type Pattern = (typeof PATTERNS)[number];
export type Role = string;
export type DeliveryKind = "direct" | "broadcast" | "subscription";

export interface MeshEnvelope {
  client_msg_id?: string | null;
  thread_id?: string | null;
  pattern?: Pattern;
  role?: string;
  from_id: string;
  from_platform?: string | null;
  to_id?: string;
  to_platform?: string | null;
  topic?: string | null;
  subject?: string;
  content: string;
  round?: number | null;
  context_only?: boolean;
  include_self?: boolean;
  include_recipients?: string[];
}

export interface MeshMessage {
  id: number;
  client_msg_id: string | null;
  thread_id: string | null;
  pattern: Pattern;
  role: string;
  from_id: string;
  from_platform: string | null;
  to_platform: string | null;
  subject: string;
  content: string;
  round: number | null;
  context_only: boolean;
  created_at: string;
}

export interface MeshDelivery {
  delivery_id: number;
  message_id: number;
  recipient_id: string;
  delivery_kind: DeliveryKind;
  topic: string | null;
  available_at: string;
  claimed_at: string | null;
  claim_expires_at: string | null;
  claim_token: string | null;
  acked_at: string | null;
  failed_at: string | null;
  failure_reason: string | null;
  attempts: number;
  message: MeshMessage;
}
