import { createHash, randomBytes } from "node:crypto";
import { createRemoteJWKSet, customFetch, jwtVerify } from "jose";

export interface SsoConfig {
  tenantId: string;
  clientId: string;
  clientSecret: string;
}

/** What one sign-in must match when Microsoft sends the browser back. */
export interface LoginAttempt {
  state: string;
  nonce: string;
  verifier: string;
}

const random = () => randomBytes(32).toString("base64url");

/** Sign-in to the MSP's own Entra tenant: authorization code flow with PKCE, for identity only. */
export class MicrosoftSignIn {
  private readonly base: string;
  private readonly keys: ReturnType<typeof createRemoteJWKSet>;

  constructor(
    private readonly config: SsoConfig,
    private readonly redirectUri: string,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {
    this.base = `https://login.microsoftonline.com/${config.tenantId}`;
    this.keys = createRemoteJWKSet(new URL(`${this.base}/discovery/v2.0/keys`), { [customFetch]: (url, init) => fetchImpl(url, init as RequestInit) });
  }

  start(): { url: string; attempt: LoginAttempt } {
    const attempt = { state: random(), nonce: random(), verifier: random() };
    const params = new URLSearchParams({
      client_id: this.config.clientId,
      response_type: "code",
      response_mode: "query",
      redirect_uri: this.redirectUri,
      scope: "openid profile",
      state: attempt.state,
      nonce: attempt.nonce,
      code_challenge: createHash("sha256").update(attempt.verifier).digest("base64url"),
      code_challenge_method: "S256",
    });
    return { url: `${this.base}/oauth2/v2.0/authorize?${params}`, attempt };
  }

  /** Exchanges the code and returns the signed-in account's object id. Throws if anything doesn't match. */
  async finish(code: string, attempt: LoginAttempt): Promise<{ oid: string; name: string }> {
    const res = await this.fetchImpl(`${this.base}/oauth2/v2.0/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: this.config.clientId,
        client_secret: this.config.clientSecret,
        grant_type: "authorization_code",
        code,
        redirect_uri: this.redirectUri,
        code_verifier: attempt.verifier,
      }).toString(),
      signal: AbortSignal.timeout(15_000),
    });
    const data = (await res.json().catch(() => ({}))) as { id_token?: unknown; error?: unknown };
    if (!res.ok || typeof data.id_token !== "string") {
      throw new Error(`Microsoft refused the sign-in (${res.status}${typeof data.error === "string" ? `, ${data.error.slice(0, 60)}` : ""})`);
    }
    const { payload } = await jwtVerify(data.id_token, this.keys, {
      algorithms: ["RS256"],
      issuer: `${this.base}/v2.0`,
      audience: this.config.clientId,
      clockTolerance: 60,
      requiredClaims: ["exp", "iat", "nonce", "tid", "oid"],
    });
    if (payload.nonce !== attempt.nonce) throw new Error("The sign-in response doesn't belong to this request.");
    if (String(payload.tid).toLowerCase() !== this.config.tenantId) throw new Error("That account belongs to another organization.");
    return { oid: String(payload.oid).toLowerCase(), name: typeof payload.name === "string" ? payload.name.slice(0, 120) : "" };
  }
}
