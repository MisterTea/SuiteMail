export const ANDROID_PROTON_HOST = "supermail-proton-android";
export const EMBEDDED_PROTON_HOST = "supermail-proton-bridge";

export function isEmbeddedProtonHost(host?: string | null): boolean {
  return host === EMBEDDED_PROTON_HOST || host === ANDROID_PROTON_HOST;
}
