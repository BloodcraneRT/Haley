import { z } from "zod";
import { untilText } from "../../accessGrants.js";
import { generateTempPassword } from "../../crypto.js";
import { ConnectorError, defineTool, SensitiveResult, type HaleyTool, UndoRefused, type Undo } from "../types.js";
import { unusualAddress } from "../addressPattern.js";
import type { GoogleApi, GwsGroup } from "./api.js";

const email = z.string().email().describe("The user's primary email address");

const until = z.iso.datetime({ offset: true }).optional().describe("For temporary access: when it ends, ISO 8601 with timezone, e.g. 2026-10-03T17:00:00Z. The access is then removed automatically. Ask the requester if the end isn't clear; leave it out for permanent access.");

export function googleTools(api: GoogleApi): HaleyTool[] {
  const findGroup = async (email: string) => {
    const address = email.toLowerCase();
    const group = (await api.listGroups()).find((g) => [g.email, ...(g.aliases ?? [])].some((a) => a.toLowerCase() === address));
    if (!group) throw new ConnectorError(`No group with the address ${email}. Use gws_list_groups to find it.`);
    return group;
  };
  /** Every name a client rule may know it by. */
  const namesOf = (g: GwsGroup) => [g.email, g.name, ...(g.aliases ?? [])];
  const groupNames = async (email: string) => namesOf(await findGroup(email));
  const accountOf = async (input: { email?: string; userEmail?: string }) => [(await api.getUser((input.email ?? input.userEmail)!)).primaryEmail.toLowerCase()];
  const memberUndo = (member: boolean): Undo<{ groupEmail: string; userEmail: string }> => {
    const isMember = async (email: string, group: string) => (await api.listGroups(email)).some((g) => g.id === group);
    return {
      plan: async ({ groupEmail, userEmail }) => {
        const [u, g] = await Promise.all([api.getUser(userEmail), findGroup(groupEmail)]);
        if ((await isMember(u.primaryEmail, g.id)) === member) return null;
        return {
          data: { user: u.id, group: g.id },
          account: u.primaryEmail.toLowerCase(),
          groups: namesOf(g),
          text: member ? `Remove ${u.primaryEmail} from ${g.email}.` : `Add ${u.primaryEmail} to ${g.email} again.`,
          ...(member ? {} : { limit: "They come back as a member. If they were a manager or owner, set that in the admin console." }),
        };
      },
      run: async ({ user, group }: { user: string; group: string }, check) => {
        const { primaryEmail } = await api.getUser(user);
        if ((await isMember(primaryEmail, group)) !== member) throw new UndoRefused(member ? "They're no longer in this group." : "They're already in this group again.");
        if (check) return;
        await (member ? api.removeGroupMember(group, user) : api.addGroupMember(group, primaryEmail, "MEMBER"));
      },
      gives: !member,
      tool: member ? "gws_remove_group_member" : "gws_add_group_member",
    };
  };
  return [
    defineTool({
      name: "gws_list_users",
      description:
        "List Google Workspace users with suspension state, admin flag, org unit, 2-Step Verification enrollment and last login. Optional query uses Admin SDK syntax, e.g. 'name:Jane' or 'isEnrolledIn2Sv=false'.",
      input: z.object({ query: z.string().optional() }),
      risk: "read",
      run: async ({ query }) => api.listUsers(query),
    }),
    defineTool({
      name: "gws_get_user",
      description: "Get one Google Workspace user's profile and group memberships.",
      input: z.object({ email }),
      risk: "read",
      run: async ({ email }) => {
        const [user, groups] = await Promise.all([api.getUser(email), api.listGroups(email)]);
        return { ...user, groups };
      },
    }),
    defineTool({
      name: "gws_list_groups",
      description: "List Google Groups in the domain, or only those a user belongs to.",
      input: z.object({ userEmail: z.string().email().optional() }),
      risk: "read",
      run: async ({ userEmail }) => api.listGroups(userEmail),
    }),
    defineTool({
      name: "gws_list_org_units",
      description: "List organizational units (policy containers) in the domain.",
      input: z.object({}),
      risk: "read",
      run: async () => api.listOrgUnits(),
    }),
    defineTool({
      name: "gws_create_user",
      description:
        "Create a Google Workspace user with a generated temporary password (change required at first login). The password goes to the technician, never to you.",
      input: z.object({
        primaryEmail: z.string().email().describe("Written the way existing users' addresses are, unless the request names one. Look at a few first."),
        givenName: z.string().min(1),
        familyName: z.string().min(1),
        orgUnitPath: z.string().default("/"),
      }),
      risk: "write",
      creates: (i) => i.primaryEmail,
      // Only a hint, so a failed lookup doesn't hold anything up.
      guard: async (i) => unusualAddress(i.primaryEmail, `${i.givenName} ${i.familyName}`, (await api.listUsers().catch(() => [])).map((u) => ({ address: u.primaryEmail, name: u.name }))),
      describe: (i) => `Create user ${i.givenName} ${i.familyName} <${i.primaryEmail}> in ${i.orgUnitPath}`,
      run: async (input) => {
        const password = generateTempPassword();
        const created = await api.createUser({ ...input, password });
        return new SensitiveResult(
          { created, temporaryPassword: "[delivered securely to the technician]" },
          { temporaryPassword: password, primaryEmail: created.primaryEmail },
        );
      },
    }),
    defineTool({
      name: "gws_add_group_member",
      description: "Add a user to a Google Group (shared inbox, distribution list, drive/app access).",
      input: z.object({
        groupEmail: z.string().email(),
        userEmail: z.string().email(),
        role: z.enum(["MEMBER", "MANAGER", "OWNER"]).default("MEMBER"),
        until,
      }),
      risk: "write",
      resolveTargets: accountOf,
      groupNames: async ({ groupEmail }) => groupNames(groupEmail),
      grantsAccess: true,
      describe: (i) => `Add ${i.userEmail} to ${i.groupEmail} as ${i.role}${untilText(i.until)}`,
      timed: {
        key: async ({ groupEmail, userEmail }) => {
          const [u, g] = await Promise.all([api.getUser(userEmail), findGroup(groupEmail)]);
          return { ids: { user: u.id, group: g.id }, account: u.primaryEmail.toLowerCase(), resource: g.email, names: namesOf(g) };
        },
        // Google takes unique ids here too, and unlike addresses they never move to someone else.
        end: (ids) => api.removeGroupMember(ids.group, ids.user),
        endTool: "gws_remove_group_member",
      },
      undo: memberUndo(true),
      run: async ({ groupEmail, userEmail, role }) => {
        try {
          await api.addGroupMember(groupEmail, userEmail, role);
        } catch (err) {
          if (!(err instanceof ConnectorError && err.status === 409)) throw err;
          return { ok: true, changed: false, group: groupEmail, user: userEmail, note: "They were already a member, so nothing changed, including their role." };
        }
        return { ok: true, group: groupEmail, user: userEmail, role };
      },
    }),
    defineTool({
      name: "gws_remove_group_member",
      description: "Remove a user from a Google Group.",
      input: z.object({ groupEmail: z.string().email(), userEmail: z.string().email() }),
      risk: "write",
      takesAway: true,
      resolveTargets: accountOf,
      groupNames: async ({ groupEmail }) => groupNames(groupEmail),
      describe: (i) => `Remove ${i.userEmail} from ${i.groupEmail}`,
      undo: memberUndo(false),
      run: async ({ groupEmail, userEmail }) => {
        await api.removeGroupMember(groupEmail, userEmail);
        return { ok: true, group: groupEmail, user: userEmail };
      },
    }),
    defineTool({
      name: "gws_move_org_unit",
      description: "Move a user to a different organizational unit (changes which policies apply to them).",
      input: z.object({ email, orgUnitPath: z.string().min(1) }),
      risk: "write",
      resolveTargets: accountOf,
      describe: (i) => `Move ${i.email} to org unit ${i.orgUnitPath}`,
      run: async ({ email, orgUnitPath }) => {
        await api.moveToOrgUnit(email, orgUnitPath);
        return { ok: true, user: email, orgUnitPath };
      },
    }),
    defineTool({
      name: "gws_reset_password",
      description:
        "Reset a user's password to a generated temporary password (change required at next login). The password goes to the technician, never to you. Verify the requester's identity per policy first.",
      input: z.object({ email, changeAtNextLogin: z.boolean().default(true) }),
      risk: "destructive",
      resolveTargets: accountOf,
      describe: (i) => `Reset password for ${i.email}`,
      run: async ({ email, changeAtNextLogin }) => {
        const user = await api.getUser(email);
        const password = generateTempPassword();
        await api.resetPassword(user.primaryEmail, password, changeAtNextLogin);
        return new SensitiveResult(
          { ok: true, user: user.primaryEmail, temporaryPassword: "[delivered securely to the technician]" },
          { temporaryPassword: password, primaryEmail: user.primaryEmail },
          [user.primaryEmail.toLowerCase()],
        );
      },
    }),
    defineTool({
      name: "gws_set_suspended",
      description: "Suspend (suspended=true) or restore (suspended=false) a user. Suspension blocks sign-in and is the first step of offboarding.",
      input: z.object({ email, suspended: z.boolean() }),
      risk: "destructive",
      resolveTargets: accountOf,
      describe: (i) => `${i.suspended ? "Suspend" : "Restore"} ${i.email}`,
      run: async ({ email, suspended }) => {
        await api.setSuspended(email, suspended);
        return { ok: true, user: email, suspended };
      },
    }),
    defineTool({
      name: "gws_sign_out_user",
      description: "Sign a user out of all web and device sessions and reset their sign-in cookies.",
      input: z.object({ email }),
      risk: "destructive",
      resolveTargets: accountOf,
      describe: (i) => `Sign ${i.email} out of all sessions`,
      run: async ({ email }) => {
        await api.signOut(email);
        return { ok: true, user: email, signedOut: true };
      },
    }),
  ];
}
