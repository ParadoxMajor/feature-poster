import { Devvit, TriggerContext, type FormField, Comment } from "@devvit/public-api";
import './MyApps';

Devvit.configure({
  redditAPI: true,
  userActions: {
    enabled: true,
  },
  http: true,
});

const DCCOMICS_SUBREDDIT_NAME = "DCcomics";
const DCCOMICS_POST_ID_PROPERTY = "r/" + DCCOMICS_SUBREDDIT_NAME + " Post ID";
const DCCOMICS_LATEST_POST_CHECKED_TIMESTAMP_PROPERTY = "r/" + DCCOMICS_SUBREDDIT_NAME + " Latest Post Timestamp";
const PREVIOUS_QUESTIONS_PROPERTY = "Previous Questions";
const SUPERMAN_LATEST_POST_CHECKED_TIMESTAMP_PROPERTY = "r/Superman Latest Post Timestamp";
const TIMER_STARTED = "Timer Started";
const DEVVIT_TIMEOUT_SECONDS = 30;
const CLEAR_PREVIOUS_QUESTIONS_COMMAND = '<Clear Previous Questions>'
const OPENING_TEXT_PROPERTY = "Opening Text";

Devvit.addMenuItem({
  label: "Create Weekly Post",
  description:
    "Helps prepare and post weekly feature",
  location: "subreddit",
  forUserType: "moderator",
  onPress: async (_, context) => {
    await startPrepare(context);
  },
});

export const enterQuestionsForm = Devvit.createForm(
 (data) => {
    return {
      fields: [
        {
          type: 'paragraph',
          name: 'previousQuestions',
          label: 'Questions',
          lineHeight: 15,
          defaultValue: '',
          helpText: 'On Reddit, search r/' + data.subredditName + ' for "flair:Weekly", sort by new, select as many as desried to go as far back as you want, and paste it in this box',
          disabled: false,
        },
      ],
      title: "Enter Previous Weekly Questions",
      acceptLabel: "Enter",
      cancelLabel: "Cancel",
    }
  },
  async ({ values }, context) => {
    const previousQuestions = extractQuestionsFromPastedListing(values.previousQuestions);
    await startPrepare(context, 2, previousQuestions);
    await context.redis.set(PREVIOUS_QUESTIONS_PROPERTY, JSON.stringify(previousQuestions));
    await context.redis.set(SUPERMAN_LATEST_POST_CHECKED_TIMESTAMP_PROPERTY, JSON.stringify(Date.now()));
  }
);

function extractQuestionsFromPastedListing(raw: string): string[] {
  const questions: string[] = [];

  if(!raw || raw.trim() === '') {
    return questions;
  }

  for (const line of raw.split('\n')) {
    const marker = '] - ';
    const idx = line.indexOf(marker);
    if (idx === -1) continue;

    // Grab everything after "] - "
    let question = line.slice(idx + marker.length).trim();
    if(question.includes(' (self.')) {
      question = question.substring(0, question.indexOf(' (self.'));
    }
    if (question.length > 0) {
      questions.push(question);
    }
  }
  return questions;
}

export async function startPrepare(context: Devvit.Context, attempt = 1, previousQuestions = new Array<string>()) {
  await context.redis.set(TIMER_STARTED, Date.now().toString());
  console.log('-------------------------------------------------------------');
  console.log('Starting New Weekly Post' + (attempt > 1 ? ' (attempt ' + attempt + ')' : ''));

  if(previousQuestions.length === 0) {
    const questionValue = await context.redis.get(PREVIOUS_QUESTIONS_PROPERTY);
    previousQuestions = questionValue ? JSON.parse(questionValue) : [];
    if(previousQuestions.length === 0) {
      context.ui.showForm(enterQuestionsForm, {'subredditName' : context.subredditName || ''});
      return;
    }
    else {
      previousQuestions = await checkForNewPreviousQuestions(context, previousQuestions);
    }
  }

  const latestWeeklyDCComicsPost = await findLatestWeeklyDCComicsPost(context);
  context.ui.showForm(prepareWeeklyPost, {latestWeeklyDCComicsPost, previousQuestions});
}

