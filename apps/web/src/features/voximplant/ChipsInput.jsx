import { useState } from 'react';
import { X } from 'lucide-react';
import { Input } from '@/components/ui/input';

/** Lista de textos curtos: Enter ou vírgula adiciona, o X remove. */
export function ChipsInput({ id, value, onChange, placeholder, disabled, label, maxItems = 50, maxLength = 100 }) {
  const [draft, setDraft] = useState('');

  function add(raw) {
    const items = raw.split(',').map((item) => item.trim()).filter(Boolean).map((item) => item.slice(0, maxLength));
    const next = [...value];
    for (const item of items) {
      if (next.length >= maxItems) break;
      if (!next.some((existing) => existing.toLowerCase() === item.toLowerCase())) next.push(item);
    }
    if (next.length !== value.length) onChange(next);
    setDraft('');
  }

  return (
    <div className="flex min-h-9 flex-wrap items-center gap-1.5 rounded-md border border-input bg-background px-2 py-1.5">
      {value.map((item) => (
        <span key={item} className="inline-flex items-center gap-1 rounded-md bg-muted px-2 py-0.5 text-xs">
          {item}
          {!disabled && (
            <button type="button" className="rounded-sm text-muted-foreground hover:text-foreground" aria-label={`Remover ${item}`} onClick={() => onChange(value.filter((existing) => existing !== item))}>
              <X aria-hidden="true" className="size-3" />
            </button>
          )}
        </span>
      ))}
      <Input
        id={id}
        aria-label={label}
        className="h-7 min-w-32 flex-1 border-0 px-1 shadow-none focus-visible:ring-0"
        value={draft}
        placeholder={value.length ? '' : placeholder}
        disabled={disabled}
        maxLength={maxLength}
        onChange={(event) => {
          if (event.target.value.includes(',')) add(event.target.value);
          else setDraft(event.target.value);
        }}
        onKeyDown={(event) => {
          if (event.key === 'Enter') {
            event.preventDefault();
            if (draft.trim()) add(draft);
          } else if (event.key === 'Backspace' && !draft && value.length) {
            onChange(value.slice(0, -1));
          }
        }}
        onBlur={() => {
          if (draft.trim()) add(draft);
        }}
      />
    </div>
  );
}
