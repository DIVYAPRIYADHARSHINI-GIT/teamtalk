// A small built-in emoji set for reactions and messages. Each entry is "emoji name and search words".
// Every emoji here is a single character the server accepts as a reaction (checked by a unit test).
const GROUPS: [name: string, entries: string][] = [
  [
    'Smileys',
    '😀 grinning happy|😃 smiley happy|😄 smile happy|😁 grin|😆 laughing|😅 sweat smile relief|😂 joy tears laugh lol|🤣 rofl laugh|🙂 slight smile|🙃 upside down|😉 wink|😊 blush smile|😇 innocent halo|🥰 love hearts|😍 heart eyes love|😘 kiss|😋 yum tasty|😜 wink tongue|🤪 zany silly|🤔 thinking hmm|🤨 raised eyebrow doubt|😐 neutral|😑 expressionless|😶 no mouth silent|🙄 eye roll|😏 smirk|😬 grimace awkward|😴 sleeping tired|😷 mask sick|🤒 sick fever|🥳 party celebrate|😎 cool sunglasses|🤓 nerd|😕 confused|😟 worried|😮 surprised wow|😲 astonished|😳 flushed|🥺 pleading please|😢 cry sad|😭 sob crying|😱 scream shock|😤 huff frustrated|😡 angry mad|🤯 mind blown|😈 devil|💀 skull dead|🤖 robot bot|👻 ghost',
  ],
  [
    'People',
    '👍 thumbs up yes agree like|👎 thumbs down no disagree|👏 clap applause|🙌 raised hands hooray|🙏 thanks pray please|💪 strong muscle|👋 wave hello bye|🤝 handshake deal agree|✌️ peace victory|🤞 fingers crossed luck|👌 ok perfect|🤙 call me|👀 eyes look see|🤷 shrug dunno|🙋 raise hand question|🤦 facepalm|💁 info|🧠 brain smart|👉 point right|👈 point left|👆 point up|👇 point down|✍️ writing',
  ],
  [
    'Symbols',
    '❤️ heart love red|🧡 orange heart|💛 yellow heart|💚 green heart|💙 blue heart|💜 purple heart|🖤 black heart|💔 broken heart|💯 hundred perfect|✅ check done yes|❌ cross no wrong|⭐ star|🌟 glowing star|✨ sparkles new|🔥 fire lit hot|💡 idea bulb|❓ question|❗ exclamation important|⚠️ warning caution|🚫 forbidden no|➕ plus add|➖ minus remove|🔴 red circle|🟢 green circle|🟡 yellow circle|🔵 blue circle|💤 zzz sleep|💬 speech comment|🔔 bell notify|🔒 lock private',
  ],
  [
    'Work',
    '🎉 tada party celebrate|🎊 confetti|🎂 cake birthday|🎁 gift present|🏆 trophy win|🥇 gold medal first|🚀 rocket ship launch|🎯 target goal|📌 pin|📎 paperclip attach|📝 memo note|📅 calendar date|📈 chart up growth|📉 chart down|📊 bar chart stats|💻 laptop computer|📱 phone mobile|⌨️ keyboard|🖥️ desktop screen|🛠️ tools build|🔧 wrench fix|🐛 bug|🔍 search find|🔗 link|📣 megaphone announce|📦 package ship|💰 money|⏰ alarm clock time|⏳ hourglass wait|☕ coffee|🍕 pizza|🍔 burger lunch|🍰 cake dessert|🍎 apple|🍺 beer|🥤 drink',
  ],
  [
    'Nature',
    '☀️ sun sunny|🌙 moon night|🌧️ rain|⚡ lightning zap fast|🌈 rainbow|❄️ snow cold|🌊 wave ocean|🌱 seedling grow|🌴 palm tree|🌸 blossom flower|🐶 dog|🐱 cat|🐼 panda|🦄 unicorn|🐢 turtle slow|🐝 bee|🦋 butterfly|🏠 home house|🏢 office building|✈️ plane travel|🚗 car|🚲 bike|🏖️ beach vacation holiday|🌍 earth world|🇮🇳 india flag',
  ],
];

export type Emoji = { char: string; name: string; words: string };
export type EmojiGroup = { name: string; items: Emoji[] };

export const EMOJI_GROUPS: EmojiGroup[] = GROUPS.map(([name, entries]) => ({
  name,
  items: entries.split('|').map((entry) => {
    const space = entry.indexOf(' ');
    const words = entry.slice(space + 1);
    return { char: entry.slice(0, space), name: words.split(' ').slice(0, 2).join(' '), words };
  }),
}));

export const ALL_EMOJI: Emoji[] = EMOJI_GROUPS.flatMap((g) => g.items);

/** The reactions offered directly on a message. */
export const QUICK_REACTIONS = ['👍', '❤️', '😂', '🎉', '👀', '✅'];

const names = new Map(ALL_EMOJI.map((e) => [e.char, e.name]));
/** A spoken name for an emoji, for screen readers. */
export const emojiName = (char: string) => names.get(char) ?? 'emoji';

export function searchEmoji(query: string): Emoji[] {
  const q = query.trim().toLowerCase();
  if (!q) return ALL_EMOJI;
  return ALL_EMOJI.filter((e) => e.words.split(' ').some((w) => w.startsWith(q)) || e.char === q);
}
