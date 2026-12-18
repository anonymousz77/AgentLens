import { lazy, Suspense, useEffect } from "react";
import { Routes, Route, Navigate } from "react-router-dom";
import Layout from "./components/Layout";
import DemoBanner from "./components/DemoBanner";
import LoadingSpinner from "./components/LoadingSpinner";
import Overview from "./pages/Overview";
import { useAppStore } from "./store/app";


// The overview is the entry view and ships with the app; the others load on demand.
const SessionsList = lazy(() => import("./pages/SessionsList"));
const SessionDetail = lazy(() => import("./pages/SessionDetail"));
const SignIn = lazy(() => import("./cloud/SignIn"));

const CLOUD = import.meta.env.VITE_DATA_SOURCE === "cloud";

function PageFallback() {
  return (
    <div className="flex items-center justify-center" style={{ height: "60vh" }}>
      <LoadingSpinner size={28} />
    </div>
  );
}

function AppShell() {
  const fetchSessions = useAppStore((s) => s.fetchSessions);
  const fetchStats = useAppStore((s) => s.fetchStats);

  useEffect(() => {
    void fetchSessions();
    void fetchStats();

    const onFocus = () => {
      void fetchSessions();
      void fetchStats();
    };
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [fetchSessions, fetchStats]);

  return (
    <>
      <Layout>
        <Suspense fallback={<PageFallback />}>
          <Routes>
            <Route index element={<Overview />} />
            <Route path="sessions" element={<SessionsList />} />
            <Route path="sessions/:id" element={<SessionDetail />} />
            {CLOUD && <Route path="signin" element={<SignIn />} />}
            <Route path="*" element={<Navigate to="/app" replace />} />
          </Routes>
        </Suspense>
      </Layout>
      <DemoBanner />
    </>
  );
}

/**
 * The dashboard lives under /app. On the public deployment the site owns `/`;
 * when the CLI serves the dashboard locally, `/` and any other path lead here.
 */
export default function App() {
  return (
    <Routes>
      <Route path="/app/*" element={<AppShell />} />
      <Route path="*" element={<Navigate to="/app" replace />} />
    </Routes>
  );
}