export const prepareWeeklyPost = Devvit.createForm(
  (data) => {
    return {
      fields: [
        {
          type: 'string',
          name: 'questionOfTheWeek',
          label: 'Question of the Week',
          helpText:
            'Enter the question of the week here' +
            (data.questionFilter || data.questionFilter === '' ? ' when done filtering' : ''),
          defaultValue: '',
        },
        {
          type: 'string',
          name: 'previousQuestionFilter',
          label: 'Previous Question Filter',
          helpText: 'Enter keyword and press Prepare to filter',
          defaultValue: data.questionFilter ? data.questionFilter : '',
        },
        {
          type: 'paragraph',
          name: 'previousQuestions',
          label: 'Previous Questions of the Week',
          lineHeight: 4,
          defaultValue: formatQuestionsString(data.previousQuestions),
          disabled: true,
        },
        {
          type: 'paragraph',
          name: 'latestDCComicsPost',
          label: 'Latest r/DCComics Post',
          lineHeight: 2,
          defaultValue: `${data.latestWeeklyDCComicsPost.title}`,
          helpText: 'If this is correct, press "Prepare"',
          disabled: true,
        },
      ],
      title: 'Prepare Weekly Post',
      acceptLabel: 'Prepare',
      cancelLabel: 'Cancel',
    };
  },
  async ({ values }, context) => {
    const weeklylatestWeeklyDCComicsPostId =
      (await context.redis.get(DCCOMICS_POST_ID_PROPERTY)) || '';

    //
    // ──────────────────────────────────────────────────────────
    //   1. Handle "previous questions" behavior
    // ──────────────────────────────────────────────────────────
    //
    if (!values.questionOfTheWeek) {
      if (values.previousQuestionFilter === CLEAR_PREVIOUS_QUESTIONS_COMMAND) {
        await context.redis.del(PREVIOUS_QUESTIONS_PROPERTY);
        console.log('Deleted previously saved questions. Reopen to enter again');
        context.ui.showToast({
          text: 'Deleted previously saved questions',
          appearance: 'success',
        });
        return;
      }

      const enteredFilter = values.previousQuestionFilter ?? '';
      const weeklyPost = await context.reddit.getPostById(
        weeklylatestWeeklyDCComicsPostId
      );

      const previousQuestions = values.previousQuestions
        .split('\n')
        .filter((q: string) =>
          q.toLowerCase().includes(enteredFilter.toLowerCase())
        );

      context.ui.showForm(prepareWeeklyPost, {
        latestWeeklyDCComicsPost: {
          title: weeklyPost.title,
          id: weeklyPost.id,
          author: weeklyPost.authorName,
          datePost: weeklyPost.createdAt.toLocaleString(),
        },
        previousQuestions,
        questionFilter: values.previousQuestionFilter,
      });
      return;
    }

    //
    // ──────────────────────────────────────────────────────────
    //   2. Process Superman-priority comments for each category
    // ──────────────────────────────────────────────────────────
    //
    const supermanKeywords = getSupermanKeywords();
    const { categoryMap, categoryOrder } = await getCategoryMap(
      context,
      weeklylatestWeeklyDCComicsPostId
    );

    // Fetch comments once, not per category
    const allComments: Comment[] = await fetchAllCommentsForPost(context, weeklylatestWeeklyDCComicsPostId);

    const commentsById = mapCommentsById(allComments, categoryMap);

    //console.log('categoryMap:', categoryMap);
    //console.log('categoryOrder:', categoryOrder);
    //console.log('allComments.length:', allComments.length);
    //console.log('commentsById:', commentsById);
    //console.log('supermanKeywords:', supermanKeywords);

    const finalOutput = buildCategoryCommentOutput({
      categoryMap,
      categoryOrder,
      commentsById,
      supermanKeywords,
    });

    //
    // ──────────────────────────────────────────────────────────
    //   3. Build UI / post body / return data
    // ──────────────────────────────────────────────────────────
    //
    /* --- Mapping to UI WeeklyItem --- */
    const weeklyItems: WeeklyItemGroup[] = Object.entries(finalOutput).map(
      ([categoryId, groupItems]) => ({
        groupId: categoryId,
        groupLabel: categoryId,
        items: groupItems
          .map(item => {
            const text = item.cleanedText ?? item.text;

            const strength = getStrengthForItem(text, supermanKeywords); // 'strong' | 'medium' | 'weak'

            return {
              itemId: item.commentId,
              text,
              defaultValue: text,
              strong: strength === 'strong',
              medium: strength === 'medium',
              weak: strength === 'weak',
              imageUrls: item.imageUrls ?? [],
            };
          })
          // sort strong → medium → weak
          .sort((a, b) => {
            const getRank = (item: typeof a) =>
              item.strong ? 1 : item.medium ? 2 : item.weak ? 3 : 4;
            return getRank(a) - getRank(b);
          }),
      })
    );

    // Compute select options from first line text of top category items
    const topCategoryGroup = weeklyItems[0]; // first group
    const previewImageOptions = topCategoryGroup.items
      .map(item => {
        const firstLine = (item.text || '').split('\n')[0];
        const match = firstLine.match(/\[([^\]]+)\]\([^\)]+\)/);
        if (!match) return null;
        const labelText = match[1].replace(/\*+/g, '').trim();
        return { label: labelText, value: labelText };
      })
      .filter(Boolean) as { label: string; value: string }[];

    const weekStart = values.latestDCComicsPost.substring(values.latestDCComicsPost.lastIndexOf('[')+1, 
                          values.latestDCComicsPost.lastIndexOf('-')).trim();
    let openingText = await context.redis.get(OPENING_TEXT_PROPERTY);
    if(openingText) {
      openingText = openingText.replace('{question}', values.questionOfTheWeek);
    }

    // And call showForm
    context.ui.showForm(reviewPostDetails, {
      'postTitle': `This week in SUPER Comics Discussion [${weekStart}] - ${values.questionOfTheWeek}`,
      'openingText': openingText || '',
      'previewImageOptions': previewImageOptions,
      'weeklyItemFields': JSON.stringify(buildWeeklyItemReviewFields((weeklyItems))),
    });
  }
);

