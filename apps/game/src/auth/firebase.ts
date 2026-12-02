import type { AuthVerifier } from "./verifier.js";

/**
 * Community Edition supports AUTH_MODE=local only.
 */
export const firebaseVerifier: AuthVerifier = {
  mode: "firebase",
  async verify() {
    throw new Error("AUTH_MODE=firebase is not included in Big Bang Smugglers Community Edition.");
  },
  logMode() {
    throw new Error("AUTH_MODE=firebase is not included in Big Bang Smugglers Community Edition.");
  },
  async deleteUser() {
    throw new Error("AUTH_MODE=firebase is not included in Big Bang Smugglers Community Edition.");
  },
};
