import {
  normalizeEmail,
  extractEmailAddress,
  splitAddressList,
  buildReplyAllRecipients,
} from "./emailUtils";

describe("normalizeEmail", () => {
  it("lowercases an email address", () => {
    expect(normalizeEmail("User@Example.COM")).toBe("user@example.com");
  });

  it("trims whitespace", () => {
    expect(normalizeEmail("  user@example.com  ")).toBe("user@example.com");
  });

  it("handles both trim and lowercase", () => {
    expect(normalizeEmail("  User@Example.COM  ")).toBe("user@example.com");
  });

  it("returns empty string for empty input", () => {
    expect(normalizeEmail("")).toBe("");
  });

  it("handles already normalized email", () => {
    expect(normalizeEmail("user@example.com")).toBe("user@example.com");
  });

  it("handles mixed-case local and domain parts", () => {
    expect(normalizeEmail("John.Doe@Gmail.Com")).toBe("john.doe@gmail.com");
  });
});

describe("extractEmailAddress", () => {
  it("extracts bare normalized address from display-name format", () => {
    expect(extractEmailAddress('Jane Doe <Jane.Doe@Example.COM>')).toBe("jane.doe@example.com");
  });

  it("extracts address wrapped in angle brackets", () => {
    expect(extractEmailAddress("<Me@Example.com>")).toBe("me@example.com");
  });

  it("normalizes plain email addresses", () => {
    expect(extractEmailAddress("  Me@Example.com ")).toBe("me@example.com");
  });
});

describe("splitAddressList", () => {
  it("splits comma-separated addresses", () => {
    expect(splitAddressList("alice@example.com, bob@example.com")).toEqual([
      "alice@example.com",
      "bob@example.com",
    ]);
  });

  it("preserves commas inside quoted display names", () => {
    expect(
      splitAddressList('"Doe, Jane" <jane@example.com>, bob@example.com'),
    ).toEqual(['"Doe, Jane" <jane@example.com>', "bob@example.com"]);
  });

  it("returns empty array for null or empty input", () => {
    expect(splitAddressList(null)).toEqual([]);
    expect(splitAddressList("")).toEqual([]);
  });
});

describe("buildReplyAllRecipients", () => {
  it("excludes self email from To and CC regardless of display name or casing", () => {
    expect(
      buildReplyAllRecipients({
        fromAddress: "Alice <alice@example.com>",
        toAddresses: '"Me, Myself" <ME@Example.com>, bob@example.com',
        ccAddresses: "carol@example.com, <me@example.com>",
        selfEmail: "me@example.com",
      }),
    ).toEqual({
      to: ["Alice <alice@example.com>", "bob@example.com"],
      cc: ["carol@example.com"],
    });
  });

  it("omits self when replying all to a 1-on-1 email sent to you", () => {
    expect(
      buildReplyAllRecipients({
        fromAddress: "sender@example.com",
        toAddresses: "You <you@example.com>",
        ccAddresses: null,
        selfEmail: "you@example.com",
      }),
    ).toEqual({
      to: ["sender@example.com"],
      cc: [],
    });
  });

  it("deduplicates recipients across Reply-To, To, and CC case-insensitively", () => {
    expect(
      buildReplyAllRecipients({
        replyTo: "Alice <alice@example.com>",
        fromAddress: "noreply@example.com",
        toAddresses: "ALICE@example.com, bob@example.com",
        ccAddresses: "Bob <BOB@example.com>, carol@example.com",
        selfEmail: "me@example.com",
      }),
    ).toEqual({
      to: ["Alice <alice@example.com>", "bob@example.com"],
      cc: ["carol@example.com"],
    });
  });

  it("replies to the original recipients when replying all to your own sent message", () => {
    expect(
      buildReplyAllRecipients({
        fromAddress: "me@example.com",
        toAddresses: "alice@example.com, bob@example.com",
        ccAddresses: "carol@example.com",
        selfEmail: "me@example.com",
      }),
    ).toEqual({
      to: ["alice@example.com", "bob@example.com"],
      cc: ["carol@example.com"],
    });
  });

  it("falls back to self when replying all to a self-only email", () => {
    expect(
      buildReplyAllRecipients({
        fromAddress: "me@example.com",
        toAddresses: "me@example.com",
        ccAddresses: null,
        selfEmail: "me@example.com",
      }),
    ).toEqual({
      to: ["me@example.com"],
      cc: [],
    });
  });
});
