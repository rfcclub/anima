import registry from "../../data/github-apps.json";

/**
 * The Git identity the work lane commits under for an agent.
 *
 * Never `<agent>@users.noreply.github.com`: GitHub maps that address to the account with that login, so an agent named
 * like a real user (a person, an organization) credits the commit to a stranger. Never `<agent>@anima.local`: the host
 * account's machine address would leak into every work commit (#1013). A registered App commits as its bot user, the
 * same form GitHub gives App-authored commits; anything else gets a reserved `.invalid` address that no account can
 * claim. The lane's own reserved identity (`anima-work@anima.invalid`) is injected by the host environment as the
 * session default, not by this helper.
 */
export interface AppRoster { [agent: string]: { appId: number; slug: string; botId?: number } }

export interface CommitIdentity { name: string; email: string }

export function workAuthorIdentity(author: string, apps: AppRoster = registry as AppRoster): CommitIdentity {
  const app = Object.prototype.hasOwnProperty.call(apps, author) ? apps[author] : undefined;
  if (app && /^[a-z0-9-]+$/i.test(app.slug) && Number.isSafeInteger(app.botId) && (app.botId as number) > 0) {
    return { name: `${app.slug}[bot]`, email: `${app.botId}+${app.slug}[bot]@users.noreply.github.com` };
  }
  const local = author.toLowerCase().replace(/[^a-z0-9-]/g, "-").replace(/^-+|-+$/g, "") || "agent";
  return { name: author, email: `${local}@anima.invalid` };
}
