/**
 * Matches portrait phones (< 768px wide) and landscape phones (< 1024px wide and < 600px tall),
 * aligning with Android's sw600dp tablet boundary while keeping tablets in landscape (>= 1024px)
 * in multi-pane mode even when the soft keyboard is open.
 */
export const PHONE_VIEWPORT_MEDIA_QUERY =
  "(max-width: 767px), (max-width: 1023px) and (max-height: 599px)";

export function isPhoneViewport(): boolean {
  if (typeof window === "undefined") return false;
  return window.innerWidth < 768 || (window.innerWidth < 1024 && window.innerHeight < 600);
}
