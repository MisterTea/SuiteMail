import { describe, expect, it } from "vitest";
import {
  matchesRecipientPrefix,
  mergeRecipientCandidates,
  nameTokens,
  parseAddressList,
  participantsFromMessage,
  prefixUpperBound,
  rankRecipientSuggestions,
  recipientQueryToken,
  recipientScore,
  toUnixMillis,
  type ContactCandidate,
  type MailboxCandidate,
  type SuggestionCandidate,
} from "./addressDirectory";

const NOW = Date.UTC(2026, 0, 15);

function mailbox(partial: Partial<MailboxCandidate> & Pick<MailboxCandidate, "email">): MailboxCandidate {
  return {
    displayName: null,
    seenCount: 1,
    sentToCount: 0,
    lastSeenAt: NOW,
    ...partial,
  };
}

function contact(partial: Partial<ContactCandidate> & Pick<ContactCandidate, "email">): ContactCandidate {
  return {
    displayName: null,
    frequency: 1,
    lastContactedAt: Math.floor(NOW / 1000),
    ...partial,
  };
}

function candidate(partial: Partial<SuggestionCandidate> & Pick<SuggestionCandidate, "email">): SuggestionCandidate {
  return {
    displayName: null,
    seenCount: 0,
    sentToCount: 0,
    lastSeenAt: 0,
    contactFrequency: 0,
    lastContactedAt: null,
    ...partial,
  };
}

describe("recipient prefix matching", () => {
  it("matches a display-name word or the email, ignoring case", () => {
    expect(matchesRecipientPrefix("ja", "jane@example.com", "Jane Doe")).toBe(true);
    expect(matchesRecipientPrefix("JA", "jane@example.com", "Jane Doe")).toBe(true);
    expect(matchesRecipientPrefix("doe", "jane@example.com", "Jane Doe")).toBe(true);
    expect(matchesRecipientPrefix("jane@ex", "jane@example.com", "Jane Doe")).toBe(true);
  });

  it("does not match the middle of an email or a one-letter query", () => {
    expect(matchesRecipientPrefix("example", "jane@example.com", null)).toBe(false);
    expect(matchesRecipientPrefix("doe", "jane.doe@example.com", null)).toBe(false);
    expect(matchesRecipientPrefix("j", "jane@example.com", "Jane Doe")).toBe(false);
    expect(matchesRecipientPrefix("  a ", "ann@example.com", "Ann")).toBe(false);
  });

  it("treats each hyphenated part as its own word and strips edge punctuation", () => {
    expect(nameTokens("Mary-Anne (Ops)")).toEqual(["mary", "anne", "ops"]);
    expect(matchesRecipientPrefix("ann", "mary@example.com", "Mary-Anne")).toBe(true);
    expect(matchesRecipientPrefix("o'b", "o@example.com", "O'Brien")).toBe(true);
    expect(matchesRecipientPrefix("ob", "o@example.com", "O'Brien")).toBe(false);
  });

  it("requires every word in a multi-word query to match", () => {
    expect(matchesRecipientPrefix("jane d", "jane@example.com", "Jane Doe")).toBe(true);
    expect(matchesRecipientPrefix("jane x", "jane@example.com", "Jane Doe")).toBe(false);
    expect(recipientQueryToken("jane d")).toBe("jane");
    expect(recipientQueryToken("a")).toBeNull();
    expect(recipientQueryToken("a bo")).toBe("bo");
  });

  it("builds an exclusive upper bound for an index range", () => {
    expect(prefixUpperBound("ja")).toBe("jb");
    expect(prefixUpperBound("z")).toBe("{");
  });

  it("treats second-scale timestamps as milliseconds", () => {
    expect(toUnixMillis(1_700_000_000)).toBe(1_700_000_000_000);
    expect(toUnixMillis(1_700_000_000_000)).toBe(1_700_000_000_000);
    expect(toUnixMillis(0)).toBe(0);
  });
});

