import { describe, expect, it } from "vitest";
import { folderLabel } from "./folders";

describe("IMAP folder display names", () => {
  it("decodes UTF-16 mailbox labels", () => expect(folderLabel("&ZeVnLIqe-")).toBe("日本語"));
  it("preserves ASCII and literal ampersands", () => expect(folderLabel("R&-D/Archive")).toBe("R&D/Archive"));
  it("retains malformed names instead of hiding them", () => expect(folderLabel("&AA-")).toBe("&AA-"));
});
