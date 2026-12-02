/**
 * Community Edition console auth loader (local mode only).
 */
export async function loadFirebaseSdk(): Promise<never> {
  throw new Error("Firebase authentication is not included in Big Bang Smugglers Community Edition.");
}
