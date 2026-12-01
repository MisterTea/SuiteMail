import { createMemoryHistory, createRootRoute, createRoute, createRouter, RouterProvider, type AnyRouter } from "@tanstack/react-router";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { navigateToThread } from "@/router/navigate";
import { useSelectedThreadId } from "@/hooks/useRouteNavigation";
import { MailLayout } from "./MailLayout";

let router: AnyRouter;
vi.mock("@/router/index", () => ({ get router() { return router; } }));
vi.mock("@/stores/uiStore", () => ({
  useUIStore: (select: (state: { readingPanePosition: string }) => unknown) =>
    select({ readingPanePosition: "hidden" }),
}));
vi.mock("./UnifiedMailbox", () => ({ UnifiedMailbox: () => null }));
vi.mock("./EmailList", () => ({
  EmailList: () => <button onClick={() => navigateToThread("thread-1")}>Open message</button>,
}));
vi.mock("./ReadingPane", () => ({
  ReadingPane: () => <div>Reading {useSelectedThreadId()}</div>,
}));

it("opens the selected thread and returns to the mailbox when the reading pane is off", async () => {
  const root = createRootRoute();
  const mail = createRoute({ getParentRoute: () => root, path: "mail/$label", component: MailLayout });
  const thread = createRoute({ getParentRoute: () => mail, path: "thread/$threadId" });
  router = createRouter({
    routeTree: root.addChildren([mail.addChildren([thread])]),
    history: createMemoryHistory({ initialEntries: ["/mail/inbox"] }),
  });
  render(<RouterProvider router={router} />);

  expect(screen.queryByText("Reading thread-1")).toBeNull();
  fireEvent.click(await screen.findByRole("button", { name: "Open message" }));
  expect(await screen.findByText("Reading thread-1")).toBeInTheDocument();

  fireEvent.click(screen.getByRole("button", { name: "Back to list" }));
  await waitFor(() => expect(screen.queryByText("Reading thread-1")).toBeNull());
  expect(router.state.location.pathname).toBe("/mail/inbox");
});
