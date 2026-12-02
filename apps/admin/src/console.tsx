/**
 * What every part of the console may ask about the page it is on: the auth
 * facade and the settings resolved at load (settings.ts). Set once in
 * boot.tsx; it never changes for the life of the page.
 */
import { createContext, useContext, type ComponentType, type ReactNode } from "react";
import type { AdminRole } from "@bbs/contracts/schemas";
import type { ConsoleAuth, ConsoleUser } from "./auth/types.js";
import type { ConsoleSettings } from "./settings.js";

/** What the setup gate hands the console when it lets it render. */
export interface ConsoleExtras {
  /** One line for the top of the sign-in wall ("this server has already been claimed"), or null. */
  wallNotice: string | null;
  /** Something to show above the page for an admin (e.g. "this BBS has no name yet"), or null. */
  banner: ReactNode | null;
  /** This server has the BBS's own settings to edit: show the Site page. */
  hasSiteDesk: boolean;
}

export const NO_CONSOLE_EXTRAS: ConsoleExtras = { wallNotice: null, banner: null, hasSiteDesk: false };

export type ConsolePageName = "site" | "accounts" | "dashboard";

export interface SetupGateProps {
  title: ReactNode;
  /** `undefined` while the account system is starting, `null` when nobody is signed in. */
  user: ConsoleUser | null | undefined;
  /** The signed-in account's console role; null when it has none or it is not known yet. */
  role: AdminRole | null;
  /** The roster lookup is still running. */
  roleLoading: boolean;
  /** Go to a console page by its hash name. */
  goTo: (page: ConsolePageName) => void;
  /** The console as it always was: the sign-in wall, "not a console user", or the shell. */
  children: (extras: ConsoleExtras) => ReactNode;
}

/**
 * The pages only a self-hosted console has (the setup wizard and the Site
 * page). The self-hosted entry passes them to `start()`; the hosted entry
 * passes nothing, so none of that code — nor any `setup.*` call — is in the
 * hosted bundle at all.
 */
export interface SelfHostPages {
  Gate: ComponentType<SetupGateProps>;
  SitePage: ComponentType;
}

/**
 * Which self-hosted pages a console gets. The hosted console gets NONE,
 * whatever it was handed: with no gate there is nothing that asks
 * `setup.status`, and no wizard to show.
 */
export function selfHostPagesFor(settings: Pick<ConsoleSettings, "selfHosted">, pages: SelfHostPages | undefined): SelfHostPages | null {
  return settings.selfHosted ? (pages ?? null) : null;
}

export interface ConsoleEnvironment {
  auth: ConsoleAuth;
  settings: ConsoleSettings;
  /** Null on the hosted console. */
  selfHost: SelfHostPages | null;
}

const ConsoleContext = createContext<ConsoleEnvironment | null>(null);

export const ConsoleProvider = ConsoleContext.Provider;

export function useConsole(): ConsoleEnvironment {
  const value = useContext(ConsoleContext);
  if (!value) throw new Error("useConsole() outside the console shell");
  return value;
}
