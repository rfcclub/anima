import registry from "../../data/github-apps.json";

/**
 * The Git identity the work lane commits under for an agent.
 *
 * A registered App commits as its bot user, the same form GitHub gives App-authored commits. Anything else gets a
 * reserved GitHub noreply identity (`<id>@users.noreply.github.com`), which is neutral and cannot be claimed by any
 * real account. The lane's own reserved identity (`anima-work@anima.invalid`) is injected by the host environment,
 * not by this helper. The session default also prevents `<agent>@users.noreply.github.com` and `<agent>@anima.local`
 * from ever being used for unregistered agents.
 */
export interface AppRoster { [agent: string]: { appId: number; slug: string; botId?: number } }

export interface CommitIdentity { name: string; email: string }

export function workAuthorIdentity(author: string, apps: AppRoster = registry as AppRoster): CommitIdentity {
  const app = Object.prototype.hasOwnProperty.call(apps, author) ? apps[author] : undefined;
  if (app && /^[a-z0-9-]+$/i.test(app.slug) && Number.isSafeInteger(app.botId) && (app.botId as number) > 0) {
    return { name: `${app.slug}[bot]`, email: `${app.botId}+${app.slug}[bot]@users.noreply.github.com` };
  }
  const local = author.toLowerCase().replace(/[^a-z0-9-]/g, "-").replace(/^-+|-+$/g, "") || "agent";
  return { name: author, email: `${local}@users.noreply.github.com` };
}
