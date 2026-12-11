import { memo } from "react";

const threads = Array.from({ length: 43 }, (_, i) => {
  const t = i / 42;
  return <path key={i} d={`M0 ${218 + t * 90}
    C65 ${218 + t * 60} 84 ${20 + t * 215} 138 ${154 + t * 116}
    S202 ${343 - t * 276} 278 ${225 - t * 12}
    Q318 222 356 222`}
    strokeWidth={1.5 + t * .8} strokeDasharray={`.1 ${4.5 + t}`} />;
});

const ribbons = Array.from({ length: 16 }, (_, i) => {
  const t = i / 15;
  return <path key={i} opacity={1 - t * .94} d={`M356 222
    C438 222 460 ${251 + t * 46} 538 ${210 + t * 36}
    S630 ${176 + t * 35} 696 ${188 + t * 62}`} />;
});

export const FeedArt = memo(function FeedArt() {
  return <svg className="feed-art" viewBox="0 0 696 440" fill="none" role="img"
    aria-label="Pool observations pass through Dwelt to produce a time-weighted price.">
    <defs>
      <linearGradient id="samples">
        <stop stopColor="#9cebd6" stopOpacity="0" />
        <stop offset=".34" stopColor="#99d4c4" stopOpacity=".7" />
        <stop offset=".68" stopColor="#baf9e6" />
        <stop offset="1" stopColor="#66efc1" />
      </linearGradient>
      <linearGradient id="average">
        <stop stopColor="#84ffd0" />
        <stop offset=".63" stopColor="#75eabd" stopOpacity=".8" />
        <stop offset="1" stopColor="#75eabd" stopOpacity="0" />
      </linearGradient>
      <linearGradient id="face" x2=".26" y2="1">
        <stop stopColor="#b9fbe5" />
        <stop offset=".21" stopColor="#4ac99e" />
        <stop offset=".55" stopColor="#1b745e" />
        <stop offset=".87" stopColor="#123e36" />
        <stop offset="1" stopColor="#0f2b28" />
      </linearGradient>
      <linearGradient id="rim" x2="0" y2="1">
        <stop stopColor="#e0fff4" />
        <stop offset=".35" stopColor="#73debb" />
        <stop offset=".7" stopColor="#2b7562" />
        <stop offset="1" stopColor="#80cdb3" />
      </linearGradient>
      <pattern id="grooves" width="4" height="6" patternUnits="userSpaceOnUse">
        <path d="M.5 0V6" stroke="#082a22" strokeOpacity=".52" />
        <path d="M1.5 0V6" stroke="#c7ffe7" strokeOpacity=".28" />
      </pattern>
      <g id="blade" strokeLinejoin="round">
        <path d="M0 0 16-10H87L71 0Z" fill="#bafbe0" stroke="#d1ffef" />
        <path d="M71 0 87-10V248L71 258Z" fill="#12382e" stroke="url(#rim)" />
        <path d="M76-3V255M81-6V252" stroke="#61bf9b" strokeOpacity=".55" />
        <rect width="71" height="258" fill="url(#face)" />
        <rect width="71" height="258" fill="url(#grooves)" stroke="url(#rim)" strokeWidth="1.5" />
      </g>
    </defs>
    <g strokeLinecap="round">
      <g stroke="url(#samples)">{threads}</g>
      <g stroke="url(#average)">{ribbons}</g>
      <path d="M356 222C438 222 460 251 538 210S630 176 696 188" stroke="url(#average)" strokeWidth="2.5" />
      <g transform="translate(300 96) skewX(-21)">
        <use href="#blade" />
        <use href="#blade" x="115" />
      </g>
      <path d="M244 222H356C394 222 420 228 453 229" stroke="#d8fff3" strokeWidth="1.5" strokeOpacity=".32" />
      <path className="art-trace" pathLength="1" stroke="#caffef" strokeWidth="2.5"
        d="M244 222H356C438 222 460 251 538 210S630 176 696 188" />
      <g className="art-key">
        <path d="M114 137V74H54M538 211V332H594" stroke="#80b0a2" strokeOpacity=".62" />
        <circle cx="114" cy="137" r="4.5" fill="#e1fff7" />
        <circle cx="538" cy="210" r="5" fill="#a4ffde" />
        <text x="54" y="60">Pool samples</text>
        <text x="594" y="359" textAnchor="end">Dwelt TWAP</text>
      </g>
    </g>
  </svg>;
});
