import { useState, type KeyboardEvent } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Plus } from 'lucide-react';
import {
  MAX_TAGS_PER_USER,
  MAX_USER_TAG_NAME_LENGTH,
  type UserTagDto,
  userTagNameProblem,
} from '@nyabase/common';
import { api } from '../../lib/api.js';
import { queryKeys } from '../../lib/query-keys.js';
import { Button } from '../ui/button.js';
import { Input } from '../ui/input.js';
import { cn } from '../../lib/utils.js';
import { TagBadge, tagColorClass } from './tag-badge.js';

export function useUserTagsQuery(enabled = true) {
  return useQuery({
    queryKey: queryKeys.userTags,
    queryFn: () => api.get<UserTagDto[]>('/admin/user-tags'),
    enabled,
  });
}

/**
 * Free-form tag picker with autocomplete chips: select existing tags in one
 * click or type any new tag name and press Enter — no separate tag creation
 * step is required.
 */
export function UserTagInput({
  suggestions,
  value,
  onChange,
  disabled,
  maxTags = MAX_TAGS_PER_USER,
  placeholder = '输入标签名回车新增，或点击下方已有标签',
}: {
  suggestions: UserTagDto[];
  value: string[];
  onChange: (next: string[]) => void;
  disabled?: boolean;
  maxTags?: number;
  placeholder?: string;
}) {
  const [draft, setDraft] = useState('');
  const [inputError, setInputError] = useState<string | null>(null);

  const selectedKeys = new Set(value.map((name) => name.trim().toLowerCase()));
  const suggestionByKey = new Map(suggestions.map((tag) => [tag.name.trim().toLowerCase(), tag.name]));

  const addTag = (raw: string) => {
    const normalized = raw.trim().normalize('NFC');
    if (!normalized) return;
    const problem = userTagNameProblem(normalized);
    if (problem) {
      setInputError(problem);
      return;
    }
    const key = normalized.toLowerCase();
    if (selectedKeys.has(key)) {
      setDraft('');
      setInputError(null);
      return;
    }
    if (value.length >= maxTags) {
      setInputError(`最多可添加 ${maxTags} 个标签`);
      return;
    }
    // Prefer canonical casing when matching an existing tag.
    const canonical = suggestionByKey.get(key) ?? normalized;
    onChange([...value, canonical]);
    setDraft('');
    setInputError(null);
  };

  const removeTag = (target: string) => {
    const targetKey = target.trim().toLowerCase();
    onChange(value.filter((item) => item.trim().toLowerCase() !== targetKey));
    setInputError(null);
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'Enter' || event.key === ',') {
      event.preventDefault();
      addTag(draft);
    } else if (event.key === 'Backspace' && draft === '' && value.length > 0) {
      removeTag(value[value.length - 1]!);
    }
  };

  const query = draft.trim().toLowerCase();
  const availableSuggestions = suggestions.filter((tag) => {
    const key = tag.name.trim().toLowerCase();
    if (selectedKeys.has(key)) return false;
    return !query || key.includes(query);
  });
  const trimmedDraft = draft.trim().normalize('NFC');
  const canCreateDraft = Boolean(
    trimmedDraft
    && !selectedKeys.has(trimmedDraft.toLowerCase())
    && !userTagNameProblem(trimmedDraft),
  );

  return (
    <div className="space-y-2">
      {value.length > 0 ? (
        <div className="flex flex-wrap gap-1.5">
          {value.map((name) => (
            <TagBadge
              key={name.toLowerCase()}
              name={name}
              onRemove={disabled ? undefined : () => removeTag(name)}
            />
          ))}
        </div>
      ) : null}
      <div className="flex gap-1.5">
        <Input
          value={draft}
          disabled={disabled}
          maxLength={MAX_USER_TAG_NAME_LENGTH}
          onChange={(event) => { setDraft(event.target.value); setInputError(null); }}
          onKeyDown={handleKeyDown}
          placeholder={placeholder}
          className="h-8 text-xs"
        />
        <Button
          type="button"
          size="sm"
          variant="outline"
          className="h-8 shrink-0 px-2.5 text-xs"
          disabled={disabled || !canCreateDraft}
          onClick={() => addTag(draft)}
        >
          <Plus className="h-3.5 w-3.5" />添加
        </Button>
      </div>
      {inputError ? <p className="text-xs text-destructive">{inputError}</p> : null}
      {availableSuggestions.length > 0 ? (
        <div className="flex max-h-28 flex-wrap gap-1.5 overflow-y-auto rounded-md border border-border/70 bg-muted/20 p-2">
          {availableSuggestions.map((tag) => (
            <button
              key={tag.id}
              type="button"
              disabled={disabled}
              onClick={() => addTag(tag.name)}
              className={cn(
                'inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-xs transition-opacity hover:opacity-80 disabled:opacity-50',
                tagColorClass(tag.name),
              )}
            >
              <Plus className="h-2.5 w-2.5" />
              <span>{tag.name}</span>
              <span className="opacity-65">({tag.userCount})</span>
            </button>
          ))}
        </div>
      ) : null}
    </div>
  );
}
