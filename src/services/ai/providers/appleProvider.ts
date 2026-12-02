import { platformInvoke } from "@/platform";
import { AiError } from "../errors";
import type { AiProviderClient } from "../types";

export interface AppleModelStatus {
  available: boolean;
  readiness?: "ready" | "preparing" | "disabled" | "unsupported" | "unavailable";
  model?: string;
  message?: string;
}

export function supportsDesktopAppleIntelligence(): boolean {
  return typeof window !== "undefined" && window.supermail?.supportsAppleIntelligence === true;
}

export function getAppleModelStatus(): Promise<AppleModelStatus> {
  return platformInvoke("apple_model_status");
}

export function generateAppleFilterTool(
  systemPrompt: string,
  prompt: string,
  responseFormat: "filter-tool" | "filter-proposal" | "filter-review",
): Promise<string> {
  return platformInvoke("apple_model_generate", { systemPrompt, prompt, maxTokens: 512, responseFormat });
}

export const appleFoundationModels: AiProviderClient = {
  async complete({ systemPrompt, userContent, maxTokens, responseFormat }) {
    try {
      return await platformInvoke<string>("apple_model_generate", {
        systemPrompt,
        prompt: userContent,
        maxTokens,
        responseFormat,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new AiError("ON_DEVICE_ERROR", message);
    }
  },

  async testConnection() {
    try {
      return (await getAppleModelStatus()).available;
    } catch {
      return false;
    }
  },
};
