// Supplied at build time. This public identifier is visible in the bundle.
declare const PCLOUD_APP_KEY: string;
export const APP_KEY = typeof PCLOUD_APP_KEY === "string" ? PCLOUD_APP_KEY : "";
