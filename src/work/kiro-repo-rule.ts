/**
 * Which repositories a Kiro work slot takes, kept alone in this file so gdp-wired can read it. Its laws are checked by
 * `__tests__/work/kiro-repo-rule.test.ts`.
 *
 * A repository on the Kiro list is taken when it is public. Sending the code of any other repository to Kiro is the
 * operator's decision, named per repository in the opt-in list; an unreadable visibility counts as not public.
 */
// gdp: law an opted-in repository is taken: optedIn == true implies result == true
// gdp: law a listed public repository is taken: listed == true and isPublic == true implies result == true
// gdp: law a repository that is not public needs the opt-in: optedIn == false and isPublic == false implies result == false
// gdp: law an unlisted repository is refused without the opt-in: optedIn == false and listed == false implies result == false
export function kiroSlotTakes(listed: boolean, isPublic: boolean, optedIn: boolean): boolean {
  return optedIn || (listed && isPublic);
}
