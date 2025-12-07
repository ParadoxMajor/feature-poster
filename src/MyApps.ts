import { Devvit, User } from "@devvit/public-api";

const myAppUsernames = [
  'highlight-feeder',
  'clickerquicker',
  'rapidremover',
];

export const myAppsForm = Devvit.createForm(
  (data) => {
    return {
      fields: [
        {
            type: 'paragraph',
            name: 'overallAppStats',
            label: 'Overall App Stats',
            defaultValue: data.overallAppStats,
            lineHeight: 10,
            disabled: true,
        },
      ],
      title: "My Apps",
      acceptLabel: "OK",
      cancelLabel: "Cancel",
    }
  },
  async ({ values }, context) => {

  }
);

/*Devvit.addMenuItem({
  label: "My Apps",
  location: "subreddit",
  forUserType: "moderator",
  onPress: async (_, context) => {
    const overallAppStats = await buildOverallAppStats(context);
    context.ui.showForm(myAppsForm , {overallAppStats});
  },
});*/

export async function buildOverallAppStats(context: Devvit.Context): Promise<string> {
  let output = '';
  const ONE_WEEK_MS = 7 * 24 * 60 * 60 * 1000;

  for (const appUsername of myAppUsernames) {
    output += (output ? '\n' : '') + `${appUsername}\n`;

    //const appUser = await context.reddit.getUserByUsername(appUsername);
    const moddedSubs = await getModdedSubreddits(context, appUsername);

    for (const subName of moddedSubs) {
      const redisKey = `SEEN_SUB:${subName}`;
      const firstSeenStr = await context.redis.get(redisKey);
      let isNew = false;

      const now = Date.now();

      if (!firstSeenStr) {
        // never seen before → mark new and store timestamp
        isNew = true;
        await context.redis.set(redisKey, now.toString());
      } else {
        const firstSeen = Number(firstSeenStr);
        if (!isNaN(firstSeen) && (now - firstSeen) < ONE_WEEK_MS) {
          // seen but still within 7 days
          isNew = true;
        }
      }

      // fetch subreddit details
      const subreddit = await context.reddit.getSubredditInfoByName(subName);

      output += `  ${subName}${isNew ? ' 🆕' : ''}\n`;
      output += `    ${subreddit.description ?? ''}\n`;
      output += `    ${subreddit.subscribersCount ?? 0}\n`;
    }
  }
  return output;
}

export async function getModdedSubreddits(context: Devvit.Context, username: string) {
  const url = `https://www.reddit.com/user/${username}/moderated_subreddits.json`;
  const res = await fetch(url);

  if (!res.ok) return [];

  const json = await res.json();
  if (!Array.isArray(json)) return [];

  return json.map(s => s.name.replace(/^r\//, ""));
}

/* --- Types & Interfaces --- */
export interface AppStatsGroup {
  groupId: string;
  groupLabel: string;
  items: AppStats[];
}
export interface AppStats {
  appName: string;
  installsToday: number;
  uninstallsToday: number;
  installsThisWeek: number;
  uninstallsThisWeek: number;
  installsThisMonth: number;
  uninstallsThisMonth: number;
  installsThisYear: number;
  uninstallsThisYear: number;
  totalInstalls: number;
  totalUninstalls: number;
  subredditStats: SubredditStats[];
}
export interface SubredditStats {
  subredditName: string;
  subscriberCount: number;
  installDate: Date;
  howLongAgoInstalled: string;
}