describe("address list parsing and mailbox participants", () => {
  it("parses display names, quoted commas, and bare addresses", () => {
    expect(parseAddressList(
      'Jane Doe <jane@example.com>, "Smith, Bob" <bob@example.com>, carol@example.com',
    )).toEqual([
      { email: "jane@example.com", displayName: "Jane Doe" },
      { email: "bob@example.com", displayName: "Smith, Bob" },
      { email: "carol@example.com", displayName: null },
    ]);
  });

  it("drops empty lists and addresses that cannot become a chip", () => {
    expect(parseAddressList(null)).toEqual([]);
    expect(parseAddressList("not-an-email, Jane <jane@example.com>")).toEqual([
      { email: "jane@example.com", displayName: "Jane" },
    ]);
  });

  it("marks recipients as sent only when this mailbox sent the message", () => {
    const own = new Set(["me@example.com", "alias@example.com"]);
    expect(participantsFromMessage({
      fromAddress: "Me <me@example.com>",
      fromName: "Me",
      toAddresses: "Ann <ann@example.com>, me@example.com",
      ccAddresses: "Bob <bob@example.com>",
      bccAddresses: null,
      replyTo: "ann@example.com",
      ownEmails: own,
    })).toEqual([
      { email: "ann@example.com", displayName: "Ann", sentTo: true },
      { email: "bob@example.com", displayName: "Bob", sentTo: true },
    ]);
  });

  it("remembers the sender of mail this mailbox received, not the mailbox itself", () => {
    expect(participantsFromMessage({
      fromAddress: "alice@example.com",
      fromName: "Alice",
      toAddresses: "me@example.com, carol@example.com",
      ccAddresses: "carol@example.com",
      bccAddresses: null,
      replyTo: "reply@example.com",
      ownEmails: new Set(["me@example.com"]),
    })).toEqual([
      { email: "alice@example.com", displayName: "Alice", sentTo: false },
      { email: "carol@example.com", displayName: null, sentTo: false },
      { email: "reply@example.com", displayName: null, sentTo: false },
    ]);
  });
});

describe("recipient ranking", () => {
  it("scores a quiet address at zero and rewards having sent to someone", () => {
    const quiet = candidate({ email: "quiet@example.com" });
    expect(recipientScore(quiet, NOW)).toBe(0);
    const sent = candidate({
      email: "sent@example.com",
      seenCount: 1,
      sentToCount: 1,
      lastSeenAt: NOW,
    });
    const received = candidate({
      email: "received@example.com",
      seenCount: 1,
      sentToCount: 0,
      lastSeenAt: NOW,
    });
    expect(recipientScore(sent, NOW)).toBeGreaterThan(recipientScore(received, NOW));
  });

  it("ranks people you email above frequent senders, recent mail above old mail, then contacts", () => {
    const emailed = candidate({
      email: "boss@example.com",
      displayName: "Boss",
      seenCount: 4,
      sentToCount: 4,
      lastSeenAt: NOW,
    });
    const frequentSender = candidate({
      email: "news@example.com",
      displayName: "News",
      seenCount: 40,
      sentToCount: 0,
      lastSeenAt: NOW,
    });
    const oldSend = candidate({
      email: "old@example.com",
      displayName: "Old",
      seenCount: 4,
      sentToCount: 4,
      lastSeenAt: NOW - 120 * 86_400_000,
    });
    const addressBook = candidate({
      email: "sam@example.com",
      displayName: "Sam",
      contactFrequency: 3,
      lastContactedAt: Math.floor(NOW / 1000),
    });

    expect(rankRecipientSuggestions([
      addressBook,
      frequentSender,
      oldSend,
      emailed,
    ], NOW).map((row) => row.email)).toEqual([
      "boss@example.com",
      "old@example.com",
      "news@example.com",
      "sam@example.com",
    ]);
  });

  it("uses contact frequency and then name when mailbox history is tied", () => {
    const ranked = rankRecipientSuggestions([
      candidate({ email: "zoe@example.com", displayName: "Zoe", contactFrequency: 1, lastContactedAt: Math.floor(NOW / 1000) }),
      candidate({ email: "amy@example.com", displayName: "Amy", contactFrequency: 20, lastContactedAt: Math.floor(NOW / 1000) }),
      candidate({ email: "bea@example.com", displayName: "Bea", contactFrequency: 1, lastContactedAt: Math.floor(NOW / 1000) }),
    ], NOW, 2);
    expect(ranked.map((row) => row.email)).toEqual(["amy@example.com", "bea@example.com"]);
  });

  it("merges mailbox history with contacts, prefers the address-book name, and drops exclusions", () => {
    const merged = mergeRecipientCandidates(
      [mailbox({ email: "Jane@Example.com", displayName: "J. Doe", seenCount: 3, sentToCount: 2 })],
      [
        contact({ email: "jane@example.com", displayName: "Jane Doe", frequency: 4 }),
        contact({ email: "me@example.com", displayName: "Me" }),
      ],
      new Set(["me@example.com"]),
    );
    expect(merged).toEqual([
      {
        email: "jane@example.com",
        displayName: "Jane Doe",
        seenCount: 3,
        sentToCount: 2,
        lastSeenAt: NOW,
        contactFrequency: 4,
        lastContactedAt: Math.floor(NOW / 1000),
      },
    ]);
  });
});
