import { type ReactNode, useEffect, useRef, useState } from "react";
import type { NativePair } from "./feed-requests";

const links = [
  ["/", "Overview"],
  ["/#how", "How it works"],
  ["/feeds", "Feeds"],
  ["/demo", "Demo"],
  ["/#read", "Builders"],
] as const;

function homeLink() {
  return window.location.pathname === "/" ? "#overview" : "/";
}

export function Brand() {
  return <a className="brand" href={homeLink()} aria-label="Dwelt home">
    <span className="brand-mark" aria-hidden="true" /><strong>Dwelt</strong>
  </a>;
}

export function GitHub() {
  return <a className="repo-link" aria-label="GitHub" href="https://github.com/chigozzdevv/dwelt" target="_blank" rel="noreferrer">
    <svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
      <path d="M12 .7A11.5 11.5 0 0 0 8.36 23.1c.57.1.79-.25.79-.55v-2.14c-3.21.7-3.89-1.37-3.89-1.37-.52-1.34-1.28-1.69-1.28-1.69-1.05-.72.08-.7.08-.7 1.16.08 1.77 1.19 1.77 1.19 1.03 1.76 2.7 1.25 3.36.95.1-.74.4-1.25.73-1.54-2.56-.29-5.25-1.28-5.25-5.71 0-1.26.45-2.29 1.19-3.1-.12-.29-.52-1.47.11-3.06 0 0 .97-.31 3.17 1.18a11.1 11.1 0 0 1 5.78 0c2.2-1.49 3.16-1.18 3.16-1.18.64 1.59.24 2.77.12 3.06.74.81 1.19 1.84 1.19 3.1 0 4.44-2.7 5.41-5.27 5.7.41.36.78 1.06.78 2.14v3.17c0 .3.21.66.79.55A11.5 11.5 0 0 0 12 .7Z" />
    </svg>GitHub
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" aria-hidden="true"><path d="M3 13 13 3M4 3h9v9" /></svg>
  </a>;
}

export function Header({ action, nativePair }: { action?: ReactNode; nativePair?: NativePair }) {
  const page = window.location.pathname.replace(/\/$/, "") || "/";
  const target = (href: string) => {
    if (!nativePair || (href !== "/demo" && href !== "/feeds")) return href;
    const section = href === "/demo" && nativePair === "usdcx-ada-v2" ? "#borrow" : "";
    return `${href}?pair=${nativePair}${section}`;
  };
  const [section, setSection] = useState(page);
  const [open, setOpen] = useState(false);
  const toggle = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!open) return;
    const desktop = window.matchMedia("(min-width: 801px)");
    const close = () => setOpen(false);
    desktop.addEventListener("change", close);
    return () => desktop.removeEventListener("change", close);
  }, [open]);

  useEffect(() => {
    if (page !== "/") return;
    const how = document.getElementById("how");
    const read = document.getElementById("read");
    const update = () => {
      const y = Math.min(480, window.innerHeight / 2);
      const atBottom = window.scrollY > 0 && window.scrollY + window.innerHeight >= document.documentElement.scrollHeight - 1;
      setSection(read && (read.getBoundingClientRect().top < y || atBottom) ? "/#read"
        : how && how.getBoundingClientRect().top < y ? "/#how" : "/");
    };
    update();
    window.addEventListener("scroll", update, { passive: true });
    window.addEventListener("resize", update);
    return () => {
      window.removeEventListener("scroll", update);
      window.removeEventListener("resize", update);
    };
  }, [page]);
  return <header className="site-header" onKeyDown={event => {
    if (event.key === "Escape" && open) { setOpen(false); toggle.current?.focus(); }
  }} onBlur={event => {
    if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget)) setOpen(false);
  }}>
    <div className={action ? "wrap mast has-action" : "wrap mast"}>
      <Brand />
      <div className="quick-links">
        <a href={target("/feeds")} aria-current={page === "/feeds" ? "page" : undefined}>Feeds</a>
        <a href={target("/demo")} aria-current={page === "/demo" ? "page" : undefined}>Demo</a>
        <button ref={toggle} type="button" aria-controls="site-links" aria-expanded={open}
          aria-label={open ? "Close menu" : "Open menu"} onClick={() => setOpen(!open)}>
          <svg viewBox="0 0 24 24" width="23" height="23" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true">
            <path d={open ? "M5 5 19 19M5 19 19 5" : "M2 8H22M2 16H22"} />
          </svg>
        </button>
      </div>
      <nav className={open ? "is-open" : ""} aria-label="Primary" id="site-links" onClick={() => setOpen(false)}>
        {links.map(([href, name]) => <a key={href} href={href === "/" ? homeLink() : target(href)}
          aria-current={section === href ? (page === "/" ? "location" : "page") : undefined}>{name}</a>)}
        {open && <GitHub />}
      </nav>
      <div className="header-action" onClick={() => setOpen(false)}>
        <GitHub />
        {action}
      </div>
    </div>
    {open && <div className="menu-dismiss" aria-hidden="true" onClick={() => setOpen(false)} />}
  </header>;
}
