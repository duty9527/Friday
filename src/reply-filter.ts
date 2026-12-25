/**
 * Host-layer hygiene for text the Router speaks to the Boss. The prompt already forbids these, but the
 * Router model does not always comply, so the host strips them deterministically before delivery:
 * - task / record IDs (full UUIDs anywhere, and short prefixes of known task IDs);
 * - internal staging paths under the service home (wechat-files, inbound-media, tasks, sdk, run, xiaoai-kws, plugins, state.sqlite).
 */
const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const INTERNAL_SUBDIRS = '(?:wechat-files|inbound-media|tasks|sdk|run|xiaoai-kws|plugins|state\\.sqlite)';
const STAGING_PATH = new RegExp(
  `\`?(?:~|\\/(?:home|Users)\\/[^/\\s\`]+)\\/(?:\\.friday|\\.super-agent)\\/${INTERNAL_SUBDIRS}\\b[^\\s\`，。；、,;)）]*\`?`,
  'g',
);

function escape(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function sanitizePublicReply(
  text: string,
  knownTaskIds: string[] = [],
  homeDir?: string,
): string {
  if (!text) return text;
  const shortIds = [...new Set(knownTaskIds.map(id => id.slice(0, 8).toLowerCase()))].filter(id => /^[0-9a-f]{8}$/.test(id));
  const idAlternatives = [UUID, ...shortIds.map(escape)].join('|');
  const idToken = `\`?(?:${idAlternatives})\`?`;
  const label = '(?:任务|工作|task|work)?\\s*(?:ID|id)?\\s*[:：]?\\s*';
  let out = text
    // "（任务 `84eeec04`）" / "(`bff1861b`)" -> removed entirely
    .replace(new RegExp(`\\s*[（(]\\s*${label}${idToken}\\s*[）)]`, 'gi'), '')
    // "任务 `84eeec04`" -> "任务"
    .replace(new RegExp(`(任务|工作|task|work)\\s*(?:ID|id)?\\s*[:：]?\\s*${idToken}`, 'gi'), '$1')
    // any remaining full UUID
    .replace(new RegExp(`\`?${UUID}\`?`, 'gi'), '')
    .replace(STAGING_PATH, '本地');
  const trimmedHome = homeDir?.trim().replace(/[\\/]+$/, '');
  if (trimmedHome) {
    const runtimeHomePattern = new RegExp(
      `\`?${escape(trimmedHome)}\\/${INTERNAL_SUBDIRS}\\b[^\\s\`，。；、,;)）]*\`?`,
      'g',
    );
    out = out.replace(runtimeHomePattern, '本地');
  }
  out = out
    .replace(/[（(]\s*[）)]/g, '')
    .replace(/(?<=[^\s])[ \t]{2,}/g, ' ')
    .replace(/[ \t]+([，。；：！？,.;:!?])/g, '$1');
  return out;
}

export type ReplyTurnKind = 'chat' | 'dispatch' | 'worker_event';

export interface ChannelReplyHygieneOptions {
  channel?: string;
  turnKind: ReplyTurnKind;
}

const ALLOWED_WECHAT_TAGS = new Set([
  '旺柴',
  '捂脸',
  '破涕为笑',
  '奸笑',
  '机智',
  '吃瓜',
  '叹气',
  '裂开',
  '合十',
  'ok',
  '庆祝',
]);

const BANNED_WECHAT_TAGS = new Set([
  '微笑',
  '呲牙',
  '狗头',
  '斜眼笑',
  '笑哭',
]);

const KNOWN_WECHAT_TAG_RE = /\[(旺柴|捂脸|破涕为笑|奸笑|机智|吃瓜|叹气|裂开|合十|OK|ok|庆祝|微笑|呲牙|狗头|斜眼笑|笑哭)\]/g;
const BOT_EMOTE_RE = /\[bot:[^\[\]\s]{1,24}\]/gi;
const BOT_STICKER_RE = /\[\[\s*sticker:[^\[\]\s]{1,24}\s*\]\]/gi;

function mapOutsideCodeFences(input: string, transform: (segment: string) => string): string {
  const parts = input.split(/(```[\s\S]*?```)/g);
  return parts
    .map((part, idx) => (idx % 2 === 1 ? part : transform(part)))
    .join('');
}

const XIAOAI_CODE_FENCE_RE = /```[\s\S]*?```/g;
const XIAOAI_MD_LINK_RE = /\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g;
const XIAOAI_BARE_URL_RE = /https?:\/\/[^\s)）\]】>]+/gi;
const XIAOAI_TABLE_SEP_RE = /^\s*\|?(?:\s*:?-{3,}:?\s*\|)+\s*:?-{3,}:?\s*\|?\s*$/gm;

