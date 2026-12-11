import { useEffect, useRef } from "react";

function paint(canvas: HTMLCanvasElement) {
  const ctx = canvas.getContext("2d");
  const { width, height } = canvas.getBoundingClientRect();
  if (!ctx || !width || !height) return;
  const scale = Math.min(window.devicePixelRatio, 2);
  canvas.width = Math.round(width * scale);
  canvas.height = Math.round(height * scale);
  ctx.scale(scale, scale);
  ctx.globalCompositeOperation = "lighter";

  const center = width / 2;
  const reach = center * .94;
  for (const side of [-1, 1]) {
    const edge = center + side * center;
    const bend = side === 1 ? .11 : 0;
    const ink = ctx.createLinearGradient(edge, 0, edge - side * reach, 0);
    ink.addColorStop(0, "rgba(47, 154, 128, .4)");
    ink.addColorStop(.23, "rgba(77, 205, 167, .7)");
    ink.addColorStop(.47, "rgba(76, 205, 193, .34)");
    ink.addColorStop(.86, "rgba(28, 104, 102, 0)");
    ctx.strokeStyle = ctx.fillStyle = ink;
    for (let row = 0; row < 82; row++) {
      const depth = row / 81;
      const wave = (t: number) => {
        const phase = t * 6.9 + depth * 2.9 + bend;
        const arc = Math.sin(phase) * (.27 - depth * .08) + .065 * Math.cos(phase * 1.9);
        return height * (.51 + depth * .24 - arc * (1 - t) - bend * (1 - t) + .21 * t);
      };
      ctx.beginPath();
      for (let column = 0; column <= 160; column++) {
        const t = column / 160;
        ctx.lineTo(edge - side * t * reach, wave(t));
      }
      ctx.lineWidth = row % 12 === 0 ? 1 : .6;
      ctx.globalAlpha = .19 + .53 * Math.pow(1 - depth, 3);
      ctx.stroke();
      if (row % 3) continue;
      for (let column = 0; column < 110; column++) {
        const t = (column + depth * 1.75) / 110;
        const peak = Math.sin(137 * column + 37 * row) > .97;
        ctx.globalAlpha = peak ? .9 : .37;
        ctx.beginPath();
        ctx.arc(edge - side * t * reach, wave(t), peak ? 1.65 : .75, 0, Math.PI * 2);
        ctx.fill();
      }
    }
  }
}

export function SignalField() {
  const canvas = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const element = canvas.current;
    if (!element) return;
    const observer = new ResizeObserver(() => paint(element));
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  return <canvas className="signal-field" ref={canvas} aria-hidden="true" />;
}
