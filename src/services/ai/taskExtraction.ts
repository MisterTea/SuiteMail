import { extractTaskFromThread as aiExtract } from "./aiService";
import type { DbMessage } from "@/services/db/messages";
import type { TaskPriority } from "@/services/db/tasks";

export interface ExtractedTask {
  title: string;
  description: string | null;
  dueDate: number | null;
  priority: TaskPriority;
}

const VALID_PRIORITIES = new Set<TaskPriority>(["none", "low", "medium", "high", "urgent"]);

/**
 * Extract a task from a thread using AI, with robust parsing of the result.
 */
export async function extractTask(
  threadId: string,
  accountId: string,
  messages: DbMessage[],
): Promise<ExtractedTask> {
  const raw = await aiExtract(threadId, accountId, messages);

  try {
    // Extract JSON from potential markdown code fences
    const jsonMatch = raw.match(/\{[\s\S]*\}/);
    if (!jsonMatch) throw new Error("No JSON found in AI response");

    const parsed = JSON.parse(jsonMatch[0]) as {
      title?: string;
      description?: string;
      dueDate?: number | string | null;
      priority?: string;
    };

    const subject = messages[0]?.subject ?? "Email task";
    let dueDate: number | null = null;
    if (typeof parsed.dueDate === "number" && Number.isFinite(parsed.dueDate)) {
      dueDate = parsed.dueDate;
    } else if (typeof parsed.dueDate === "string" && /^\d{4}-\d{2}-\d{2}$/.test(parsed.dueDate)) {
      const date = new Date(parsed.dueDate);
      if (Number.isFinite(date.getTime()) && date.toISOString().startsWith(parsed.dueDate)) {
        dueDate = date.getTime() / 1000;
      }
    }

    return {
      title: (typeof parsed.title === "string" && parsed.title.trim())
        ? parsed.title.trim()
        : `Follow up on: ${subject}`,
      description: typeof parsed.description === "string" ? parsed.description : null,
      dueDate,
      priority: VALID_PRIORITIES.has(parsed.priority as TaskPriority)
        ? (parsed.priority as TaskPriority)
        : "medium",
    };
  } catch {
    // Fallback if parsing fails
    const subject = messages[0]?.subject ?? "Email task";
    return {
      title: `Follow up on: ${subject}`,
      description: null,
      dueDate: null,
      priority: "medium",
    };
  }
}
