import { Link, useRoute } from "./lib/router.js";
import { About, SOURCE_URL } from "./pages/About.js";
import { Home } from "./pages/Home.js";
import { Incident } from "./pages/Incident.js";

function Logo() {
  return (
    <svg viewBox="0 0 32 32" className="h-7 w-7" aria-hidden="true">
      <rect width="32" height="32" rx="7" fill="#191919" />
      <circle cx="14" cy="14" r="7.5" fill="none" stroke="#338ced" strokeWidth="2.6" />
      <path d="M19.6 19.6 25 25" stroke="#338ced" strokeWidth="2.6" strokeLinecap="round" />
      <path
        d="M10 15h2l1.4-3 2 6 1.4-3H18"
        fill="none"
        stroke="#efefef"
        strokeWidth="1.6"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

export function App() {
  const route = useRoute();
  const nav =
    "whitespace-nowrap rounded-lg px-2.5 py-1.5 no-underline hover:bg-raised hover:text-ink";
  return (
    <div className="flex min-h-screen flex-col">
      <a
        href="#main"
        className="sr-only focus:not-sr-only focus:absolute focus:left-2 focus:top-2 focus:z-50 focus:rounded focus:bg-raised focus:px-3 focus:py-2"
      >
        Skip to content
      </a>
      <header className="sticky top-0 z-30 border-b hairline bg-page/90 backdrop-blur">
        <div className="mx-auto flex h-14 max-w-6xl items-center gap-2 px-4">
          <Link to="/" className="flex items-center gap-2 font-semibold text-ink no-underline">
            <Logo />
            IncidentLens
          </Link>
          <nav className="ml-auto flex items-center gap-1 text-sm text-ink-2" aria-label="Main">
            <Link
              to="/"
              className={`${nav} hidden sm:inline`}
              aria-current={route.name === "home" ? "page" : undefined}
            >
              Incidents
            </Link>
            <Link
              to="/about"
              className={nav}
              aria-current={route.name === "about" ? "page" : undefined}
            >
              How it works
            </Link>
            <a href={SOURCE_URL} target="_blank" rel="noreferrer" className={nav}>
              Source
            </a>
          </nav>
        </div>
      </header>
      <main id="main" className="mx-auto w-full max-w-6xl flex-1 px-4 py-6">
        {route.name === "home" && <Home />}
        {route.name === "incident" && <Incident id={route.id} />}
        {route.name === "about" && <About />}
        {route.name === "not_found" && (
          <div className="py-16 text-center">
            <p className="text-ink-2">This page does not exist.</p>
            <Link to="/" className="mt-2 inline-block text-accent-ink">
              Go to the incidents
            </Link>
          </div>
        )}
      </main>
      <footer className="border-t hairline">
        <div className="mx-auto flex max-w-6xl flex-wrap items-center gap-x-4 gap-y-1 px-4 py-4 text-xs text-ink-3">
          <span>IncidentLens is an open-source AI agent for investigating outages.</span>
          <span>The shop and its incidents are simulated; no real systems are involved.</span>
        </div>
      </footer>
    </div>
  );
}
