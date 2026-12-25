// Negative control for src/tools/agent-shell-rules.ts: falls back to the operator's login (2) when no token was
// minted and asks for whatever the installation has, so gdp-wired must refuse.
// gdp: law the credential is the placeholder or the agent's token: result >= 0 and result <= 1
// gdp: law without a minted token there is no login: hasMinted == 0 implies result == 0
export function shellCredential(hasMinted: number, isolated: number): number {
  if (isolated === 1) return 0;
  if (hasMinted !== 1) return 2;
  return 1;
}

// gdp: law a shell never asks for more than read: result >= 0 and result <= 1
export function shellPermissionLevel(granted: number): number {
  return granted;
}