function buildWeeklyItemReviewFields(weeklyItems: WeeklyItemGroup[]): FormField[] {
  return weeklyItems
    .filter(group => group.items.length > 0) // remove empty groups
    .map(group => ({
      type: "group" as const,
      label: group.groupLabel,
      fields: group.items.map(item => ({
        type: "paragraph" as const,
        name: `item_${group.groupId}_${item.itemId}`,
        label:
          (item.strong ? "🔥 STRONG — " : "") +
          (item.medium ? "⚡ MEDIUM — " : "") +
          (item.weak ? "⚠️ WEAK — " : ""),
        defaultValue: item.text,
        lineHeight: 8,
      })),
    }));
}

function getStrengthForItem(itemText: string, keywords: string[]): 'strong' | 'medium' | 'weak' {
  const lines = itemText.split('\n').map(l => l.trim());
  const titleLine = lines[0] ?? '';
  const bodyLines = lines.slice(1).join(' ');

  // Strong: keyword in title line
  if (keywords.some(k => titleLine.toLowerCase().includes(k.toLowerCase()))) return 'strong';

  // Medium: keyword in body text
  if (keywords.some(k => bodyLines.toLowerCase().includes(k.toLowerCase()))) return 'medium';

  // Weak: likely attribution or other references
  const attributionPattern = /\b(by|writer|artist|supergirl|martian manhunter|etc)\b/i;
  if (attributionPattern.test(bodyLines)) return 'weak';

  // Default fallback
  return 'medium';
}

async function fetchAllCommentsForPost(
  context: Devvit.Context,
  postId: string
): Promise<Comment[]> {
  const comments = await context.reddit
    .getComments({
      postId,
      sort: 'old',
    })
    .all();

  return comments as Comment[];
}

// Map comments by ID and attach category info
function mapCommentsById(
  comments: Comment[],
  categoryMap: Map<string, string[]>
): Map<string, CommentWithBody> {
  const map = new Map<string, CommentWithBody>();

  for (const c of comments) {
    // Determine the category for this comment
    let categoryId: string | undefined;
    for (const [cat, ids] of categoryMap.entries()) {
      if (ids.includes(c.id)) {
        categoryId = cat;
        break;
      }
    }

    map.set(c.id, {
      commentId: c.id,
      categoryId: categoryId ?? 'Uncategorized',
      categoryLabel: categoryId ?? 'Uncategorized',
      text: c.body ?? '',
      body: c.body,
      // title is undefined for comments; only posts have titles
      title: undefined,
      cleanedText: cleanBrokenLinks(c.body),
    });
  }

  return map;
}

function parseMarkdown(text: string): string {
  return text.replace(/\*\*|\*/g, '').trim();
}

/* --- Types & Interfaces --- */
export interface CommentMatchInfo {
  commentId: string;
  categoryId: string;
  categoryLabel: string;
  text: string;
  cleanedText?: string;
  strength: 'strong' | 'medium' | 'weak' | null;
  imageUrls?: string[];
  titleMatches?: KeywordMatch[];
  bodyMatches?: KeywordMatch[];
  creatorMatches?: KeywordMatch[];
}

export interface CommentWithBody {
  commentId: string;
  categoryId: string;
  categoryLabel: string;
  text: string;
  cleanedText?: string;
  title?: string;
  body?: string;
}

export interface KeywordMatch {
  keyword: string;
  strength: 'strong' | 'medium' | 'weak';
}

export interface WeeklyItem {
  itemId: string;
  text: string;
  defaultValue: string;
  strong: boolean,
  medium: boolean,
  weak: boolean,
  imageUrls?: string[]; 
}

export interface WeeklyItemGroup {
  groupId: string;
  groupLabel: string;
  items: WeeklyItem[];
}

export interface ReviewFormInput {
  postTitle: string;
  openingText: string;
  weeklyItems: WeeklyItemGroup[];
  previewImageOptions: { label: string; value: string }[]; 
}

