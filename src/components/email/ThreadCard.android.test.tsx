import { render, screen, fireEvent, act } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ThreadCard } from "./ThreadCard";
import type { Thread } from "@/stores/threadStore";

const state = vi.hoisted(()=>({archive:vi.fn(), star:vi.fn(), select:vi.fn(), label:"inbox"}));
vi.mock("@/hooks/useNativePhone",()=>({useNativePhone:()=>true}));
vi.mock("@/hooks/useRouteNavigation",()=>({useActiveLabel:()=>state.label}));
vi.mock("@dnd-kit/core",()=>({useDraggable:()=>({attributes:{"aria-disabled":true,"aria-roledescription":"draggable"},listeners:{},setNodeRef:vi.fn(),isDragging:false})}));
vi.mock("@/services/emailActions",()=>({archiveThread:state.archive,starThread:state.star}));
vi.mock("@/stores/threadStore",()=>({useThreadStore:Object.assign((selector:(s:unknown)=>unknown)=>selector({selectedThreadIds:new Set(),toggleThreadSelection:state.select,selectThreadRange:vi.fn(),searchQuery:""}),{getState:()=>({selectedThreadIds:new Set()})})}));
vi.mock("@/stores/uiStore",()=>({useUIStore:(selector:(s:unknown)=>unknown)=>selector({emailDensity:"default"})}));
const thread: Thread = {id:"t",accountId:"a",subject:"Touch safety",snippet:"Preview",lastMessageAt:1700000000,messageCount:1,isRead:false,isStarred:false,isPinned:false,isMuted:false,hasAttachments:false,labelIds:["INBOX"],fromName:"Alice",fromAddress:"alice@example.com"};

