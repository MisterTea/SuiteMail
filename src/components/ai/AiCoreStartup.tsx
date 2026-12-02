import { useEffect } from "react";
import { platformInvoke } from "@/platform";
import { getActiveProviderName } from "@/services/ai/providerManager";
import { AICORE_READY_EVENT, prepareAiCore, type AiCoreStatus } from "@/services/ai/providers/aicoreProvider";
import { getSetting } from "@/services/db/settings";

export function AiCoreStartup() {
  useEffect(() => {
    let active = true;
    let timer: ReturnType<typeof setTimeout> | undefined;

    async function checkDownload() {
      try {
        const status = await platformInvoke<AiCoreStatus>("aicore_is_available");
        if (!active) return;
        if (status.available) window.dispatchEvent(new Event(AICORE_READY_EVENT));
        else if (status.status === "queued" || status.status === "downloading") {
          timer = setTimeout(checkDownload, 5_000);
        }
      } catch (error) {
        console.warn("Could not check AiCore download:", error);
      }
    }

    async function start() {
      if ((await getSetting("ai_enabled")) === "false" || await getActiveProviderName() !== "aicore" || !active) return;
      const status = await prepareAiCore();
      if (!active) return;
      if (status.status === "queued" || status.status === "downloading") {
        timer = setTimeout(checkDownload, 5_000);
      }
    }

    void start().catch((error) => console.warn("Could not set up AiCore at startup:", error));
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, []);
  return null;
}
