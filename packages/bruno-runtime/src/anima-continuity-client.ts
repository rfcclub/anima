import { profiles } from "../../identity-runtime/src/continuity-profiles.ts";
import {
  HttpAnimaTenantContinuityClient,
  type ActiveJoinIntent,
  type AnimaContinuityFetcher,
  type RemoteCompileResult,
  type RemoteContinuityPort,
  type RemoteRecallRequest,
  type RemoteRecallResult,
  type RemoteRememberRequest,
  type RemoteRememberResult,
} from "../../identity-runtime/src/index.ts";

export type Fetcher = AnimaContinuityFetcher;

/** Compatibility facade for the configured tenant's fixed tenant continuity client. */
export class HttpStaticContinuityClient implements RemoteContinuityPort {
  private readonly client: HttpAnimaTenantContinuityClient;

  /**
   * `apiToken` is ANIMA's `ANIMA_API_TOKEN` when the core listener requires one.
   * Omitted for a loopback server without a token.
   */
  constructor(origin: string, fetcher: Fetcher = fetch, apiToken?: string) {
    this.client = new HttpAnimaTenantContinuityClient(origin, profiles.static.id, fetcher, apiToken);
  }

  compile(input: ActiveJoinIntent): Promise<RemoteCompileResult> {
    return this.client.compile(input);
  }

  remember(input: RemoteRememberRequest): Promise<RemoteRememberResult> {
    return this.client.remember(input);
  }

  recall(input: RemoteRecallRequest): Promise<RemoteRecallResult> {
    return this.client.recall(input);
  }
}
