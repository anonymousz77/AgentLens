import { useEffect, useState, type FormEvent } from "react";
import { AUTH_CONFIGURED, sendMagicLink } from "./auth";

type State = { kind: "idle" } | { kind: "sending" } | { kind: "sent"; email: string } | { kind: "error"; message: string };

/** Email magic-link sign-in for org members (Supabase Auth). */
export default function SignIn() {
  const [email, setEmail] = useState("");
  const [state, setState] = useState<State>({ kind: "idle" });

  useEffect(() => {
    document.title = "Sign in · Skry";
    return () => {
      document.title = "Skry dashboard";
    };
  }, []);

  async function submit(e: FormEvent) {
    e.preventDefault();
    const address = email.trim();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(address)) {
      setState({ kind: "error", message: "Enter a valid email address." });
      return;
    }
    setState({ kind: "sending" });
    try {
      await sendMagicLink(address);
      setState({ kind: "sent", email: address });
    } catch (err) {
      setState({ kind: "error", message: err instanceof Error ? err.message : "The link could not be sent." });
    }
  }

  return (
    <div className="wrap py-16">
      <div className="panel max-w-md p-8 space-y-6">
        <div className="space-y-2">
          <h1 className="page-title">Sign in</h1>
          <p className="m-0" style={{ color: "var(--text-muted)" }}>
            Members see their organisation's sessions. Anyone can browse the demo org without signing in.
          </p>
        </div>
        {!AUTH_CONFIGURED ? (
          <p role="alert" className="m-0 text-sm" style={{ color: "var(--text-muted)" }}>
            Sign-in is not configured on this deployment.
          </p>
        ) : state.kind === "sent" ? (
          <p role="status" className="m-0" style={{ color: "var(--text-primary)" }}>
            Check {state.email} for a sign-in link. It brings you back here.
          </p>
        ) : (
          <form className="space-y-4" onSubmit={(e) => void submit(e)} noValidate>
            <label className="block space-y-2">
              <span className="label">Work email</span>
              <input
                type="email"
                autoComplete="email"
                required
                className="input w-full"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
              />
            </label>
            {state.kind === "error" && (
              <p role="alert" className="m-0 text-sm" style={{ color: "var(--score-lo)" }}>
                {state.message}
              </p>
            )}
            <button type="submit" className="btn" disabled={state.kind === "sending"}>
              {state.kind === "sending" ? "Sending…" : "Email me a sign-in link"}
            </button>
          </form>
        )}
        <p className="m-0 text-sm" style={{ color: "var(--text-dim)" }}>
          An admin adds you to an org after your first sign-in. Session summaries only: source code never leaves your
          developers' machines.
        </p>
      </div>
    </div>
  );
}
