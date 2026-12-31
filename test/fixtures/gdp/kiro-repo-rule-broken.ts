// Negative control for src/work/kiro-repo-rule.ts: every listed repository is taken, public or not.
// gdp: law an opted-in repository is taken: optedIn == true implies result == true
// gdp: law a listed public repository is taken: listed == true and isPublic == true implies result == true
// gdp: law a repository that is not public needs the opt-in: optedIn == false and isPublic == false implies result == false
// gdp: law an unlisted repository is refused without the opt-in: optedIn == false and listed == false implies result == false
export function kiroSlotTakes(listed: boolean, isPublic: boolean, optedIn: boolean): boolean {
  return optedIn || listed;
}
