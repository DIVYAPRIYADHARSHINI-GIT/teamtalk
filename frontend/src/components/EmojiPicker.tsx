// A small emoji chooser with search, used for reactions and in the message box.
import { useState } from 'react';
import { EMOJI_GROUPS, searchEmoji, type Emoji } from '../lib/emoji.ts';

function Grid({ items, onPick }: { items: Emoji[]; onPick: (emoji: string) => void }) {
  return (
    <div className="grid grid-cols-8 gap-0.5">
      {items.map((emoji) => (
        <button key={emoji.char} type="button" aria-label={emoji.name} title={emoji.name} onClick={() => onPick(emoji.char)} className="flex h-9 items-center justify-center rounded-md text-xl hover:bg-mute">
          <span aria-hidden="true">{emoji.char}</span>
        </button>
      ))}
    </div>
  );
}

export function EmojiPicker({ onPick }: { onPick: (emoji: string) => void }) {
  const [query, setQuery] = useState('');
  const found = query.trim() ? searchEmoji(query) : null;
  return (
    <div className="w-[min(328px,calc(100vw-16px))] p-2">
      <input data-autofocus type="search" aria-label="Search emoji" placeholder="Search emoji" className="field mb-2" value={query} onChange={(event) => setQuery(event.target.value)} />
      <div className="scroll max-h-64 pr-1">
        {found ? (
          found.length > 0 ? (
            <Grid items={found} onPick={onPick} />
          ) : (
            <p className="px-2 py-6 text-center text-sm text-fg-mute">No emoji found for "{query.trim()}".</p>
          )
        ) : (
          EMOJI_GROUPS.map((group) => (
            <section key={group.name} aria-label={group.name}>
              <p className="px-1 pb-1 pt-2 text-xs font-semibold text-fg-mute">{group.name}</p>
              <Grid items={group.items} onPick={onPick} />
            </section>
          ))
        )}
      </div>
    </div>
  );
}
