/**
 * The captain name chosen on the sign-up form, on its way to the
 * captain-setup step.
 *
 * Sign-up creates the ACCOUNT (`auth.signUp`); the captain is created by a
 * second call (`player.bootstrap`) that needs the new account's token. The
 * moment the account exists the app swaps the sign-up screen for the
 * signed-in tree, so the form cannot make that second call itself. It leaves
 * the name here, and the captain-setup screen picks it up and uses it at
 * once — the player only sees that screen if the name is refused.
 *
 * In memory only, taken once. A reload forgets it; the captain-setup screen
 * then simply asks.
 */
let pending: string | null = null;

export function setPendingCaptainName(name: string | null): void {
  pending = name;
}

/** The name left by the sign-up form, if any — and forget it. */
export function takePendingCaptainName(): string | null {
  const name = pending;
  pending = null;
  return name;
}
