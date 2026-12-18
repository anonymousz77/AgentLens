import type { ReactNode } from "react";
import { NavLink, Link } from "react-router-dom";
import Mark from "./Mark";
import Icon from "./Icon";
import { useAppStore } from "../store/app";
import CloudBar from "../cloud/CloudBar";

const DEMO = import.meta.env.VITE_DEMO === "1";
const CLOUD = import.meta.env.VITE_DATA_SOURCE === "cloud";

const nav = [
  { to: "/app", label: "Overview", end: true },
  { to: "/app/sessions", label: "Sessions", end: false },
];

export default function Layout({ children }: { children: ReactNode }) {
  const total = useAppStore((s) => s.sessionsTotal);

  return (
    <div className="min-h-screen flex flex-col">
      <a
        href="#main"
        className="sr-only focus:not-sr-only focus:fixed focus:left-4 focus:top-4 focus:z-50 focus:px-4 focus:py-2"
        style={{ background: "var(--gold)", color: "var(--bg-base)" }}
      >
        Skip to content
      </a>
      <header className="sticky top-0 z-40 border-b" style={{ background: "rgb(11 10 9 / 0.95)", borderColor: "var(--border)" }}>
        <div className="wrap flex items-center gap-6 h-14">
          {DEMO ? (
            <a href="/" className="flex items-center gap-2.5 no-underline" aria-label="Skry home">
              <Mark size={24} />
              <span className="brand">Skry</span>
            </a>
          ) : (
            <Link to="/app" className="flex items-center gap-2.5 no-underline" aria-label="Skry overview">
              <Mark size={24} />
              <span className="brand">Skry</span>
            </Link>
          )}
          <nav aria-label="Dashboard" className="flex items-center gap-1">
            {nav.map((n) => (
              <NavLink key={n.to} to={n.to} end={n.end} className="nav-link">
                {n.label}
              </NavLink>
            ))}
          </nav>
          <div className="ml-auto flex items-center gap-4">
            <span className="mono-sm hidden sm:inline" style={{ color: "var(--text-dim)" }}>
              {total} session{total === 1 ? "" : "s"}
            </span>
            {CLOUD && (
              <div className="hidden md:block">
                <CloudBar />
              </div>
            )}
            {DEMO && (
              <a href="/docs/quickstart/" className="btn hidden md:inline-flex">
                Install
                <Icon name="right" size={14} />
              </a>
            )}
          </div>
        </div>
        {/* On narrow screens the org controls get their own row. */}
        {CLOUD && (
          <div className="wrap md:hidden pb-2">
            <CloudBar />
          </div>
        )}
      </header>
      <main id="main" className="flex-1">
        {children}
      </main>
    </div>
  );
}
