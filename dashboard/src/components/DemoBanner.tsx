import { useEffect, useState } from "react";
import { fetchMeta } from "../api/client";
import { currentOrg, fetchOrgs } from "../api/cloud";
import { AUTH_CONFIGURED } from "../cloud/auth";

const DEMO_BUILD = import.meta.env.VITE_DEMO === "1";
const CLOUD = import.meta.env.VITE_DATA_SOURCE === "cloud";

/** A strip under the header whenever the data is synthetic. */
export default function DemoBanner() {
  const [demo, setDemo] = useState(DEMO_BUILD);
  const [auto, setAuto] = useState(false);

  useEffect(() => {
    if (DEMO_BUILD) return;
    if (CLOUD) {
      const slug = currentOrg();
      fetchOrgs()
        .then((orgs) => setDemo(orgs.some((o) => o.slug === slug && o.is_public_demo)))
        .catch(() => undefined);
      return;
    }
    fetchMeta()
      .then((m) => {
        setDemo(m.demo);
        setAuto(m.autoDemo);
      })
      .catch(() => undefined);
  }, []);

  if (!demo) return null;

  return (
    <div
      role="note"
      className="fixed bottom-0 inset-x-0 z-30 border-t"
      style={{ background: "var(--bg-surface)", borderColor: "var(--border)" }}
    >
      {/* One line at a fixed height, so a late web font cannot change its size and shift the page. */}
      <div className="wrap flex items-center gap-4 h-10 text-sm whitespace-nowrap overflow-hidden" style={{ color: "var(--text-muted)" }}>
        <span className="label shrink-0" style={{ color: "var(--gold)" }}>
          Demo data
        </span>
        {DEMO_BUILD ? (
          <>
            <span className="hidden md:inline truncate">36 synthetic sessions, scored by the real engine.</span>
            <a href="/docs/quickstart/" className="shrink-0" style={{ color: "var(--gold-bright)" }}>
              Score your own sessions
            </a>
          </>
        ) : CLOUD ? (
          <>
            <span className="truncate">Public demo org: synthetic sessions, sent through the real ingest API.</span>
            {AUTH_CONFIGURED && (
              <a href="/app/signin" className="shrink-0 hidden sm:inline" style={{ color: "var(--gold-bright)" }}>
                Sign in for your org
              </a>
            )}
          </>
        ) : auto ? (
          <span className="truncate">
            Nothing recorded here yet. Start with <code className="mono-sm" style={{ color: "var(--text-primary)" }}>skry session start</code>
          </span>
        ) : (
          <span className="truncate">
            Synthetic sessions. Run <code className="mono-sm" style={{ color: "var(--text-primary)" }}>skry dashboard</code> without{" "}
            <code className="mono-sm" style={{ color: "var(--text-primary)" }}>--demo</code> for your own.
          </span>
        )}
      </div>
    </div>
  );
}
