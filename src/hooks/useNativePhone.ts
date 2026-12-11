import { useEffect, useState } from "react";
import { Capacitor } from "@capacitor/core";
import { PHONE_VIEWPORT_MEDIA_QUERY } from "@/utils/viewport";

const isNativePhone = () => ["android", "ios"].includes(Capacitor.getPlatform());

/** Native phone layouts can change without changing the desktop experience. */
export function useNativePhone(): boolean {
  const [mobile, setMobile] = useState(() =>
    isNativePhone() && window.matchMedia(PHONE_VIEWPORT_MEDIA_QUERY).matches,
  );
  useEffect(() => {
    if (!isNativePhone()) return;
    const query = window.matchMedia(PHONE_VIEWPORT_MEDIA_QUERY);
    const update = () => setMobile(query.matches);
    query.addEventListener("change", update);
    return () => query.removeEventListener("change", update);
  }, []);
  return mobile;
}