/* --- Build category comment output with three levels of strength --- */
function buildCategoryCommentOutput({
  categoryMap,
  categoryOrder,
  commentsById,
  supermanKeywords,
  creatorKeywords = [],
}: {
  categoryMap: Map<string, string[]>;
  categoryOrder: string[];
  commentsById: Map<string, CommentWithBody>;
  supermanKeywords: string[];
  creatorKeywords?: string[];
}): Record<string, CommentMatchInfo[]> {
  const output: Record<string, CommentMatchInfo[]> = {};

  for (const category of categoryOrder) {
    const ids = categoryMap.get(category) || [];
    const categoryComments = ids
      .map((id) => commentsById.get(id))
      .filter((c): c is CommentWithBody => c != null);

    const matches: CommentMatchInfo[] = [];

    for (const comment of categoryComments) {
      const text = comment.cleanedText ?? comment.text;

      // --- compute keyword matches ---
      const titleMatches: KeywordMatch[] = supermanKeywords
        .filter((kw) => comment.title?.toLowerCase().includes(kw.toLowerCase()))
        .map((kw) => ({ keyword: kw, strength: 'strong' }));

      const bodyMatches: KeywordMatch[] = supermanKeywords
        .filter((kw) => comment.body?.toLowerCase().includes(kw.toLowerCase()))
        .map((kw) => ({ keyword: kw, strength: 'strong' }));

      const creatorMatches: KeywordMatch[] = creatorKeywords
        .filter((kw) => text.toLowerCase().includes(kw.toLowerCase()))
        .map((kw) => ({ keyword: kw, strength: 'weak' }));

      if (!titleMatches.length && !bodyMatches.length && !creatorMatches.length) continue;

      // --- determine strength ---
      let strength: 'strong' | 'medium' | 'weak' | null = null;
      if (titleMatches.length) strength = 'strong';
      else if (bodyMatches.length) strength = 'medium';
      else if (creatorMatches.length) strength = 'weak';

      matches.push({
        commentId: comment.commentId,
        categoryId: comment.categoryId,
        categoryLabel: comment.categoryLabel,
        text,
        cleanedText: comment.cleanedText,
        strength,
        imageUrls: extractImageUrls(comment.body ?? ''),
        titleMatches,
        bodyMatches,
        creatorMatches,
      });
    }

    // --- sort by strength: strong > medium > weak ---
    const order = { strong: 0, medium: 1, weak: 2, null: 3 };
    matches.sort((a, b) => order[a.strength ?? 'null'] - order[b.strength ?? 'null']);

    output[category] = matches;
  }

  return output;
}

// --- Extract image URLs from markdown ---
function extractImageUrls(text: string): string[] {
  const regex = /\[.*?\]\((https?:\/\/[^\s)]+)\)/g;
  const urls: string[] = [];
  let match;
  while ((match = regex.exec(text)) !== null) {
    urls.push(match[1]);
  }
  return urls;
}

function groupMatchesByCategory(matchesByCategory: Record<string, CommentMatchInfo[]>) {
  const categories: Record<string, { label: string; items: CommentMatchInfo[] }> = {};

  for (const [categoryId, items] of Object.entries(matchesByCategory)) {
    if (!categories[categoryId]) {
      categories[categoryId] = { label: categoryId, items: [] };
    }
    categories[categoryId].items.push(...items);
  }

  return categories;
}

function getOrderedMatchesForComment(
  body: string,
  keywords: string[]
): { titleMatches: KeywordMatch[]; bodyMatches: KeywordMatch[] } {
  const lines = body.split('\n');
  const rawTitleLine = lines.find((l) => l.trim().length > 0) ?? '';
  const titleLine = rawTitleLine.toLowerCase();
  const rest = lines.slice(1).join('\n').toLowerCase();

  const seen = new Set<string>();
  const titleMatches: KeywordMatch[] = [];
  const bodyMatches: KeywordMatch[] = [];

  // 1) STRONG → appears in title
  for (const keyword of keywords) {
    const kLower = keyword.toLowerCase();
    if (titleLine.includes(kLower)) {
      seen.add(keyword);
      titleMatches.push({ keyword, strength: 'strong' });
    }
  }

  // Cleanup version for better medium hit detection
  const bodyWithoutCredits = rest.replace(
    /\b(by (writer|artist) [^()]+)\(([^)]*)\)/gi,
    '$1'
  );

  for (const keyword of keywords) {
    if (seen.has(keyword)) continue;

    const kLower = keyword.toLowerCase();

    // 2) MEDIUM → appears in cleaned body (actual content)
    if (bodyWithoutCredits.includes(kLower)) {
      seen.add(keyword);
      bodyMatches.push({ keyword, strength: 'medium' });
      continue;
    }

    // 3) WEAK → appears somewhere in body (less reliable)
    if (rest.includes(kLower)) {
      seen.add(keyword);
      bodyMatches.push({ keyword, strength: 'weak' });
      continue;
    }
  }

  return { titleMatches, bodyMatches };
}