function clampXiaoaiOversizedReport(body: string): string | undefined {
  if (body.length <= 180 || !body.includes('\n')) return undefined;
  const flat = body
    .replace(/\n+/g, '。')
    .replace(/[。，,；;]{2,}/g, '。')
    .trim();
  const sentences = flat
    .split(/(?<=[。！？!?])/)
    .map(part => part.trim())
    .filter(Boolean);
  let lead = '';
  for (const sentence of sentences) {
    if (!lead) {
      lead = sentence.length > 96 ? `${sentence.slice(0, 96).replace(/[，,、；;：:\s]+$/, '')}。` : sentence;
    } else if (lead.length + sentence.length <= 110) {
      lead += sentence;
      break;
    } else {
      break;
    }
  }
  const summary = (lead || flat.slice(0, 90)).replace(/[。！？!?]*$/, '');
  return `${summary}。详细内容发你微信还是放网页端？ [[LISTEN]]`;
}

/**
 * Deterministic channel-level reply hygiene (business-side enforcement for T-01, T-02, T-03):
 * - T-01: Enforces WeChat expression whitelist/banlist (strips 😊/[微笑]/[呲牙]/[狗头]/[斜眼笑]/[笑哭]),
 *   strips all WeChat tags outside casual WeChat chat turns, and caps allowed WeChat tags to <=1.
 * - T-02: Enforces `[bot:...]` (local casual chat <=1) and `[[sticker:...]]` (WeChat casual chat <=1),
 *   stripping both on voice, dispatch, worker-event, and unsupported IM channels.
 * - T-03: On XiaoAI voice channel, strips Markdown/code/URLs, normalizes malformed
 *   `[END]`/`[[ END ]]`/`【END】`/`[LISTEN]`/`【【LISTEN】】` directives, resolves `[[LISTEN]]` over `[[END]]`,
 *   and collapses accidental multi-line long reports into a concise spoken summary + channel handoff prompt.
 */
