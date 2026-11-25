import React, { useState } from "react";

export interface WidgetCardProps {
  title: string;
  initialCount?: number;
  maxLimit?: number;
}

export function getStatusBadge(count: number, maxLimit: number): string {
  if (count <= 0) return "idle";
  if (count >= maxLimit) return "limit";
  return "active";
}

export function WidgetCard({ title, initialCount = 0, maxLimit = 10 }: WidgetCardProps) {
  const [count, setCount] = useState(initialCount);

  const handleIncrement = () => {
    setCount(prev => (prev < maxLimit ? prev + 1 : prev));
  };

  const handleReset = () => {
    setCount(0);
  };

  const status = getStatusBadge(count, maxLimit);

  return (
    <section data-testid="widget-card" data-status={status}>
      <header>
        <h2>{title}</h2>
        <span>{status}</span>
      </header>
      <div>
        <button type="button" onClick={handleIncrement}>Increment ({count})</button>
        <button type="button" onClick={handleReset}>Reset</button>
      </div>
      <ul>
        {Array.from({ length: 12 }, (_, idx) => (
          <li key={idx}>
            Item {idx + 1}: {title} [{count}/{maxLimit}] - row metadata block
          </li>
        ))}
      </ul>
      <footer>
        <p>Line padding for realistic component size benchmark A</p>
        <p>Line padding for realistic component size benchmark B</p>
        <p>Line padding for realistic component size benchmark C</p>
        <p>Line padding for realistic component size benchmark D</p>
        <p>Line padding for realistic component size benchmark E</p>
        <p>Line padding for realistic component size benchmark F</p>
        <p>Line padding for realistic component size benchmark G</p>
        <p>Line padding for realistic component size benchmark H</p>
        <p>Line padding for realistic component size benchmark I</p>
        <p>Line padding for realistic component size benchmark J</p>
        <p>Line padding for realistic component size benchmark K</p>
        <p>Line padding for realistic component size benchmark L</p>
        <p>Line padding for realistic component size benchmark M</p>
        <p>Line padding for realistic component size benchmark N</p>
        <p>Line padding for realistic component size benchmark O</p>
        <p>Line padding for realistic component size benchmark P</p>
        <p>Line padding for realistic component size benchmark Q</p>
        <p>Line padding for realistic component size benchmark R</p>
        <p>Line padding for realistic component size benchmark S</p>
        <p>Line padding for realistic component size benchmark T</p>
        <p>Line padding for realistic component size benchmark U</p>
        <p>Line padding for realistic component size benchmark V</p>
        <p>Line padding for realistic component size benchmark W</p>
        <p>Line padding for realistic component size benchmark X</p>
        <p>Line padding for realistic component size benchmark Y</p>
        <p>Line padding for realistic component size benchmark Z</p>
      </footer>
    </section>
  );
}
