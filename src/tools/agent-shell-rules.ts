/**
 * Rules for the GitHub identity an agent shell gets (#1353), kept alone in this file so gdp-wired can read it.
 * Checked by `__tests__/tools/agent-shell-env.test.ts`.
 *
 * `hasMinted`: 1 when a read token of the agent's own App was minted, else 0.
 * `isolated`: 1 when a web-chat tool boundary is active, else 0.
 * Credential: 0 = a placeholder that logs in as nobody, 1 = the agent's own read token. No code stands for the
 * operator's login.
 *
 * Permission levels: 0 = not granted, 1 = read, 2 = write, 3 = admin.
 */
// gdp: law the credential is the placeholder or the agent's token: result >= 0 and result <= 1
// gdp: law without a minted token there is no login: hasMinted == 0 implies result == 0
// gdp: law a web-chat boundary gets no token: isolated == 1 implies result == 0
export function shellCredential(hasMinted: number, isolated: number): number {
  if (isolated === 1) return 0;
  if (hasMinted !== 1) return 0;
  return 1;
}

// gdp: law a shell never asks for more than read: result >= 0 and result <= 1
// gdp: law a permission the installation lacks is not requested: granted == 0 implies result == 0
// gdp: law a granted permission is requested as read: granted >= 1 implies result == 1
export function shellPermissionLevel(granted: number): number {
  if (granted >= 1) return 1;
  return 0;
}
