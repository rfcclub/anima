import registry from "../../data/github-apps.json";

/**
 * The Git identity the work lane commits under for an agent.
 *
 * A registered App with a bot id commits as its bot user, the same form GitHub gives App-authored commits. Anything
 * else gets the lane's reserved `anima-work@anima.invalid` address. `.invalid` is a reserved TLD, so no account can
 * claim it. Never `<agent>@users.noreply.github.com`: GitHub maps that address to the account with that login.
 */
const WORK_FALLBACK_EMAIL = "anima-work@anima.invalid";

export interface AppRoster { [agent: string]: { appId: number; slug: string; botId?: number } }

export interface CommitIdentity { name: string; email: string }

export function workAuthorIdentity(author: string, apps: AppRoster = registry as AppRoster): CommitIdentity {
  const app = Object.prototype.hasOwnProperty.call(apps, author) ? apps[author] : undefined;
  if (app && /^[a-z0-9-]+$/i.test(app.slug) && Number.isSafeInteger(app.botId) && (app.botId as number) > 0) {
    return { name: `${app.slug}[bot]`, email: `${app.botId}+${app.slug}[bot]@users.noreply.github.com` };
  }
  return { name: author, email: WORK_FALLBACK_EMAIL };
}
