// Supplied at build time. This public identifier is visible in the bundle.
declare const PCLOUD_APP_KEY: string;
export const APP_KEY = typeof PCLOUD_APP_KEY === "string" ? PCLOUD_APP_KEY : "";

// App-folder grants expose a virtual root, hiding the account-level folder name.
declare const PCLOUD_APP_FOLDER_NAME: string;
export const APP_FOLDER_NAME = typeof PCLOUD_APP_FOLDER_NAME === "string" ? PCLOUD_APP_FOLDER_NAME : "";