function buildPostText(finalOutput: Record<string, CommentMatchInfo[]>) {
  let out = '';

  for (const category of Object.keys(finalOutput)) {
    const items = finalOutput[category];
    if (items.length === 0) continue;
    out += `# ${category}\n`;

    for (const item of items) {
      // Use item.cleanedText first, then text
      out += `${item.cleanedText ?? item.text}\n\n`;
    }
  }

  return out.trim();
}

function cleanBrokenLinks(text: string): string {
  // 1. Remove empty preview links
  text = text.replace(/\[Preview\]\(\s*\)/g, '');

  // 2. Replace broken title links with just the text
  text = text.replace(/\[([^\]]+?)\]\(\s*\)/g, '$1');

  // Keep original spacing and line breaks
  return text;
}

export function formatQuestionsString(previousQuestions: Array<string>) : string {
  if(!previousQuestions) return '';
  const hasMatch = previousQuestions.length > 0 && 
                 (previousQuestions[0].match(/^\d+\. /)?.length ?? 0) > 0;
  if(hasMatch) {
    return previousQuestions.join('\n');
  }
  return previousQuestions.map((q:string, i:number) => `${i + 1}. ${q}`) .join('\n');
}

export async function getCategoryMap(
  context: Devvit.Context,
  weeklyPostId: string
): Promise<{ categoryMap: Map<string, string[]>; categoryOrder: string[] }> {
  const weeklyPost = await context.reddit.getPostById(weeklyPostId);
  const body = weeklyPost.body ?? '';
  const lines = body.split('\n');

  const categoryMap = new Map<string, string[]>();
  const categoryOrder: string[] = [];

  const normalizeCategory = (raw: string): string => {
    const trimmed = raw.trim();
    if (trimmed === 'DC and Imprints') return 'Comic Singles';
    if (trimmed === 'Trade Collections') return 'Trades';
    if (trimmed === 'TV Shows' || trimmed === '#TV Shows') return 'TV';
    return trimmed;
  };

  let currentCategory: string | null = null;

  for (const line of lines) {
    const trimmed = line.trim();

    if (trimmed.startsWith('#') && !trimmed.startsWith('##')) {
      let heading = trimmed.replace(/^#+\s*/, '');
      const linkIdx = heading.indexOf('[](');
      if (linkIdx !== -1) heading = heading.slice(0, linkIdx).trim();

      const cat = normalizeCategory(heading);
      currentCategory = cat;

      if (!categoryMap.has(cat)) {
        categoryMap.set(cat, []);
        categoryOrder.push(cat); // record order here
      }
      continue;
    }

    if (currentCategory && trimmed.startsWith('* [')) {
      const openParen = trimmed.indexOf('](');
      const closeParen = trimmed.indexOf(')', openParen + 2);
      if (openParen === -1 || closeParen === -1) continue;

      const url = trimmed.slice(openParen + 2, closeParen);
      const parts = url.split('/');
      const lastNonEmpty = [...parts].reverse().find((p) => p.length > 0);
      if (!lastNonEmpty) continue;

      const list = categoryMap.get(currentCategory)!;
      list.push('t1_' + lastNonEmpty);
    }
  }

  return { categoryMap, categoryOrder };
}

function computeCommentPriority(
  titleMatches: KeywordMatch[],
  bodyMatches: KeywordMatch[],
  keywords: string[]
): number {
  // Strong matches in title are top priority
  if (titleMatches.length) {
    return keywords.indexOf(titleMatches[0].keyword);
  }
  // Weak matches in body come after
  if (bodyMatches.length) {
    return keywords.length + keywords.indexOf(bodyMatches[0].keyword);
  }
  return Number.MAX_SAFE_INTEGER; // no match
}

function orderCommentsByKeywordPriority(
  comments: CommentMatchInfo[],
  keywords: string[]
): CommentMatchInfo[] {
  return comments.sort((a, b) => {
    const aPriority = computeCommentPriority(a.titleMatches ?? [], a.bodyMatches ?? [], keywords);
    const bPriority = computeCommentPriority(b.titleMatches ?? [], b.bodyMatches ?? [], keywords);
    return aPriority - bPriority;
  });
}

export function isTopLevel(comment: Comment): boolean {
  // parentId is `t1_...` (comment) or `t3_...` (post)
  return comment.parentId.startsWith('t3_');
}

export async function isTimeRemaining(context: Devvit.Context | TriggerContext): Promise<boolean> {
  const startTime = await context.redis.get(TIMER_STARTED);
  if(!startTime) return false;
  return Number.parseInt(startTime) + (DEVVIT_TIMEOUT_SECONDS * 1000 * .9) < Date.now();
}

export async function findLatestWeeklyDCComicsPost(
  context: Devvit.Context | TriggerContext,
  maxPosts: number = 200
): Promise<{ title: string; id: string; author: string; datePost: string }> {

  console.log("DCcomics: scanning for weekly post");

  const ID_KEY = DCCOMICS_POST_ID_PROPERTY;
  const TS_KEY = DCCOMICS_LATEST_POST_CHECKED_TIMESTAMP_PROPERTY;

  // Load last known weekly post
  const lastKnownId = await context.redis.get(ID_KEY);
  const lastKnown =
    lastKnownId ? await context.reddit.getPostById(lastKnownId) : null;

  // Load last checked timestamp safely
  const lastCheckedStr = await context.redis.get(TS_KEY);
  let lastChecked: Date;
  if (lastCheckedStr) {
    const parsed = new Date(lastCheckedStr);
    if (isNaN(parsed.getTime())) {
      console.warn("Invalid lastChecked in Redis:", lastCheckedStr, "Using fallback 2 weeks ago");
      lastChecked = new Date(Date.now() - 14 * 24 * 60 * 60 * 1000);
    } else {
      lastChecked = parsed;
    }
  } else {
    lastChecked = new Date(Date.now() - 14 * 24 * 60 * 60 * 1000);
  }

  console.log("DCcomics: lastChecked =", lastChecked.toISOString());

  const listing = context.reddit.getNewPosts({ subredditName: "DCcomics" });

  let scanned = 0;
  let firstPostProcessed = false;

  for await (const post of listing) {
    scanned++;
    if (scanned > maxPosts) {
      console.log("DCcomics: hit MAX_POSTS, stopping scan.");
      break;
    }

    const createdAt = new Date(post.createdAt);
    if (isNaN(createdAt.getTime())) {
      console.warn("Skipping post with invalid createdAt:", post.id, post.createdAt);
      continue;
    }

    if (!firstPostProcessed) {
      await context.redis.set(TS_KEY, createdAt.toISOString());
      firstPostProcessed = true;
    }

    if (createdAt < lastChecked) break;

    if (
      post.flair?.text?.toLowerCase() !== "r/dccomics" ||
      !post.title.startsWith("Weekly Discussion Thread:")
    ) {
      continue;
    }

    console.log("DCcomics: found weekly post", post.id);
    await context.redis.set(ID_KEY, post.id);

    return {
      title: post.title,
      id: post.id,
      author: post.authorName,
      datePost: createdAt.toLocaleString(),
    };
  }

  console.log("DCcomics: no new post found, returning last known.");
  return lastKnown
    ? {
        title: lastKnown.title,
        id: lastKnown.id,
        author: lastKnown.authorName,
        datePost: lastKnown.createdAt.toLocaleString(),
      }
    : { title: "", id: "", author: "", datePost: "" };
}

export async function checkForNewPreviousQuestions(
  context: Devvit.Context | TriggerContext,
  previousQuestions: string[] = [],
  maxPosts: number = 200
): Promise<string[]> {

  const SUBREDDIT = "Superman";
  const TS_KEY = SUPERMAN_LATEST_POST_CHECKED_TIMESTAMP_PROPERTY;

  console.log("Finding previous questions from r/Superman");

  const listing = context.reddit.getNewPosts({ subredditName: SUBREDDIT });

  // safe last-checked timestamp
  const lastEntryRaw = await context.redis.get(TS_KEY);
  let lastEntryTime: number;
  if (lastEntryRaw) {
    const parsed = Number(lastEntryRaw);
    if (isNaN(parsed)) {
      console.warn("Invalid lastEntryTime in Redis:", lastEntryRaw, "Using 0");
      lastEntryTime = 0;
    } else {
      lastEntryTime = parsed;
    }
  } else {
    lastEntryTime = 0;
  }

  let maxTimestamp = lastEntryTime;
  let scanned = 0;
  let firstPostProcessed = false;

  const questions: string[] = [];

  for await (const post of listing) {
    scanned++;
    if (scanned > maxPosts) {
      console.log("Superman: hit MAX_POSTS, stopping scan.");
      break;
    }

    const createdAt = new Date(post.createdAt);
    if (isNaN(createdAt.getTime())) {
      console.warn("Skipping post with invalid createdAt:", post.id, post.createdAt);
      continue;
    }

    if (!firstPostProcessed) {
      await context.redis.set(TS_KEY, createdAt.getTime().toString());
      firstPostProcessed = true;
    }

    // stop only if post is older than last processed
    if (createdAt.getTime() < lastEntryTime) break;

    if (post.flair?.text?.toLowerCase() !== "weekly") continue;
    if (!post.title.includes("] - ")) continue;

    const question = post.title.substring(post.title.indexOf("] - ") + 4);
    questions.unshift(question);

    if (createdAt.getTime() > maxTimestamp) {
      maxTimestamp = createdAt.getTime();
    }

    // optional: stop if out of time
    if (!(await isTimeRemaining(context))) break;
  }

  await context.redis.set(TS_KEY, maxTimestamp.toString());

  return [...previousQuestions, ...questions];
}

export const reviewPostDetails = Devvit.createForm(
  (data: {
    postTitle?: string;
    openingText?: string;
    previewImageOptions?: { label: string; value: string }[];
    weeklyItemFields?: string; 
  }) => {
    const previewOptions = data.previewImageOptions ?? [];
    const weeklyItemFields = data.weeklyItemFields
      ? (JSON.parse(data.weeklyItemFields) as FormField[])
      : [];

    const fields: FormField[] = [
      {
        type: "string",
        name: "postTitle",
        label: "Post Title",
        defaultValue: data.postTitle ?? "",
      },
      {
        type: "paragraph",
        name: "openingText",
        label: "Opening Text",
        defaultValue: data.openingText ?? "",
        lineHeight: 8,
      },
      ...(previewOptions.length
        ? [
            {
              type: "select",
              name: "previewImage",
              label: "Choose Preview Image",
              helpText: "Select which title to use for the preview",
              options: previewOptions,
              multiSelect: false,
              defaultValue: [previewOptions[0]?.value ?? ""],
            } as FormField,
          ]
        : []),

      // Display weekly item paragraphs/groups ONLY
      ...weeklyItemFields,
      {
        type: 'boolean',
        name: 'postAsApp',
        label: 'Post as App?',
        defaultValue: false,
      },
    ];

    return {
      title: "Review Weekly Post Items",
      acceptLabel: "Submit Post",
      cancelLabel: "Cancel",
      fields,
    };
  },

  async ({ values }, context) => {
    //
    // 1. Rebuild weeklyGroups from edited form values
    //
    const weeklyGroups: WeeklyItemGroup[] = [];

    for (const [key, value] of Object.entries(values)) {
      if (!key.startsWith("item_")) continue;

      // item_{groupId}_{itemId}
      const [, groupId, itemId] = key.split("_");

      let group = weeklyGroups.find((g) => g.groupId === groupId);
      if (!group) {
        group = { groupId, groupLabel: groupId, items: [] };
        weeklyGroups.push(group);
      }
      group.items.push({
        itemId,
        text: value as string,
        defaultValue: value as string,
        strong: false,
        medium: false,
        weak: false,
        imageUrls: [],
      });
    }

    // Remove empty groups (just in case)
    const nonEmptyGroups = weeklyGroups.filter((g) => g.items.length > 0);

    //
    // 2. Handle preview image reorder on EDITED data
    //
    const selectedPreview = (values.previewImage as string[] | undefined)?.[0];

    if (selectedPreview && nonEmptyGroups.length > 0) {
      const top = nonEmptyGroups[0];

      const selectedIndex = top.items.findIndex((item) => {
        const firstLine = (item.text || "").split("\n")[0];
        const match = firstLine.match(/\[([^\]]+)\]\([^)]+\)/);
        const labelText = match ? match[1].replace(/\*+/g, "").trim() : "";
        return labelText === selectedPreview;
      });

      if (selectedIndex > 0) {
        const [selected] = top.items.splice(selectedIndex, 1);
        top.items.unshift(selected);
      }
    }

    //
    // 3. Build final post body
    //
    const postTitle = values.postTitle as string;
    let openingText = values.openingText as string;

    const fullPostText = buildFullPostText(openingText, nonEmptyGroups);

    const question = postTitle.substring(postTitle.lastIndexOf("-") + 1).trim();
    openingText = openingText.replace(question, "{question}");
    await context.redis.set(OPENING_TEXT_PROPERTY, openingText);

    /*console.log("FINAL TITLE:", postTitle);
    console.log("FINAL POST:", postTitle);
    const chunkSize = 1000;
    for (let i = 0; i < fullPostText.length; i += chunkSize) {
      console.log(fullPostText.slice(i, i + chunkSize));
    }*/
    try {
      const post = await context.reddit.submitPost({
        subredditName: context.subredditName || '',
        title: postTitle,
        text: fullPostText,
        runAs: values.postAsApp ? 'APP' : "USER",
      });
      console.log('✅ Post Successful! ' + post.title);
      context.ui.showForm(whatNextForm, {
                  'communityHomeTitle': postTitle.substring('This week in '.length),
                  'questionOfTheWeek':  question,
                  'postURL': post.url,
                });
    }
    catch(error) {
      console.log('❎ Post Failed!', error);
      let message: string;
      if (error instanceof Error) {
        message = error.message;
      } else if (typeof error === 'object') {
        message = JSON.stringify(error);
      } else {
        message = String(error);
      }
      context.ui.showForm(errorForm, {'error': JSON.stringify(message),});
    }
  }
);

