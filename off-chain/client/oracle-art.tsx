const plate = "M137 8Q121 0 137 -8L321 -102Q340 -112 359 -102L543 -8Q559 0 543 8L359 102Q340 112 321 102Z";
const rim = "M129 0Q129 4 137 8L321 102Q340 112 359 102L543 8Q551 4 551 0";
const wires = [
  "M310 374 140 288 78 288 6 251", "M315 389 144 302 65 302 -8 265",
  "M220 362 133 318 54 318 1 345", "M201 365 101 365 -6 419",
  "M270 393 152 453 74 453 20 480", "M270 409 142 474 88 474 20 509",
  "M308 407 242 441 242 475 97 549", "M318 439 274 461 274 494 175 545",
];
const curve = "M187 294 C210 276 217 287 230 257 S254 231 270 236 S293 244 308 196 S331 133 347 149 S370 210 395 192 S423 151 438 158 S469 161 493 82";
const curtain = curve + " L493 273 187 319Z";

function Slab({ y, depth, glass = false }: { y: number; depth: number; glass?: boolean }) {
  return <g transform={`translate(0 ${y})`}>
    <path d={plate} transform={`translate(0 ${depth})`} fill="#091517" stroke={glass ? "#548c7b" : "#344346"} />
    <path d={`${rim}v${depth}Q551 ${depth + 4} 543 ${depth + 8}L359 ${depth + 102}Q340 ${depth + 112} 321 ${depth + 102}L137 ${depth + 8}Q129 ${depth + 4} 129 ${depth}Z`}
      fill={glass ? "url(#jade)" : "url(#steel)"} />
    <path d={plate} fill={glass ? "url(#crystal)" : "url(#metal)"} stroke={glass ? "#97ebce" : "#516863"} />
    <path d={rim} stroke={glass ? "#e4fff5" : "#91ada8"} strokeWidth="1.25" fill="none" />
    <path d={rim} stroke={glass ? "#55ffba" : "#62746e"} opacity=".68" fill="none" transform={`translate(0 ${depth - 3})`} />
  </g>;
}

function Connections() {
  return <g fill="none" stroke="#487665" strokeWidth=".95">
    {wires.map((d, i) => <g key={d}>
      <path d={d} opacity=".52" />
      {i % 3 !== 0 && <path className="packet" pathLength="1" strokeWidth="1.6" stroke="url(#signal)" d={d}
        style={{ animationDelay: `-${i * .83}s` }} />}
    </g>)}
    {[[141, 288], [65, 302], [100, 365], [150, 454], [242, 475], [274, 493]].map(([cx, cy]) =>
      <circle key={cx} cx={cx} cy={cy} r="3.2" fill="#0c1615" stroke="#689987" />)}
  </g>;
}

