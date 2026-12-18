import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { currentOrg, fetchOrgs, switchOrg, type CloudOrg } from "../api/cloud";
import { AUTH_CONFIGURED, currentSession, onAuthChange, signOut } from "./auth";

/** Header controls of the org dashboard: which org, and who is signed in. */
export default function CloudBar() {
  const [orgs, setOrgs] = useState<CloudOrg[] | null>(null);
  const [email, setEmail] = useState<string | null>(null);
  const active = currentOrg();

  useEffect(() => {
    let stop: (() => void) | undefined;
    const load = (refresh = false) => {
      fetchOrgs(refresh)
        .then(setOrgs)
        .catch(() => setOrgs([]));
    };
    void currentSession().then((s) => setEmail(s?.user.email ?? null));
    void onAuthChange((s) => {
      setEmail(s?.user.email ?? null);
      load(true);
    }).then((unsubscribe) => (stop = unsubscribe));
    load();
    return () => stop?.();
  }, []);

  const known = orgs ?? [];
  const options = known.some((o) => o.slug === active)
    ? known
    : [...known, { slug: active, name: active, is_public_demo: false, retention_days: 0, role: null }];

  return (
    <div className="flex items-center gap-3">
      <label className="flex items-center gap-2 min-w-0 flex-1 md:flex-none">
        <span className="label hidden md:inline">Org</span>
        <select
          className="input py-1 text-sm min-w-0 w-full md:w-auto"
          value={active}
          onChange={(e) => switchOrg(e.target.value)}
          aria-label="Organisation"
          disabled={orgs === null}
        >
          {options.map((o) => (
            <option key={o.slug} value={o.slug}>
              {o.name}
              {o.is_public_demo ? " (demo)" : ""}
            </option>
          ))}
        </select>
      </label>
      {AUTH_CONFIGURED &&
        (email ? (
          <button
            type="button"
            className="btn"
            onClick={() => void signOut().then(() => switchOrg(import.meta.env.VITE_SKRY_DEMO_ORG ?? "demo"))}
            title={email}
          >
            Sign out
          </button>
        ) : (
          <Link to="/app/signin" className="btn">
            Sign in
          </Link>
        ))}
    </div>
  );
}