function buildFullPostText(openingText: string, weeklyGroups: WeeklyItemGroup[]): string {
  let postText = openingText + "\n\n";

  for (const group of weeklyGroups) {
    if (!group.items.length) continue;
    postText += `# ${group.groupLabel}\n\n`;

    for (const item of group.items) {
      postText += `${item.text}\n\n`;
    }
  }

  return postText.trim();
}

export const whatNextForm = Devvit.createForm(
  (data) => {
    const discordAnnouncement = "**Question of the Week:** [" + data.questionOfTheWeek + "](" + data.postURL + ")\nDiscuss this week's comics and topic on Reddit or here on Discord!";
    return {
      fields: [
        {
          type: "group",
          name: "addToCommunityHome",
          label: "Add to Community Home",
          helpText: 'Copy/paste these when updating community home',
          fields: [
              {
                  type: "string",
                  name: "communityHomeTitle",
                  label: "Community Home Title",
                  defaultValue: data.communityHomeTitle,
              },
              {
                  type: "string",
                  name: "communityHomeDescription",
                  label: "Community Home Description",
                  defaultValue: data.questionOfTheWeek,
              },
              {
                  type: "string",
                  name: "communityHomeURL",
                  label: "Community Home URL",
                  defaultValue: data.postURL,
              },
          ]
        },
        {
          type: "group",
          name: "postToDiscord",
          label: "Post to Discord",
          fields: [
            {
              type: 'boolean',
              name: 'autoAnnounceToDiscord',
              label: 'Auto Announce to Discord',
              helpText: 'If selected, it will announce to Discord automatically on pressing OK',
              defaultValue: true,
            },
            {
                type: "paragraph",
                name: "discordAnnouncement",
                label: "Discord Announcement Text",
                helpText: 'If not announcing to Discord automatically, copy this text, post to #annnouncements in the Discord, and publish',
                defaultValue: discordAnnouncement,
                lineHeight: 3,
            },
          ]
        },
      ],
      title: '✅ Post Successful! What\'s Next?',
      acceptLabel: 'OK',
      cancelLabel: 'Close',
    };
  },
  async ({ values }, context) => {
    const webhookUrl = await context.settings.get("discordAnnouncementsWebhook") as string;
    const response = await fetch(webhookUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        content: values.discordAnnouncement,
		    flags: 1, //makes it an announcement post
      }),
    });
    if(response.ok) {
      context.ui.showToast({
          text: 'Announced to Discord successfully!',
          appearance: 'success',
        });
    }
    else {
      context.ui.showToast('❎ Failed to Announce to Discord');
    }
    //TODO handle updating community home automatically, if possible?
  }
);

