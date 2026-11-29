import { platformInvoke } from "@/platform";
import { AiError } from "../errors";
import type { AiProviderClient } from "../types";

interface AppleModelStatus {
  available: boolean;
  model?: string;
  message?: string;
}

export function getAppleModelStatus(): Promise<AppleModelStatus> {
  return platformInvoke("apple_model_status");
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
