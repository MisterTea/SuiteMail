import { useEffect, useState } from "react";
import { Button } from "@/components/ui/Button";
import { platformInvoke } from "@/platform";

const statusMessages = {
  missing: "Model not downloaded.",
  waiting_for_wifi: "Waiting for unmetered Wi-Fi.",
  queued: "Model download queued.",
  downloading: "Downloading the MediaPipe model…",
  ready: "Model installed and ready to use.",
};

type ModelStatus = keyof typeof statusMessages;

export function MediaPipeSettings() {
  const [status, setStatus] = useState<ModelStatus>();
  const [requesting, setRequesting] = useState(false);
  const [requestError, setRequestError] = useState("");
  const [statusError, setStatusError] = useState(false);

  useEffect(() => {
    if (requesting) return;
    let active = true;
    let timer: ReturnType<typeof setTimeout>;

    async function refresh() {
      try {
        const next = await platformInvoke<ModelStatus>("mediapipe_model_status");
        if (!active) return;
        setStatus(next);
        setStatusError(false);
        if (next !== "queued" && next !== "waiting_for_wifi" && next !== "downloading") return;
      } catch {
        if (!active) return;
        setStatusError(true);
      }
      timer = setTimeout(refresh, 2_000);
    }

    void refresh();
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [requesting]);

  async function download() {
    setRequesting(true);
    setRequestError("");
    try {
      setStatus(await platformInvoke<ModelStatus>("mediapipe_model_download"));
    } catch {
      setRequestError("Couldn’t request the MediaPipe download. Try again.");
    } finally {
      setRequesting(false);
    }
  }

  const message = statusError ? "Couldn’t check model status." : status ? statusMessages[status] : "Checking model status…";
  return (
    <div className="space-y-3">
      <p className="text-sm text-text-secondary">
        Summarizes mail on this device. The model downloads over unmetered Wi-Fi.
      </p>
      <p role="status" className="text-xs text-text-secondary">
        {requesting ? "Requesting download…" : requestError || message}
      </p>
      {status !== "ready" && (
        <Button variant="secondary" disabled={requesting || status === "downloading"} onClick={() => void download()}>
          Download MediaPipe model
        </Button>
      )}
    </div>
  );
}
