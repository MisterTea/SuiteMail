import { describe, it, expect, beforeEach, vi } from "vitest";
import { render, within } from "@testing-library/react";
import { Composer } from "./Composer";
import { useComposerStore } from "@/stores/composerStore";
import { useAccountStore } from "@/stores/accountStore";
import { useNativePhone } from "@/hooks/useNativePhone";

vi.mock("@/hooks/useNativePhone", () => ({
  useNativePhone: vi.fn(() => false),
}));

vi.mock("@/platform/ios", () => ({
  isIOS: () => false,
}));

vi.mock("@/services/db/signatures", () => ({
  getDefaultSignature: vi.fn(async () => null),
  getSignaturesForAccount: vi.fn(async () => [
    { id: "sig-1", account_id: "acc-1", name: "Work", body_html: "<p>Best</p>", is_default: 1 },
  ]),
}));

vi.mock("@/services/db/templates", () => ({
  getTemplatesForAccount: vi.fn(async () => [
    { id: "tmpl-1", account_id: "acc-1", name: "Follow-up", subject: "Checking in", body_html: "<p>Hi</p>", shortcut: null },
  ]),
}));

vi.mock("@/services/db/sendAsAliases", () => ({
  getAliasesForAccount: vi.fn(async () => []),
  mapDbAlias: (a: unknown) => a,
}));

vi.mock("@/services/db/mailboxComposingSettings", () => ({
  getMailboxComposingSetting: vi.fn(async () => null),
}));

vi.mock("@/services/composer/draftAutoSave", () => ({
  startAutoSave: vi.fn(),
  stopAutoSave: vi.fn(),
  flushAutoSave: vi.fn(async () => {}),
  waitForPendingAutoSave: vi.fn(async () => {}),
}));

describe("Composer action bar", () => {
  beforeEach(() => {
    vi.mocked(useNativePhone).mockReturnValue(false);
    useAccountStore.setState({ activeAccountId: "acc-1" });
    useComposerStore.getState().openComposer({ mode: "new", to: ["alice@example.com"] });
  });

  it("places Format to the left of Attach and puts Signature, Templates, later, Discard, and icon-only Send in the phone accessories bar without More", async () => {
    vi.mocked(useNativePhone).mockReturnValue(true);
    const { container } = render(<Composer />);

    const attachmentsBar = container.querySelector("[data-composer-attachments]");
    expect(attachmentsBar).toBeTruthy();
    const scopedAttachments = within(attachmentsBar as HTMLElement);
    const formatBtn = scopedAttachments.getByRole("button", { name: "Format" });
    const attachBtn = scopedAttachments.getByRole("button", { name: "Attach" });
    expect(formatBtn.compareDocumentPosition(attachBtn) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    const bar = container.querySelector("[data-composer-accessories]");
    expect(bar).toBeTruthy();
    const scoped = within(bar as HTMLElement);

    expect(scoped.queryByRole("button", { name: "More" })).not.toBeInTheDocument();
    expect(await scoped.findByRole("combobox", { name: "Select signature" })).toBeInTheDocument();
    expect(await scoped.findByRole("button", { name: "Templates" })).toBeInTheDocument();

    const sendBtn = scoped.getByRole("button", { name: "Send" });
    expect(sendBtn.textContent?.trim()).toBe("");
    expect(sendBtn.querySelector("svg")).toBeTruthy();

    const laterBtn = scoped.getByRole("button", { name: "Send later" });
    expect(laterBtn.textContent?.trim()).toBe("later");
    expect(laterBtn.querySelector("svg")).toBeTruthy();

    const discardBtn = scoped.getByRole("button", { name: "Discard draft" });
    expect(discardBtn.textContent?.trim()).toBe("");
    expect(discardBtn.querySelector("svg")).toBeTruthy();
  });

  it("renders always-visible trashcan-only discard button on desktop", () => {
    vi.mocked(useNativePhone).mockReturnValue(false);
    const { container } = render(<Composer />);

    const footer = container.querySelector("[data-composer-footer]");
    expect(footer).toBeTruthy();
    const scoped = within(footer as HTMLElement);

    const discardBtn = scoped.getByRole("button", { name: "Discard draft" });
    expect(discardBtn.textContent?.trim()).toBe("");
    expect(discardBtn.querySelector("svg")).toBeTruthy();

    const sendBtn = scoped.getByRole("button", { name: "Send" });
    expect(sendBtn.textContent?.trim()).toBe("Send");
  });
});
