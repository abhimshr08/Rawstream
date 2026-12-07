import React, { useEffect, useRef, useState } from 'react';
import { Terminal, Trash2, Copy, Check } from 'lucide-react';

function lineTone(line) {
  if (/(^|\W)(error|failed|failure|fatal|exception|unhandled)(\W|$)/i.test(line)) return 'is-error';
  if (/(^|\W)(warn|warning|retry|retrying|timeout)(\W|$)/i.test(line)) return 'is-warn';
  if (/(seeked|canplay|canplaythrough|playing|ready|connected|success)/i.test(line)) return 'is-ok';
  return '';
}

export default function DebugPanel({ show, logs, onClear }) {
  const containerRef = useRef(null);
  const [copied, setCopied] = useState(false);

  // Auto scroll debug logs to bottom when new logs arrive
  useEffect(() => {
    const container = containerRef.current;
    if (container) {
      container.scrollTop = container.scrollHeight;
    }
  }, [logs, show]);

  if (!show) return null;

  const lines = String(logs || '').split('\n');

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(String(logs || ''));
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      setCopied(false);
    }
  };

  return (
    <section id="debug-card" className="instructions-card glass-panel" style={{ marginTop: '1.5rem' }}>
      <h3 style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '0.75rem', marginTop: 0 }}>
        <span style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', fontSize: '1rem', color: 'var(--ink)' }}>
          <Terminal size={18} style={{ color: 'var(--ink-soft)' }} />
          System Debug Logs
        </span>
        <span style={{ display: 'flex', alignItems: 'center', gap: '0.25rem' }}>
          <button
            type="button"
            className="debug-tool-btn"
            onClick={handleCopy}
            title="Copy all logs"
          >
            {copied ? <Check size={12} /> : <Copy size={12} />}
            {copied ? 'Copied' : 'Copy'}
          </button>
          <button
            id="clear-debug-btn"
            type="button"
            className="debug-tool-btn"
            onClick={onClear}
            title="Clear logs"
          >
            <Trash2 size={12} />
            Clear
          </button>
        </span>
      </h3>
      <div
        ref={containerRef}
        id="debug-logs"
        className="debug-console"
        role="log"
        aria-live="polite"
      >
        {lines.map((line, index) => {
          const tone = lineTone(line);
          return (
            <div key={index} className={`debug-line${tone ? ` ${tone}` : ''}`}>
              {line || '\u00a0'}
            </div>
          );
        })}
      </div>
    </section>
  );
}
