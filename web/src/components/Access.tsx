import type { ReactNode } from "react";
import { Lock } from "lucide-react";
import type { Role } from "../api";
import { useApp } from "../lib/app-context";
import { EmptyState } from "./Feedback";

const RANK: Record<Role, number> = { viewer: 0, technician: 1, admin: 2 };

/** Whether the person may do what this role may do. The server decides; this only keeps dead ends off the page. */
export const can = (role: Role | undefined, needed: Role) => role === undefined || RANK[role] >= RANK[needed];

/** Shows its content only to people with this role or a higher one. */
export function Allow({ role: needed, children, otherwise = null }: { role: Role; children: ReactNode; otherwise?: ReactNode }) {
  return <>{can(useApp().role, needed) ? children : otherwise}</>;
}

/** Settings everyone may read: the fields stay visible, but only this role or a higher one can change them. */
export function Locked({ role: needed, children }: { role: Role; children: ReactNode }) {
  // A disabled fieldset disables every control inside it.
  return (
    <fieldset className="locked" disabled={!can(useApp().role, needed)}>
      {children}
    </fieldset>
  );
}

/** A page that needs a role, for someone who followed a link to it. */
export function RolePage({ role: needed, children }: { role: Role; children: ReactNode }) {
  return (
    <Allow
      role={needed}
      otherwise={
        <div className="card">
          <EmptyState icon={<Lock className="icon" />} title={needed === "admin" ? "Only admins can open this page" : "You have view-only access"}>
            {needed === "admin" ? "Ask an admin if you need something from it." : "Ask an admin if you need to work tickets, start tasks or edit articles."}
          </EmptyState>
        </div>
      }
    >
      {children}
    </Allow>
  );
}
