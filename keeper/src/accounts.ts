// Accounts the keeper and liquidator watch: the setup users plus the latest demo run's.

import type { Deployment } from "../../scripts/lib/net.ts";
import type { Watched } from "./rescuer.ts";

export function watchedAccounts(st: Deployment): Watched[] {
  const out: Watched[] = [];
  for (const [name, u] of Object.entries(st.users)) out.push({ name, account: u.account, delegate: u.delegate });
  for (const [name, u] of Object.entries(st.demo?.users ?? {})) out.push({ name: `demo ${name}`, account: u.account, delegate: u.delegate });
  return out;
}