export function enforceChannelReplyHygiene(
  text: string,
  options: ChannelReplyHygieneOptions,
): string {
  if (!text) return text;
  const channel = (options.channel ?? 'local').toLowerCase();
  const isCasualChat = options.turnKind === 'chat';

  if (channel === 'xiaoai') {
    let s = text
      .replace(XIAOAI_CODE_FENCE_RE, '')
      .replace(XIAOAI_TABLE_SEP_RE, '')
      .replace(XIAOAI_MD_LINK_RE, '$1')
      .replace(XIAOAI_BARE_URL_RE, '')
      .replace(/😊/g, '')
      .replace(KNOWN_WECHAT_TAG_RE, '')
      .replace(BOT_EMOTE_RE, '')
      .replace(BOT_STICKER_RE, '')
      .replace(/^\s*#{1,6}\s+/gm, '')
      .replace(/^\s*[-*•]\s+/gm, '')
      .replace(/\*\*([^*]+)\*\*/g, '$1')
      .replace(/__([^_]+)__/g, '$1')
      .replace(/`([^`]+)`/g, '$1')
      .replace(/(?:\[\s*\[|【\s*【)\s*END\s*(?:\]\s*\]|】\s*】)|(?:\[\s*END\s*\]|【\s*END\s*】)(?=\s*(?:$|\[\[|\[|【))/gi, '[[END]]')
      .replace(/(?:\[\s*\[|【\s*【)\s*LISTEN\s*(?:\]\s*\]|】\s*】)|(?:\[\s*LISTEN\s*\]|【\s*LISTEN\s*】)(?=\s*(?:$|\[\[|\[|【))/gi, '[[LISTEN]]');

    const hasListen = /\[\[LISTEN\]\]/i.test(s);
    const hasEnd = /\[\[END\]\]/i.test(s);
    if (hasListen && hasEnd) {
      s = s.replace(/\s*\[\[END\]\]/gi, '');
    }
    let seenDirective = false;
    s = s.replace(/\[\[(LISTEN|END)\]\]/gi, full => {
      if (seenDirective) return '';
      seenDirective = true;
      return full.toUpperCase();
    });

    const directiveMatch = /\s*(\[\[(?:LISTEN|END)\]\])\s*$/.exec(s);
    const trailingDirective = directiveMatch?.[1];
    const bodyWithoutDirective = directiveMatch ? s.slice(0, directiveMatch.index).trim() : s.trim();
    const clamped = clampXiaoaiOversizedReport(bodyWithoutDirective);
    if (clamped) return clamped;

    const cleanedBody = bodyWithoutDirective
      .replace(/[ \t]{2,}/g, ' ')
      .replace(/[ \t]+([，。；：！？,.;:!?])/g, '$1')
      .replace(/[ \t]+\n/g, '\n')
      .trim();
    if (!trailingDirective) return cleanedBody;
    return cleanedBody ? `${cleanedBody} ${trailingDirective}` : trailingDirective;
  }

  let keptWechatTags = 0;
  let keptEmote = 0;
  let keptSticker = 0;

  let out = mapOutsideCodeFences(text, segment => {
    let s = segment;

    // T-01: Always strip customer-service smiley filler 😊
    s = s.replace(/😊/g, '');

    // T-01: WeChat expression whitelist, banlist, channel & turn gating
    s = s.replace(KNOWN_WECHAT_TAG_RE, (full, tag: string) => {
      const lower = tag.toLowerCase();
      if (BANNED_WECHAT_TAGS.has(lower)) return '';
      if (channel !== 'wechat' || !isCasualChat) return '';
      if (!ALLOWED_WECHAT_TAGS.has(lower)) return '';
      if (keptWechatTags >= 1) return '';
      keptWechatTags++;
      return full;
    });

    // T-02: [bot:...] & [[sticker:...]] channel & turn gating (<=1 on allowed casual chat, 0 elsewhere)
    if (!isCasualChat || (channel !== 'local' && channel !== 'wechat')) {
      s = s.replace(BOT_EMOTE_RE, '').replace(BOT_STICKER_RE, '');
    } else if (channel === 'local') {
      s = s.replace(BOT_STICKER_RE, '').replace(BOT_EMOTE_RE, full => {
        if (keptEmote >= 1) return '';
        keptEmote++;
        return full;
      });
    } else if (channel === 'wechat') {
      s = s.replace(BOT_EMOTE_RE, '').replace(BOT_STICKER_RE, full => {
        if (keptSticker >= 1) return '';
        keptSticker++;
        return full;
      });
    }

    return s
      .replace(/(?<=[^\s])[ \t]{2,}/g, ' ')
      .replace(/[ \t]+([，。；：！？,.;:!?])/g, '$1')
      .replace(/[ \t]+\n/g, '\n');
  });

  out = out.trim();
  return out;
}

const UNBACKED_DISPATCH_CLAIM_RE = /(?:已经?|正在|这就|马上|立刻)(?:帮你|替你|为你)?(?:派发|下发|安排|交给|转给|拉起)(?:了)?(?:后台|子\s*AI|Worker)|(?:后台|任务)(?:已经?|正在)(?:下发|派发|启动|拉起)/;
const UNBACKED_RUNNING_STATE_RE = /(?:后台|任务)(?:已经?|正在)(?:执行|排查|跑起来)/;

export interface UnbackedWorkPromiseOptions {
  hasActiveWork?: boolean;
  inspectedWork?: boolean;
}

/**
 * Deterministic detector (T-08) for hallucinated background-work promises when
 * Router produced a reply without invoking any work-dispatch or plugin tool.
 * Avoids false positives on truthful status checks when work is actually active
 * or when `inspect_work` ran in the same turn.
 */
export function detectUnbackedWorkPromise(
  text: string,
  options?: UnbackedWorkPromiseOptions,
): { matched: boolean; phrase?: string } {
  if (!text) return { matched: false };
  const dispatchMatch = UNBACKED_DISPATCH_CLAIM_RE.exec(text);
  if (dispatchMatch) return { matched: true, phrase: dispatchMatch[0] };
  if (!options?.hasActiveWork && !options?.inspectedWork) {
    const runningMatch = UNBACKED_RUNNING_STATE_RE.exec(text);
    if (runningMatch) return { matched: true, phrase: runningMatch[0] };
  }
  return { matched: false };
}
