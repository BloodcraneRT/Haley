import { CircleAlert, KeyRound } from "lucide-react";
import { useState, type FormEvent } from "react";
import { api, ApiError, errorMessage, session, type Health } from "../api";
import { Spinner } from "../components/Feedback";
import { Wordmark } from "../components/Layout";
import { useDocumentTitle } from "../hooks/useDocumentTitle";

/** Sign-in with the MSP's Microsoft tenant; the server handles the rest and returns to this address. */
function MicrosoftSignIn({ health, notice, onDone }: { health: Health; notice?: string; onDone: () => void }) {
  const [token, setToken] = useState("");
  const [error, setError] = useState<string | null>(null);
  const here = `${window.location.pathname}${window.location.search}`;
  const recover = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    session.setRecoveryToken(token);
    try {
      await api.me();
      onDone();
    } catch (err) {
      session.setRecoveryToken("");
      setError(err instanceof ApiError && err.status === 401 ? "That token was rejected by the server." : errorMessage(err));
    }
  };
  return (
    <div className="signin">
      <div className="card signin-card stack">
        <div className="brand">
          <Wordmark />
        </div>
        <div>
          <h1 style={{ fontSize: "var(--text-xl)" }}>Sign in to Haley</h1>
          <p className="muted" style={{ marginTop: 4 }}>
            Use your work account. An admin has to add you as a technician first.
          </p>
        </div>
        {notice && (
          <div className="banner banner-warn" role="status">
            <CircleAlert className="icon" aria-hidden="true" />
            <span>{notice}</span>
          </div>
        )}
        <a className="btn btn-primary btn-lg" href={`/auth/login?to=${encodeURIComponent(here)}`}>
          Sign in with Microsoft
        </a>
        {health.recovery && (
          <form className="stack" onSubmit={recover}>
            <div className="field">
              <label htmlFor="signin-recovery">Recovery: API token</label>
              <input id="signin-recovery" className="input mono" type="password" autoComplete="off" value={token} onChange={(e) => setToken(e.target.value)} />
              <span className="help">Opens the Technicians page only, to link an admin who can't sign in.</span>
            </div>
            {error && (
              <p className="error-text" role="alert">
                {error}
              </p>
            )}
            <button className="btn" type="submit" disabled={!token.trim()}>
              <KeyRound className="icon-sm" aria-hidden="true" /> Open recovery
            </button>
          </form>
        )}
      </div>
    </div>
  );
}

export function SignIn(props: { health: Health; notice?: string; onDone: () => void }) {
  return props.health.signIn === "microsoft" ? <MicrosoftSignIn {...props} /> : <SharedSignIn {...props} />;
}

function SharedSignIn({ health, notice, onDone }: { health: Health; notice?: string; onDone: () => void }) {
  useDocumentTitle("Sign in");
  const needsToken = health.authRequired;
  const [token, setToken] = useState(needsToken ? session.token : "");
  const [name, setName] = useState(session.user);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    if (!name.trim()) return setError("Enter your name so actions are attributed to you.");
    if (needsToken && !token.trim()) return setError("Enter the API token.");
    setBusy(true);
    const previous = session.token;
    session.setToken(needsToken ? token : previous);
    session.setUser(name);
    try {
      // Any authenticated endpoint verifies the token.
      await api.stats();
      onDone();
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        session.setToken("");
        setError("That token was rejected by the server. Check HALEY_API_TOKEN and try again.");
      } else {
        setError(errorMessage(err));
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="signin">
      <form className="card signin-card stack" onSubmit={submit} noValidate>
        <div className="brand">
          <Wordmark />
        </div>
        <div>
          <h1 style={{ fontSize: "var(--text-xl)" }}>{needsToken ? "Sign in to Haley" : "Welcome to Haley"}</h1>
          <p className="muted" style={{ marginTop: 4 }}>
            {needsToken
              ? "This server requires an API token. Your name is recorded on approvals, comments and the audit log."
              : "Tell us who you are. Your name is recorded on approvals, comments and the audit log."}
          </p>
        </div>
        {notice && (
          <div className="banner banner-warn" role="status">
            <CircleAlert className="icon" aria-hidden="true" />
            <span>{notice}</span>
          </div>
        )}
        <div className="field">
          <label htmlFor="signin-name">Technician name</label>
          <input
            id="signin-name"
            className="input"
            autoComplete="name"
            placeholder="e.g. Jordan Reyes"
            value={name}
            onChange={(e) => setName(e.target.value)}
            autoFocus
          />
        </div>
        {needsToken && (
          <div className="field">
            <label htmlFor="signin-token">API token</label>
            <input
              id="signin-token"
              className="input mono"
              type="password"
              autoComplete="current-password"
              placeholder="HALEY_API_TOKEN"
              value={token}
              onChange={(e) => setToken(e.target.value)}
            />
            <span className="help">Stored in this browser only. Ask whoever runs the Haley server for it.</span>
          </div>
        )}
        {error && (
          <p className="error-text" role="alert">
            {error}
          </p>
        )}
        <button className="btn btn-primary btn-lg" type="submit" disabled={busy}>
          {busy ? <Spinner /> : needsToken ? <KeyRound className="icon-sm" aria-hidden="true" /> : null}
          {needsToken ? "Sign in" : "Continue"}
        </button>
      </form>
    </div>
  );
}