export const errorForm = Devvit.createForm(
  (data) => {
    return {
      fields: [
          {
              type: "paragraph",
              name: "whatNext",
              label: "What Next?",
              defaultValue: "Check that the post wasn't actually created anyway. If not, check if Reddit is having issues and maybe try again later.",
              lineHeight: 2,
              disabled: true,
          },
          {
              type: "paragraph",
              name: "error",
              label: "Error",
              defaultValue: JSON.parse(data.error),
              lineHeight: 5,
              disabled: true,
          },
      ],
      title: '❎ Post Failed!',
      acceptLabel: 'Close',
      cancelLabel: 'Close',
    };
  },
  async ({ values }, context) => {
    //TODO let them try again here?
  }
);

Devvit.addSettings(
[
	{
		name: "discordAnnouncementsWebhook",
		type: "string",
		label: "Discord Webhook For Announcements",
		defaultValue: '',
		helpText: "Go to the channel's settings on Discord, click Create Webhook and paste it here"
	},
]);

export function getSupermanKeywords(): Array<string> {
  return [
    'superman',
    'clark kent',
    'action comics',
    'man of steel',
    'man of tomorrow',
    'lois lane',
    'kal-el',
    'jon kent',
    'otho',
    'osul-ra',
    'super-twins',
    'perry white',
    'jimmy olsen',
    'jonathan kent',
    'martha kent',
    'jor-el',
    'lara lor-van',
    'supergirl',
    'kara',
    'power girl',
    'superwoman',
    'superboy',
    'conner kent',
    'kong kenan',
    'john henry irons',
    'natasha irons',
    'nat irons',
    'steelworks',
    'bizarro',
    'lex luthor',
    'zor-el',
    'krypton',
  ];
}

export default Devvit;
