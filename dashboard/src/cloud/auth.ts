/**
 * Member sign-in for the org dashboard (cloud builds only): Supabase Auth
 * email magic links. The Supabase client is loaded on first use and only in
 * cloud builds, so the local and demo dashboards never download it.
 *
 * Only the publishable key reaches the browser. The access token is sent to
 * the Skry Cloud API, which forwards it to Postgres, where RLS applies it.
 */
import type { Session, SupabaseClient } from "@supabase/supabase-js";

export const CLOUD = import.meta.env.VITE_DATA_SOURCE === "cloud";
const URL_ = import.meta.env.VITE_SUPABASE_URL;
const KEY = import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY;

/** Sign-in needs a Supabase project; without one the dashboard shows the public demo org only. */
export const AUTH_CONFIGURED = CLOUD && Boolean(URL_) && Boolean(KEY);

let client: Promise<SupabaseClient> | null = null;

function supabase(): Promise<SupabaseClient> {
  if (!AUTH_CONFIGURED) return Promise.reject(new Error("Sign-in is not configured for this deployment"));
  client ??= import("@supabase/supabase-js").then(({ createClient }) =>
    createClient(URL_!, KEY!, {
      auth: { flowType: "pkce", persistSession: true, autoRefreshToken: true, detectSessionInUrl: true },
    })
  );
  return client;
}

/** The current access token (refreshed when needed), or null when signed out. */
export async function getAccessToken(): Promise<string | null> {
  if (!AUTH_CONFIGURED) return null;
  const { data } = await (await supabase()).auth.getSession();
  return data.session?.access_token ?? null;
}

export async function currentSession(): Promise<Session | null> {
  if (!AUTH_CONFIGURED) return null;
  const { data } = await (await supabase()).auth.getSession();
  return data.session;
}

/** Sends a magic link that signs the member in and returns them to the dashboard. */
export async function sendMagicLink(email: string): Promise<void> {
  const { error } = await (await supabase()).auth.signInWithOtp({
    email,
    options: { emailRedirectTo: `${window.location.origin}/app`, shouldCreateUser: true },
  });
  if (error) throw new Error(error.message);
}

export async function signOut(): Promise<void> {
  if (!AUTH_CONFIGURED) return;
  await (await supabase()).auth.signOut();
}

export async function onAuthChange(cb: (session: Session | null) => void): Promise<() => void> {
  if (!AUTH_CONFIGURED) return () => undefined;
  const { data } = (await supabase()).auth.onAuthStateChange((_event, session) => cb(session));
  return () => data.subscription.unsubscribe();
}
