import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';

interface SafeMarkdownNotesProps {
  value: string;
  placeholder?: string;
  onFocus: () => void;
  onChange: (next: string) => void;
  onBlur: () => void;
}

function isSafeHttpUrl(raw: string): string | null {
  try {
    const u = new URL(raw);
    if (u.protocol === 'http:' || u.protocol === 'https:') {
      return u.href;
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Pure React safe inline renderer: supports [label](https://...), bare https://... links,
 * `inline code`, **bold**, and *italic*. Zero raw HTML, zero remote images, zero javascript: URLs.
 */
function renderInline(line: string, keyPrefix: string): React.ReactNode[] {
  const nodes: React.ReactNode[] = [];
  const tokenRe =
    /(`[^`\n]+`)|(\[([^\]]{1,140})\]\((https?:\/\/[^\s)]+)\))|(https?:\/\/[^\s<>()[\]"']+)|(\*\*([^*\n]+)\*\*)|(\*([^*\n]+)\*)/g;
  let lastIdx = 0;
  let match: RegExpExecArray | null;
  let partIdx = 0;

  while ((match = tokenRe.exec(line)) !== null) {
    if (match.index > lastIdx) {
      nodes.push(line.slice(lastIdx, match.index));
    }
    const key = `${keyPrefix}-${partIdx++}`;
    if (match[1]) {
      nodes.push(
        <code key={key} className="md-inline-code mono">
          {match[1].slice(1, -1)}
        </code>
      );
    } else if (match[2] && match[3] && match[4]) {
      const safe = isSafeHttpUrl(match[4]);
      if (safe) {
        nodes.push(
          <a
            key={key}
            href={safe}
            target="_blank"
            rel="noopener noreferrer"
            className="md-link"
            onClick={(e) => e.stopPropagation()}
          >
            {match[3]}
          </a>
        );
      } else {
        nodes.push(match[2]);
      }
    } else if (match[5]) {
      // Strip trailing CJK/ASCII punctuation from bare URL
      const stripped = match[5].replace(/[.,;:!?。，；：！？）)]+$/, '');
      const trail = match[5].slice(stripped.length);
      const safe = isSafeHttpUrl(stripped);
      if (safe) {
        nodes.push(
          <a
            key={key}
            href={safe}
            target="_blank"
            rel="noopener noreferrer"
            className="md-link"
            onClick={(e) => e.stopPropagation()}
          >
            {stripped}
          </a>
        );
        if (trail) nodes.push(trail);
      } else {
        nodes.push(match[5]);
      }
    } else if (match[6] && match[7]) {
      nodes.push(<strong key={key}>{match[7]}</strong>);
    } else if (match[8] && match[9]) {
      nodes.push(<em key={key}>{match[9]}</em>);
    }
    lastIdx = match.index + match[0].length;
  }

  if (lastIdx < line.length) {
    nodes.push(line.slice(lastIdx));
  }
  return nodes;
}

function renderBlocks(text: string): React.ReactNode[] {
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  const out: React.ReactNode[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i]!;

    // Fenced code block
    if (line.trimStart().startsWith('```')) {
      const codeLines: string[] = [];
      i += 1;
      while (i < lines.length && !lines[i]!.trimStart().startsWith('```')) {
        codeLines.push(lines[i]!);
        i += 1;
      }
      if (i < lines.length) i += 1;
      out.push(
        <pre key={`code-${i}`} className="md-code-block mono" onClick={(e) => e.stopPropagation()}>
          <code>{codeLines.join('\n')}</code>
        </pre>
      );
      continue;
    }

    // Heading
    const headingMatch = /^(#{1,3})\s+(.+)$/.exec(line);
    if (headingMatch) {
      const lvl = headingMatch[1]!.length;
      out.push(
        <div key={`h-${i}`} className={`md-heading md-h${lvl}`}>
          {renderInline(headingMatch[2]!, `hi-${i}`)}
        </div>
      );
      i += 1;
      continue;
    }

    // Bullet list
    if (/^\s*[-*]\s+/.test(line)) {
      const items: React.ReactNode[] = [];
      const start = i;
      while (i < lines.length && /^\s*[-*]\s+/.test(lines[i]!)) {
        const body = lines[i]!.replace(/^\s*[-*]\s+/, '');
        items.push(<li key={`li-${i}`}>{renderInline(body, `lii-${i}`)}</li>);
        i += 1;
      }
      out.push(
        <ul key={`ul-${start}`} className="md-list">
          {items}
        </ul>
      );
      continue;
    }

    // Blank spacer
    if (!line.trim()) {
      i += 1;
      continue;
    }

    // Regular paragraph (group contiguous non-special lines)
    const paraLines: string[] = [];
    const start = i;
    while (
      i < lines.length &&
      lines[i]!.trim() !== '' &&
      !lines[i]!.trimStart().startsWith('```') &&
      !/^#{1,3}\s+/.test(lines[i]!) &&
      !/^\s*[-*]\s+/.test(lines[i]!)
    ) {
      paraLines.push(lines[i]!);
      i += 1;
    }
    out.push(
      <p key={`p-${start}`} className="md-para">
        {paraLines.map((pl, idx) => (
          <React.Fragment key={`pl-${start}-${idx}`}>
            {idx > 0 && <br />}
            {renderInline(pl, `pi-${start}-${idx}`)}
          </React.Fragment>
        ))}
      </p>
    );
  }

  return out;
}

export function SafeMarkdownNotes({
  value,
  placeholder = '补充细节、代码片段或链接…',
  onFocus,
  onChange,
  onBlur,
}: SafeMarkdownNotesProps) {
  const [editing, setEditing] = useState(false);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

  // Sync Firefox-safe scrollHeight auto-grow (never rely on experimental field-sizing)
  useLayoutEffect(() => {
    if (!editing || !textareaRef.current) return;
    const el = textareaRef.current;
    el.style.height = 'auto';
    el.style.height = `${Math.max(96, Math.min(440, el.scrollHeight + 4))}px`;
  }, [editing, value]);

  useEffect(() => {
    if (editing && textareaRef.current) {
      textareaRef.current.focus();
      const len = textareaRef.current.value.length;
      textareaRef.current.setSelectionRange(len, len);
    }
  }, [editing]);

  if (editing || !value.trim()) {
    return (
      <textarea
        ref={textareaRef}
        className="folio-notes"
        value={value}
        onFocus={() => {
          setEditing(true);
          onFocus();
        }}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing || e.keyCode === 229) return;
          if (e.key === 'Escape' && value.trim()) {
            e.stopPropagation();
            textareaRef.current?.blur();
          }
        }}
        onBlur={() => {
          setEditing(false);
          onBlur();
        }}
        placeholder={placeholder}
      />
    );
  }

  return (
    <div
      className="folio-notes-read"
      role="button"
      tabIndex={0}
      aria-label="编辑备注"
      title="点击编辑备注"
      onClick={() => setEditing(true)}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          setEditing(true);
        }
      }}
    >
      {renderBlocks(value)}
    </div>
  );
}
