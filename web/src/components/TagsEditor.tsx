import { X } from 'lucide-react';
import { type KeyboardEvent, useId, useState } from 'react';

interface Props {
  tags: string[];
  suggestions: string[];
  readOnly?: boolean;
  onChange: (tags: string[]) => void;
}

/** Tag chips with autocomplete from the caller's existing tags (GET /tags). */
export function TagsEditor({ tags, suggestions, readOnly, onChange }: Props) {
  const [draft, setDraft] = useState('');
  const listId = useId();

  const add = (raw: string) => {
    const name = raw.trim().replace(/,+$/, '').trim();
    setDraft('');
    if (!name || tags.some((t) => t.toLowerCase() === name.toLowerCase())) return;
    onChange([...tags, name]);
  };

  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter' || e.key === ',') {
      e.preventDefault();
      add(draft);
    } else if (e.key === 'Backspace' && draft === '' && tags.length > 0) {
      onChange(tags.slice(0, -1));
    }
  };

  return (
    <fieldset
      className="m-0 flex min-w-0 flex-wrap items-center gap-1.5 border-0 p-0"
      aria-label="Tags"
    >
      {tags.map((tag) => (
        <span
          key={tag}
          className="inline-flex items-center gap-1 rounded-full bg-secondary/15 px-2.5 py-0.5 text-xs text-foreground"
        >
          {tag}
          {!readOnly && (
            <button
              type="button"
              aria-label={`Remove tag ${tag}`}
              className="rounded-full p-0.5 hover:bg-secondary/30"
              onClick={() => onChange(tags.filter((t) => t !== tag))}
            >
              <X size={12} />
            </button>
          )}
        </span>
      ))}
      {!readOnly && (
        <>
          <input
            aria-label="Add tag"
            list={listId}
            value={draft}
            placeholder={tags.length === 0 ? 'Add tags…' : '+ tag'}
            className="min-w-20 flex-1 bg-transparent text-xs outline-none placeholder:text-muted-foreground"
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={onKeyDown}
            onBlur={() => add(draft)}
          />
          <datalist id={listId}>
            {suggestions
              .filter((s) => !tags.includes(s))
              .map((s) => (
                <option key={s} value={s} />
              ))}
          </datalist>
        </>
      )}
    </fieldset>
  );
}