export function OracleArt() {
  return <svg className="oracle-art" viewBox="0 0 680 550" aria-hidden="true" fill="none">
    <defs>
      <linearGradient id="steel">
        <stop stopColor="#283637" /><stop offset=".03" stopColor="#556764" /><stop offset=".09" stopColor="#243030" />
        <stop offset=".45" stopColor="#172021" /><stop offset=".49" stopColor="#354b48" /><stop offset=".51" stopColor="#152422" />
        <stop offset=".56" stopColor="#090f10" /><stop offset=".95" stopColor="#152220" /><stop offset=".98" stopColor="#31413c" /><stop offset="1" stopColor="#0f1717" />
      </linearGradient>
      <linearGradient id="jade">
        <stop stopColor="#588e7d" /><stop offset=".025" stopColor="#beffdf" /><stop offset=".055" stopColor="#2a7063" />
        <stop offset=".28" stopColor="#142f2c" /><stop offset=".46" stopColor="#367260" /><stop offset=".5" stopColor="#b6fce1" />
        <stop offset=".54" stopColor="#346459" /><stop offset=".89" stopColor="#0f2923" /><stop offset=".98" stopColor="#4aa484" /><stop offset="1" stopColor="#98e8c9" />
      </linearGradient>
      <linearGradient id="metal" x2=".6" y2="1">
        <stop stopColor="#465751" /><stop offset=".48" stopColor="#162524" /><stop offset="1" stopColor="#30413e" />
      </linearGradient>
      <linearGradient id="crystal" x1="0" y1=".2" x2=".83" y2=".8">
        <stop stopColor="#498d7b" /><stop offset=".23" stopColor="#152f2b" /><stop offset=".6" stopColor="#0f2a26" />
        <stop offset=".8" stopColor="#1a4339" /><stop offset="1" stopColor="#366253" />
      </linearGradient>
      <linearGradient id="signal"><stop stopColor="#a2ffcf" /><stop offset="1" stopColor="#25e4a0" /></linearGradient>
      <linearGradient id="projection" x1=".44" y1=".12" x2=".6" y2=".9">
        <stop stopColor="#8effd3" stopOpacity=".64" /><stop offset=".55" stopColor="#3cde9a" stopOpacity=".26" />
        <stop offset="1" stopColor="#0b7554" stopOpacity=".05" />
      </linearGradient>
      <radialGradient id="halo">
        <stop stopColor="#50f6b3" stopOpacity=".75" /><stop offset="1" stopColor="#0de493" stopOpacity="0" />
      </radialGradient>
      <radialGradient id="edge"><stop offset=".48" stopColor="white" /><stop offset="1" stopColor="white" stopOpacity="0" /></radialGradient>
      <mask id="fade"><rect width="680" height="550" fill="url(#edge)" /></mask>
      <pattern id="grid" width="28" height="28" patternUnits="userSpaceOnUse" patternTransform="matrix(1 .51 -1 .51 340 300)">
        <path d="M28 0H0V28" stroke="#85caae" strokeOpacity=".44" strokeWidth=".8" />
        <circle r="1.5" fill="#c5f4df" />
      </pattern>
      <pattern id="hatch" width="5" height="6" patternUnits="userSpaceOnUse"><path d="M.5 0V6" stroke="#a0ffdd" strokeOpacity=".32" /></pattern>
      <clipPath id="hologram"><path d={curtain} /></clipPath>
      <filter id="shine" x="-70%" y="-70%" width="240%" height="240%"><feGaussianBlur stdDeviation="7" /></filter>
    </defs>
    <g mask="url(#fade)">
      <ellipse cx="340" cy="304" rx="325" ry="245" fill="url(#halo)" opacity=".2" />
      <path fill="url(#grid)" d="M0 0H680V550H0Z" opacity=".17" />
      <Connections /><g transform="translate(680 0) scale(-1 1)"><Connections /></g>
    </g>
    <ellipse cx="340" cy="403" rx="251" ry="113" fill="url(#halo)" opacity=".25" />
    <Slab y={371} depth={27} />
    <g transform="matrix(.9 .46 0 1 156 391)">
      {Array.from({ length: 23 }, (_, i) => <path key={i} d={`M${i * 5} 0v13`} stroke="#0a1011" strokeWidth="2.7" />)}
    </g>
    <g transform="matrix(.9 -.46 0 1 382 465)">
      {[0,1,2].map(i => <rect key={i} x={i * 13} y="-2" width="8" height="4" rx="1" fill={i === 2 ? "#426558" : "#a0ffd2"} />)}
      <rect x="94" y="-4" width="54" height="8" rx="2" fill="#050b0a" stroke="#324440" />
    </g>
    <path d={plate} transform="translate(0 367)" fill="#0c211d" stroke="#7ea497" />
    <path d={rim} transform="translate(0 359)" stroke="#73ffc2" strokeWidth="5" filter="url(#shine)" />
    <path d={rim} transform="translate(0 359)" stroke="#83ffd0" strokeWidth="2" />
    <Slab y={331} depth={23} />
    <path d={plate} transform="translate(34 330) scale(.9)" stroke="#061615" strokeWidth="2" />
    <path d={plate} transform="translate(51 330) scale(.85)" fill="#091b19" stroke="#91cfb8" strokeOpacity=".6" />
    <path d={plate} transform="translate(51 330) scale(.85)" fill="url(#grid)" opacity=".72" />
    <g transform="translate(0 313)" stroke="#63ecb4">
      <path d={rim} strokeWidth="15" opacity=".4" filter="url(#shine)" />
      <path d={rim} opacity=".62" strokeDasharray="1 5" strokeWidth="3" />
    </g>
    <Slab y={296} depth={12} glass />
    <path d={plate} transform="translate(16 296) scale(.953)" stroke="#7edcba" strokeWidth=".9" opacity=".9" />
    <path d={plate} transform="translate(0 296)" fill="url(#grid)" opacity=".7" />
    <path d="m189 328 131 67q20 11 40 0l130-67" stroke="#baffdf" strokeOpacity=".62" strokeWidth="2" strokeDasharray="1 7" />
    <g transform="matrix(1 .51 -1 .51 340 364)" fill="#d9fff4">
      <path d="M-18 11 -10 -11H-1L-9 11ZM0 11 8 -11H17L9 11Z" />
    </g>
    <path d="M187 319 493 273" stroke="#66ffbb" strokeWidth="14" filter="url(#shine)" opacity=".35" />
    <path d="M187 319 493 273" stroke="#71efc1" strokeWidth="1.6" />
    <g opacity=".62">
      {Array.from({ length: 4 }, (_, i) => <path key={i} d={curve}
        transform={`translate(${-36 + i * 9} ${-18 + i * 4.5})`} stroke="#87ffcd" opacity={.23 + i * .1} />)}
    </g>
    <path d={curtain} fill="url(#projection)" />
    <path d={curtain} fill="url(#hatch)" />
    <g clipPath="url(#hologram)">
      {Array.from({ length: 14 }, (_, i) => <path key={i} d={curve} transform={`translate(0 ${(i + 1) * 9})`}
        stroke="#82ffcc" opacity={.42 - .03 * i} />)}
      <rect className="scan" width="28" height="380" fill="#7effbd" opacity=".16" />
    </g>
    <path d={curve} stroke="#37f2a6" strokeWidth="10" opacity=".55" filter="url(#shine)" />
    <path d={curve} stroke="#afffdb" strokeWidth="3.2" strokeLinecap="round" />
    {[[187,294,319], [270,236,307],[347,149,295],[395,192,288],[493,82,273]].map(([cx,cy,base]) =>
      <g key={cx}>
        <path d={`M${cx} ${cy}V${base}`} stroke="#b9ffe2" strokeOpacity=".8" strokeDasharray="2 4" />
        <ellipse cx={cx} cy={base} rx="4" ry="2" fill="#aaffdc"/>
        <circle cx={cx} cy={cy} r="15" fill="url(#halo)" />
        <circle cx={cx} cy={cy} r={cx === 493 ? 5 : 3.4} fill="#e7fff9" stroke="#7bffce" />
      </g>)}
    <circle className="art-ping" cx="493" cy="82" r="12" stroke="#8affcf" />
  </svg>;
}
