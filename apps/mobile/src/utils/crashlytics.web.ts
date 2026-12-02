// Web stub for @react-native-firebase/crashlytics. Firebase Crashlytics has
// no web SDK by Google's product design — it's mobile-only. The native variant
// at app/src/utils/crashlytics.ts re-exports the real RNFB module; Metro and
// Webpack resolve THIS file for web builds via the `.web.ts` suffix.
//
// All methods are no-ops here. Call sites like
//   crashlytics().setUserId(uid).catch(() => {})
// resolve harmlessly in the web bundle instead of throwing
// "No Firebase App '[DEFAULT]' has been created" (which is what RNFB throws
// on web because its native bridge never calls firebase.initializeApp()).
//
// If web error telemetry is ever needed, wire in Sentry, Rollbar, or a
// Firestore-backed error sink — do NOT try to make this stub real, because
// the upstream package can't issue web tokens.

const stub = {
  setUserId: (_uid: string) => Promise.resolve(),
  setAttribute: (_name: string, _value: string) => Promise.resolve(),
  setAttributes: (_attrs: Record<string, string>) => Promise.resolve(),
  log: (_message: string) => undefined,
  recordError: (_error: Error, _jsErrorName?: string) => undefined,
  setCrashlyticsCollectionEnabled: (_enabled: boolean) => Promise.resolve(),
};

export const crashlytics = () => stub;