describe("Android conversation gestures",()=>{
  beforeEach(()=>{vi.clearAllMocks();state.label="inbox";vi.useFakeTimers();});
  afterEach(()=>vi.useRealTimers());
  it("shows today's Gmail millisecond timestamp as a local time",()=>{
    const received = new Date(2026,10,21,14,7,26);
    vi.setSystemTime(new Date(2026,10,21,15,0));
    render(<ThreadCard thread={{...thread,lastMessageAt:received.getTime()}} isSelected={false} onClick={vi.fn()}/>);
    expect(screen.getByText(received.toLocaleTimeString(undefined,{hour:"numeric",minute:"2-digit"}))).toBeInTheDocument();
    expect(screen.queryByText("Jul 11")).not.toBeInTheDocument();
  });
  it("continues to support second-based timestamps from other providers",()=>{
    const received = new Date(2026,10,21,14,7,26);
    vi.setSystemTime(new Date(2026,10,21,15,0));
    render(<ThreadCard thread={{...thread,lastMessageAt:Math.floor(received.getTime()/1000)}} isSelected={false} onClick={vi.fn()}/>);
    expect(screen.getByText(received.toLocaleTimeString(undefined,{hour:"numeric",minute:"2-digit"}))).toBeInTheDocument();
  });
  it("does not archive during a vertical scroll with horizontal drift",()=>{
    render(<ThreadCard thread={thread} isSelected={false} onClick={vi.fn()}/>);
    const card=screen.getByRole("button",{name:/Unread email from/});
    fireEvent.touchStart(card,{touches:[{clientX:200,clientY:200}]});
    fireEvent.touchMove(card,{touches:[{clientX:80,clientY:400}]});
    fireEvent.touchEnd(card);
    expect(state.archive).not.toHaveBeenCalled();
  });
  it("ignores horizontal jitter within the deadzone and shows no swipe visuals during imperfect vertical scroll", () => {
    render(<ThreadCard thread={thread} isSelected={false} onClick={vi.fn()} />);
    const card = screen.getByRole("button", { name: /Unread email from/ });

    // Start touch and drift slightly horizontally + vertically (still inside deadzone)
    fireEvent.touchStart(card, { touches: [{ clientX: 200, clientY: 200 }] });
    fireEvent.touchMove(card, { touches: [{ clientX: 186, clientY: 208 }] }); // dx=-14, dy=8
    expect(card.style.transform).toBe("");
    expect(screen.queryByText("Archive")).not.toBeInTheDocument();
    expect(screen.queryByText("Star")).not.toBeInTheDocument();

    // Continue scrolling vertically with horizontal drift: vertical lock engages, still no swipe graphics
    fireEvent.touchMove(card, { touches: [{ clientX: 180, clientY: 218 }] }); // dx=-20, dy=18
    expect(card.style.transform).toBe("");
    expect(screen.queryByText("Archive")).not.toBeInTheDocument();

    // Even larger horizontal drift later in the vertical scroll must stay locked out
    fireEvent.touchMove(card, { touches: [{ clientX: 140, clientY: 260 }] }); // dx=-60, dy=60
    expect(card.style.transform).toBe("");
    expect(screen.queryByText("Archive")).not.toBeInTheDocument();

    fireEvent.touchEnd(card);
    expect(state.archive).not.toHaveBeenCalled();
    expect(state.star).not.toHaveBeenCalled();
  });
  it("keeps small horizontal movements inside the deadzone from showing partial swipe graphics", () => {
    render(<ThreadCard thread={thread} isSelected={false} onClick={vi.fn()} />);
    const card = screen.getByRole("button", { name: /Unread email from/ });

    fireEvent.touchStart(card, { touches: [{ clientX: 200, clientY: 200 }] });
    fireEvent.touchMove(card, { touches: [{ clientX: 220, clientY: 200 }] }); // +20px < 24px deadzone
    expect(card.style.transform).toBe("");
    expect(screen.queryByText("Star")).not.toBeInTheDocument();

    // Crossing the deadzone engages horizontal swipe smoothly
    fireEvent.touchMove(card, { touches: [{ clientX: 230, clientY: 200 }] }); // +30px >= 24px
    expect(card).toHaveStyle({ transform: "translateX(30px)" });
    expect(screen.getByText("Star")).toBeInTheDocument();

    fireEvent.touchEnd(card);
    expect(state.star).not.toHaveBeenCalled();
  });
  it("disables destructive swipe in Trash",()=>{
    state.label="trash";
    render(<ThreadCard thread={{...thread,labelIds:["TRASH"]}} isSelected={false} onClick={vi.fn()}/>);
    const card=screen.getByRole("button",{name:/Unread email from/});
    fireEvent.touchStart(card,{touches:[{clientX:250,clientY:200}]});
    fireEvent.touchMove(card,{touches:[{clientX:80,clientY:200}]});
    act(()=>vi.advanceTimersByTime(510));
    fireEvent.touchEnd(card);
    expect(state.select).not.toHaveBeenCalled();
    expect(state.archive).not.toHaveBeenCalled();
    expect(card.style.transform).toBe("");
    expect(card).not.toHaveAttribute("aria-disabled","true");
  });
  it("follows the finger past the action threshold and slides the row out before archiving", async () => {
    const open = vi.fn();
    render(<ThreadCard thread={thread} isSelected={false} onClick={open} />);
    const card = screen.getByRole("button", { name: /Unread email from/ });
    Object.defineProperty(card, "clientWidth", { value: 360, configurable: true });
    fireEvent.touchStart(card, { touches: [{ clientX: 350, clientY: 200 }] });
    fireEvent.touchMove(card, { touches: [{ clientX: 180, clientY: 200 }] });
    expect(card).toHaveStyle({ transform: "translateX(-170px)" });
    fireEvent.touchMove(card, { touches: [{ clientX: 30, clientY: 200 }] });
    expect(card).toHaveStyle({ transform: "translateX(-320px)" });
    // Clamps at full row width if pointer moves past the row edge
    fireEvent.touchMove(card, { touches: [{ clientX: -40, clientY: 200 }] });
    expect(card).toHaveStyle({ transform: "translateX(-360px)" });
    fireEvent.touchEnd(card);
    expect(card).toHaveStyle({ transform: "translateX(-100%)" });
    expect(screen.getByText("Archive")).toBeInTheDocument();
    fireEvent.click(card, { detail: 1 });
    expect(open).not.toHaveBeenCalled();

    await act(() => vi.advanceTimersByTimeAsync(199));
    expect(state.archive).not.toHaveBeenCalled();
    await act(async () => {
      fireEvent.transitionEnd(card, { propertyName: "transform" });
      await vi.dynamicImportSettled();
    });
    expect(state.archive).toHaveBeenCalledWith("a", "t", []);
    await act(() => vi.advanceTimersByTimeAsync(500));
    expect(state.archive).toHaveBeenCalledTimes(1);
  });
  it("keeps the same swipe threshold when releasing before the threshold", () => {
    render(<ThreadCard thread={thread} isSelected={false} onClick={vi.fn()} />);
    const card = screen.getByRole("button", { name: /Unread email from/ });
    fireEvent.touchStart(card, { touches: [{ clientX: 250, clientY: 200 }] });
    fireEvent.touchMove(card, { touches: [{ clientX: 146, clientY: 200 }] }); // -104px (at threshold, not past)
    expect(card).toHaveStyle({ transform: "translateX(-104px)" });
    fireEvent.touchEnd(card);
    expect(state.archive).not.toHaveBeenCalled();
    expect(card.style.transform).toBe("");
  });
  it("follows the finger past 120px when swiping right to star and slides back on release", async () => {
    render(<ThreadCard thread={{ ...thread, isStarred: true }} isSelected={false} onClick={vi.fn()} />);
    const card = screen.getByRole("button", { name: /Unread email from/ });
    Object.defineProperty(card, "clientWidth", { value: 360, configurable: true });
    fireEvent.touchStart(card, { touches: [{ clientX: 40, clientY: 200 }] });
    fireEvent.touchMove(card, { touches: [{ clientX: 280, clientY: 200 }] });
    expect(card).toHaveStyle({ transform: "translateX(240px)" });
    fireEvent.touchEnd(card);
    expect(card).toHaveStyle({ transform: "translateX(0)" });
    expect(screen.getByText("Unstar")).toBeInTheDocument();
    expect(state.star).not.toHaveBeenCalled();

    // A timer completes the action if the transition event is skipped.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(300);
      await vi.dynamicImportSettled();
    });
    expect(state.star).toHaveBeenCalledWith("a", "t", [], false);
    expect(screen.queryByText("Unstar")).not.toBeInTheDocument();
  });
  it("long press opens the context menu without multi-selecting or opening the conversation",()=>{
    const open=vi.fn();
    const onContextMenu=vi.fn();
    render(<ThreadCard thread={thread} isSelected={false} onClick={open} onContextMenu={onContextMenu}/>);
    const card=screen.getByRole("button",{name:/Unread email from/});
    expect(card.className).toContain("select-none");
    expect(card.className).toContain("[-webkit-touch-callout:none]");
    fireEvent.touchStart(card,{touches:[{clientX:200,clientY:200}]});
    act(()=>vi.advanceTimersByTime(510));
    expect(state.select).not.toHaveBeenCalled();
    fireEvent.contextMenu(card);
    fireEvent.touchEnd(card);
    fireEvent.click(card);
    expect(onContextMenu).toHaveBeenCalledWith(expect.anything(), "t");
    expect(state.select).not.toHaveBeenCalled();
    expect(open).not.toHaveBeenCalled();
  });
  it("selects the conversation only when tapping the avatar checkbox on the left",()=>{
    const open=vi.fn();
    render(<ThreadCard thread={thread} isSelected={false} onClick={open}/>);
    fireEvent.click(screen.getByRole("checkbox",{name:"Select conversation"}));
    expect(state.select).toHaveBeenCalledWith("t");
    expect(open).not.toHaveBeenCalled();
  });
  it("announces the Star toggle state separately from opening mail",()=>{
    const open=vi.fn();render(<ThreadCard thread={{...thread,isStarred:true}} isSelected={false} onClick={open}/>);
    const star=screen.getByRole("button",{name:"Unstar"});
    expect(star).toHaveAttribute("aria-pressed","true");fireEvent.click(star);
    expect(open).not.toHaveBeenCalled();
  });
});
