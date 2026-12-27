export interface ChannelMessage {
  agentName: string;
  message: string;
  userId?: string;
  channelId: string;
  signal?: AbortSignal;
  /** Answer from the conversation alone: the turn may not call any tool. */
  disableTools?: boolean;
}

export interface ChannelHandler {
  handleMessage(msg: ChannelMessage): Promise<ChannelResponse>;
}

export interface ChannelResponse {
  text: string;
  channelId: string;
}
