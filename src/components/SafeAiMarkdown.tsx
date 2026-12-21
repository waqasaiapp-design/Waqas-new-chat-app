import React, { useState } from 'react';
import { Check, Copy } from 'lucide-react';

function isSafeHttpUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch {
    return false;
  }
}

function renderInline(text: string, keyPrefix: string): React.ReactNode[] {
  const nodes: React.ReactNode[] = [];
  const tokenRe = /(`[^`]+`|\*\*[^*]+\*\*|\*[^*]+\*|\[([^\]]+)\]\((https?:\/\/[^\s)]+)\))/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  let idx = 0;

  while ((match = tokenRe.exec(text)) !== null) {
    if (match.index > lastIndex) {
      nodes.push(text.slice(lastIndex, match.index));
    }
    const token = match[0];
    const key = `${keyPrefix}-${idx++}`;
    if (token.startsWith('`') && token.endsWith('`')) {
      nodes.push(
        <code
          key={key}
          className="px-1.5 py-0.5 rounded bg-slate-100 dark:bg-slate-800 font-mono text-[12px] text-emerald-800 dark:text-emerald-300"
        >
          {token.slice(1, -1)}
        </code>
      );
    } else if (token.startsWith('**') && token.endsWith('**')) {
      nodes.push(
        <strong key={key} className="font-semibold">
          {token.slice(2, -2)}
        </strong>
      );
    } else if (token.startsWith('*') && token.endsWith('*')) {
      nodes.push(
        <em key={key} className="italic">
          {token.slice(1, -1)}
        </em>
      );
    } else if (match[2] && match[3] && isSafeHttpUrl(match[3])) {
      nodes.push(
        <a
          key={key}
          href={match[3]}
          target="_blank"
          rel="noopener noreferrer"
          className="text-emerald-700 dark:text-emerald-400 underline underline-offset-2 hover:opacity-80"
        >
          {match[2]}
        </a>
      );
    } else {
      nodes.push(token);
    }
    lastIndex = match.index + token.length;
  }

  if (lastIndex < text.length) {
    nodes.push(text.slice(lastIndex));
  }
  return nodes;
}

const CodeBlock: React.FC<{ language: string; code: string }> = ({ language, code }) => {
  const [copied, setCopied] = useState(false);

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(code);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      // Ignore clipboard failure
    }
  };

  return (
    <div
      dir="ltr"
      className="my-2 rounded-xl overflow-hidden border border-slate-200 dark:border-slate-700 bg-slate-950 text-slate-100"
    >
      <div className="flex items-center justify-between px-3 py-1.5 bg-slate-900 border-b border-slate-800 text-[11px] text-slate-400">
        <span className="font-mono">{language || 'code'}</span>
        <button
          type="button"
          onClick={() => void handleCopy()}
          className="inline-flex items-center gap-1 hover:text-white transition-colors"
        >
          {copied ? <Check className="w-3 h-3 text-emerald-400" /> : <Copy className="w-3 h-3" />}
          <span>{copied ? 'Copied' : 'Copy'}</span>
        </button>
      </div>
      <pre className="p-3 overflow-x-auto text-[12px] leading-relaxed font-mono">
        <code>{code}</code>
      </pre>
    </div>
  );
};

export function hasUrduScript(text: string): boolean {
  return /[\u0600-\u06FF\u0750-\u077F\uFB50-\uFDFF\uFE70-\uFEFF]/.test(text || '');
}

export const SafeAiMarkdown: React.FC<{ text: string; streaming?: boolean }> = ({ text, streaming }) => {
  const source = text || '';
  const isRtl = hasUrduScript(source);
  const blocks: React.ReactNode[] = [];
  const fenceRe = /```([\w+-]*)\n([\s\S]*?)```/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  let blockIdx = 0;

  const renderProseSegment = (segment: string, segKey: string) => {
    const lines = segment.split('\n');
    const out: React.ReactNode[] = [];
    let listItems: string[] = [];
    let listType: 'ul' | 'ol' | null = null;

    const flushList = () => {
      if (!listType || listItems.length === 0) return;
      if (listType === 'ul') {
        out.push(
          <ul key={`${segKey}-ul-${out.length}`} className="list-disc ps-5 my-1.5 space-y-1">
            {listItems.map((item, i) => (
              <li key={i}>{renderInline(item, `${segKey}-li-${i}`)}</li>
            ))}
          </ul>
        );
      } else {
        out.push(
          <ol key={`${segKey}-ol-${out.length}`} className="list-decimal ps-5 my-1.5 space-y-1">
            {listItems.map((item, i) => (
              <li key={i}>{renderInline(item, `${segKey}-oli-${i}`)}</li>
            ))}
          </ol>
        );
      }
      listItems = [];
      listType = null;
    };

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const trimmed = line.trim();

      if (!trimmed) {
        flushList();
        continue;
      }
      const ulMatch = trimmed.match(/^[-*•]\s+(.+)$/);
      const olMatch = trimmed.match(/^\d+[.)]\s+(.+)$/);
      if (ulMatch) {
        if (listType && listType !== 'ul') flushList();
        listType = 'ul';
        listItems.push(ulMatch[1]);
        continue;
      }
      if (olMatch) {
        if (listType && listType !== 'ol') flushList();
        listType = 'ol';
        listItems.push(olMatch[1]);
        continue;
      }
      flushList();

      const hMatch = trimmed.match(/^(#{1,3})\s+(.+)$/);
      if (hMatch) {
        const level = hMatch[1].length;
        const cls =
          level === 1
            ? 'text-base font-bold mt-2 mb-1'
            : level === 2
              ? 'text-[14.5px] font-bold mt-2 mb-1'
              : 'text-[13.5px] font-semibold mt-1.5 mb-0.5';
        out.push(
          <p key={`${segKey}-h-${i}`} className={cls}>
            {renderInline(hMatch[2], `${segKey}-hi-${i}`)}
          </p>
        );
        continue;
      }

      if (trimmed.startsWith('> ')) {
        out.push(
          <blockquote
            key={`${segKey}-q-${i}`}
            className="border-s-2 border-emerald-500 ps-3 my-1.5 text-slate-600 dark:text-slate-300 italic"
          >
            {renderInline(trimmed.slice(2), `${segKey}-qi-${i}`)}
          </blockquote>
        );
        continue;
      }

      out.push(
        <p key={`${segKey}-p-${i}`} className="my-1 leading-relaxed whitespace-pre-wrap break-words">
          {renderInline(line, `${segKey}-pi-${i}`)}
        </p>
      );
    }
    flushList();
    return out;
  };

  while ((match = fenceRe.exec(source)) !== null) {
    if (match.index > lastIndex) {
      const prose = source.slice(lastIndex, match.index);
      blocks.push(...renderProseSegment(prose, `seg-${blockIdx++}`));
    }
    blocks.push(
      <CodeBlock
        key={`code-${blockIdx++}`}
        language={(match[1] || 'code').trim()}
        code={match[2].replace(/\n$/, '')}
      />
    );
    lastIndex = match.index + match[0].length;
  }

  if (lastIndex < source.length) {
    blocks.push(...renderProseSegment(source.slice(lastIndex), `seg-${blockIdx++}`));
  }

  return (
    <div dir={isRtl ? 'rtl' : 'ltr'} className="text-[13.5px] break-words">
      {blocks}
      {streaming && (
        <span className="inline-block w-1.5 h-4 ms-0.5 align-middle bg-emerald-600 animate-pulse rounded-sm" />
      )}
    </div>
  );
};
