// Translation helpers resolve every configured language independently.

// groupCounterparts maps each locale in an article group to its own URL.
// Another group that uses the same slug is not a member.
export function groupCounterparts(posts, group) {
  const counterparts = {};
  for (const post of posts) {
    if (post.group === group) counterparts[post.locale] = post.url;
  }
  return counterparts;
}

export function pageCounterparts(locales, pathFor) {
  return Object.fromEntries(locales.map((locale) => [locale, pathFor(locale)]));
}

// alternateMembers lists a real translation group. A single member has no alternates.
export function alternateMembers(counterparts) {
  const members = Object.entries(counterparts || {}).map(([locale, href]) => ({ locale, href }));
  if (members.length < 2) return [];
  members.sort((left, right) => (left.locale < right.locale ? -1 : left.locale > right.locale ? 1 : 0));
  return members;
}
