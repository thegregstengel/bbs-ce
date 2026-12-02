import type { ExpoConfig } from "expo/config";

const config: ExpoConfig = {
  name: "Big Bang Smugglers",
  slug: "big-bang-smugglers",
  version: "3.1.1",
  orientation: "default",
  icon: "./assets/icon.png",
  userInterfaceStyle: "dark",
  splash: {
    image: "./assets/splash-icon.png",
    resizeMode: "contain",
    backgroundColor: "#0a192f",
  },
  assetBundlePatterns: ["**/*"],
  web: {
    favicon: "./assets/favicon.png",
    bundler: "metro",
    output: "single",
  },
  extra: {
    buildSha: process.env.EXPO_PUBLIC_BUILD_SHA ?? null,
  },
  platforms: ["web"],
};

export default config;
