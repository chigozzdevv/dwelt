import type { ReactNode } from "react";

export function Metric({ label, children }: { label: string; children: ReactNode }) {
  return <div className="metric"><span>{label}</span><strong>{children}</strong></div>;
}
