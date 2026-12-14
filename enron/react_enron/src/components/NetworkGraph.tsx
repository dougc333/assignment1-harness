import React, { useMemo, useState } from 'react';

interface Props {
  nodes: { id: string; label: string; volume: number }[];
  edges: { source: string; target: string; weight: number }[];
  onSelectSender: (emailAddr: string) => void;
}

export const NetworkGraph: React.FC<Props> = ({ nodes, edges, onSelectSender }) => {
  const [hovered, setHovered] = useState<string | null>(null);

  const width = 680;
  const height = 420;
  const cx = width / 2;
  const cy = height / 2;
  const radius = Math.min(width, height) * 0.36;

  const positioned = useMemo(() => {
    const maxVol = Math.max(1, ...nodes.map((n) => n.volume));
    return nodes.map((n, i) => {
      const angle = (2 * Math.PI * i) / Math.max(nodes.length, 1) - Math.PI / 2;
      const x = cx + radius * Math.cos(angle);
      const y = cy + radius * Math.sin(angle);
      const lx = cx + (radius + 26) * Math.cos(angle);
      const ly = cy + (radius + 26) * Math.sin(angle);
      const r = 7 + (11 * n.volume) / maxVol;
      return { ...n, x, y, lx, ly, r, angle };
    });
  }, [nodes, cx, cy, radius]);

  const byId = useMemo(
    () => Object.fromEntries(positioned.map((n) => [n.id, n])),
    [positioned],
  );
  const maxWeight = Math.max(1, ...edges.map((e) => e.weight));

  if (nodes.length === 0) {
    return (
      <div className="empty-state">
        No sender → recipient edges indexed yet. Unpack emails to see the Enron communication graph.
      </div>
    );
  }

  return (
    <div className="network-wrap">
      <div className="network-hint">
        Hover a custodian to highlight their communication links · Click any node to inspect their uncompressed emails
      </div>
      <svg viewBox={`0 0 ${width} ${height}`} className="network-svg">
        {/* Curved edges */}
        {edges.map((e, idx) => {
          const s = byId[e.source];
          const t = byId[e.target];
          if (!s || !t) return null;
          const active = hovered === e.source || hovered === e.target;
          const dimmed = hovered !== null && !active;
          const strokeWidth = 1 + (4.5 * e.weight) / maxWeight;
          const d = `M ${s.x} ${s.y} Q ${cx} ${cy} ${t.x} ${t.y}`;
          return (
            <path
              key={`${e.source}-${e.target}-${idx}`}
              d={d}
              fill="none"
              stroke={active ? '#2563eb' : '#94a3b8'}
              strokeOpacity={dimmed ? 0.12 : active ? 0.85 : 0.35}
              strokeWidth={strokeWidth}
            >
              <title>{`${e.source} → ${e.target}: ${e.weight} emails`}</title>
            </path>
          );
        })}

        {/* Custodian nodes */}
        {positioned.map((n) => {
          const isHovered = hovered === n.id;
          const isConnected =
            hovered !== null &&
            edges.some(
              (e) =>
                (e.source === hovered && e.target === n.id) ||
                (e.target === hovered && e.source === n.id),
            );
          const dimmed = hovered !== null && !isHovered && !isConnected;
          const anchor = Math.cos(n.angle) > 0.2 ? 'start' : Math.cos(n.angle) < -0.2 ? 'end' : 'middle';
          return (
            <g
              key={n.id}
              className="network-node"
              onMouseEnter={() => setHovered(n.id)}
              onMouseLeave={() => setHovered(null)}
              onClick={() => onSelectSender(n.id)}
              style={{ opacity: dimmed ? 0.25 : 1 }}
            >
              <circle
                cx={n.x}
                cy={n.y}
                r={n.r}
                fill={isHovered ? '#1d4ed8' : isConnected ? '#0d9488' : '#3b82f6'}
                stroke="#ffffff"
                strokeWidth={2}
              >
                <title>{`${n.id} (${n.volume} weighted links) — click to filter emails`}</title>
              </circle>
              <text
                x={n.lx}
                y={n.ly + 4}
                textAnchor={anchor}
                className="network-label"
              >
                {n.label}
              </text>
            </g>
          );
        })}
      </svg>
    </div>
  );
};
