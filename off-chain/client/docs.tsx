import { isValidElement, useEffect, useLayoutEffect, useRef, useState, type MouseEvent, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { guides, repo, type Guide } from "./docs-content";
import { Header } from "./header";
import "./docs.css";

function plainText(node: ReactNode): string {
  if (typeof node === "string") return node;
  if (Array.isArray(node)) return node.map(plainText).join(" ");
  return isValidElement<{ children?: ReactNode }>(node) ? plainText(node.props.children) : "";
}

const contents = guides.flatMap(guide => guide.sections.map(section => ({
  name: guide.title,
  title: section.title,
  href: `${guide.path}#${section.id}`,
  text: [guide.group, guide.title, section.title, plainText(section.content)].join(" ").toLowerCase(),
})));

function Search() {
  const dialog = useRef<HTMLDialogElement>(null);
  const [query, setQuery] = useState("");
  const [cursor, setCursor] = useState(0);
  const words = query.trim().toLowerCase().split(/\s+/);
  const matches = contents.filter(entry => words.every(word => entry.text.includes(word)));
  function open() {
    setQuery("");
    setCursor(0);
    dialog.current?.showModal();
    dialog.current?.querySelector("input")?.focus();
  }

  useEffect(() => {
    function shortcut(event: KeyboardEvent) {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
        event.preventDefault();
        open();
      }
    }
    document.addEventListener("keydown", shortcut);
    return () => document.removeEventListener("keydown", shortcut);
  }, []);
  useEffect(() => {
    dialog.current?.querySelector(".selected")?.scrollIntoView({ block: "nearest" });
  }, [cursor, query]);

  return <>
    <button className="doc-search" type="button" onClick={open} aria-haspopup="dialog" aria-label="Search docs">
      <svg aria-hidden="true" width="17" height="17" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.6"><circle cx="8.4" cy="8.4" r="6" /><path d="m13 13 5 5" /></svg>
      <span>Search docs</span><kbd>{/Mac|iPhone|iPad/.test(navigator.platform) ? "⌘" : "Ctrl"} K</kbd>
    </button>
    <dialog className="search-modal" ref={dialog} aria-label="Search docs" onClick={event => {
      if (event.target === event.currentTarget) dialog.current?.close();
    }}>
      <div className="search-input">
        <input aria-label="Search documentation" type="search" placeholder="Search docs" autoComplete="off"
          value={query} onChange={event => { setQuery(event.target.value); setCursor(0); }}
          onKeyDown={event => {
            if (!matches.length) return;
            if (event.key === "Enter") dialog.current?.querySelector<HTMLAnchorElement>(".selected")?.click();
            if (event.key === "ArrowDown" || event.key === "ArrowUp") {
              event.preventDefault();
              setCursor((cursor + (event.key === "ArrowDown" ? 1 : -1) + matches.length) % matches.length);
            }
          }} />
        <button type="button" onClick={() => dialog.current?.close()} aria-label="Close search">×</button>
      </div>
      <div className="search-results">
        {!matches.length && <p role="status">No results found.</p>}
        {matches.map(({ name, title, href }, i) => <a key={href} href={href} className={i === cursor ? "selected" : undefined}
          onClick={() => dialog.current?.close()}>{title}<span>{name}</span></a>)}
      </div>
    </dialog>
  </>;
}

function Chapters({ current }: { current?: Guide }) {
  return <nav aria-label="Documentation" className="chapters">
    {guides.map((guide, i) => <div key={guide.path}>
      {guides[i - 1]?.group !== guide.group && <strong>{guide.group}</strong>}
      <a href={guide.path} aria-current={current === guide ? "page" : undefined}>{guide.title}</a>
    </div>)}
  </nav>;
}

