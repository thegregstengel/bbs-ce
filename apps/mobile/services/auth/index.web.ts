/**
 * Community Edition web auth facade: local built-in accounts only.
 */
import { createLocalWebAuth } from "./localWebAuth";
import type { AuthFacade } from "./types";

export const authFacade: AuthFacade = createLocalWebAuth();

export type { AuthCapabilities, AuthFacade, AuthFacadeMode, AuthListener, AuthUser, PasswordSignUp } from "./types";
