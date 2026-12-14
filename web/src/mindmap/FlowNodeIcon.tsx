import type React from 'react';

function renderGlyph(icon: string): React.ReactNode | null {
  switch (icon) {
    // D1 · 分流路由 (Router & JEV decision)
    case 'decision':
    case '◆':
      return (
        <>
          <circle cx="5" cy="4.5" r="1.8" fill="none" stroke="currentColor" strokeWidth="1.6" />
          <circle cx="11" cy="4.5" r="1.8" fill="none" stroke="currentColor" strokeWidth="1.6" />
          <circle cx="8" cy="12" r="1.8" fill="none" stroke="currentColor" strokeWidth="1.6" />
          <path d="M5 6.3v1.2a2.5 2.5 0 0 0 2.5 2.5h1A2.5 2.5 0 0 0 11 7.5V6.3M8 10v.2" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
        </>
      );
    case '💬':
    case '✉️':
      return (
        <>
          <path d="M2.8 8c0-2.6 2.3-4.7 5.2-4.7s5.2 2.1 5.2 4.7-2.3 4.7-5.2 4.7c-.8 0-1.6-.2-2.3-.5L3 13l.7-2.2C3.1 10 2.8 9 2.8 8z" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round" />
          <circle cx="6.2" cy="8" r="0.8" fill="currentColor" />
          <circle cx="9.8" cy="8" r="0.8" fill="currentColor" />
        </>
      );
    case '⏱️':
    case '⏰':
      return (
        <>
          <circle cx="8" cy="8.8" r="4.8" fill="none" stroke="currentColor" strokeWidth="1.5" />
          <path d="M8 6.3v2.7l1.9 1.2M6.2 2.4h3.6M8 2.4v1.5" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
        </>
      );
    case '💻':
      return (
        <>
          <rect x="2.3" y="3" width="11.4" height="8" rx="1.5" fill="none" stroke="currentColor" strokeWidth="1.5" />
          <path d="M5.5 13.2h5M8 11v2.2" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
        </>
      );
    case '🗣️':
    case '🔊':
      return (
        <>
          <path d="M3 6.5h2.4l3.2-2.6v8.2L5.4 9.5H3z" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinejoin="round" />
          <path d="M10.8 5.6a3.4 3.4 0 0 1 0 4.8M12.6 4.1a5.4 5.4 0 0 1 0 7.8" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
        </>
      );
    case '📡':
      return (
        <>
          <circle cx="8" cy="11.5" r="1.4" fill="currentColor" />
          <path d="M5.2 8.9a4 4 0 0 1 5.6 0M3.1 6.7a7 7 0 0 1 9.8 0" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
        </>
      );
    case '🧠':
      return (
        <path
          d="M6.2 3.2a2.2 2.2 0 0 0-2.1 2.5A2.3 2.3 0 0 0 3 7.8a2.3 2.3 0 0 0 1.4 2.1 2.2 2.2 0 0 0 3.6 1.7V3.6a2.1 2.1 0 0 0-1.8-.4zM9.8 3.2a2.2 2.2 0 0 1 2.1 2.5A2.3 2.3 0 0 1 13 7.8a2.3 2.3 0 0 1-1.4 2.1A2.2 2.2 0 0 1 8 11.6V3.6a2.1 2.1 0 0 1 1.8-.4z"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.4"
          strokeLinejoin="round"
        />
      );
    case '⚙️':
      return (
        <>
          <circle cx="8" cy="8" r="2.2" fill="none" stroke="currentColor" strokeWidth="1.5" />
          <path d="M8 2.3v1.6M8 12.1v1.6M2.3 8h1.6M12.1 8h1.6M4 4l1.1 1.1M10.9 10.9L12 12M12 4l-1.1 1.1M5.1 10.9L4 12" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
        </>
      );
    case '⚡':
      return <path d="M9 2.2L4.2 8.7h3.6L7 13.8l4.8-6.5H8.2L9 2.2z" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round" />;
    case '📲':
    case '📩':
      return (
        <>
          <path d="M2.5 7.7L13.5 3 9.7 13.5 7.6 8.9 2.5 7.7z" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round" />
          <path d="M13.5 3L7.6 8.9" fill="none" stroke="currentColor" strokeWidth="1.4" />
        </>
      );
    case '🔌':
      return <path d="M6 2.8v2.6M10 2.8v2.6M4.5 5.4h7v2.4a3.5 3.5 0 0 1-7 0V5.4zM8 11.3v2.4" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />;
    case '🛠️':
      return <path d="M10.4 3.2a2.8 2.8 0 0 0-3.3 3.7L3.3 10.7a1.3 1.3 0 0 0 1.9 1.9l3.8-3.8a2.8 2.8 0 0 0 3.7-3.3l-1.6 1.6-1.4-1.4 1.6-1.6z" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinejoin="round" />;
    case '🚀':
      return (
        <>
          <path d="M8.8 2.6c2.2 0 4 1.6 4.4 4.1-1.3 1.5-2.8 2.8-4.5 3.8L5.5 7.3c1-1.7 2.3-3.2 3.3-4.7z" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinejoin="round" />
          <circle cx="9.2" cy="6.2" r="1" fill="currentColor" />
          <path d="M5.5 7.3L3.2 8.2l1.6 2.9 2.9 1.6.9-2.2" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinejoin="round" />
        </>
      );
    case '🎯':
      return (
        <>
          <circle cx="8" cy="8" r="5.5" fill="none" stroke="currentColor" strokeWidth="1.4" />
          <circle cx="8" cy="8" r="2.8" fill="none" stroke="currentColor" strokeWidth="1.4" />
          <circle cx="8" cy="8" r="1" fill="currentColor" />
        </>
      );
    case '📤':
      return <path d="M8 10V3.2M5.3 5.8L8 3l2.7 2.8M3 10.5v2a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1v-2" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />;
    case '📥':
      return <path d="M8 3v6.8M5.3 7.2L8 10l2.7-2.8M3 10.5v2a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1v-2" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />;
    case '✅':
      return (
        <>
          <circle cx="8" cy="8" r="5.5" fill="none" stroke="currentColor" strokeWidth="1.5" />
          <path d="M5.6 8.2l1.6 1.6 3.3-3.4" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
        </>
      );
    case '⚠️':
      return (
        <>
          <path d="M8 2.8L2.6 12.6h10.8L8 2.8z" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round" />
          <path d="M8 6.4v2.8M8 11v.2" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
        </>
      );
    case '🔁':
      return (
        <>
          <path d="M3.5 7A4.5 4.5 0 0 1 11.4 4.2M12.5 9a4.5 4.5 0 0 1-7.9 2.8" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
          <path d="M11.7 2.5v2.3H9.4M4.3 13.5v-2.3h2.3" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
        </>
      );
    case '💾':
      return (
        <>
          <path d="M3.2 3.2h7.6l2 2v7.6a1 1 0 0 1-1 1H4.2a1 1 0 0 1-1-1V3.2z" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinejoin="round" />
          <path d="M5.4 3.2v3h4.2v-3M5.4 13.8V9.5h5.2v4.3" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinejoin="round" />
        </>
      );
    case '📌':
      return <path d="M5.5 3.2h5l-.8 3.6 1.8 1.9v1H8.5v3.6h-1V9.7H4.5v-1l1.8-1.9-.8-3.6z" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinejoin="round" />;
    case '🗂️':
      return <path d="M2.6 4.5a1 1 0 0 1 1-1h3l1.2 1.4h4.6a1 1 0 0 1 1 1v6.2a1 1 0 0 1-1 1H3.6a1 1 0 0 1-1-1V4.5z" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinejoin="round" />;
    case '📜':
      return (
        <>
          <rect x="3.5" y="2.6" width="9" height="10.8" rx="1.4" fill="none" stroke="currentColor" strokeWidth="1.4" />
          <path d="M5.6 5.6h4.8M5.6 8h4.8M5.6 10.4h3.2" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
        </>
      );
    case '✨':
      return <path d="M8 2.4l1.2 3.4 3.4 1.2-3.4 1.2L8 11.6 6.8 8.2 3.4 7l3.4-1.2L8 2.4z" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinejoin="round" />;
    case '📎':
      return <path d="M10.8 5.2L6.4 9.6a1.6 1.6 0 0 0 2.3 2.3l4.6-4.6a3 3 0 0 0-4.2-4.2L4.2 8a4.2 4.2 0 0 0 6 6l3.7-3.7" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />;
    case '➕':
      return <path d="M8 3.4v9.2M3.4 8h9.2" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />;
    default:
      return null;
  }
}

export function SvgFlowIcon({
  icon,
  x,
  y,
  size = 13,
  color,
}: {
  icon: string;
  x: number;
  y: number;
  size?: number;
  color: string;
}): React.ReactElement {
  const glyph = renderGlyph(icon);
  if (!glyph) {
    return (
      <text x={x + size / 2} y={y + size - 1.5} textAnchor="middle" fontSize={size - 1}>
        {icon}
      </text>
    );
  }
  return (
    <g transform={`translate(${x}, ${y}) scale(${size / 16})`} color={color}>
      {glyph}
    </g>
  );
}

export function HtmlFlowIcon({
  icon,
  className = 'size-3.5 shrink-0',
}: {
  icon: string;
  className?: string;
}): React.ReactElement {
  const glyph = renderGlyph(icon);
  if (!glyph) {
    return <span aria-hidden="true">{icon}</span>;
  }
  return (
    <svg viewBox="0 0 16 16" className={className} aria-hidden="true">
      {glyph}
    </svg>
  );
}