function Outline({ guide }: { guide: Guide }) {
  const [active, setActive] = useState(guide.sections[0].id);
  useEffect(() => {
    const sections = guide.sections.map(({ id }) => document.getElementById(id)!);
    function update() {
      const end = scrollY + innerHeight >= document.documentElement.scrollHeight - 2;
      const current = end && scrollY > 0 ? sections.at(-1) : sections.findLast(node => node.getBoundingClientRect().top < 165);
      setActive((current ?? sections[0]).id);
    }
    update();
    window.addEventListener("scroll", update, { passive: true });
    window.addEventListener("resize", update);
    return () => {
      window.removeEventListener("scroll", update);
      window.removeEventListener("resize", update);
    };
  }, [guide]);
  return <aside className="doc-outline">
    <nav aria-label="On this page">
      <strong>On this page</strong>
      {guide.sections.map(({ id, title }) => <a key={id} href={`#${id}`} aria-current={active === id ? "location" : undefined}>{title}</a>)}
    </nav>
    <div className="doc-resources">
      <a href="https://www.npmjs.com/package/dwelt-sdk">npm package ↗</a>
      <a href={repo + "/blob/main/spec/dwelt.md"}>Protocol spec ↗</a>
    </div>
  </aside>;
}

function Article({ guide }: { guide: Guide }) {
  const index = guides.indexOf(guide);
  const prev = guides[index - 1], next = guides[index + 1];
  return <>
    <h1>{guide.title}</h1>
    <p className="doc-intro">{guide.description}</p>
    {guide.sections.map(({ id, title, content }) => <section key={id} id={id}>
      <h2><a href={`#${id}`}>{title}</a></h2>
      {content}
    </section>)}
    <nav className="doc-pages" aria-label="More guides">
      {prev && <a href={prev.path}><span>Previous</span>← {prev.title}</a>}
      {next && <a rel="next" href={next.path}><span>Next</span>{next.title} →</a>}
    </nav>
  </>;
}

function Docs() {
  const [path, setPath] = useState(location.pathname.replace(/\/$/, ""));
  const current = guides.find(guide => guide.path === path);
  const [menu, setMenu] = useState(false);
  const toggle = useRef<HTMLButtonElement>(null);
  const rail = useRef<HTMLElement>(null);

  useLayoutEffect(() => {
    document.title = `${current?.title ?? "Page not found"} · Dwelt Docs`;
    if (current) document.querySelector('meta[name="description"]')?.setAttribute("content", current.description);
    if (location.hash) document.getElementById(location.hash.slice(1))?.scrollIntoView();
  }, [current]);

  useEffect(() => {
    function back() {
      setMenu(false);
      setPath(location.pathname.replace(/\/$/, ""));
    }
    window.addEventListener("popstate", back);
    return () => window.removeEventListener("popstate", back);
  }, []);

  useEffect(() => {
    if (!menu) return;
    const close = (event: Event) => {
      if (!rail.current?.contains(event.target as Node)) setMenu(false);
    };
    document.addEventListener("pointerdown", close);
    document.addEventListener("focusin", close);
    return () => {
      document.removeEventListener("pointerdown", close);
      document.removeEventListener("focusin", close);
    };
  }, [menu]);

  function navigate(event: MouseEvent) {
    const link = (event.target as Element).closest("a");
    if (!link || event.button || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey ||
        link.origin !== location.origin || !guides.some(guide => guide.path === link.pathname)) return;
    setMenu(false);
    if (link.pathname === path && link.hash) return;
    event.preventDefault();
    if (location.href !== link.href) history.pushState(null, "", link.href);
    setPath(link.pathname);
    document.getElementById("content")?.focus({ preventScroll: true });
    window.scrollTo(0, 0);
  }

  return <div className="docs" onClick={navigate}>
    <Header />
    <div className="wrap docs-layout">
      <aside ref={rail} className="doc-rail" onKeyDown={event => {
        if (event.key === "Escape" && menu) { setMenu(false); toggle.current?.focus(); }
      }}>
        <button className="doc-toggle" type="button" ref={toggle} aria-expanded={menu} aria-controls="doc-index"
          onClick={() => setMenu(!menu)}>Guides <span aria-hidden="true">{menu ? "−" : "+"}</span></button>
        <Search />
        <div className={menu ? "index-open" : ""} id="doc-index"><Chapters current={current} /></div>
      </aside>
      <main id="content" className="doc-article" tabIndex={-1}>
        {current ? <Article guide={current} key={path} /> : <><h1>Page not found</h1><a href="/docs">Open quickstart →</a></>}
      </main>
      {current && <Outline key={path} guide={current} />}
    </div>
  </div>;
}

createRoot(document.getElementById("root")!).render(<Docs />);
