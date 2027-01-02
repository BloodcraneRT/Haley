# Technician sign-in

Without this setup, everyone shares `HALEY_API_TOKEN` and types their own name, so Haley can't prove who approved a change. With it, technicians sign in to the dashboard with their Microsoft work account, and each has a role.

## Roles

| | Viewer | Technician | Admin |
|---|---|---|---|
| Read tickets, runs, reports and articles | ✓ | ✓ | ✓ |
| See private details Haley looked up, such as a person's inbox rules, and what she wrote about them | | ✓ | ✓ |
| Work tickets, approve changes, reveal credentials, edit articles and client notes, pause Haley | | ✓ | ✓ |
| Resume Haley, change autonomy and policy, connect systems, manage technicians and keys, read the audit log and billing, use the simulator | | | ✓ |

Client rules that name approvers, and the hard rails, apply to admins too. Viewers can't approve from Slack or Teams either.

## Set it up

1. **Register an app** in your own tenant: Entra admin center → App registrations → New registration.
   - Supported accounts: **this organizational directory only**.
   - Redirect URI: platform **Web**, `https://<your Haley host>/auth/callback`.
   - Don't reuse the multi-tenant app that connects clients. That one holds powerful permissions; this one needs no application permissions.
   - Under **Certificates & secrets**, create a client secret.
2. **Require MFA** for the app with a Conditional Access policy. Haley doesn't check whether MFA was used, so this policy is what enforces it.
3. **Before switching**, open Haley's **Technicians** page. Give at least one person the **Admin** role, and paste each person's Entra object id into **Microsoft account** (Entra admin center → Users → the person → Object ID). Existing technicians start as Technician.
   - **Check ids that are already there.** Before sign-in is on, Haley fills in this field when someone first uses a Teams approval card, by matching their email. From now on the id opens the dashboard, so compare each one with Entra, admins first.
4. **Set these on the server and restart:**

   ```bash
   HALEY_PUBLIC_URL=https://haley.example-msp.com
   HALEY_SSO_TENANT_ID=<your tenant id, a GUID>
   HALEY_SSO_CLIENT_ID=<Application (client) ID>
   HALEY_SSO_CLIENT_SECRET=<client secret value>
   ```

   `HALEY_PUBLIC_URL` must be the exact address technicians use. Haley won't start with only some of these set.

From then on the shared token no longer opens the dashboard or the rest of the API. It still opens tickets through `POST /api/intake` until you turn that off; see [integration keys](CHANNELS.md#psa--api-intake).

## Day to day

- A session ends after 8 hours without use, or after 24 hours. An open tab that nobody touches doesn't count as use. A role change, deactivation or unlinked account counts from the person's next request, and an open dashboard follows a role change within about 30 seconds.
- The dashboard hides or locks what a role can't do. That is only for convenience: the server checks every request.
- Someone who isn't linked is refused and shown their object id to send to an admin. The attempt is in the audit log.
- People are matched only by object id, never by email. Once sign-in is on, only an admin can link a Microsoft account, and Teams approval cards work only for linked technicians.
- Haley won't let you demote, deactivate or unlink the last admin who can sign in, or change their id. If no admin is linked, the server says so when it starts.

## If no admin can sign in

Restart the server with `HALEY_RECOVERY=on`. The sign-in page then also accepts `HALEY_API_TOKEN`, which opens the Technicians page and nothing else. Link an admin, then restart without it. Changes made this way appear in the audit log as `recovery`.
